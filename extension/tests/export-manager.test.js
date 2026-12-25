/**
 * Step 9 Unit & Integration Test Suite — lib/export-manager.js
 * Covers scoped export selection, bounded batching & progress, honest media
 * handling (local bytes vs reference-only vs unavailable/missing), ZIP output,
 * pause/cancel/resume jobs in syncJobs, diagnostics export, import preview &
 * conflict/complete-record protection, secret rejection, malformed JSON,
 * and service worker saim.v1 routing/privileges.
 */
import { createDatabaseManager } from '../lib/database.js';
import { createMediaManager } from '../lib/media-manager.js';
import { createSettingsManager } from '../lib/settings.js';
import { createExportManager } from '../lib/export-manager.js';
import { inspectZipArchive } from '../lib/export-formats.js';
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
  if (expectedCode) assertEq(caught.code, expectedCode, `${msg} (wrong error code)`);
  return caught;
}

function makeEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const mediaManager = createMediaManager(database);
  const settings = createSettingsManager(database);
  const exportManager = createExportManager(database, mediaManager, settings);
  const rt = createMockRuntime('saim_ext_exp');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    mediaManager,
    exportManager,
    runtime: rt.runtime,
    alarms,
  });
  const extSender = { id: 'saim_ext_exp', url: 'chrome-extension://saim_ext_exp/dashboard/dashboard.html' };
  const tabSender = { id: 'saim_ext_exp', tab: { id: 4, url: 'https://chatgpt.com/c/conv_4' }, url: 'https://chatgpt.com/c/conv_4' };
  return { database, mediaManager, settings, exportManager, sw, extSender, tabSender };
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

async function seedData(database) {
  await database.add('folders', { id: 'f_work', name: 'Work', slug: 'work', color: '#0D9488' });
  await database.add('tags', { id: 't_eng', label: 'Engineering', slug: 'engineering' });

  await database.add('conversations', {
    id: 'c_active',
    title: 'Active Eng Chat',
    folderId: 'f_work',
    tagIds: ['t_eng'],
    isArchived: false,
    syncStatus: 'complete',
    contentHash: 'hash_active_1',
    sourceUpdatedAt: 2000,
    updatedAt: 2000,
    createdAt: 1000,
  });
  await database.add('conversations', {
    id: 'c_arch',
    title: 'Archived Incomplete Chat',
    folderId: null,
    tagIds: [],
    isArchived: true,
    syncStatus: 'incomplete',
    contentHash: 'hash_arch_1',
    sourceUpdatedAt: 5000,
    updatedAt: 5000,
    createdAt: 3000,
  });

  await database.add('messages', { id: 'm1', conversationId: 'c_active', parentId: null, orderIndex: 0, role: 'user', createTime: 1000, content: 'Hello world' });
  await database.add('messages', { id: 'm2', conversationId: 'c_active', parentId: 'm1', orderIndex: 1, role: 'assistant', createTime: 1500, content: 'Hi there' });
  await database.add('messages', { id: 'm3', conversationId: 'c_arch', parentId: null, orderIndex: 0, role: 'user', createTime: null, content: 'Partial message' });

  await database.add('prompts', { id: 'p1', title: 'Review', content: 'Review {{code}}', category: 'Dev', isFavorite: true });
  await database.add('diagnostics', { id: 'd1', level: 'info', module: 'test', code: 'READY', message: 'Initialized', timestamp: 1000 });

  await database.add('mediaAssets', {
    id: 'a_local',
    conversationId: 'c_active',
    messageId: 'm2',
    fileName: 'diagram.png',
    mimeType: 'image/png',
    status: 'downloaded',
    sha256: 'abc123',
    sizeBytes: 4,
  });
  await database.add('mediaAssets', {
    id: 'a_remote',
    conversationId: 'c_active',
    messageId: 'm2',
    fileName: 'remote.png',
    mimeType: 'image/png',
    assetPointer: 'https://cdn.example.com/remote.png',
    status: 'cataloged',
  });
  await database.add('mediaAssets', {
    id: 'a_unavail',
    conversationId: 'c_arch',
    messageId: 'm3',
    fileName: 'expired.jpg',
    mimeType: 'image/jpeg',
    status: 'unavailable',
    availabilityNote: 'Expired private link',
  });
}

