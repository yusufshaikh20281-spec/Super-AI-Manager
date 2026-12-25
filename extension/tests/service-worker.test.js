/**
 * Step 4 Unit Test Suite — background/service-worker.js
 */
import { createServiceWorkerController, PROTOCOL_VERSION } from '../background/service-worker.js';
import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';
import { createMockRuntime, createMockEventEmitter } from './helpers/mock-dom-chrome.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

function makeEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const rt = createMockRuntime('saim_ext_001');
  const forwarded = [];
  const tabs = {
    sendMessage(tabId, msg) {
      forwarded.push({ tabId, msg });
      return Promise.resolve({ ok: true, forwarded: true });
    },
  };
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({ database, settings, runtime: rt.runtime, tabs, alarms });
  const extSender = { id: 'saim_ext_001', url: 'chrome-extension://saim_ext_001/dashboard/dashboard.html' };
  const tabSender = { id: 'saim_ext_001', tab: { id: 7, url: 'https://chatgpt.com/c/conv_tab_7' }, url: 'https://chatgpt.com/c/conv_tab_7' };
  return { sw, database, settings, rt, forwarded, alarms, extSender, tabSender };
}

function envelope(type, payload = {}, overrides = {}) {
  return {
    protocol: PROTOCOL_VERSION,
    requestId: `req_${Math.random().toString(36).slice(2, 8)}`,
    type,
    payload,
    timestamp: Date.now(),
    ...overrides,
  };
}

