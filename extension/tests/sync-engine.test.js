/**
 * Step 10 Unit & Integration Test Suite — lib/sync-engine.js
 * Covers authorized destination & consent guards, secret rejection,
 * fingerprint/version/timestamp conflict detection, complete-record protection,
 * duplicate handling, pause/resume/cancel, transient retry with backoff,
 * auth/CAPTCHA/429 halts, interrupted-job & backup recovery, timestamp preservation,
 * and service worker saim.v1 routing/privileges.
 */
import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createSyncEngine, validateSyncSnapshot, computeRecordFingerprint } from '../lib/sync-engine.js';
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
  const settings = createSettingsManager(database);
  const sleepCalls = [];
  const syncEngine = createSyncEngine({
    database,
    settings,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });
  const rt = createMockRuntime('saim_ext_syn');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    syncEngine,
    runtime: rt.runtime,
    alarms,
  });
  const extSender = { id: 'saim_ext_syn', url: 'chrome-extension://saim_ext_syn/dashboard/dashboard.html' };
  const tabSender = { id: 'saim_ext_syn', tab: { id: 5, url: 'https://chatgpt.com/c/conv_5' }, url: 'https://chatgpt.com/c/conv_5' };
  return { database, settings, syncEngine, sleepCalls, sw, extSender, tabSender };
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

async function seedLocal(database, settings) {
  await database.add('folders', { id: 'f_local', name: 'Work', slug: 'work', color: '#0D9488' });
  await database.add('tags', { id: 't_local', label: 'Important', slug: 'important' });
  await database.add('conversations', {
    id: 'c_complete',
    title: 'Complete Thread',
    folderId: 'f_local',
    tagIds: ['t_local'],
    syncStatus: 'complete',
    contentHash: 'fp_complete_1',
    sourceCreatedAt: 1735000000000,
    sourceUpdatedAt: 1735000050000,
    createdAt: 1735000000000,
    updatedAt: 1735000050000,
  });
  await database.add('conversations', {
    id: 'c_partial',
    title: 'Local Draft Title',
    folderId: null,
    tagIds: [],
    syncStatus: 'incomplete',
    contentHash: 'fp_local_draft',
    sourceCreatedAt: 1735000100000,
    sourceUpdatedAt: 1735000150000,
    createdAt: 1735000100000,
    updatedAt: 1735000150000,
  });
  await database.add('prompts', {
    id: 'p1',
    title: 'Code Review',
    content: 'Review {{diff}}',
    category: 'Dev',
    version: 1,
    updatedAt: 1000,
  });
  await settings.updateSettings({ theme: { mode: 'dark' } });
}