export async function runExportManagerTests() {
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

  await test('Requires explicit userInitiated action and supports scoped selection (active, archived, selected, folder, tag, date, prompts)', async () => {
    const { database, exportManager } = makeEnv(`EM_Sel_${++seq}`);
    await seedData(database);

    await assertRejects(
      () => exportManager.exportData({ format: 'json', userInitiated: false }),
      'EXPLICIT_ACTION_REQUIRED',
      'Export blocked without explicit userInitiated flag'
    );

    const active = await exportManager.exportData({ userInitiated: true, format: 'json', scope: 'active', includePrompts: true });
    const activeJson = JSON.parse(active.text);
    assertEq(activeJson.stores.conversations.map((c) => c.id), ['c_active'], 'Active scope exports only active conversation');
    assertEq(activeJson.stores.prompts.length, 1, 'Prompts included when requested');

    const arch = await exportManager.exportData({ userInitiated: true, format: 'json', scope: 'archived' });
    assertEq(arch.status, 'incomplete', 'Archived incomplete conversation marks job incomplete');
    assertEq(JSON.parse(arch.text).complete, false, 'JSON export honestly reports complete: false');

    const selected = await exportManager.exportData({ userInitiated: true, format: 'json', scope: 'selected', conversationIds: ['c_active'] });
    assertEq(JSON.parse(selected.text).stores.conversations.length, 1, 'Selected scope works');

    const byDate = await exportManager.exportData({ userInitiated: true, format: 'json', dateFrom: 4000, dateTo: 6000 });
    assertEq(JSON.parse(byDate.text).stores.conversations.map((c) => c.id), ['c_arch'], 'Date range filter works');

    const byFolderTag = await exportManager.exportData({ userInitiated: true, format: 'json', folderId: 'f_work', tagSlug: 'engineering' });
    assertEq(JSON.parse(byFolderTag.text).stores.conversations.map((c) => c.id), ['c_active'], 'Folder + tag filter works');

    await database.close();
  });

  await test('Builds ZIP package honestly: embeds real downloaded local bytes only, never fakes URL/unavailable media', async () => {
    const { database, exportManager } = makeEnv(`EM_Zip_${++seq}`);
    await seedData(database);

    const realPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const res = await exportManager.exportData({
      userInitiated: true,
      format: 'zip',
      scope: 'all',
      includePrompts: true,
      includeDiagnostics: true,
      localMediaBytesProvider: async (asset) => (asset.id === 'a_local' ? realPng : null),
    });

    assertEq(res.status, 'incomplete', 'ZIP marked incomplete due to c_arch & a_unavail');
    const entries = inspectZipArchive(res.bytes);
    const paths = entries.map((e) => e.path);

    assert(paths.includes('exports/archive.json'), 'Contains archive.json');
    assert(paths.includes('exports/messages.csv'), 'Contains messages.csv');
    assert(paths.includes('exports/archive.html'), 'Contains archive.html');
    assert(paths.includes('exports/archive.txt'), 'Contains archive.txt');
    assert(paths.includes('exports/prompts.json'), 'Contains prompts.json');
    assert(paths.includes('exports/diagnostics.json'), 'Contains diagnostics.json');
    assert(paths.includes('media/media-manifest.json'), 'Contains media-manifest.json');
    assert(paths.includes('media/c_active/diagram.png'), 'Includes verified downloaded local media bytes');
    assert(!paths.some((p) => p.includes('remote.png')), 'Does NOT pretend remote URL reference was downloaded');
    assert(!paths.some((p) => p.includes('expired.jpg')), 'Does NOT fake unavailable media file');
    assertEq(res.mediaReport.includedLocalFiles.length, 1, '1 local file included');
    assertEq(res.mediaReport.referenceOnlyAssetIds, ['a_remote'], 'Remote URL classified reference-only');
    assertEq(res.mediaReport.unavailableAssetIds, ['a_unavail'], 'Unavailable asset reported honestly');

    await database.close();
  });

  await test('Handles large dataset in bounded batches with progress, pause, resume, and cancellation', async () => {
    const { database, exportManager } = makeEnv(`EM_Large_${++seq}`);
    const convs = [];
    for (let i = 0; i < 250; i++) {
      convs.push({
        id: `big_${String(i).padStart(3, '0')}`,
        title: `Batch Chat ${i}`,
        syncStatus: 'complete',
        isArchived: false,
        updatedAt: 1000 + i,
      });
    }
    await database.bulkPut('conversations', convs);

    const progressEvents = [];
    const pausedJobId = 'job_pause_test';
    const paused = await exportManager.exportData({
      userInitiated: true,
      jobId: pausedJobId,
      format: 'csv',
      batchSize: 50,
      onProgress: (ev) => {
        progressEvents.push(ev.processedConversations);
        if (ev.processedConversations === 50) {
          exportManager.pauseJob(pausedJobId);
        }
      },
    });
    assertEq(paused.status, 'paused', 'Job paused cooperatively between batches');
    assertEq(progressEvents[0], 50, 'Progress reported after first batch');

    const resumed = await exportManager.resumeExportJob(pausedJobId, { userInitiated: true, batchSize: 100 });
    assertEq(resumed.status, 'complete', 'Resumed export completed cleanly');
    assertEq(resumed.summary.conversationCount, 250, 'All 250 conversations exported');

    const cancelJobId = 'job_cancel_test';
    const cancelled = await exportManager.exportData({
      userInitiated: true,
      jobId: cancelJobId,
      format: 'json',
      batchSize: 50,
      onProgress: (ev) => {
        if (ev.processedConversations === 50) exportManager.cancelJob(cancelJobId);
      },
    });
    assertEq(cancelled.status, 'cancelled', 'Job cancelled cleanly');

    const jobs = await exportManager.listExportJobs();
    assert(jobs.some((j) => j.id === cancelJobId && j.status === 'cancelled'), 'Cancelled job tracked in syncJobs');
    assert(jobs.some((j) => j.id === pausedJobId && j.status === 'complete'), 'Resumed job completed in syncJobs');

    await database.close();
  });

  await test('Exports diagnostics report and rejects invalid/secret-bearing options', async () => {
    const { database, exportManager } = makeEnv(`EM_Diag_${++seq}`);
    await seedData(database);

    await assertRejects(() => exportManager.exportDiagnosticsReport({ userInitiated: false }), 'EXPLICIT_ACTION_REQUIRED', 'Diagnostics export requires userInitiated');
    const diag = await exportManager.exportDiagnosticsReport({ userInitiated: true });
    const parsed = JSON.parse(diag.text);
    assertEq(parsed.format, 'saim.diagnostics.v1', 'Diagnostics format matches');
    assertEq(parsed.entryCount, 1, 'Includes logged diagnostic entry');
    assertEq(parsed.integrity.storeCount, 10, 'Integrity report covers all 10 stores');

    await assertRejects(() => exportManager.exportData({ userInitiated: true, format: 'exe' }), 'EXPORT_INVALID_FORMAT', 'Unsupported format rejected');
    await assertRejects(() => exportManager.exportData({ userInitiated: true, format: 'json', apiKey: 'sk-bad' }), 'DB_SECURITY_VIOLATION', 'Secret key rejected');

    await database.close();
  });

  await test('Import preview detects duplicates, conflicts, complete-record protection, and rejects malformed/secret files', async () => {
    const { database, exportManager } = makeEnv(`EM_Imp_${++seq}`);
    await seedData(database);

    await assertRejects(() => exportManager.previewImport('{bad json'), 'IMPORT_INVALID_JSON', 'Malformed JSON rejected');
    await assertRejects(() => exportManager.previewImport({ format: 'wrong.v1', stores: {} }), 'IMPORT_INVALID_FORMAT', 'Unsupported format rejected');
    await assertRejects(
      () => exportManager.previewImport({ format: 'saim.export.v1', stores: { conversations: [{ id: 'x', accessToken: 'tok' }] } }),
      'DB_SECURITY_VIOLATION',
      'Secret-bearing import rejected'
    );

    const incoming = {
      format: 'saim.export.v1',
      stores: {
        conversations: [
          { id: 'c_active', title: 'Downgraded Title', syncStatus: 'incomplete', contentHash: 'different_hash', updatedAt: 9999 },
          { id: 'c_new', title: 'Brand New Imported', syncStatus: 'complete', contentHash: 'hash_new', updatedAt: 4000 },
          { id: 'c_dup_hash', title: 'Duplicate Hash Copy', syncStatus: 'complete', contentHash: 'hash_active_1', updatedAt: 2000 },
        ],
        folders: [{ id: 'f_dup_slug', name: 'Work', slug: 'work' }],
        messages: [{ id: 'm_new', conversationId: 'c_new', orderIndex: 0, role: 'user', content: 'Imported msg' }],
      },
    };

    const preview = await exportManager.previewImport(JSON.stringify(incoming));
    assertEq(preview.newConversations, 1, '1 genuinely new conversation');
    assertEq(preview.duplicateIds, ['c_active'], 'Detects duplicate ID');
    assertEq(preview.duplicateHashes, ['c_dup_hash'], 'Detects duplicate contentHash');
    assertEq(preview.protectedCompleteIds, ['c_active'], 'Flags protected complete record');
    assertEq(preview.hasConflicts, true, 'Reports conflicts');

    // Requires BOTH userInitiated and confirmed
    await assertRejects(() => exportManager.importBackup(incoming, { userInitiated: false, confirmed: true }), 'EXPLICIT_ACTION_REQUIRED', 'Import requires userInitiated');
    await assertRejects(() => exportManager.importBackup(incoming, { userInitiated: true, confirmed: false }), 'CONFIRMATION_REQUIRED', 'Import requires confirmation');

    const mergeRes = await exportManager.importBackup(incoming, { userInitiated: true, confirmed: true, conflictPolicy: 'merge_newer' });
    assertEq(mergeRes.protectedCompleteIds, ['c_active'], 'Complete conversation protected even under merge_newer');
    assertEq(mergeRes.inserted.conversations, 2, 'New conversations inserted');
    assertEq(mergeRes.skipped.folders, 1, 'Duplicate folder slug skipped safely without crashing tx');
    assertEq((await database.get('conversations', 'c_active')).title, 'Active Eng Chat', 'Complete conversation untouched');
    assertEq((await database.get('conversations', 'c_active')).syncStatus, 'complete', 'syncStatus stayed complete');
    assert((await database.get('conversations', 'c_new')) !== null, 'c_new imported cleanly');

    await database.close();
  });

  await test('Service worker routes Export Center actions and restricts them to extension_page', async () => {
    const { database, sw, extSender, tabSender } = makeEnv(`EM_SW_${++seq}`);
    await seedData(database);

    for (const [type, payload] of [
      ['EXPORT_RUN', { format: 'json', userInitiated: true }],
      ['EXPORT_JOB_LIST', {}],
      ['IMPORT_PREVIEW', { data: { format: 'saim.export.v1', stores: {} } }],
      ['IMPORT_CONFIRM', { data: { format: 'saim.export.v1', stores: {} }, userInitiated: true, confirmed: true }],
    ]) {
      const denied = await sw.dispatchMessage(envelope(type, payload), tabSender);
      assert(!denied.ok && denied.error.code === 'FORBIDDEN_CONTEXT', `Content script blocked from ${type}`);
    }

    const expResp = await sw.dispatchMessage(
      envelope('EXPORT_RUN', { format: 'json', scope: 'active', userInitiated: true }),
      extSender
    );
    assert(expResp.ok && expResp.data.status === 'complete' && expResp.data.byteSize > 0, 'EXPORT_RUN ok');

    const jobsResp = await sw.dispatchMessage(envelope('EXPORT_JOB_LIST'), extSender);
    assert(jobsResp.ok && jobsResp.data.jobs.length === 1, 'EXPORT_JOB_LIST ok');

    const diagResp = await sw.dispatchMessage(envelope('EXPORT_DIAGNOSTICS', { userInitiated: true }), extSender);
    assert(diagResp.ok && diagResp.data.report.format === 'saim.diagnostics.v1', 'EXPORT_DIAGNOSTICS ok');

    const prevResp = await sw.dispatchMessage(
      envelope('IMPORT_PREVIEW', { data: { format: 'saim.export.v1', stores: { conversations: [{ id: 'sw_c1', title: 'Imported', syncStatus: 'complete' }] } } }),
      extSender
    );
    assert(prevResp.ok && prevResp.data.newConversations === 1, 'IMPORT_PREVIEW ok');

    const impResp = await sw.dispatchMessage(
      envelope('IMPORT_CONFIRM', {
        data: { format: 'saim.export.v1', stores: { conversations: [{ id: 'sw_c1', title: 'Imported', syncStatus: 'complete' }] } },
        userInitiated: true,
        confirmed: true,
      }),
      extSender
    );
    assert(impResp.ok && impResp.data.inserted.conversations === 1, 'IMPORT_CONFIRM ok');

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
  process.argv[1].endsWith('export-manager.test.js');

if (isCli) {
  const summary = await runExportManagerTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
