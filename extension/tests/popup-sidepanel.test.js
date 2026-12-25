/**
 * Step 12 Unit & Integration Test Suite — popup/* and sidepanel/*
 * Covers Dashboard deep-link generation & parsing, Side Panel feature detection
 * and Kiwi Browser tab fallback, conversation summary normalization, local date
 * shifting/grouping, saim.v1 service-worker integration, manifest path checks,
 * and static CSP/accessibility/responsive audits.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDashboardUrl,
  detectSidePanelSupport,
  openDashboardTarget,
  openSidePanelWithFallback,
  normalizeConversationSummary,
} from '../popup/popup.js';

import {
  shiftLocalDateKey,
  groupConversationsByLocalDate,
  buildSidePanelDateSummary,
} from '../sidepanel/sidepanel.js';

import {
  parseDashboardLaunchParams,
  sendSaimMessage,
  getLocalDayBounds,
} from '../dashboard/dashboard.js';

import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createServiceWorkerController } from '../background/service-worker.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';
import { createMockRuntime, createMockEventEmitter } from './helpers/mock-dom-chrome.js';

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

function makeSwEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const rt = createMockRuntime('saim_ext_sp');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    runtime: rt.runtime,
    alarms,
  });

  const popupSender = { id: 'saim_ext_sp', url: 'chrome-extension://saim_ext_sp/popup/popup.html' };
  const sidePanelSender = { id: 'saim_ext_sp', url: 'chrome-extension://saim_ext_sp/sidepanel/sidepanel.html' };
  const tabSender = { id: 'saim_ext_sp', url: 'https://chatgpt.com/c/abc', tab: { id: 1 } };

  return {
    database,
    settings,
    sw,
    popupRuntime: { sendMessage: (msg) => sw.dispatchMessage(msg, popupSender) },
    sidePanelRuntime: { sendMessage: (msg) => sw.dispatchMessage(msg, sidePanelSender) },
    tabRuntime: { sendMessage: (msg) => sw.dispatchMessage(msg, tabSender) },
  };
}

export async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  // 1. Deep-link URL building & Dashboard parsing round-trip
  test('Builds and parses validated Dashboard deep-link URLs safely', () => {
    const calUrl = buildDashboardUrl({ view: 'calendar', dateKey: '2026-09-10', conversationId: 'conv_abc 123' });
    assert(calUrl.startsWith('dashboard/dashboard.html?'), 'Must point to dashboard/dashboard.html');
    const qs = calUrl.split('?')[1];
    assertEq(
      parseDashboardLaunchParams(qs),
      { view: 'calendar', dateKey: '2026-09-10', conversationId: 'conv_abc 123' },
      'Round-trip deep-link params must match exactly'
    );

    const badUrl = buildDashboardUrl({ view: 'javascript:alert(1)', dateKey: '2026-02-31' });
    assertEq(
      parseDashboardLaunchParams(badUrl.split('?')[1]),
      { view: 'calendar', dateKey: null, conversationId: null },
      'Invalid view and impossible date must sanitize safely'
    );

    assertEq(
      parseDashboardLaunchParams(`view=notreal&date=9999-99-99&conversation=${'x'.repeat(200)}`),
      { view: null, dateKey: null, conversationId: null },
      'Dashboard parser must reject unknown views, bad dates, and oversized IDs'
    );

    const archiveUrl = buildDashboardUrl({ view: 'archive' });
    assertEq(parseDashboardLaunchParams(archiveUrl.split('?')[1]).view, 'archive', 'Archive view link must work');

    const settingsUrl = buildDashboardUrl({ view: 'settings' });
    assertEq(parseDashboardLaunchParams(settingsUrl.split('?')[1]).view, 'settings', 'Settings view link must work');
  });

  // 2. Side Panel feature detection & Kiwi Browser tab fallback
  test('Feature-detects chrome.sidePanel and falls back cleanly to opening a tab', async () => {
    const openedTabs = [];
    const openedPanels = [];

    // Native sidePanel supported
    const chromeNative = {
      runtime: { getURL: (p) => `chrome-extension://id/${p}` },
      windows: { getCurrent: async () => ({ id: 42 }) },
      sidePanel: { open: async (opts) => openedPanels.push(opts) },
      tabs: { create: async (opts) => openedTabs.push(opts) },
    };
    assert(detectSidePanelSupport(chromeNative) === true, 'Should detect sidePanel.open');
    const nativeRes = await openSidePanelWithFallback(chromeNative);
    assertEq(nativeRes, { mode: 'sidepanel', fallback: false }, 'Native sidePanel should be used');
    assertEq(openedPanels, [{ windowId: 42 }], 'Should call sidePanel.open with active windowId');

    // Missing sidePanel API (e.g., Kiwi Browser)
    const chromeNoSp = {
      runtime: { getURL: (p) => `chrome-extension://id/${p}` },
      tabs: { create: async (opts) => openedTabs.push(opts) },
    };
    assert(detectSidePanelSupport(chromeNoSp) === false, 'Should report sidePanel unsupported');
    const fbRes = await openSidePanelWithFallback(chromeNoSp);
    assertEq(fbRes.mode, 'tab', 'Should fall back to opening sidepanel.html in a tab');
    assertEq(fbRes.fallback, true, 'Fallback flag must be true');
    assert(fbRes.url.endsWith('sidepanel/sidepanel.html'), 'Fallback URL must target sidepanel.html');

    // sidePanel.open throws -> falls back to tab
    const chromeThrowing = {
      runtime: { getURL: (p) => `chrome-extension://id/${p}` },
      windows: { getCurrent: async () => ({ id: 7 }) },
      sidePanel: { open: async () => { throw new Error('User gesture lost'); } },
      tabs: { create: async (opts) => openedTabs.push(opts) },
    };
    const throwFb = await openSidePanelWithFallback(chromeThrowing);
    assertEq(throwFb.mode, 'tab', 'Throwing sidePanel.open must degrade to tab fallback');

    // openDashboardTarget
    const dashRes = await openDashboardTarget({ view: 'calendar', conversationId: 'c_99' }, chromeNoSp);
    assertEq(dashRes.opened, 'tabs', 'openDashboardTarget should open via chrome.tabs.create');
    assert(dashRes.url.includes('conversation=c_99'), 'Target URL must carry conversationId');
  });

  // 3. Conversation summary normalization
  test('Normalizes popup/sidepanel conversation summaries without fabricating data', () => {
    const validTs = new Date(2026, 6, 4, 15, 0, 0, 0).getTime();
    const ok = normalizeConversationSummary({
      id: 'c_1',
      title: '   ',
      createdAt: validTs,
      isArchived: true,
      syncStatus: 'incomplete',
      messageCount: 12,
    });
    assertEq(ok.title, '   ', 'Preserves string title verbatim');
    assertEq(ok.statusLabel, 'Archived', 'Archived label must match');
    assertEq(ok.isIncomplete, true, 'Incomplete status must be flagged');
    assertEq(ok.messageCount, 12, 'Message count must be preserved');

    const minimal = normalizeConversationSummary({ id: 'c_2', createdAt: null, updatedAt: null });
    assertEq(minimal.title, 'Untitled conversation', 'Missing title uses honest fallback');
    assertEq(minimal.dateLabel, 'Unknown date', 'Missing timestamp shows Unknown date');
    assertEq(minimal.messageCount, null, 'Missing messageCount stays null (never faked as 0)');
    assertEq(normalizeConversationSummary(null), null, 'Null input returns null');
  });

  // 4. Side Panel date shifting & local grouping
  test('Shifts local date keys across month/year boundaries and groups conversations accurately', () => {
    assertEq(shiftLocalDateKey('2026-01-01', -1), '2025-12-31', 'Prev day from Jan 1 wraps to Dec 31');
    assertEq(shiftLocalDateKey('2025-12-31', 1), '2026-01-01', 'Next day from Dec 31 wraps to Jan 1');
    assertEq(shiftLocalDateKey('2024-02-28', 1), '2024-02-29', 'Leap year Feb 28 -> Feb 29');
    assertEq(shiftLocalDateKey('bad-date', 1), null, 'Invalid date key returns null');

    const d1a = new Date(2026, 3, 10, 9, 0, 0, 0).getTime();
    const d1b = new Date(2026, 3, 10, 21, 0, 0, 0).getTime();
    const d2 = new Date(2026, 3, 12, 12, 0, 0, 0).getTime();

    const grouped = groupConversationsByLocalDate([
      { id: 'a', createdAt: d1a, isArchived: false, syncStatus: 'complete' },
      { id: 'b', createdAt: d1b, isArchived: true, syncStatus: 'incomplete' },
      { id: 'c', updatedAt: d2, isArchived: true, syncStatus: 'complete' },
      { id: 'bad', createdAt: 'not-a-date' },
    ]);
    assertEq(grouped.byDate['2026-04-10'].map((x) => x.id), ['b', 'a'], 'Same-day items sort newest first');
    assertEq(grouped.invalid.length, 1, 'Invalid timestamp conversation must be isolated');

    const summary = buildSidePanelDateSummary([
      { id: 'a', createdAt: d1a, isArchived: false, syncStatus: 'complete' },
      { id: 'b', createdAt: d1b, isArchived: true, syncStatus: 'incomplete' },
      { id: 'c', updatedAt: d2, isArchived: true, syncStatus: 'complete' },
      { id: 'bad', createdAt: null },
    ], 10);
    assertEq(summary.dates.map((d) => d.dateKey), ['2026-04-12', '2026-04-10'], 'Date summary sorts newest first');
    assertEq(summary.dates[1], { dateKey: '2026-04-10', count: 2, archivedCount: 1, incompleteCount: 1 }, 'Date summary counts accurate');
    assertEq(summary.invalidCount, 1, 'Summary exposes invalid timestamp count');
  });

  // 5. Live saim.v1 integration for Popup & Side Panel (including privilege check)
  test('Popup and Side Panel communicate strictly through saim.v1 service-worker messages', async () => {
    const env = makeSwEnv(`saim_sp_test_${Date.now()}`);
    await env.database.open();

    // Unprivileged content_script sender cannot query archive
    const denied = await sendSaimMessage('CONVERSATION_SEARCH', { status: 'all' }, env.tabRuntime);
    assert(denied.ok === false, 'Content script sender must be denied CONVERSATION_SEARCH');

    // Empty state via Popup
    const emptyCounts = await sendSaimMessage('DB_GET_COUNTS', {}, env.popupRuntime);
    assert(emptyCounts.ok === true, 'Popup DB_GET_COUNTS must succeed');
    assertEq(emptyCounts.data.counts.conversations, 0, 'Fresh DB has 0 conversations');

    // Seed two real records in test DB
    const ts1 = new Date(2026, 10, 5, 10, 0, 0, 0).getTime();
    const ts2 = new Date(2026, 10, 6, 16, 0, 0, 0).getTime();
    await env.database.put('conversations', {
      id: 'c_day1',
      title: 'Budget Notes',
      createdAt: ts1,
      updatedAt: ts1,
      isArchived: true,
      syncStatus: 'complete',
      messageCount: 3,
      tagIds: [],
    });
    await env.database.put('conversations', {
      id: 'c_day2',
      title: 'Sprint Plan',
      createdAt: ts2,
      updatedAt: ts2,
      isArchived: false,
      syncStatus: 'incomplete',
      messageCount: 1,
      tagIds: [],
    });
    await env.database.put('messages', {
      id: 'm_budget_1',
      conversationId: 'c_day1',
      role: 'user',
      orderIndex: 0,
      createTime: ts1,
      content: 'Track monthly expenses',
    });
    await env.database.put('messages', {
      id: 'm_sprint_1',
      conversationId: 'c_day2',
      role: 'user',
      orderIndex: 0,
      createTime: ts2,
      content: 'Plan next sprint',
    });

    // Side Panel date-filtered lookup
    const bounds = getLocalDayBounds('2026-11-05');
    const dayRes = await sendSaimMessage(
      'CONVERSATION_SEARCH',
      { status: 'all', dateFrom: bounds.startMs, dateTo: bounds.endMs },
      env.sidePanelRuntime
    );
    assert(dayRes.ok === true, 'Side Panel date-filtered search must succeed');
    assertEq(dayRes.data.items.map((c) => c.id), ['c_day1'], 'Date filter must isolate 2026-11-05 record');

    // Popup search with truncation flag propagation
    const truncRes = await sendSaimMessage(
      'CONVERSATION_SEARCH',
      { query: 'expenses', searchMessages: true, maxMessageScan: 1 },
      env.popupRuntime
    );
    assert(truncRes.ok === true, 'Popup message search must succeed');
    assertEq(truncRes.data.messageSearchTruncated, true, 'Truncation flag must propagate to popup');

    // Theme persistence via SETTINGS_UPDATE / SETTINGS_GET
    const setRes = await sendSaimMessage('SETTINGS_UPDATE', { patch: { theme: { mode: 'dark' } } }, env.popupRuntime);
    assert(setRes.ok === true, 'Popup theme update must succeed');
    const getRes = await sendSaimMessage('SETTINGS_GET', {}, env.sidePanelRuntime);
    assertEq(getRes.data.settings.theme.mode, 'dark', 'Side Panel must observe persisted dark theme');

    await env.database.close();
  });

  // 6. Static manifest, CSP, security, theme & accessibility audit
  test('Popup and Side Panel satisfy manifest paths, strict CSP, dark mode, accessibility, and mobile rules', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
    assertEq(manifest.action.default_popup, 'popup/popup.html', 'manifest default_popup must match');
    assertEq(manifest.side_panel.default_path, 'sidepanel/sidepanel.html', 'manifest side_panel default_path must match');

    for (const [folder, prefix] of [['popup', 'popup'], ['sidepanel', 'sp']]) {
      const html = fs.readFileSync(path.join(EXT_DIR, folder, `${folder}.html`), 'utf8');
      const css = fs.readFileSync(path.join(EXT_DIR, folder, `${folder}.css`), 'utf8');
      const js = fs.readFileSync(path.join(EXT_DIR, folder, `${folder}.js`), 'utf8');
      const jsNoComments = js.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

      assert(!/<script(?![^>]*src=)[^>]*>/i.test(html), `${folder}.html must not contain inline scripts`);
      assert(!/\bon[a-z]+\s*=/i.test(html), `${folder}.html must not contain inline event handlers`);
      assert(!/https?:\/\//i.test(html), `${folder}.html must not reference remote CDN assets`);
      assert(html.includes('aria-live="polite"'), `${folder}.html must include aria-live status region`);
      assert(!/innerHTML|outerHTML|document\.write/i.test(jsNoComments), `${folder}.js must not use unsafe DOM sinks`);
      assert(!/indexedDB\.open/i.test(jsNoComments), `${folder}.js must not access IndexedDB directly`);
      assert(css.includes('html.theme-dark'), `${folder}.css must support dark theme`);
      assert(css.includes('@media (max-width:'), `${folder}.css must include responsive mobile breakpoint`);
      assert(css.includes('prefers-reduced-motion: reduce'), `${folder}.css must respect reduced motion`);
      assert(prefix.length > 0, 'prefix check');
    }

    const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup', 'popup.html'), 'utf8');
    for (const id of ['btn-open-calendar', 'btn-open-dashboard', 'btn-open-sidepanel', 'btn-open-archive', 'btn-open-settings', 'popup-search-form', 'popup-list-root']) {
      assert(popupHtml.includes(`id="${id}"`), `popup.html missing required control #${id}`);
    }

    const spHtml = fs.readFileSync(path.join(EXT_DIR, 'sidepanel', 'sidepanel.html'), 'utf8');
    for (const id of ['sp-panel-dates', 'sp-panel-recent', 'sp-panel-search', 'sp-date-input', 'sp-date-list', 'sp-recent-list', 'sp-search-list', 'sp-link-archive', 'sp-link-settings']) {
      assert(spHtml.includes(`id="${id}"`), `sidepanel.html missing required control #${id}`);
    }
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
  console.log(`\nPopup & Side Panel Suite Summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  return { passed, failed, total: tests.length, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const summary = await runTests();
  if (summary.failed > 0) process.exit(1);
}