export async function runSyncEngineTests() {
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

  await test('Enforces explicit user consent, authorized destination, and blocks secrets & weakened security settings', async () => {
    const { database, syncEngine } = makeEnv(`SYN_Guard_${++seq}`);

    await assertRejects(() => syncEngine.startSync({ userInitiated: false }), 'EXPLICIT_ACTION_REQUIRED', 'Blocks implicit sync');
    await assertRejects(() => syncEngine.startSync({ userInitiated: true }), 'SYNC_DESTINATION_NOT_CONFIGURED', 'Blocks sync without destination');

    await assertRejects(
      async () => syncEngine.configureDestination({ id: 'd1', authorized: false, userConsentConfirmed: true, pull: async () => ({}) }),
      'SYNC_NOT_AUTHORIZED',
      'Rejects unauthorized destination'
    );
    await assertRejects(
      async () => syncEngine.configureDestination({ id: 'd1', authorized: true, userConsentConfirmed: false, pull: async () => ({}) }),
      'SYNC_NOT_AUTHORIZED',
      'Rejects destination without user consent'
    );
    await assertRejects(
      async () => syncEngine.configureDestination({ id: 'd1', authorized: true, userConsentConfirmed: true, apiKey: 'secret', pull: async () => ({}) }),
      'DB_SECURITY_VIOLATION',
      'Rejects secret fields in destination config'
    );

    await assertRejects(
      async () => validateSyncSnapshot({ stores: { conversations: [{ id: 'c1', title: 'Bad', password: 'pw' }] } }),
      'DB_SECURITY_VIOLATION',
      'Rejects secret-bearing snapshot'
    );
    await assertRejects(
      async () => validateSyncSnapshot({ stores: { settings: [{ key: 'group:privacy', value: { localOnly: false } }] } }),
      'SETTINGS_SECURITY_LOCKED',
      'Rejects snapshot weakening privacy.localOnly'
    );

    await database.close();
  });

  await test('Detects conflicts via fingerprint/version/timestamp, protects complete records, and preserves date-wise timestamps', async () => {
    const { database, settings, syncEngine } = makeEnv(`SYN_Conf_${++seq}`);
    await seedLocal(database, settings);

    const sameFp = computeRecordFingerprint('tags', { id: 't_local', label: 'Important', slug: 'important' });
    assert(typeof sameFp === 'string' && sameFp.length > 0, 'Deterministic fingerprint generated');

    const remoteSnapshot = {
      stores: {
        conversations: [
          {
            id: 'c_complete',
            title: 'Downgraded Remote',
            syncStatus: 'incomplete',
            contentHash: 'fp_downgrade',
            sourceCreatedAt: 1735000000000,
            sourceUpdatedAt: 1735009999000,
          },
          {
            id: 'c_partial',
            title: 'Remote Complete Title',
            syncStatus: 'complete',
            contentHash: 'fp_remote_complete',
            sourceCreatedAt: 1735000100000,
            sourceUpdatedAt: 1735000250000,
          },
          {
            id: 'c_new',
            title: 'New Remote Thread',
            syncStatus: 'complete',
            contentHash: 'fp_new',
            sourceCreatedAt: 1735000300000,
            sourceUpdatedAt: 1735000350000,
          },
          {
            id: 'c_new',
            title: 'Duplicate Inside Snapshot',
            syncStatus: 'complete',
            contentHash: 'fp_new_dup',
          },
        ],
        folders: [{ id: 'f_dup_slug', name: 'Work', slug: 'work' }],
        tags: [
          { id: 't_local', label: 'Important', slug: 'important' }, // unchanged!
          { id: 't_new', label: 'Synced', slug: 'synced' },
        ],
        prompts: [
          {
            id: 'p1',
            title: 'Code Review v2',
            content: 'Review {{diff}} carefully',
            category: 'Dev',
            version: 2,
            updatedAt: 5000,
          },
        ],
        messages: [
          { id: 'm_new_1', conversationId: 'c_new', orderIndex: 0, role: 'user', createTime: 1735000310000, content: 'Dated msg' },
        ],
      },
    };

    const plan = await syncEngine.previewConflicts(remoteSnapshot);
    assertEq(plan.summary.unchangedCount, 1, 'Identical tag counted unchanged');
    assertEq(plan.summary.conflictCount, 3, 'Detects conflicts on c_complete, c_partial, and p1');
    assertEq(plan.protectedCompleteIds, ['c_complete'], 'Marks c_complete protected');
    assertEq(plan.summary.insertCount, 3, 'Queues c_new, f_dup_slug, t_new for insertion check');

    // Requires explicit user confirmation
    await assertRejects(
      () => syncEngine.resolveConflicts(plan, {}, { userInitiated: true, confirmed: false }),
      'CONFIRMATION_REQUIRED',
      'Refuses applying conflicts without confirmed: true'
    );

    const applied = await syncEngine.resolveConflicts(
      plan,
      {
        'conversations:c_complete': 'use_remote', // MUST still stay protected!
        'conversations:c_partial': 'use_remote',
        'prompts:p1': 'keep_local',
      },
      { userInitiated: true, confirmed: true }
    );

    assertEq(applied.protectedCompleteIds, ['c_complete'], 'Complete record downgrade blocked even on use_remote');
    assertEq(applied.slugConflicts.length, 1, 'Duplicate folder slug skipped gracefully without crashing tx');
    assertEq(applied.inserted, 2, 'Inserted c_new and t_new');
    assertEq(applied.messagesInserted, 1, 'Inserted linked dated message');
    assertEq(applied.updated, 1, 'Updated c_partial to complete');
    assertEq(applied.keptLocal, 2, 'Kept c_complete and p1 local');

    const cComplete = await database.get('conversations', 'c_complete');
    assertEq(cComplete.title, 'Complete Thread', 'Complete conversation untouched');
    assertEq(cComplete.syncStatus, 'complete', 'Complete status preserved');

    const cPartial = await database.get('conversations', 'c_partial');
    assertEq(cPartial.title, 'Remote Complete Title', 'Conflict resolved to remote');
    assertEq(cPartial.sourceCreatedAt, 1735000100000, 'sourceCreatedAt preserved');
    assertEq(cPartial.sourceUpdatedAt, 1735000250000, 'sourceUpdatedAt preserved');

    const cNew = await database.get('conversations', 'c_new');
    assertEq(cNew.title, 'New Remote Thread', 'First snapshot occurrence kept on dedupe');
    const msgNew = await database.get('messages', 'm_new_1');
    assertEq(msgNew.createTime, 1735000310000, 'Message timestamp kept intact');

    await database.close();
  });

  await test('Supports manual bidirectional sync, conflict pause, retry with backoff, and push', async () => {
    const { database, settings, syncEngine, sleepCalls } = makeEnv(`SYN_Run_${++seq}`);
    await seedLocal(database, settings);

    let pullCalls = 0;
    let pushedSnapshot = null;

    syncEngine.configureDestination({
      id: 'local_vault_1',
      label: 'Authorized Local Vault',
      type: 'local_file',
      authorized: true,
      userConsentConfirmed: true,
      pull: async () => {
        pullCalls += 1;
        if (pullCalls === 1) {
          const err = new Error('Transient read error');
          err.retryable = true;
          throw err;
        }
        return {
          snapshot: {
            stores: {
              conversations: [
                { id: 'c_partial', title: 'Newer Remote', syncStatus: 'complete', contentHash: 'fp_r2', sourceUpdatedAt: 9000 },
              ],
            },
          },
          nextCursor: 'rev_2',
        };
      },
      push: async ({ snapshot }) => {
        pushedSnapshot = snapshot;
        return { accepted: true };
      },
    });

    // Without confirmConflicts, pauses cleanly for review (never silently overwrites!)
    const paused = await syncEngine.startSync({
      userInitiated: true,
      direction: 'bidirectional',
      syncConfig: { maxRetries: 2, backoffBaseMs: 100, maxBackoffMs: 500 },
    });
    assertEq(paused.status, 'paused', 'Pauses safely when conflicts detected');
    assertEq(paused.awaitingConflictResolution, true, 'Flags awaitingConflictResolution');
    assertEq(pullCalls, 2, 'Retried transient error once');
    assertEq(sleepCalls, [100], 'Applied conservative exponential backoff delay');
    assertEq(pushedSnapshot, null, 'Did not push before conflict confirmation');

    // Resume with confirmed resolution
    const done = await syncEngine.resumeSync(paused.jobId, {
      userInitiated: true,
      confirmConflicts: true,
      resolutions: { 'conversations:c_partial': 'use_remote' },
      syncConfig: { maxRetries: 1, backoffBaseMs: 50 },
    });
    assertEq(done.status, 'complete', 'Resumed sync completed');
    assert(pushedSnapshot !== null && pushedSnapshot.stores.conversations.length === 2, 'Pushed clean validated snapshot');
    assertEq(done.job.cursor, 'rev_2', 'Saved cursor checkpoint preserved');

    await database.close();
  });

  await test('Halts immediately on auth/CAPTCHA/429 rate-limit and handles pause/cancel', async () => {
    const { database, syncEngine, sleepCalls } = makeEnv(`SYN_Halt_${++seq}`);

    for (const [code, status] of [
      ['AUTH_REQUIRED', 401],
      ['CAPTCHA_REQUIRED', 403],
      ['RATE_LIMITED', 429],
    ]) {
      let attempts = 0;
      syncEngine.configureDestination({
        id: `dest_${code}`,
        authorized: true,
        userConsentConfirmed: true,
        pull: async () => {
          attempts += 1;
          const err = new Error(`Halted: ${code}`);
          err.code = code;
          err.status = status;
          throw err;
        },
      });
      const res = await syncEngine.startSync({ userInitiated: true, direction: 'pull', syncConfig: { maxRetries: 3, backoffBaseMs: 50 } });
      assertEq(res.status, 'paused', `${code} pauses sync safely`);
      assertEq(res.haltedForSafety, true, `${code} sets haltedForSafety`);
      assertEq(attempts, 1, `${code} never retried or bypassed`);
    }
    assertEq(sleepCalls.length, 0, 'No retry backoff slept on safety halts');

    // Cooperative cancel during pull
    const jobId = 'syn_cancel_me';
    syncEngine.configureDestination({
      id: 'dest_slow',
      authorized: true,
      userConsentConfirmed: true,
      pull: async ({ signal }) => {
        syncEngine.cancelSync(jobId);
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        return { snapshot: { stores: {} } };
      },
    });
    const cancelled = await syncEngine.startSync({ userInitiated: true, jobId, direction: 'pull' });
    assertEq(cancelled.status, 'cancelled', 'Cancelled cleanly');

    await database.close();
  });

  await test('Supports interrupted-job recovery, retryJob, and backup-based recovery', async () => {
    const { database, settings, syncEngine } = makeEnv(`SYN_Rec_${++seq}`);
    await seedLocal(database, settings);

    // Capture recovery backup before any destructive change
    const backup = await syncEngine.createRecoveryBackup();
    await database.delete('prompts', 'p1');
    assertEq(await database.get('prompts', 'p1'), null, 'Prompt deleted locally');

    await assertRejects(
      () => syncEngine.restoreFromRecoveryBackup(backup, { userInitiated: true, confirmed: false }),
      'CONFIRMATION_REQUIRED',
      'Backup recovery requires explicit confirmation'
    );
    await syncEngine.restoreFromRecoveryBackup(backup, { userInitiated: true, confirmed: true });
    assert((await database.get('prompts', 'p1')) !== null, 'Prompt recovered from backup');

    // Simulate interrupted running sync job
    await database.add('syncJobs', { id: 'syn_crashed', mode: 'sync', status: 'running', direction: 'pull', cursor: 'rev_1', retryCount: 0 });
    const rec = await syncEngine.recoverInterruptedJobs();
    assertEq(rec.recoveredSyncJobCount, 1, 'Recovered running sync job');
    assertEq((await database.get('syncJobs', 'syn_crashed')).status, 'interrupted', 'Status moved to interrupted');

    syncEngine.configureDestination({
      id: 'dest_retry',
      authorized: true,
      userConsentConfirmed: true,
      pull: async () => ({ snapshot: { stores: {} }, nextCursor: 'rev_2' }),
    });
    const retried = await syncEngine.retryJob('syn_crashed', { userInitiated: true });
    assertEq(retried.status, 'complete', 'Interrupted job retried cleanly');
    assertEq(retried.job.retryCount, 1, 'Retry count incremented');

    await database.close();
  });

  await test('Service worker routes Sync Engine actions and restricts them to extension_page', async () => {
    const { database, settings, sw, extSender, tabSender } = makeEnv(`SYN_SW_${++seq}`);
    await seedLocal(database, settings);

    for (const [type, payload] of [
      ['SYNC_JOB_LIST', {}],
      ['SYNC_RECOVER_INTERRUPTED', {}],
      ['SYNC_PREVIEW_CONFLICTS', { snapshot: { stores: {} } }],
      ['SYNC_RESOLVE_CONFLICTS', { plan: { toInsert: [], conflicts: [] }, userInitiated: true, confirmed: true }],
    ]) {
      const denied = await sw.dispatchMessage(envelope(type, payload), tabSender);
      assert(!denied.ok && denied.error.code === 'FORBIDDEN_CONTEXT', `Content script blocked from ${type}`);
    }

    const previewResp = await sw.dispatchMessage(
      envelope('SYNC_PREVIEW_CONFLICTS', {
        snapshot: {
          stores: {
            conversations: [{ id: 'c_sw_new', title: 'Synced via SW', syncStatus: 'complete' }],
          },
        },
      }),
      extSender
    );
    assert(previewResp.ok && previewResp.data.summary.insertCount === 1, 'SYNC_PREVIEW_CONFLICTS ok');

    const resolveResp = await sw.dispatchMessage(
      envelope('SYNC_RESOLVE_CONFLICTS', {
        plan: previewResp.data,
        resolutions: {},
        userInitiated: true,
        confirmed: true,
      }),
      extSender
    );
    assert(resolveResp.ok && resolveResp.data.inserted === 1, 'SYNC_RESOLVE_CONFLICTS ok');

    const jobsResp = await sw.dispatchMessage(envelope('SYNC_JOB_LIST'), extSender);
    assert(jobsResp.ok && Array.isArray(jobsResp.data.jobs), 'SYNC_JOB_LIST ok');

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
  process.argv[1].endsWith('sync-engine.test.js');

if (isCli) {
  const summary = await runSyncEngineTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
