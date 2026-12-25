/**
 * Step 13 Unit & Integration Test Suite — lib/diagnostics.js
 * Covers privacy sanitization (passwords, tokens, JWTs, API keys, cookies,
 * query secrets, private conversation content), structured error classification
 * across all domains, ring-buffer retention cap, DB-closed resilience,
 * filtering/sorting/pagination, confirmed clearing, recovery logging,
 * Export Center report sanitization, saim.v1 routing & privileges, and
 * exact 10-store schema integrity.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIAGNOSTIC_LEVELS,
  ERROR_CATEGORIES,
  redactSensitiveText,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticEntry,
  classifyError,
  createDiagnosticsManager,
} from '../lib/diagnostics.js';
import { STORE_NAMES, DatabaseError, createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createExportManager } from '../lib/export-manager.js';
import { createMediaManager } from '../lib/media-manager.js';
import { createServiceWorkerController, PROTOCOL_VERSION } from '../background/service-worker.js';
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
async function assertRejects(fn, expectedCode, msg) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${msg} (expected rejection with ${expectedCode}, but resolved)`);
  if (expectedCode) assertEq(caught.code, expectedCode, `${msg} (wrong error code)`);
  return caught;
}

function makeEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const mediaManager = createMediaManager(database);
  const exportManager = createExportManager(database, mediaManager, settings);
  const diagnostics = createDiagnosticsManager(database, settings);
  const rt = createMockRuntime('saim_ext_diag');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    mediaManager,
    exportManager,
    diagnostics,
    runtime: rt.runtime,
    alarms,
  });

  const extSender = { id: 'saim_ext_diag', url: 'chrome-extension://saim_ext_diag/dashboard/dashboard.html' };
  const tabSender = { id: 'saim_ext_diag', url: 'https://chatgpt.com/c/123', tab: { id: 9 } };

  const envelope = (type, payload = {}) => ({
    protocol: PROTOCOL_VERSION,
    requestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type,
    payload,
    timestamp: Date.now(),
  });

  return { database, settings, exportManager, diagnostics, sw, extSender, tabSender, envelope };
}

export async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  // 1. Privacy redaction & detail sanitization
  test('Redacts passwords, tokens, JWTs, API keys, cookies, URL secrets, and drops private content keys', () => {
    const raw =
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.sigXYZ ' +
      'api_key=sk-1234567890abcdefghij password=MySecretPass! Cookie: session_id=abc123; sid=xyz ' +
      'https://example.com/file?access_token=tok_999&foo=bar';

    const clean = redactSensitiveText(raw);
    assert(!clean.includes('eyJhbGciOi'), 'JWT must be redacted');
    assert(!clean.includes('sk-1234567890'), 'API key must be redacted');
    assert(!clean.includes('MySecretPass'), 'Password must be redacted');
    assert(!clean.includes('abc123'), 'Cookie value must be redacted');
    assert(!clean.includes('tok_999'), 'Query token must be redacted');
    assert(clean.includes('foo=bar'), 'Non-secret query param may remain');

    const details = sanitizeDiagnosticDetails({
      store: 'conversations',
      operation: 'put',
      retryable: true,
      attempt: 2,
      password: 'nope',
      accessToken: 'nope',
      cookie: 'nope',
      content: 'Private user chat message',
      promptText: 'Private prompt template',
      renderedText: 'Private rendered prompt',
      unknownExtra: 'dropped',
    });
    assertEq(
      details,
      { store: 'conversations', operation: 'put', retryable: true, attempt: 2 },
      'Only whitelisted safe operational keys should remain in diagnostic details'
    );
  });

  // 2. Structured error classification across all domains
  test('Classifies database, storage quota, parsing, network, abort, and security errors safely', () => {
    const quota = classifyError(Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' }), { module: 'database' });
    assertEq(quota.category, 'storage', 'Quota error must map to storage category');
    assertEq(quota.retryable, false, 'Quota error is not retryable');

    const parseErr = classifyError(new SyntaxError('Unexpected token <'), { module: 'parser' });
    assertEq(parseErr.category, 'parsing', 'SyntaxError must map to parsing category');

    const netErr = classifyError(new Error('Failed to fetch from host'), { module: 'sync' });
    assertEq(netErr.category, 'network', 'Fetch failure must map to network category');
    assertEq(netErr.retryable, true, 'Network failure should be retryable');

    const abortErr = classifyError(Object.assign(new Error('Aborted'), { name: 'AbortError' }), { module: 'archive' });
    assertEq(abortErr.level, 'warn', 'AbortError should classify as warn');
    assertEq(abortErr.category, 'archive', 'Explicit archive module should keep archive category');

    const secErr = classifyError(new DatabaseError('DB_SECURITY_VIOLATION', 'Blocked bearer token secret123'), { module: 'database' });
    assertEq(secErr.category, 'security', 'DB_SECURITY_VIOLATION must map to security');

    assert(DIAGNOSTIC_LEVELS.includes('error') && ERROR_CATEGORIES.includes('export'), 'Exported taxonomies intact');
  });

  // 3. Centralized logging, retention cap, and safe error resilience
  test('Enforces retention cap from settings and never throws when logging while DB is closed', async () => {
    const env = makeEnv(`saim_diag_cap_${Date.now()}`);
    await env.database.open();
    await env.settings.updateSettings({ privacy: { maxDiagnosticEntries: 50 } });

    const base = Date.now() - 60_000;
    for (let i = 0; i < 55; i += 1) {
      await env.diagnostics.recordEvent({
        level: i % 4 === 0 ? 'error' : 'info',
        category: i % 2 === 0 ? 'sync' : 'archive',
        module: `mod_${i % 3}`,
        code: `EVT_${i}`,
        message: `Event ${i} password=secret_${i}`,
        timestamp: base + i * 100,
      });
    }

    const res = await env.diagnostics.listEvents({ page: 1, pageSize: 100 });
    assertEq(res.summary.totalEntries, 50, 'Ring buffer must prune oldest entries down to maxDiagnosticEntries');
    assert(res.items.every((e) => !e.message.includes('secret_')), 'Persisted logs must not contain passwords');
    assertEq(res.items[res.items.length - 1].code, 'EVT_5', 'Oldest 5 events (EVT_0..EVT_4) must be pruned');

    await env.database.close();
    const closedLog = await env.diagnostics.recordError(new Error('DB closed test'), { module: 'ui' });
    assert(closedLog.logged === false || closedLog.logged === true, 'recordError must never throw');
  });

  // 4. Filtering, sorting, pagination, and summary counts
  test('Filters by severity/category/module/date/query, sorts, and paginates accurately', async () => {
    const env = makeEnv(`saim_diag_filter_${Date.now()}`);
    await env.database.open();

    const t0 = 1_700_000_000_000;
    const samples = [
      { level: 'debug', category: 'ui', module: 'popup', code: 'POP_OPEN', message: 'Opened popup', timestamp: t0 + 100 },
      { level: 'info', category: 'archive', module: 'archive-engine', code: 'SCAN_START', message: 'Started scan', timestamp: t0 + 200 },
      { level: 'warn', category: 'sync', module: 'sync-engine', code: 'RATE_WAIT', message: 'Backing off', timestamp: t0 + 300 },
      { level: 'error', category: 'database', module: 'database', code: 'DB_WRITE', message: 'Write failed', timestamp: t0 + 400 },
      { level: 'error', category: 'sync', module: 'sync-engine', code: 'SYNC_FAIL', message: 'Remote sync timeout', timestamp: t0 + 500 },
      { level: 'error', category: 'parsing', module: 'parser', code: 'PARSE_BAD', message: 'Corrupt branch node', timestamp: t0 + 600 },
    ];
    for (const s of samples) {
      await env.diagnostics.recordEvent(s);
    }

    const errorsOnly = await env.diagnostics.listEvents({ level: 'error', sortBy: 'timestamp', sortDir: 'desc', page: 1, pageSize: 2 });
    assertEq(errorsOnly.pagination.totalItems, 3, 'Should match 3 error entries');
    assertEq(errorsOnly.pagination.totalPages, 2, 'Page size 2 over 3 items should give 2 pages');
    assertEq(errorsOnly.items.map((e) => e.code), ['PARSE_BAD', 'SYNC_FAIL'], 'Page 1 must be newest errors first');

    const page2 = await env.diagnostics.listEvents({ level: 'error', sortBy: 'timestamp', sortDir: 'desc', page: 2, pageSize: 2 });
    assertEq(page2.items.map((e) => e.code), ['DB_WRITE'], 'Page 2 must contain remaining error');

    const syncQuery = await env.diagnostics.listEvents({ category: 'sync', query: 'timeout' });
    assertEq(syncQuery.items.map((e) => e.code), ['SYNC_FAIL'], 'Combined category + query filter must match');

    const dateFiltered = await env.diagnostics.listEvents({ dateFrom: t0 + 200, dateTo: t0 + 400, sortBy: 'timestamp', sortDir: 'asc' });
    assertEq(dateFiltered.items.map((e) => e.code), ['SCAN_START', 'RATE_WAIT', 'DB_WRITE'], 'Date range filter must be inclusive');

    const summary = await env.diagnostics.getSummary();
    assertEq(summary.totalEntries, 6, 'Summary total count must match');
    assertEq(summary.byLevel.error, 3, 'Summary error count must match');
    assertEq(summary.latestErrorAt, t0 + 600, 'latestErrorAt must match newest error');
    assert(summary.integrity?.healthy === true, 'Summary integrity check must report healthy DB');

    await assertRejects(() => env.diagnostics.listEvents({ level: 'critical' }), 'DIAG_INVALID_FILTER', 'Rejects invalid level');
    await assertRejects(() => env.diagnostics.listEvents({ dateFrom: 500, dateTo: 100 }), 'DIAG_INVALID_FILTER', 'Rejects inverted date range');

    await env.database.close();
  });

  // 5. Confirmed clear & interrupted-operation recovery
  test('Guards clearDiagnostics behind explicit confirmation and logs recovery summary', async () => {
    const env = makeEnv(`saim_diag_clear_${Date.now()}`);
    await env.database.open();

    // Seed an interrupted sync job
    await env.database.put('syncJobs', { id: 'syn_stale', mode: 'manual', status: 'running', startedAt: Date.now() - 5000 });
    const recovery = await env.diagnostics.recoverInterrupted();
    assert(recovery !== null, 'recoverInterrupted must return recovery summary');

    const afterRec = await env.diagnostics.listEvents({ category: 'database', query: 'INTERRUPTED_RECOVERY' });
    assertEq(afterRec.items.length, 1, 'Recovery must log a safe diagnostic event');

    // Clear without confirmation must fail
    await assertRejects(() => env.diagnostics.clearDiagnostics({ confirmed: false }), 'CONFIRMATION_REQUIRED', 'Clear requires confirmation');

    const cleared = await env.diagnostics.clearDiagnostics({ confirmed: true });
    assertEq(cleared.cleared, true, 'Confirmed clear must succeed');
    assert(cleared.deletedCount >= 1, 'Confirmed clear must report deleted count');

    const afterClear = await env.diagnostics.listEvents({});
    assertEq(afterClear.summary.totalEntries, 0, 'Store must be empty after confirmed clear');

    await env.database.close();
  });

  // 6. Export Center diagnostics report sanitization (including legacy unsanitized rows)
  test('ExportManager sanitizes legacy unsanitized diagnostic entries on export', async () => {
    const env = makeEnv(`saim_diag_export_${Date.now()}`);
    await env.database.open();

    // Simulate a legacy unsanitized row returned from storage (modern database.js blocks writing 'cookie')
    const origGetAll = env.database.getAll.bind(env.database);
    env.database.getAll = async (storeName, opts) => {
      if (storeName === 'diagnostics') {
        return [{
          id: 'diag_legacy_1',
          timestamp: Date.now(),
          level: 'error',
          category: 'sync',
          module: 'sync-engine',
          code: 'LEGACY_ERR',
          message: 'Failed with Bearer supersecrettoken999 and sk-1234567890abcdefghij',
          details: { store: 'syncJobs', content: 'MY PRIVATE CONVERSATION TEXT', cookie: 'sid=999' },
        }];
      }
      return origGetAll(storeName, opts);
    };

    const exported = await env.exportManager.exportDiagnosticsReport({ userInitiated: true });
    assertEq(exported.report.sanitized, true, 'Report must declare sanitized: true');
    assert(!exported.text.includes('supersecrettoken999'), 'Bearer token must be stripped from exported report');
    assert(!exported.text.includes('sk-1234567890'), 'API key must be stripped from exported report');
    assert(!exported.text.includes('MY PRIVATE CONVERSATION TEXT'), 'Private conversation text must be stripped from exported report');
    assert(!exported.text.includes('sid=999'), 'Cookie must be stripped from exported report');
    assert(exported.text.includes('syncJobs'), 'Safe store metadata should be preserved');

    // Direct sanitize helper sanity check
    const s = sanitizeDiagnosticEntry({ level: 'invalid', module: 'parser', message: 'api_key=abcdef123456' });
    assertEq(s.level, 'info', 'Invalid level normalizes to info');
    assertEq(s.category, 'parsing', 'Module infers parsing category');
    assert(!s.message.includes('abcdef123456'), 'api_key redacted');

    await env.database.close();
  });

  // 7. Service worker saim.v1 routing, auto-logging errors, and privilege enforcement
  test('Service worker routes DIAGNOSTIC_* actions securely and enforces extension_page privilege', async () => {
    const env = makeEnv(`saim_diag_sw_${Date.now()}`);
    await env.database.open();

    // content_script can log sanitized events
    const logResp = await env.sw.dispatchMessage(
      env.envelope('DIAGNOSTIC_LOG', {
        level: 'warn',
        module: 'content_script',
        code: 'DOM_CHANGE',
        message: 'Selector missing cookie=secret_cookie_val',
      }),
      env.tabSender
    );
    assertEq(logResp.ok, true, 'content_script must be allowed to send DIAGNOSTIC_LOG');

    // content_script CANNOT list, summarize, clear, or recover diagnostics
    for (const action of ['DIAGNOSTIC_LIST', 'DIAGNOSTIC_SUMMARY', 'DIAGNOSTIC_CLEAR', 'DIAGNOSTIC_RECOVER']) {
      const denied = await env.sw.dispatchMessage(env.envelope(action, { confirmed: true }), env.tabSender);
      assert(denied.ok === false && denied.error.code === 'FORBIDDEN_CONTEXT', `content_script must be denied ${action}`);
    }

    // Trigger a service worker error so dispatchMessage auto-logs it safely
    const badReq = await env.sw.dispatchMessage(env.envelope('CONVERSATION_GET', {}), env.extSender);
    assert(badReq.ok === false, 'Invalid CONVERSATION_GET should fail');

    const listResp = await env.sw.dispatchMessage(env.envelope('DIAGNOSTIC_LIST', { page: 1, pageSize: 20 }), env.extSender);
    assertEq(listResp.ok, true, 'extension_page must list diagnostics');
    assert(listResp.data.items.length >= 2, 'Should contain content_script log + auto-logged error');
    assert(
      listResp.data.items.every((e) => !e.message.includes('secret_cookie_val')),
      'content_script log must be sanitized before storage'
    );

    const sumResp = await env.sw.dispatchMessage(env.envelope('DIAGNOSTIC_SUMMARY'), env.extSender);
    assertEq(sumResp.ok, true, 'extension_page must fetch diagnostics summary');
    assert(sumResp.data.integrity?.healthy === true, 'Summary includes integrity health');

    const recResp = await env.sw.dispatchMessage(env.envelope('DIAGNOSTIC_RECOVER'), env.extSender);
    assertEq(recResp.ok, true, 'extension_page must run DIAGNOSTIC_RECOVER');

    const denyClear = await env.sw.dispatchMessage(env.envelope('DIAGNOSTIC_CLEAR', { confirmed: false }), env.extSender);
    assert(denyClear.ok === false && denyClear.error.code === 'CONFIRMATION_REQUIRED', 'Unconfirmed clear must fail');

    const okClear = await env.sw.dispatchMessage(env.envelope('DIAGNOSTIC_CLEAR', { confirmed: true }), env.extSender);
    assertEq(okClear.ok, true, 'Confirmed clear must succeed');
    assertEq(okClear.data.cleared, true, 'Clear response must confirm cleared: true');

    await env.database.close();
  });

  // 8. Architecture preservation & static dashboard check
  test('Preserves exact 10 IndexedDB stores and exposes Diagnostics view safely in Dashboard UI', () => {
    assertEq(STORE_NAMES.length, 10, 'Database schema must remain at exact 10 stores');
    assert(STORE_NAMES.includes('diagnostics'), 'Existing diagnostics store must be reused');

    const html = fs.readFileSync(path.join(EXT_DIR, 'dashboard', 'dashboard.html'), 'utf8');
    const js = fs.readFileSync(path.join(EXT_DIR, 'dashboard', 'dashboard.js'), 'utf8');
    const jsNoComments = js.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

    assert(html.includes('data-view="diagnostics"'), 'dashboard.html must expose Diagnostics nav item');
    assert(js.includes("case 'diagnostics':"), 'dashboard.js must dispatch diagnostics view');
    assert(js.includes('DIAGNOSTIC_CLEAR'), 'dashboard.js must wire confirmed DIAGNOSTIC_CLEAR');
    assert(!/innerHTML|outerHTML|document\.write/i.test(jsNoComments), 'dashboard.js must remain free of unsafe DOM sinks');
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
  console.log(`\nDiagnostics Suite Summary: ${passed} passed, ${failed} failed (total ${tests.length})`);
  return { passed, failed, total: tests.length, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const summary = await runTests();
  if (summary.failed > 0) process.exit(1);
}