export async function runServiceWorkerTests() {
  const results = [];
  let seq = 0;

  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
    }
  }

  await test('Rejects unauthorized extension IDs, spoofed origins, bad protocols, and credential payloads', async () => {
    const { sw, database, extSender } = makeEnv(`SW_Sec_${++seq}`);

    const badExt = await sw.dispatchMessage(envelope('HEALTH_PING'), { id: 'other_ext' });
    assert(!badExt.ok && badExt.error.code === 'UNAUTHORIZED_SENDER', 'Wrong extension ID rejected');

    const badOrigin = await sw.dispatchMessage(envelope('PAGE_NAVIGATED', { metadata: {} }), {
      id: 'saim_ext_001',
      tab: { id: 2, url: 'https://evil.example/c/1234' },
      url: 'https://evil.example/c/1234',
    });
    assert(!badOrigin.ok && badOrigin.error.code === 'UNSUPPORTED_ORIGIN', 'Spoofed tab origin rejected');

    const badProto = await sw.dispatchMessage(envelope('HEALTH_PING', {}, { protocol: 'v99' }), extSender);
    assert(!badProto.ok && badProto.error.code === 'INVALID_PROTOCOL', 'Invalid protocol rejected');

    const badAction = await sw.dispatchMessage(envelope('NON_EXISTENT_CMD'), extSender);
    assert(!badAction.ok && badAction.error.code === 'UNKNOWN_ACTION', 'Unknown action rejected');

    const secretPayload = await sw.dispatchMessage(
      envelope('DIAGNOSTIC_LOG', { module: 'ui', code: 'TEST', accessToken: 'tok_secret' }),
      extSender
    );
    assert(!secretPayload.ok && secretPayload.error.code === 'DB_SECURITY_VIOLATION', 'Secret key rejected in payload');

    await database.close();
  });

  await test('Enforces context privilege boundaries between content scripts and extension pages', async () => {
    const { sw, database, tabSender, extSender } = makeEnv(`SW_Auth_${++seq}`);

    const blockedExport = await sw.dispatchMessage(envelope('DB_BACKUP_EXPORT'), tabSender);
    assert(!blockedExport.ok && blockedExport.error.code === 'FORBIDDEN_CONTEXT', 'Content script cannot export DB backup');

    const blockedReset = await sw.dispatchMessage(envelope('SETTINGS_RESET'), tabSender);
    assert(!blockedReset.ok && blockedReset.error.code === 'FORBIDDEN_CONTEXT', 'Content script cannot reset settings');

    const blockedDelete = await sw.dispatchMessage(
      envelope('CONVERSATION_DELETE_CASCADE', { id: 'c1', confirmed: true }),
      tabSender
    );
    assert(!blockedDelete.ok && blockedDelete.error.code === 'FORBIDDEN_CONTEXT', 'Content script cannot delete chats');

    const allowedNav = await sw.dispatchMessage(
      envelope('PAGE_NAVIGATED', {
        metadata: { conversationId: 'conv_tab_7', title: 'Live Chat', isSupported: true, messageCount: 3 },
      }),
      tabSender
    );
    assert(allowedNav.ok && allowedNav.data.conversationId === 'conv_tab_7', 'Content script can report navigation');
    assertEq(sw.getLatestTabContext(7).title, 'Live Chat', 'Tab context cached');

    const allowedPing = await sw.dispatchMessage(envelope('HEALTH_PING'), extSender);
    assert(allowedPing.ok && allowedPing.data.version === '1.0.0', 'Extension page health ping ok');

    await database.close();
  });

  await test('Integrates with IndexedDB and Settings while protecting complete conversations', async () => {
    const { sw, database, tabSender, extSender } = makeEnv(`SW_DB_${++seq}`);

    // Seed a complete conversation directly
    await database.put('conversations', { id: 'conv_done', title: 'Complete Title', syncStatus: 'complete' });

    // Content script metadata upsert must NOT downgrade syncStatus from complete
    const metaUpsert = await sw.dispatchMessage(
      envelope('CONVERSATION_UPSERT_METADATA', { id: 'conv_done', title: 'Updated Live Title', messageCount: 12 }),
      tabSender
    );
    assert(metaUpsert.ok, 'Metadata upsert succeeded');
    assertEq(metaUpsert.data.conversation.syncStatus, 'complete', 'syncStatus preserved as complete');
    assertEq(metaUpsert.data.conversation.messageCount, 12, 'Message count updated');

    // Settings update & fetch
    const upd = await sw.dispatchMessage(
      envelope('SETTINGS_UPDATE', { patch: { theme: { mode: 'dark' } } }),
      extSender
    );
    assert(upd.ok && upd.data.settings.theme.mode === 'dark', 'Settings updated via worker');

    const getCounts = await sw.dispatchMessage(envelope('DB_GET_COUNTS'), extSender);
    assert(getCounts.ok && getCounts.data.counts.conversations === 1, 'DB counts returned');

    // Delete requires explicit confirmation
    const unconfirmedDel = await sw.dispatchMessage(
      envelope('CONVERSATION_DELETE_CASCADE', { id: 'conv_done', confirmed: false }),
      extSender
    );
    assert(!unconfirmedDel.ok && unconfirmedDel.error.code === 'CONFIRMATION_REQUIRED', 'Unconfirmed delete blocked');

    const confirmedDel = await sw.dispatchMessage(
      envelope('CONVERSATION_DELETE_CASCADE', { id: 'conv_done', confirmed: true }),
      extSender
    );
    assert(confirmedDel.ok && confirmedDel.data.deleted === true, 'Confirmed delete succeeded');

    await database.close();
  });

  await test('Forwards COMPOSER_INSERT_PROMPT only on explicit user action from extension page', async () => {
    const { sw, database, forwarded, extSender } = makeEnv(`SW_Fwd_${++seq}`);

    const denied = await sw.dispatchMessage(
      envelope('COMPOSER_INSERT_PROMPT', { tabId: 7, renderedText: 'Hi', userInitiated: false }),
      extSender
    );
    assert(!denied.ok && denied.error.code === 'EXPLICIT_ACTION_REQUIRED', 'Denied without userInitiated');
    assertEq(forwarded.length, 0, 'Nothing forwarded to tab');

    const allowed = await sw.dispatchMessage(
      envelope('COMPOSER_INSERT_PROMPT', { tabId: 7, renderedText: 'Review this', userInitiated: true }),
      extSender
    );
    assert(allowed.ok, 'Explicit insert forwarded');
    assertEq(forwarded.length, 1, 'Forwarded once');
    assertEq(forwarded[0].tabId, 7, 'Target tabId matches');
    assertEq(forwarded[0].msg.payload.renderedText, 'Review this', 'Prompt payload forwarded');

    await database.close();
  });

  await test('Prevents duplicate listener registration and recovers interrupted jobs on startup/lifecycle', async () => {
    const { sw, database, rt, alarms } = makeEnv(`SW_Life_${++seq}`);

    assert(sw.registerListeners() === true, 'First listener registration succeeds');
    assert(sw.registerListeners() === false, 'Duplicate listener registration blocked');
    assertEq(rt.onMessage.count(), 1, 'One onMessage listener');
    assertEq(rt.onInstalled.count(), 1, 'One onInstalled listener');
    assertEq(rt.onStartup.count(), 1, 'One onStartup listener');
    assertEq(rt.onSuspend.count(), 1, 'One onSuspend listener');
    assertEq(alarms.onAlarm.count(), 1, 'One onAlarm listener');

    await database.add('syncJobs', { id: 'job_crash', status: 'running', mode: 'incremental', cursor: 'p2' });
    const recovery = await sw.handleStartup();
    assertEq(recovery.recoveredSyncJobCount, 1, 'Startup recovered running sync job');

    const recovered = await database.get('syncJobs', 'job_crash');
    assertEq(recovered.status, 'interrupted', 'Status moved safely to interrupted');
    assertEq(recovered.cursor, 'p2', 'Cursor preserved');

    await sw.handleSuspend();
    assert(!database.isOpen(), 'DB closed cleanly on suspend');
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('service-worker.test.js');

if (isCli) {
  const summary = await runServiceWorkerTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
