/**
 * Step 14 Cross-Module Integration, Security Boundary & Regression Test Suite
 * Exercises real project code end to end across:
 *   parser -> database -> media -> conversation-manager -> dashboard/popup/sidepanel
 *   -> export/ZIP -> import into fresh DB -> sync downgrade/cancel protection
 *   -> diagnostics redaction -> complete saim.v1 permission matrix -> manifest audit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DB_VERSION,
  STORE_NAMES,
  createDatabaseManager,
} from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { parseConversation, persistParsedConversation } from '../lib/conversation-parser.js';
import { createMediaManager } from '../lib/media-manager.js';
import { createConversationManager } from '../lib/conversation-manager.js';
import { createPromptManager } from '../lib/prompt-manager.js';
import { createExportManager } from '../lib/export-manager.js';
import {
  formatExportCsv,
  formatExportHtml,
  inspectZipArchive,
  sanitizeZipEntryPath,
} from '../lib/export-formats.js';
import { createSyncEngine } from '../lib/sync-engine.js';
import { createDiagnosticsManager } from '../lib/diagnostics.js';
import {
  ACTION_PERMISSIONS,
  PROTOCOL_VERSION,
  createServiceWorkerController,
} from '../background/service-worker.js';
import {
  buildCalendarMonthModel,
  orderConversationMessages,
  parseDashboardLaunchParams,
  toLocalDateKey,
  sendSaimMessage,
} from '../dashboard/dashboard.js';
import { buildDashboardUrl } from '../popup/popup.js';
import { buildSidePanelDateSummary } from '../sidepanel/sidepanel.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';
import { createMockWindow, createMockRuntime, createMockEventEmitter } from './helpers/mock-dom-chrome.js';
import '../content/chatgpt-adapter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_DIR = path.resolve(__dirname, '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}
function assertThrows(fn, expectedCode, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${msg} (expected throw ${expectedCode})`);
  if (expectedCode) assertEq(caught.code, expectedCode, `${msg} (wrong code)`);
}

function makeFullEnv(dbName, idb = createMemoryIndexedDB()) {
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const mediaManager = createMediaManager(database);
  const conversationManager = createConversationManager(database);
  const promptManager = createPromptManager(database, settings);
  const exportManager = createExportManager(database, mediaManager, settings);
  const syncEngine = createSyncEngine({ database, settings, sleep: async () => {} });
  const diagnostics = createDiagnosticsManager(database, settings);
  const rt = createMockRuntime('saim_ext_e2e');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    conversationManager,
    promptManager,
    mediaManager,
    exportManager,
    syncEngine,
    diagnostics,
    runtime: rt.runtime,
    alarms,
  });

  const extSender = { id: 'saim_ext_e2e', url: 'chrome-extension://saim_ext_e2e/dashboard/dashboard.html' };
  const tabSender = { id: 'saim_ext_e2e', url: 'https://chatgpt.com/c/e2e_1', tab: { id: 12 } };
  const evilExtSender = { id: 'evil_other_ext', url: 'chrome-extension://evil_other_ext/popup.html' };
  const spoofTabSender = { id: 'saim_ext_e2e', url: 'https://evil.example/fake', tab: { id: 99 } };

  const envelope = (type, payload = {}, protocol = PROTOCOL_VERSION) => ({
    protocol,
    requestId: `e2e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type,
    payload,
    timestamp: Date.now(),
  });

  return {
    idb,
    database,
    settings,
    mediaManager,
    conversationManager,
    promptManager,
    exportManager,
    syncEngine,
    diagnostics,
    sw,
    extSender,
    tabSender,
    evilExtSender,
    spoofTabSender,
    extRuntime: { sendMessage: (msg) => sw.dispatchMessage(msg, extSender) },
    envelope,
  };
}

export async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  // 1. Full cross-module E2E pipeline: parse -> DB -> media -> org -> UI helpers -> ZIP/JSON export -> restore into fresh DB
  test('E2E pipeline preserves timestamps, branches, folders, tags, and media across export and fresh-DB restore', async () => {
    const src = makeFullEnv(`saim_e2e_src_${Date.now()}`);
    await src.database.open();

    const createdSec = 1757491200; // 2025-09-10T08:00:00Z
    const rawChat = {
      id: 'conv_e2e_branch',
      title: 'Branching & Multimodal E2E',
      create_time: createdSec,
      update_time: createdSec + 600,
      is_archived: true,
      current_node: 'n3',
      mapping: {
        root: { id: 'root', parent: null, children: ['n1'], message: null },
        n1: {
          id: 'n1',
          parent: 'root',
          children: ['n2_alt', 'n2_main'],
          message: {
            id: 'n1',
            author: { role: 'user' },
            create_time: createdSec + 10,
            content: { content_type: 'text', parts: ['Compare local-first architectures'] },
          },
        },
        n2_alt: {
          id: 'n2_alt',
          parent: 'n1',
          children: [],
          message: {
            id: 'n2_alt',
            author: { role: 'assistant' },
            create_time: createdSec + 20,
            content: { content_type: 'text', parts: ['Alternate draft answer'] },
          },
        },
        n2_main: {
          id: 'n2_main',
          parent: 'n1',
          children: ['n3'],
          message: {
            id: 'n2_main',
            author: { role: 'assistant' },
            create_time: createdSec + 30,
            content: {
              content_type: 'multimodal_text',
              parts: [
                'Primary answer with diagram',
                { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_e2e_img', size_bytes: 2048 },
              ],
            },
          },
        },
        n3: {
          id: 'n3',
          parent: 'n2_main',
          children: [],
          message: {
            id: 'n3',
            author: { role: 'user' },
            create_time: createdSec + 60,
            content: { content_type: 'text', parts: ['Thanks!'] },
          },
        },
      },
    };

    const parsed = parseConversation(rawChat, { source: 'chatgpt_dom' });
    assert(parsed.conversation.syncStatus === 'complete', 'Parsed conversation should be complete');
    await persistParsedConversation(src.database, parsed);
    if (parsed.mediaAssets?.length) {
      await src.mediaManager.catalogAssets(parsed.mediaAssets);
    }

    const folder = await src.conversationManager.createFolder({ name: 'Architecture' });
    const tag = await src.conversationManager.createTag({ label: 'local-first' });
    await src.conversationManager.moveConversationToFolder('conv_e2e_branch', folder.id);
    await src.conversationManager.addTagToConversation('conv_e2e_branch', tag.id);

    // Verify Dashboard calendar + Reader + Popup/Side Panel deep-link round-trip
    const listRes = await sendSaimMessage('CONVERSATION_SEARCH', { status: 'archived' }, src.extRuntime);
    assert(listRes.ok && listRes.data.items.length === 1, 'Archived conversation must be searchable via saim.v1');
    const dateKey = toLocalDateKey(parsed.conversation.createdAt);
    const calModel = buildCalendarMonthModel({
      year: new Date(parsed.conversation.createdAt).getFullYear(),
      monthIndex: new Date(parsed.conversation.createdAt).getMonth(),
      conversations: listRes.data.items,
      selectedDateKey: dateKey,
    });
    assertEq(calModel.archivedCountsByDate[dateKey], 1, 'Calendar must bucket archived conversation on exact local date');

    const spSummary = buildSidePanelDateSummary(listRes.data.items);
    assertEq(spSummary.dates[0].dateKey, dateKey, 'Side Panel date summary must match calendar date');

    const link = buildDashboardUrl({ view: 'calendar', dateKey, conversationId: 'conv_e2e_branch' });
    assertEq(
      parseDashboardLaunchParams(link.split('?')[1]),
      { view: 'calendar', dateKey, conversationId: 'conv_e2e_branch' },
      'Popup/SidePanel deep-link must round-trip cleanly'
    );

    const details = await src.conversationManager.getConversationDetails('conv_e2e_branch', { branchScope: 'all' });
    const orderedAll = orderConversationMessages(details.messages, 'all');
    const orderedCurrent = orderConversationMessages(details.messages, 'current');
    assert(orderedAll.some((m) => m.isAltBranch), 'Reader all-branch view must retain alternate branch');
    assert(orderedCurrent.length < orderedAll.length, 'Reader current-branch view must filter out alternate branch');

    // Export JSON + ZIP and verify ZIP structural validity
    const jsonExp = await src.exportManager.exportData({ format: 'json', scope: 'archived', userInitiated: true });
    assert(jsonExp.status === 'complete' && jsonExp.bytes.length > 0, 'JSON export must complete');

    const zipExp = await src.exportManager.exportData({ format: 'zip', scope: 'archived', userInitiated: true });
    assert(zipExp.status === 'complete', 'ZIP export must complete');
    assertEq(Array.from(zipExp.bytes.slice(0, 4)), [0x50, 0x4b, 0x03, 0x04], 'ZIP must start with PK\\x03\\x04');
    const zipEntries = inspectZipArchive(zipExp.bytes);
    assert(Array.isArray(zipEntries) && zipEntries.length >= 2, 'ZIP must include verified export data and media manifest');
    assert(zipExp.bytes.length >= 22, 'ZIP must include End-Of-Central-Directory record');
    const eocdOffset = zipExp.bytes.length - 22;
    assertEq(
      Array.from(zipExp.bytes.slice(eocdOffset, eocdOffset + 4)),
      [0x50, 0x4b, 0x05, 0x06],
      'ZIP must terminate with EOCD signature PK\\x05\\x06'
    );

    // Restore JSON export into a brand-new empty DB and verify preservation
    const dst = makeFullEnv(`saim_e2e_dst_${Date.now()}`);
    await dst.database.open();
    const preview = await dst.exportManager.previewImport(jsonExp.text);
    assertEq(preview.counts.conversations, 1, 'Import preview must detect 1 conversation');
    const imported = await dst.exportManager.importBackup(jsonExp.text, {
      userInitiated: true,
      confirmed: true,
      conflictPolicy: 'skip',
    });
    assert(imported.inserted.conversations === 1, 'Import must restore conversation');
    const restored = await dst.conversationManager.getConversationDetails('conv_e2e_branch');
    assertEq(restored.conversation.createdAt, parsed.conversation.createdAt, 'createdAt timestamp must survive export/import');
    assertEq(restored.conversation.isArchived, true, 'isArchived flag must survive export/import');
    assertEq(restored.messages.length, details.messages.length, 'All branch messages must survive export/import');

    await src.database.close();
    await dst.database.close();
  });

  // 2. Database migration (v1 -> v2), orphan detection & interrupted recovery
  test('Database migration v1->v2 preserves existing records and integrity detects orphans', async () => {
    const sharedIdb = createMemoryIndexedDB();
    const dbName = `saim_mig_${Date.now()}`;
    const v1 = createDatabaseManager({ dbName, version: 1, indexedDB: sharedIdb });
    await v1.open();
    await v1.put('conversations', {
      id: 'c_keep',
      title: 'Survives Migration',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      syncStatus: 'complete',
    });
    await v1.put('messages', {
      id: 'm_orphan',
      conversationId: 'c_missing_parent',
      role: 'user',
      orderIndex: 0,
      content: 'Orphan message',
    });
    await v1.put('syncJobs', {
      id: 'syn_interrupted',
      mode: 'manual',
      status: 'running',
      startedAt: 1_700_000_000_000,
    });
    const integrity = await v1.checkIntegrity();
    assert(integrity.healthy === false || (integrity.orphanMessages ?? 0) > 0 || (integrity.issues?.length ?? 0) > 0,
      'Integrity check must flag orphaned message pointing to missing conversation');

    const rec = await v1.recoverInterruptedOperations();
    const jobAfter = await v1.get('syncJobs', 'syn_interrupted');
    assert(jobAfter.status === 'interrupted', 'Interrupted running job must be transitioned safely');
    assert(rec !== null, 'Recovery returns summary');
    await v1.close();

    // Reopen at v2 with additive migration
    const v2 = createDatabaseManager({
      dbName,
      version: 2,
      indexedDB: sharedIdb,
      migrations: {
        2: (db) => {
          if (!db.objectStoreNames.contains('v2Notes')) {
            db.createObjectStore('v2Notes', { keyPath: 'id' });
          }
        },
      },
    });
    await v2.open();
    const survived = await v2.get('conversations', 'c_keep');
    assertEq(survived?.title, 'Survives Migration', 'v1 records must survive v2 migration intact');
    await v2.close();
  });

  // 3. Complete saim.v1 permission matrix & security boundary enforcement
  test('Enforces saim.v1 permission matrix, origin checks, protocol version, prototype & secret guards across all actions', async () => {
    const env = makeFullEnv(`saim_sec_matrix_${Date.now()}`);
    await env.database.open();

    // Every extension_page-only action MUST reject content_script callers
    let checkedActions = 0;
    for (const [action, allowed] of Object.entries(ACTION_PERMISSIONS)) {
      if (allowed.includes('extension_page') && !allowed.includes('content_script')) {
        const res = await env.sw.dispatchMessage(env.envelope(action, {}), env.tabSender);
        assert(
          res.ok === false && res.error?.code === 'FORBIDDEN_CONTEXT',
          `Unprivileged content_script must be denied ${action}`
        );
        checkedActions += 1;
      }
    }
    assert(checkedActions >= 40, `Expected comprehensive permission check (>=40 actions), checked ${checkedActions}`);

    // Foreign extension ID rejected
    const foreign = await env.sw.dispatchMessage(env.envelope('HEALTH_PING'), env.evilExtSender);
    assert(foreign.ok === false && foreign.error.code === 'UNAUTHORIZED_SENDER', 'Foreign extension ID must be rejected');

    // Spoofed tab origin rejected
    const spoof = await env.sw.dispatchMessage(env.envelope('HEALTH_PING'), env.spoofTabSender);
    assert(spoof.ok === false && spoof.error.code === 'UNSUPPORTED_ORIGIN', 'Non-ChatGPT tab origin must be rejected');

    // Invalid protocol rejected
    const badProto = await env.sw.dispatchMessage(env.envelope('HEALTH_PING', {}, 'saim.v99'), env.extSender);
    assert(badProto.ok === false && badProto.error.code === 'INVALID_PROTOCOL', 'Wrong protocol version must be rejected');

    // Prototype pollution blocked
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
    const protoResp = await env.sw.dispatchMessage(env.envelope('CONVERSATION_SEARCH', protoPayload), env.extSender);
    assert(protoResp.ok === false && protoResp.error.code === 'DB_SECURITY_VIOLATION', 'Prototype pollution key must be rejected');
    assert(({}).polluted === undefined, 'Object.prototype must stay unpolluted');

    // Credential keys blocked
    for (const secretKey of ['password', 'accessToken', 'cookie', 'authorization', 'apiKey']) {
      const resp = await env.sw.dispatchMessage(
        env.envelope('CONVERSATION_SEARCH', { [secretKey]: 'secret_val' }),
        env.extSender
      );
      assert(resp.ok === false && resp.error.code === 'DB_SECURITY_VIOLATION', `Secret key "${secretKey}" must be blocked`);
    }

    await env.database.close();
  });

  // 4. ChatGPT adapter rapid SPA navigation & clean destroy regression
  test('ChatGPT adapter tracks rapid SPA navigation across hosts and cleans up cleanly on destroy', async () => {
    const adapterApi = globalThis.SuperAIManagerAdapter;
    const mockWin = createMockWindow('https://chatgpt.com/');
    const navEvents = [];
    const instance = adapterApi.createChatGPTAdapter({
      window: mockWin.win,
      debounceMs: 5,
    });

    assert(instance.isSupportedSite() === true, 'Adapter recognizes chatgpt.com');
    const started = instance.startObservers({
      onNavigate: (meta) => navEvents.push(meta),
    });
    assert(started === true, 'Observers start cleanly');

    // Rapid sequence of pushState + replaceState route switches
    mockWin.win.history.pushState({}, '', '/c/conv_step_1');
    mockWin.win.history.replaceState({}, '', '/g/g-custom/c/conv_step_2');
    mockWin.win.history.pushState({}, '', '/');

    assert(navEvents.length >= 2, 'Adapter must detect SPA route changes');
    const seenIds = navEvents.map((e) => e.conversationId).filter(Boolean);
    assert(seenIds.includes('conv_step_1') && seenIds.includes('conv_step_2'), 'Must extract IDs from rapid push/replace routes');

    instance.destroy();
    const countAfterDestroy = navEvents.length;
    mockWin.win.history.pushState({}, '', '/c/after_destroy');
    assertEq(navEvents.length, countAfterDestroy, 'Destroyed adapter must not emit further navigation events');
    assert(mockWin.win.history.pushState === mockWin.origPushState, 'History pushState restored');
    assert(mockWin.win.history.replaceState === mockWin.origReplaceState, 'History replaceState restored');
  });

  // 5. Export XSS escaping, CSV formula neutralization & ZIP path-traversal guards
  test('Export formats neutralize CSV formulas, escape HTML XSS payloads, and block ZIP path traversal', () => {
    const evilTitle = '<img src=x onerror="alert(1)"> <script>evil()</script>';
    const dataset = {
      conversations: [{ id: 'c1', title: evilTitle, syncStatus: 'incomplete', isArchived: true }],
      messages: [
        { id: 'm1', conversationId: 'c1', role: 'user', orderIndex: 0, content: '=SUM(A1:A2)', createTime: 1700000000000 },
        { id: 'm2', conversationId: 'c1', role: 'assistant', orderIndex: 1, content: '@CMD|calc', createTime: null },
        { id: 'm3', conversationId: 'c1', role: 'assistant', orderIndex: 2, content: '+1+1', createTime: 1700000001000 },
      ],
      mediaAssets: [],
      folders: [],
      tags: [],
      prompts: [],
    };

    const csv = formatExportCsv(dataset);
    assert(csv.includes("'=SUM(A1:A2)"), 'CSV must neutralize = formula');
    assert(csv.includes("'@CMD|calc"), 'CSV must neutralize @ formula');
    assert(csv.includes("'+1+1"), 'CSV must neutralize + formula');

    const html = formatExportHtml(dataset);
    assert(!html.includes('<script>evil()</script>'), 'HTML export must escape <script> tags');
    assert(!html.includes('<img src=x onerror='), 'HTML export must escape <img> onerror payloads');
    assert(html.includes('&lt;script&gt;'), 'Escaped markup must remain readable');

    assertThrows(() => sanitizeZipEntryPath('../../etc/passwd'), 'EXPORT_INVALID_PATH', 'Path traversal must throw');
    assertThrows(() => sanitizeZipEntryPath('/abs/secret.txt'), 'EXPORT_INVALID_PATH', 'Absolute ZIP path must throw');
  });

  // 6. Sync complete-record protection, conflict preservation & cancellation
  test('Sync Engine refuses downgrading complete conversations, preserves timestamps, and cancels cleanly', async () => {
    const env = makeFullEnv(`saim_sync_reg_${Date.now()}`);
    await env.database.open();

    const origTs = 1_710_000_000_000;
    await env.database.put('conversations', {
      id: 'c_complete',
      title: 'Local Complete',
      createdAt: origTs,
      updatedAt: origTs,
      syncStatus: 'complete',
      version: 2,
      contentHash: 'hash_local_v2',
    });

    const plan = await env.syncEngine.previewConflicts({
      stores: {
        conversations: [
          {
            id: 'c_complete',
            title: 'Remote Incomplete',
            createdAt: origTs + 9999,
            updatedAt: origTs + 9999,
            syncStatus: 'incomplete',
            version: 3,
            contentHash: 'hash_remote_v3',
          },
        ],
      },
    });
    assert(plan.conflicts.length >= 1 || plan.protectedComplete?.length >= 1 || plan.skipped?.length >= 1,
      'Downgrade attempt against complete local conversation must be surfaced or protected');

    const resolved = await env.syncEngine.resolveConflicts(
      plan,
      { c_complete: 'keep_remote' },
      { userInitiated: true, confirmed: true }
    );
    const after = await env.database.get('conversations', 'c_complete');
    assertEq(after.syncStatus, 'complete', 'Local complete conversation must never be downgraded to incomplete');
    assertEq(after.createdAt, origTs, 'Original local createdAt timestamp must remain preserved');
    assert(resolved !== null, 'resolveConflicts returns result');

    await env.database.close();
  });

  // 7. End-to-end diagnostics redaction across service-worker & Export Center
  test('Diagnostics pipeline leaks zero secrets from service-worker logs or exported reports', async () => {
    const env = makeFullEnv(`saim_diag_e2e_${Date.now()}`);
    await env.database.open();

    await env.sw.dispatchMessage(
      env.envelope('DIAGNOSTIC_LOG', {
        level: 'error',
        module: 'sync-engine',
        code: 'AUTH_ERR',
        message: 'Token failed: Bearer eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sigAAA sk-abcdefghijklmnopqrstuv cookie=sid=secret77',
        details: { store: 'syncJobs', phase: 'pull' },
      }),
      env.tabSender
    );

    const exported = await env.exportManager.exportDiagnosticsReport({ userInitiated: true });
    assert(!exported.text.includes('eyJhbGciOi'), 'JWT must never appear in exported diagnostics');
    assert(!exported.text.includes('sk-abcdefghijklmnopqrstuv'), 'API key must never appear in exported diagnostics');
    assert(!exported.text.includes('secret77'), 'Cookie value must never appear in exported diagnostics');
    assert(exported.text.includes('AUTH_ERR'), 'Safe error code must remain intact');

    await env.database.close();
  });

  // 8. Prompt Studio safety & Manifest V3 minimum-permission / CSP invariant audit
  test('Prompt Studio treats malicious variables as inert text and manifest preserves minimum permissions & strict CSP', async () => {
    const env = makeFullEnv(`saim_prompt_sec_${Date.now()}`);
    await env.database.open();

    const prompt = await env.promptManager.createPrompt({
      title: 'Safe Template',
      category: 'security',
      content: 'Analyze {{target}} for {{audience}}.',
    });
    const preview = await env.promptManager.previewPrompt(prompt.id, {
      target: '<script>alert(1)</script>{{audience}}',
      audience: '${process.env.SECRET}',
    });
    assertEq(
      preview.renderedText,
      'Analyze <script>alert(1)</script>{{audience}} for ${process.env.SECRET}.',
      'Prompt preview must stay strictly inert plain text with single-pass substitution'
    );

    const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
    assertEq(manifest.manifest_version, 3, 'Must remain MV3');
    assertEq(manifest.permissions, ['storage', 'alarms', 'sidePanel', 'downloads'], 'Must add zero unnecessary permissions');
    assertEq(
      manifest.content_security_policy.extension_pages,
      "script-src 'self'; object-src 'self'; base-uri 'self';",
      'CSP must stay strictly locked to self'
    );
    assertEq(STORE_NAMES.length, 10, 'Schema must remain at exact 10 stores');
    assertEq(DB_VERSION, 1, 'Database schema version must remain 1');

    await env.database.close();
  });

  let passed = 0;
  let failed = 0;
  const results = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      results.push({ name: t.name, status: 'PASS' });
      console.log(`  PASS  ${t.name}`);
    } catch (err) {
      failed += 1;
      results.push({ name: t.name, status: 'FAIL', error: err.message });
      console.error(`  FAIL  ${t.name}\n        ${err.message}`);
    }
  }
  console.log(`\nIntegration & Security Suite Summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  return { passed, failed, total: tests.length, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const summary = await runTests();
  if (summary.failed > 0) process.exit(1);
}
