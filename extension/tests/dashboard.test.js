/**
 * Step 11 Unit & Integration Test Suite — dashboard/dashboard.{html,css,js}
 * Covers calendar month math, leap years, year wrapping, local timezone bucketing,
 * invalid timestamp handling, day bounds filtering, conversation reader ordering &
 * branch preservation, keyboard grid navigation, safe Prompt Studio variable preview,
 * saim.v1 service-worker integration (search, truncation notice, reader, empty &
 * incomplete states), and static HTML/CSS/CSP/accessibility checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  toLocalDateKey,
  parseLocalDateKey,
  getLocalDayBounds,
  shiftCalendarMonth,
  handleCalendarKeyNav,
  buildCalendarMonthModel,
  orderConversationMessages,
  extractTemplateVariables,
  renderTemplatePreview,
  createSaimEnvelope,
  sendSaimMessage,
  formatLocalDateTime,
  escapeText,
} from '../dashboard/dashboard.js';

import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createServiceWorkerController } from '../background/service-worker.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';
import { createMockRuntime, createMockEventEmitter } from './helpers/mock-dom-chrome.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DASHBOARD_DIR = path.resolve(__dirname, '../dashboard');

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

function makeSwEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const rt = createMockRuntime('saim_ext_dash');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    runtime: rt.runtime,
    alarms,
  });

  const extSender = { id: 'saim_ext_dash', url: 'chrome-extension://saim_ext_dash/dashboard/dashboard.html' };
  const fakeRuntime = {
    sendMessage: (msg) => sw.dispatchMessage(msg, extSender),
  };

  return { database, settings, sw, fakeRuntime };
}

export async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  // 1. Calendar month math, leap years, year wrapping
  test('Calendar month math handles exact 7-column weeks, leap years, and Dec<->Jan wrapping', () => {
    const prevDec = shiftCalendarMonth(2026, 0, -1);
    assertEq(prevDec, { year: 2025, monthIndex: 11 }, 'Jan 2026 - 1 month should be Dec 2025');

    const nextJan = shiftCalendarMonth(2025, 11, 1);
    assertEq(nextJan, { year: 2026, monthIndex: 0 }, 'Dec 2025 + 1 month should be Jan 2026');

    const multi = shiftCalendarMonth(2025, 10, 14);
    assertEq(multi, { year: 2027, monthIndex: 0 }, 'Nov 2025 + 14 months should be Jan 2027');

    const febLeap = buildCalendarMonthModel({ year: 2024, monthIndex: 1, conversations: [] });
    assert(febLeap.cells.length % 7 === 0, 'Leap Feb cell count must be multiple of 7');
    assertEq(febLeap.cells.filter((c) => c.isCurrentMonth).length, 29, 'Feb 2024 must have 29 days');

    const febCommon = buildCalendarMonthModel({ year: 2025, monthIndex: 1, conversations: [] });
    assert(febCommon.cells.length % 7 === 0, 'Common Feb cell count must be multiple of 7');
    assertEq(febCommon.cells.filter((c) => c.isCurrentMonth).length, 28, 'Feb 2025 must have 28 days');
  });

  // 2. Local timezone bucketing & invalid timestamp handling
  test('Buckets conversations in local timezone and safely isolates invalid timestamps', () => {
    const localMorning = new Date(2026, 4, 15, 0, 5, 0, 0).getTime();
    const localNight = new Date(2026, 4, 15, 23, 55, 0, 0).getTime();
    const nextDay = new Date(2026, 4, 16, 12, 0, 0, 0).getTime();

    assertEq(toLocalDateKey(localMorning), '2026-05-15', '00:05 local time must bucket on May 15');
    assertEq(toLocalDateKey(localNight), '2026-05-15', '23:55 local time must bucket on May 15');
    assertEq(toLocalDateKey(null), null, 'null timestamp must return null');
    assertEq(toLocalDateKey(NaN), null, 'NaN timestamp must return null');
    assertEq(toLocalDateKey(-1000), null, 'negative timestamp must return null');
    assertEq(toLocalDateKey('not-a-date'), null, 'invalid date string must return null');
    assertEq(formatLocalDateTime('invalid'), 'Unknown date', 'formatLocalDateTime must not throw');

    const convs = [
      { id: 'c1', title: 'Morning Chat', createdAt: localMorning, isArchived: true, syncStatus: 'complete' },
      { id: 'c2', title: 'Night Chat', createdAt: localNight, isArchived: false, syncStatus: 'incomplete' },
      { id: 'c3', title: 'Next Day Chat', updatedAt: nextDay, isArchived: true, syncStatus: 'complete' },
      { id: 'c_bad1', title: 'Missing TS', createdAt: null, updatedAt: null },
      { id: 'c_bad2', title: 'Corrupt TS', createdAt: 'not-a-valid-date' },
    ];

    const model = buildCalendarMonthModel({
      year: 2026,
      monthIndex: 4,
      conversations: convs,
      todayKey: '2026-05-15',
      selectedDateKey: '2026-05-15',
    });

    assertEq(model.countsByDate['2026-05-15'], 2, 'May 15 must have 2 conversations');
    assertEq(model.archivedCountsByDate['2026-05-15'], 1, 'May 15 must have 1 archived conversation');
    assertEq(model.incompleteCountsByDate['2026-05-15'], 1, 'May 15 must flag 1 incomplete conversation');
    assertEq(model.countsByDate['2026-05-16'], 1, 'May 16 must fall back to valid updatedAt');
    assertEq(model.totalInMonth, 3, 'Month total should count 3 valid May conversations');
    assertEq(model.archivedInMonth, 2, 'Month archived total should be 2');
    assertEq(model.invalidTimestamps.length, 2, '2 invalid-timestamp conversations must be isolated');

    const selectedCell = model.cells.find((c) => c.dateKey === '2026-05-15');
    assert(selectedCell?.isSelected && selectedCell?.isToday, 'Selected/today cell flags must be set');
    assertEq(model.conversationsByDate['2026-05-15'].map((c) => c.id), ['c2', 'c1'], 'Day list should sort newest first');

    const archivedOnly = buildCalendarMonthModel({
      year: 2026,
      monthIndex: 4,
      conversations: convs,
      archivedOnly: true,
    });
    assertEq(archivedOnly.totalInMonth, 2, 'archivedOnly filter must exclude active conversations');
    assertEq(archivedOnly.countsByDate['2026-05-15'], 1, 'archivedOnly May 15 count should be 1');
  });

  // 3. Date key parsing & local day bounds
  test('Validates date keys and computes inclusive local day boundaries', () => {
    assertEq(parseLocalDateKey('2026-02-31'), null, 'Must reject impossible date Feb 31');
    assertEq(parseLocalDateKey('bad'), null, 'Must reject malformed key');
    const bounds = getLocalDayBounds('2026-07-04');
    assert(bounds !== null, 'Valid date key must return bounds');
    assertEq(toLocalDateKey(bounds.startMs), '2026-07-04', 'startMs must lie on 2026-07-04');
    assertEq(toLocalDateKey(bounds.endMs), '2026-07-04', 'endMs must lie on 2026-07-04');
    assert(bounds.endMs > bounds.startMs, 'endMs must be after startMs');
  });

  // 4. Conversation Reader ordering, branches, regenerations, edits, tool messages
  test('Orders reader messages chronologically and preserves branches/regenerations/edits/tool metadata', () => {
    const raw = [
      { id: 'm3', role: 'assistant', orderIndex: 2, createTime: 3000, isActiveBranch: true, isRegenerated: true, content: 'Regenerated answer' },
      { id: 'm2_alt', role: 'assistant', orderIndex: 1, createTime: 2000, isActiveBranch: false, content: { parts: ['Old branch', { content_type: 'image_asset_pointer' }] } },
      { id: 'm1', role: 'user', orderIndex: 0, createTime: 1000, isActiveBranch: true, isEdited: true, text: 'Edited prompt' },
      { id: 'm4', role: 'tool', orderIndex: 3, createTime: 4000, isActiveBranch: true, toolName: 'search', content: 'Tool output' },
      { id: 'm5', role: 'assistant', orderIndex: 4, createTime: 5000, isActiveBranch: true, content: null },
    ];

    const all = orderConversationMessages(raw, 'all');
    assertEq(all.map((m) => m.id), ['m1', 'm2_alt', 'm3', 'm4', 'm5'], 'Messages must sort strictly by orderIndex');
    assert(all[0].isEdited === true, 'Edited flag must persist');
    assert(all[1].isAltBranch === true, 'Alternate branch flag must persist');
    assert(all[1].text.includes('[image_asset_pointer]'), 'Multimodal part placeholder must be preserved');
    assert(all[2].isRegenerated === true, 'Regenerated flag must persist');
    assert(all[3].isTool === true, 'Tool message flag must persist');
    assertEq(all[4].text, '[No text content recorded]', 'Empty/null content must display safe fallback');

    const current = orderConversationMessages(raw, 'current');
    assertEq(current.map((m) => m.id), ['m1', 'm3', 'm4', 'm5'], 'current branchScope must exclude alt branch');
  });

  // 5. Keyboard navigation in calendar grid
  test('Supports accessible arrow/Home/End keyboard navigation across week and month boundaries', () => {
    assertEq(handleCalendarKeyNav('2026-03-01', 'ArrowLeft'), '2026-02-28', 'ArrowLeft wraps into Feb');
    assertEq(handleCalendarKeyNav('2026-02-28', 'ArrowRight'), '2026-03-01', 'ArrowRight wraps into Mar');
    assertEq(handleCalendarKeyNav('2026-05-15', 'ArrowUp'), '2026-05-08', 'ArrowUp moves back 7 days');
    assertEq(handleCalendarKeyNav('2026-05-15', 'ArrowDown'), '2026-05-22', 'ArrowDown moves forward 7 days');
    assertEq(handleCalendarKeyNav('2026-05-15', 'Home'), '2026-05-10', 'Home jumps to Sunday');
    assertEq(handleCalendarKeyNav('2026-05-15', 'End'), '2026-05-16', 'End jumps to Saturday');
    assertEq(handleCalendarKeyNav('2026-05-15', 'Enter'), null, 'Unrelated key returns null');
  });

  // 6. Safe Prompt Studio variable extraction & preview
  test('Extracts and safely previews {{variables}} in a single pass without eval', () => {
    const template = 'Write about {{topic}} for {{audience}} about {{topic}}.';
    assertEq(extractTemplateVariables(template), ['topic', 'audience'], 'Duplicate vars must deduplicate');

    const rendered = renderTemplatePreview(template, {
      topic: '<script>{{audience}}</script>',
      audience: 'developers',
    });
    assertEq(
      rendered,
      'Write about <script>{{audience}}</script> for developers about <script>{{audience}}</script>.',
      'Single-pass replacement must not re-evaluate substituted tokens'
    );
    assertEq(escapeText(null), '', 'escapeText handles null safely');
  });

  // 7. Service-worker saim.v1 integration (search, truncation, reader, empty & incomplete)
  test('Routes dashboard requests through saim.v1 service worker without direct IndexedDB access', async () => {
    const env = makeSwEnv(`saim_dash_test_${Date.now()}`);
    await env.database.open();

    // Unavailable runtime reports cleanly
    const unavailable = await sendSaimMessage('DB_GET_COUNTS', {}, null);
    assert(unavailable.ok === false && unavailable.error.code === 'RUNTIME_UNAVAILABLE', 'Missing runtime must fail gracefully');

    // Envelope format check
    const envelope = createSaimEnvelope('CONVERSATION_SEARCH', { query: 'test' });
    assertEq(envelope.protocol, 'saim.v1', 'Envelope protocol must be saim.v1');
    assert(envelope.requestId.startsWith('dash_'), 'Envelope must include unique requestId');

    // Empty database state
    const emptyRes = await sendSaimMessage('CONVERSATION_SEARCH', { status: 'all' }, env.fakeRuntime);
    assert(emptyRes.ok === true, 'Empty search must succeed');
    assertEq(emptyRes.data.items.length, 0, 'Empty store should return 0 items');

    // Seed conversations via DB layer (test harness only; dashboard never touches DB directly)
    const dayTs = new Date(2026, 8, 10, 14, 30, 0, 0).getTime();
    await env.database.put('conversations', {
      id: 'conv_alpha',
      title: 'Architecture Review',
      createdAt: dayTs,
      updatedAt: dayTs,
      isArchived: true,
      syncStatus: 'incomplete',
      tagIds: [],
      messageCount: 2,
    });
    await env.database.put('messages', {
      id: 'msg_a1',
      conversationId: 'conv_alpha',
      role: 'user',
      orderIndex: 0,
      createTime: dayTs,
      isActiveBranch: true,
      content: 'Explain local-first sync',
    });
    await env.database.put('messages', {
      id: 'msg_a2',
      conversationId: 'conv_alpha',
      role: 'assistant',
      orderIndex: 1,
      createTime: dayTs + 5000,
      isActiveBranch: false,
      isRegenerated: true,
      content: 'Alternate regenerated answer',
    });

    const dayBounds = getLocalDayBounds('2026-09-10');
    const searchRes = await sendSaimMessage(
      'CONVERSATION_SEARCH',
      {
        query: 'architecture',
        status: 'archived',
        dateFrom: dayBounds.startMs,
        dateTo: dayBounds.endMs,
      },
      env.fakeRuntime
    );
    assert(searchRes.ok === true, 'Filtered search must succeed');
    assertEq(searchRes.data.items.length, 1, 'Should match Architecture Review');
    assertEq(searchRes.data.items[0].syncStatus, 'incomplete', 'Incomplete status must propagate');
    assertEq(searchRes.data.messageSearchTruncated, false, 'Truncation flag must propagate');

    // Message search truncation flag check
    const truncRes = await sendSaimMessage(
      'CONVERSATION_SEARCH',
      { query: 'sync', searchMessages: true, maxMessageScan: 1 },
      env.fakeRuntime
    );
    assert(truncRes.ok === true, 'Truncated search must succeed');
    assertEq(truncRes.data.messageSearchTruncated, true, 'Truncation flag must be true when scan cap exceeded');

    // Reader details flow
    const detailRes = await sendSaimMessage(
      'CONVERSATION_GET_DETAILS',
      { id: 'conv_alpha', options: { includeMessages: true, branchScope: 'all' } },
      env.fakeRuntime
    );
    assert(detailRes.ok === true, 'Reader details must succeed');
    const ordered = orderConversationMessages(detailRes.data.details.messages, 'all');
    assertEq(ordered.length, 2, 'Reader must retrieve both messages including branch');
    assert(ordered[1].isAltBranch && ordered[1].isRegenerated, 'Reader must preserve branch & regen metadata');

    await env.database.close();
  });

  // 8. Static HTML/CSS/JS CSP, security & accessibility verification
  test('Dashboard HTML, CSS, and JS satisfy CSP, accessibility, dark mode, and responsive checks', () => {
    const html = fs.readFileSync(path.join(DASHBOARD_DIR, 'dashboard.html'), 'utf8');
    const css = fs.readFileSync(path.join(DASHBOARD_DIR, 'dashboard.css'), 'utf8');
    const js = fs.readFileSync(path.join(DASHBOARD_DIR, 'dashboard.js'), 'utf8');

    // Strict CSP & safe DOM checks
    assert(!/<script(?![^>]*src=)[^>]*>/i.test(html), 'dashboard.html must not contain inline scripts');
    assert(!/\bon[a-z]+\s*=/i.test(html), 'dashboard.html must not contain inline event handlers');
    assert(!/https?:\/\//i.test(html), 'dashboard.html must not reference remote CDN assets');
    const jsNoComments = js.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert(!/innerHTML|outerHTML|document\.write/i.test(jsNoComments), 'dashboard.js must not use innerHTML/outerHTML/document.write');
    assert(!/indexedDB\.open/i.test(jsNoComments), 'dashboard.js must not access IndexedDB directly');

    // Accessibility landmarks & modal
    assert(html.includes('class="skip-link"'), 'Missing skip link');
    assert(html.includes('aria-live="polite"'), 'Missing live region');
    assert(html.includes('role="alertdialog"'), 'Missing accessible confirm alertdialog');
    assert(html.includes('src="dashboard.js"'), 'Missing module script reference');
    assert(html.includes('href="dashboard.css"'), 'Missing stylesheet reference');

    // Verify all 9 sidebar nav views exist
    for (const view of ['calendar', 'conversations', 'archive', 'folders', 'tags', 'prompts', 'exports', 'sync', 'settings']) {
      assert(html.includes(`data-view="${view}"`), `Missing sidebar nav item for view "${view}"`);
    }

    // Responsive & theme checks
    assert(css.includes('html.theme-dark'), 'Missing dark theme tokens');
    assert(css.includes('@media (max-width: 960px)'), 'Missing tablet/drawer responsive breakpoint');
    assert(css.includes('@media (max-width: 640px)'), 'Missing mobile responsive breakpoint');
    assert(css.includes('prefers-reduced-motion: reduce'), 'Missing reduced-motion accessibility rule');
  });

  // Execute suite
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
  console.log(`\nDashboard Suite Summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  return { passed, failed, total: tests.length, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const summary = await runTests();
  if (summary.failed > 0) process.exit(1);
}
