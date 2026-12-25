/**
 * Step 8 Unit & Integration Test Suite — lib/prompt-manager.js
 * Covers CRUD, duplicate guards, optimistic locking, search/filter/sort/pagination,
 * categories/tags/favorites/pinning, safe {{variable}} extraction & rendering,
 * malicious-input literal handling, bounded promptHistory & reversible restore,
 * secret rejection, explicit no-auto-send composer insert, transaction rollback,
 * and service worker saim.v1 routing/privileges.
 */
import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import {
  createPromptManager,
  validateVariableName,
  extractVariables,
  renderPromptContent,
} from '../lib/prompt-manager.js';
import { createServiceWorkerController, PROTOCOL_VERSION } from '../background/service-worker.js';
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
async function assertRejects(fn, expectedCode, msg) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${msg} (expected rejection with ${expectedCode}, but resolved)`);
  if (expectedCode) {
    assertEq(caught.code, expectedCode, `${msg} (wrong error code)`);
  }
  return caught;
}

function makeEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const promptManager = createPromptManager(database, settings);
  const forwarded = [];
  const tabs = {
    sendMessage(tabId, msg) {
      forwarded.push({ tabId, msg });
      return Promise.resolve({ ok: true, inserted: true, autoSent: false });
    },
  };
  const rt = createMockRuntime('saim_ext_prm');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    promptManager,
    runtime: rt.runtime,
    tabs,
    alarms,
  });
  const extSender = { id: 'saim_ext_prm', url: 'chrome-extension://saim_ext_prm/sidepanel/sidepanel.html' };
  const tabSender = {
    id: 'saim_ext_prm',
    tab: { id: 9, url: 'https://chatgpt.com/c/conv_9' },
    url: 'https://chatgpt.com/c/conv_9',
  };
  return { database, settings, promptManager, sw, forwarded, extSender, tabSender };
}

function envelope(type, payload = {}) {
  return {
    protocol: PROTOCOL_VERSION,
    requestId: `req_${Math.random().toString(36).slice(2, 9)}`,
    type,
    payload,
    timestamp: Date.now(),
  };
}

export async function runPromptManagerTests() {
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

  await test('CRUD operations enforce timestamps, duplicate ID protection, optimistic locking, and confirmed delete', async () => {
    const { database, promptManager } = makeEnv(`PM_CRUD_${++seq}`);

    const created = await promptManager.createPrompt({
      id: 'prm_summary',
      title: 'Executive Summary',
      description: 'Concise leadership brief',
      content: 'Summarize {{topic}} for {{audience}} in a {{tone}} tone.',
      category: 'Writing',
      tags: ['Summary', 'summary', 'Executive Brief'],
      isFavorite: true,
    });
    assertEq(created.id, 'prm_summary', 'Uses supplied ID');
    assertEq(created.tags, ['Summary', 'Executive Brief'], 'Tags deduplicated by slug');
    assertEq(created.variables, ['topic', 'audience', 'tone'], 'Variables auto-extracted on create');
    assertEq(created.version, 1, 'Initial version is 1');
    assert(created.createdAt > 0 && created.updatedAt === created.createdAt, 'Timestamps initialized');

    // Duplicate ID must never silently overwrite existing prompt
    await assertRejects(
      () => promptManager.createPrompt({ id: 'prm_summary', title: 'Overwrite Attempt', content: 'Bad' }),
      'DB_DUPLICATE_KEY',
      'Duplicate prompt ID rejected'
    );
    const reloaded = await promptManager.getPrompt('prm_summary');
    assertEq(reloaded.title, 'Executive Summary', 'Original prompt preserved after duplicate rejection');

    // Update increments version, preserves createdAt, advances updatedAt
    const updated = await promptManager.updatePrompt(
      'prm_summary',
      { content: 'Summarize {{topic}} for {{audience}} in 3 bullets.' },
      { expectedUpdatedAt: created.updatedAt }
    );
    assertEq(updated.version, 2, 'Version incremented to 2');
    assertEq(updated.createdAt, created.createdAt, 'createdAt immutable');
    assert(updated.updatedAt > created.updatedAt, 'updatedAt advanced');
    assertEq(updated.variables, ['topic', 'audience'], 'Variables re-extracted after edit');

    // Stale expectedUpdatedAt prevents accidental overwrite
    await assertRejects(
      () => promptManager.updatePrompt('prm_summary', { title: 'Stale Write' }, { expectedUpdatedAt: created.updatedAt }),
      'PROMPT_VERSION_CONFLICT',
      'Stale update blocked by optimistic concurrency guard'
    );
    assertEq((await promptManager.getPrompt('prm_summary')).title, 'Executive Summary', 'Stale write did not mutate title');

    // Duplicate creates a clean copy with new ID and resets favorite/pin
    const copy = await promptManager.duplicatePrompt('prm_summary');
    assert(copy.id !== 'prm_summary', 'Duplicate has fresh ID');
    assertEq(copy.title, 'Copy of Executive Summary', 'Duplicate prefixed title');
    assertEq(copy.isFavorite, false, 'Duplicate resets favorite');
    assertEq(copy.version, 1, 'Duplicate starts at version 1');

    // Delete requires confirmed: true and cleans up its own history only
    await assertRejects(() => promptManager.deletePrompt('prm_summary'), 'CONFIRMATION_REQUIRED', 'Unconfirmed delete blocked');
    const del = await promptManager.deletePrompt('prm_summary', { confirmed: true });
    assert(del.deleted === true && del.historyRemoved === 2, 'Confirmed delete removed prompt and its 2 history entries');
    assertEq(await promptManager.getPrompt('prm_summary'), null, 'Deleted prompt gone');
    assert((await promptManager.getPrompt(copy.id)) !== null, 'Duplicate prompt unaffected');
    assertEq((await promptManager.getPromptHistory(copy.id)).length, 1, 'Duplicate history untouched');

    await database.close();
  });

  await test('Organizes prompts with categories, tags, favorites, pinning, search, sort, and pagination', async () => {
    const { database, promptManager } = makeEnv(`PM_Org_${++seq}`);

    const p1 = await promptManager.createPrompt({
      title: 'Beta SQL Audit',
      content: 'Audit indexes for {{table}}',
      category: 'Engineering',
      tags: ['sql', 'database'],
      isFavorite: true,
      isPinned: false,
    });
    const p2 = await promptManager.createPrompt({
      title: 'Alpha Code Review',
      content: 'Review diff for {{module}}',
      category: 'Engineering',
      tags: ['review', 'git'],
      isFavorite: false,
      isPinned: true,
    });
    const p3 = await promptManager.createPrompt({
      title: 'Gamma Blog Outline',
      content: 'Draft outline for {{topic}}',
      category: 'Writing',
      tags: ['blog', 'sql'],
      isFavorite: true,
      isChain: true,
      steps: [
        { title: 'Outline', content: 'Create outline for {{topic}}' },
        { title: 'Expand', content: 'Write draft for {{audience}}' },
      ],
    });

    // Pin first default
    const def = await promptManager.listPrompts();
    assertEq(def.items[0].id, p2.id, 'Pinned prompt stays first');
    assertEq(def.pagination.totalItems, 3, 'Total count is 3');

    // Sort title asc without pinFirst
    const byTitle = await promptManager.listPrompts({ sortBy: 'title', sortDir: 'asc', pinFirst: false });
    assertEq(byTitle.items.map((p) => p.id), [p2.id, p1.id, p3.id], 'Sorted alphabetically');

    // Search by content, category, tag, and chain step
    assertEq((await promptManager.listPrompts({ query: 'INDEXES' })).items.map((p) => p.id), [p1.id], 'Content search');
    assertEq((await promptManager.listPrompts({ query: 'writing' })).items.map((p) => p.id), [p3.id], 'Category search');
    assertEq((await promptManager.listPrompts({ query: 'expand' })).items.map((p) => p.id), [p3.id], 'Chain step search');

    // Combined filters
    const engFav = await promptManager.listPrompts({ category: 'Engineering', isFavorite: true });
    assertEq(engFav.items.map((p) => p.id), [p1.id], 'Category + favorite filter');
    const sqlTag = await promptManager.listPrompts({ tag: 'SQL', pinFirst: false, sortBy: 'title', sortDir: 'asc' });
    assertEq(sqlTag.items.map((p) => p.id), [p1.id, p3.id], 'Tag slug filter');
    const chainsOnly = await promptManager.listPrompts({ isChain: true });
    assertEq(chainsOnly.items.map((p) => p.id), [p3.id], 'Chain filter');

    // Pagination + clamping
    const page2 = await promptManager.listPrompts({ page: 2, pageSize: 2, pinFirst: false, sortBy: 'title', sortDir: 'asc' });
    assertEq(page2.items.map((p) => p.id), [p3.id], 'Page 2 returns 3rd item');
    assertEq(page2.pagination, { page: 2, pageSize: 2, totalItems: 3, totalPages: 2, hasNextPage: false, hasPrevPage: true }, 'Pagination metadata');
    assertEq((await promptManager.listPrompts({ page: 99, pageSize: 2 })).pagination.page, 2, 'Clamps out-of-range page');

    // Categories & tags aggregates
    assertEq(await promptManager.listCategories(), [{ name: 'Engineering', count: 2 }, { name: 'Writing', count: 1 }], 'Category counts');
    assertEq((await promptManager.listTags()).find((t) => t.slug === 'sql').count, 2, 'Tag counts');

    // Favorite / pin toggles
    const favOff = await promptManager.setFavorite(p1.id, false);
    assertEq(favOff.isFavorite, false, 'Unfavorited');
    const pinOn = await promptManager.setPinned(p1.id, true);
    assertEq(pinOn.isPinned, true, 'Pinned');

    await database.close();
  });

  await test('Extracts valid unique variables and flags invalid or forbidden variable names', async () => {
    const check = extractVariables('Hello {{topic}}, {{audience}}, {{topic}}! Bad: {{1+1}}, {{alert(1)}}, {{foo bar}}, {{}}, {{__proto__}}, {{accessToken}}');
    assertEq(check.variables, ['topic', 'audience'], 'Only valid unique variable names extracted');
    assert(check.invalidVariables.length === 6, 'All 6 invalid/forbidden tokens flagged');

    assert(validateVariableName('user_goal.v2').valid === true, 'Valid name accepted');
    assert(validateVariableName('1invalid').valid === false, 'Leading digit rejected');
    assert(validateVariableName('constructor').valid === false, 'constructor rejected');
    assert(validateVariableName('apiKey').valid === false, 'apiKey rejected');

    const { database, promptManager } = makeEnv(`PM_Var_${++seq}`);
    await assertRejects(
      () => promptManager.createPrompt({ title: 'Bad Var', content: 'Run {{alert(1)}}' }, { strictVariables: true }),
      'PROMPT_INVALID_VARIABLE',
      'Strict mode rejects invalid placeholder on create'
    );
    await database.close();
  });

  await test('Treats malicious-looking variable values strictly as inert plain text (no eval, HTML, shell, or recursive interpolation)', async () => {
    const rendered = renderPromptContent(
      'Explain {{topic}} for {{audience}}. Leave {{other}} alone.',
      {
        topic: '<script>alert(1)</script> & $(rm -rf /) $$ $& {{audience}}',
        audience: 'javascript:alert(2) `whoami`',
      }
    );

    assertEq(
      rendered.renderedText,
      'Explain <script>alert(1)</script> & $(rm -rf /) $$ $& {{audience}} for javascript:alert(2) `whoami`. Leave {{other}} alone.',
      'Values inserted literally without recursive interpolation or $-sequence expansion'
    );
    assert(rendered.previewHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'previewHtml escapes script tags');
    assert(!rendered.previewHtml.includes('<script>'), 'No unescaped script tag in previewHtml');
    assertEq(rendered.missingVariables, ['other'], 'Missing variable tracked');
    assertEq(rendered.hasUnsafeInputPattern, true, 'Unsafe pattern reported honestly');

    await assertRejects(
      () =>
        renderPromptContent('Hi {{topic}}', {}, { requireAllVariables: true }),
      'PROMPT_MISSING_VARIABLES',
      'requireAllVariables throws when missing'
    );
  });

  await test('Records prompt history, restores prior version safely and reversibly, and enforces history cap from settings', async () => {
    const { database, settings, promptManager } = makeEnv(`PM_Hist_${++seq}`);
    await settings.updateSettings({ privacy: { maxPromptHistory: 10 } });

    const p = await promptManager.createPrompt({
      title: 'Draft Prompt',
      content: 'Version one with {{topic}}',
      category: 'Docs',
    });
    const histAfterCreate = await promptManager.getPromptHistory(p.id);
    assertEq(histAfterCreate.length, 1, 'Create recorded in history');
    assertEq(histAfterCreate[0].action, 'created', 'Action is created');
    const v1HistId = histAfterCreate[0].id;

    await promptManager.updatePrompt(p.id, { content: 'Version two with {{topic}} and {{tone}}' });
    await promptManager.recordPromptUsage(p.id, { variableValues: { topic: 'IndexedDB', tone: 'clear' }, targetConversationId: 'conv_42' });

    const histBeforeRestore = await promptManager.getPromptHistory(p.id);
    assertEq(histBeforeRestore.map((h) => h.action), ['used', 'edited', 'created'], 'Newest-first history actions');
    assertEq(histBeforeRestore[0].targetConversationId, 'conv_42', 'Usage targetConversationId saved');

    // Restore v1 safely — v2 stays in history, new 'restored' entry recorded
    const restored = await promptManager.restorePromptVersion(p.id, v1HistId);
    assertEq(restored.prompt.content, 'Version one with {{topic}}', 'Prompt content restored to v1');
    assertEq(restored.prompt.variables, ['topic'], 'Variables recomputed on restore');
    assertEq(restored.prompt.version, 3, 'Restore increments version');
    assertEq(restored.historyEntry.action, 'restored', 'Restored action recorded');
    assertEq(restored.historyEntry.restoredFromHistoryId, v1HistId, 'Tracks restoredFromHistoryId');

    // Enforce settings maxPromptHistory (10)
    for (let i = 0; i < 12; i++) {
      await promptManager.recordPromptUsage(p.id, { variableValues: { topic: `Run ${i}` } });
    }
    const allHist = await database.getAll('promptHistory');
    assertEq(allHist.length, 10, 'promptHistory strictly bounded to settings.privacy.maxPromptHistory (10)');

    await database.close();
  });

  await test('Rejects secret tokens, prototype keys, invalid inputs, and rolls back failed transactions atomically', async () => {
    const { database, promptManager } = makeEnv(`PM_Sec_${++seq}`);

    await assertRejects(() => promptManager.createPrompt({ title: 'S', content: 'C', accessToken: 'tok_123' }), 'DB_SECURITY_VIOLATION', 'Secret key rejected in createPrompt');
    await assertRejects(() => promptManager.createPrompt({ title: '   ', content: 'C' }), 'PROMPT_INVALID_INPUT', 'Blank title rejected');
    await assertRejects(() => promptManager.createPrompt({ title: 'T', content: '' }), 'PROMPT_INVALID_INPUT', 'Blank content rejected for non-chain');
    await assertRejects(() => promptManager.createPrompt({ title: 'Chain', isChain: true, steps: [] }), 'PROMPT_INVALID_INPUT', 'Empty chain steps rejected');
    await assertRejects(() => promptManager.listPrompts({ sortBy: 'bogus' }), 'PROMPT_INVALID_FILTER', 'Invalid sortBy rejected');

    const p = await promptManager.createPrompt({ title: 'Safe Prompt', content: 'Hello {{name}}' });

    await assertRejects(
      () => promptManager.recordPromptUsage(p.id, { variableValues: { password: 'secret' } }),
      'DB_SECURITY_VIOLATION',
      'Secret key rejected in variableValues'
    );
    await assertRejects(
      () => promptManager.previewPrompt(p.id, { apiKey: 'sk-123' }),
      'DB_SECURITY_VIOLATION',
      'Secret key rejected in preview variableValues'
    );

    // Transaction rollback: restore missing history ID leaves prompt unchanged
    await assertRejects(
      () => promptManager.restorePromptVersion(p.id, 'missing_hist_id'),
      'DB_NOT_FOUND',
      'Restore rejects unknown historyId'
    );
    assertEq((await promptManager.getPrompt(p.id)).version, 1, 'Failed restore left prompt version unchanged');
    assertEq((await promptManager.getPromptHistory(p.id)).length, 1, 'Failed restore wrote no stray history entry');

    // Transaction rollback: strict invalid variable during update leaves original intact
    await assertRejects(
      () => promptManager.updatePrompt(p.id, { content: 'Bad {{1+2}}' }, { strictVariables: true }),
      'PROMPT_INVALID_VARIABLE',
      'Strict invalid variable rejected on update'
    );
    assertEq((await promptManager.getPrompt(p.id)).content, 'Hello {{name}}', 'Failed update rolled back cleanly');

    await database.close();
  });

  await test('Prepares and forwards explicit ChatGPT composer insert without auto-send', async () => {
    const { database, promptManager, sw, forwarded, extSender, tabSender } = makeEnv(`PM_Ins_${++seq}`);
    const p = await promptManager.createPrompt({
      title: 'PR Review',
      content: 'Review {{file}} for {{focus}}.',
      category: 'Engineering',
    });

    // Denied without explicit userInitiated
    await assertRejects(
      () => promptManager.prepareComposerInsert(p.id, { tabId: 9, variableValues: { file: 'db.js', focus: 'tx' }, userInitiated: false }),
      'EXPLICIT_ACTION_REQUIRED',
      'Blocked without userInitiated: true'
    );
    await assertRejects(
      () => promptManager.prepareComposerInsert(p.id, { tabId: '9', userInitiated: true }),
      'INVALID_TAB_ID',
      'Invalid tabId rejected'
    );

    // Content script cannot invoke any Prompt Studio action
    const blockedActions = [
      ['PROMPT_LIST', {}],
      ['PROMPT_CREATE', { title: 'Injected', content: 'No' }],
      ['PROMPT_DELETE', { id: p.id, confirmed: true }],
      ['PROMPT_INSERT_TO_COMPOSER', { promptId: p.id, tabId: 9, userInitiated: true }],
    ];
    for (const [type, payload] of blockedActions) {
      const resp = await sw.dispatchMessage(envelope(type, payload), tabSender);
      assert(!resp.ok && resp.error.code === 'FORBIDDEN_CONTEXT', `Content script blocked from ${type}`);
    }

    // Extension page executes explicit insert — NO autoSend!
    const deniedSw = await sw.dispatchMessage(
      envelope('PROMPT_INSERT_TO_COMPOSER', { promptId: p.id, tabId: 9, variableValues: { file: 'db.js', focus: 'safety' }, userInitiated: false }),
      extSender
    );
    assert(!deniedSw.ok && deniedSw.error.code === 'EXPLICIT_ACTION_REQUIRED', 'SW blocks implicit prompt insert');
    assertEq(forwarded.length, 0, 'Nothing forwarded when denied');

    const okSw = await sw.dispatchMessage(
      envelope('PROMPT_INSERT_TO_COMPOSER', {
        promptId: p.id,
        tabId: 9,
        variableValues: { file: 'db.js', focus: 'safety' },
        userInitiated: true,
        targetConversationId: 'conv_9',
      }),
      extSender
    );
    assert(okSw.ok && okSw.data.forwarded === true && okSw.data.autoSend === false, 'Explicit insert forwarded with autoSend: false');
    assertEq(okSw.data.renderedText, 'Review db.js for safety.', 'Rendered plain text forwarded');
    assertEq(forwarded.length, 1, 'Forwarded exactly once');
    assertEq(forwarded[0].msg.type, 'COMPOSER_INSERT_PROMPT', 'Uses existing validated composer contract');
    assertEq(forwarded[0].msg.payload.userInitiated, true, 'Forwarded userInitiated flag');
    assert(!('autoSend' in forwarded[0].msg.payload), 'No autoSend trigger sent to content script');

    const hist = await sw.dispatchMessage(envelope('PROMPT_HISTORY_LIST', { promptId: p.id }), extSender);
    assert(hist.ok && hist.data.history[0].action === 'used', 'Usage logged in promptHistory after explicit insert');

    await database.close();
  });

  await test('Service worker routes full Prompt Studio workflow over saim.v1', async () => {
    const { database, sw, extSender } = makeEnv(`PM_SW_${++seq}`);

    const cr = await sw.dispatchMessage(
      envelope('PROMPT_CREATE', { title: 'Bug Triage', content: 'Triage {{issue}} severity {{sev}}', category: 'Support' }),
      extSender
    );
    assert(cr.ok && cr.data.prompt.variables.length === 2, 'PROMPT_CREATE ok');
    const id = cr.data.prompt.id;

    const pv = await sw.dispatchMessage(
      envelope('PROMPT_PREVIEW', { id, variableValues: { issue: 'Crash on load', sev: 'high' } }),
      extSender
    );
    assert(pv.ok && pv.data.renderedText === 'Triage Crash on load severity high', 'PROMPT_PREVIEW ok');

    const upd = await sw.dispatchMessage(
      envelope('PROMPT_UPDATE', { id, patch: { title: 'Bug Triage v2' } }),
      extSender
    );
    assert(upd.ok && upd.data.prompt.title === 'Bug Triage v2', 'PROMPT_UPDATE ok');

    const dup = await sw.dispatchMessage(envelope('PROMPT_DUPLICATE', { id }), extSender);
    assert(dup.ok && dup.data.prompt.title === 'Copy of Bug Triage v2', 'PROMPT_DUPLICATE ok');

    const list = await sw.dispatchMessage(envelope('PROMPT_LIST', { category: 'Support' }), extSender);
    assert(list.ok && list.data.pagination.totalItems === 2, 'PROMPT_LIST ok');

    const hist = await sw.dispatchMessage(envelope('PROMPT_HISTORY_LIST', { promptId: id }), extSender);
    const firstHistId = hist.data.history[hist.data.history.length - 1].id;
    const rest = await sw.dispatchMessage(envelope('PROMPT_HISTORY_RESTORE', { promptId: id, historyId: firstHistId }), extSender);
    assert(rest.ok && rest.data.prompt.title === 'Bug Triage', 'PROMPT_HISTORY_RESTORE ok');

    const delDenied = await sw.dispatchMessage(envelope('PROMPT_DELETE', { id, confirmed: false }), extSender);
    assert(!delDenied.ok && delDenied.error.code === 'CONFIRMATION_REQUIRED', 'Unconfirmed PROMPT_DELETE denied');

    const delOk = await sw.dispatchMessage(envelope('PROMPT_DELETE', { id, confirmed: true }), extSender);
    assert(delOk.ok && delOk.data.deleted === true, 'Confirmed PROMPT_DELETE ok');

    await database.close();
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('prompt-manager.test.js');

if (isCli) {
  const summary = await runPromptManagerTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
