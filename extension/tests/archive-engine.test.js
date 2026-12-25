/**
 * Step 6 Unit Test Suite — lib/archive-engine.js
 */
import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createMediaManager } from '../lib/media-manager.js';
import { createArchiveEngine } from '../lib/archive-engine.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

function makeConvPayload(id, title, updatedAt, opts = {}) {
  return {
    id,
    title,
    create_time: updatedAt - 1000,
    update_time: updatedAt,
    isArchived: Boolean(opts.isArchived),
    messages: [
      { id: `${id}_m1`, role: 'user', content: `Question in ${id}`, create_time: updatedAt - 500 },
      {
        id: `${id}_m2`,
        role: 'assistant',
        content: opts.incomplete ? 'Half...' : `Answer in ${id}`,
        status: opts.incomplete ? 'in_progress' : 'finished_successfully',
        end_turn: !opts.incomplete,
        create_time: updatedAt,
        metadata: opts.attachments ? { attachments: opts.attachments } : undefined,
      },
    ],
  };
}

export async function runArchiveEngineTests() {
  const results = [];
  let seq = 0;

  function makeEnv(source) {
    const db = createDatabaseManager({ dbName: `ArchiveDB_${++seq}`, indexedDB: createMemoryIndexedDB() });
    const settings = createSettingsManager(db);
    const media = createMediaManager(db);
    const engine = createArchiveEngine({
      database: db,
      settings,
      mediaManager: media,
      source,
      sleep: async () => {},
    });
    return { db, settings, media, engine };
  }

  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
    }
  }

  await test('Scans active + archived conversations across multiple pages, deduplicates, and catalogs media', async () => {
    const calls = [];
    const source = {
      async listConversations({ isArchived, cursor }) {
        calls.push({ isArchived, cursor });
        if (!isArchived && !cursor) {
          return {
            items: [
              { id: 'c1', title: 'One', updatedAt: 1700001000000 },
              { id: 'c2', title: 'Two', updatedAt: 1700002000000 },
            ],
            nextCursor: 'p2',
            hasMore: true,
          };
        }
        if (!isArchived && cursor === 'p2') {
          return {
            items: [
              { id: 'c2', title: 'Two Dup', updatedAt: 1700002000000 }, // Duplicate across pages
              { id: 'c3', title: 'Three', updatedAt: 1700003000000 },
            ],
            nextCursor: null,
            hasMore: false,
          };
        }
        return {
          items: [{ id: 'c_arch', title: 'Old Archived', updatedAt: 1690000000000, isArchived: true }],
          nextCursor: null,
          hasMore: false,
        };
      },
      async fetchConversationDetail({ id, isArchived }) {
        return makeConvPayload(id, `Title ${id}`, isArchived ? 1690000000000 : 1700003000000, {
          isArchived,
          attachments: id === 'c1' ? [{ id: 'att_1', name: 'notes.txt', mimeType: 'text/plain', size: 120 }] : undefined,
        });
      },
    };

    const { db, media, engine } = makeEnv(source);
    const updates = [];
    const { job, progress } = await engine.startScan({
      mode: 'full',
      onProgress: (p) => updates.push(p),
    });

    assertEq(job.status, 'complete', 'Scan completed');
    assert(job.paginationComplete, 'Pagination finished cleanly');
    assertEq(job.scannedCount, 4, 'Deduplicated across pages (c1, c2, c3, c_arch)');
    assertEq(job.fetchedCount, 4, 'Fetched all 4 conversations');
    assertEq(job.archivedSupported, true, 'Archived phase detected as supported');
    assertEq(progress.percentEstimate, 100, '100% progress reported');
    assert(updates.length >= 4, 'Emitted incremental progress updates');
    assertEq(await db.count('conversations'), 4, 'All 4 persisted');
    assertEq((await media.listAll()).length, 1, 'Attachment cataloged in mediaAssets');
    await db.close();
  });

  await test('Never marks scan complete when pagination stops early (maxPages), and resumes from checkpoint', async () => {
    const source = {
      async listConversations({ isArchived, cursor }) {
        if (isArchived) return { items: [], nextCursor: null, hasMore: false };
        if (!cursor) {
          return { items: [{ id: 'p1_c1', updatedAt: 1700000001000 }], nextCursor: 'cursor_2', hasMore: true };
        }
        return { items: [{ id: 'p2_c1', updatedAt: 1700000002000 }], nextCursor: null, hasMore: false };
      },
      async fetchConversationDetail({ id }) {
        return makeConvPayload(id, id, 1700000002000);
      },
    };

    const { db, engine } = makeEnv(source);
    const first = await engine.startScan({ maxPages: 1, includeArchived: false });
    assertEq(first.job.status, 'paused', 'Stopped job must be paused');
    assert(!first.job.paginationComplete, 'Unfinished pagination must be false');
    assertEq(first.job.cursor, 'cursor_2', 'Saved exact checkpoint cursor');

    const resumed = await engine.resumeScan(first.job.id);
    assertEq(resumed.job.status, 'complete', 'Resumed scan finished cleanly');
    assert(resumed.job.paginationComplete, 'Pagination now complete');
    assertEq(await db.count('conversations'), 2, 'Both pages archived');
    await db.close();
  });

  await test('Incremental mode skips unchanged complete conversations and respects date filters', async () => {
    const fetched = [];
    const source = {
      async listConversations() {
        return {
          items: [
            { id: 'c_unchanged', updatedAt: 1700001000000 },
            { id: 'c_too_old', updatedAt: 1600000000000 },
            { id: 'c_updated', updatedAt: 1700005000000 },
          ],
          nextCursor: null,
          hasMore: false,
        };
      },
      async fetchConversationDetail({ id }) {
        fetched.push(id);
        return makeConvPayload(id, id, 1700005000000);
      },
    };

    const { db, engine } = makeEnv(source);
    await db.put('conversations', {
      id: 'c_unchanged',
      syncStatus: 'complete',
      sourceUpdatedAt: 1700001000000,
    });

    const { job } = await engine.startScan({
      mode: 'incremental',
      includeArchived: false,
      dateFrom: 1690000000000,
    });

    assertEq(job.status, 'complete', 'Incremental scan finished');
    assertEq(fetched, ['c_updated'], 'Only updated in-range conversation fetched');
    assertEq(job.skippedCount, 2, 'Skipped unchanged + out-of-range conversations');
    await db.close();
  });

  await test('Retries transient failures, records permanent failures as partial, and protects complete records', async () => {
    let attemptsFlaky = 0;
    const source = {
      async listConversations() {
        return {
          items: [
            { id: 'c_flaky', updatedAt: 1700001000000 },
            { id: 'c_fail', updatedAt: 1700002000000 },
            { id: 'c_protected', updatedAt: 1700003000000 },
            { id: 'c_incomplete_new', updatedAt: 1700004000000 },
          ],
          nextCursor: null,
          hasMore: false,
        };
      },
      async fetchConversationDetail({ id }) {
        if (id === 'c_flaky') {
          attemptsFlaky += 1;
          if (attemptsFlaky < 2) {
            const err = new Error('Temporary network hiccup');
            err.retryable = true;
            throw err;
          }
          return makeConvPayload(id, 'Recovered', 1700001000000);
        }
        if (id === 'c_fail') {
          const err = new Error('Permanent server failure');
          err.retryable = false;
          throw err;
        }
        if (id === 'c_protected' || id === 'c_incomplete_new') {
          return makeConvPayload(id, 'Cut off', 1700004000000, { incomplete: true });
        }
        return makeConvPayload(id, id, 1700001000000);
      },
    };

    const { db, engine } = makeEnv(source);
    await db.put('conversations', { id: 'c_protected', title: 'Complete Original', syncStatus: 'complete' });

    const { job } = await engine.startScan({
      mode: 'full',
      includeArchived: false,
      syncConfig: { maxRetries: 2, requestDelayMs: 0, backoffBaseMs: 0 },
    });

    assertEq(attemptsFlaky, 2, 'Transient error retried and recovered');
    assertEq(job.status, 'partial', 'Job with unrecovered failures marked partial (not complete)');
    assertEq(job.fetchedCount, 1, 'Flaky recovered');
    assertEq(job.failedItems.length, 1, 'Permanent failure recorded');
    assertEq(job.protectedCount, 1, 'Complete conversation protected from incomplete overwrite');
    assertEq(job.incompleteCount, 1, 'New incomplete conversation flagged incomplete');

    const preserved = await db.get('conversations', 'c_protected');
    assertEq(preserved.title, 'Complete Original', 'Original complete title untouched');
    assertEq((await db.get('conversations', 'c_incomplete_new')).syncStatus, 'incomplete', 'Incomplete flag preserved');
    await db.close();
  });

  await test('Halts immediately on auth/CAPTCHA/429 rate-limit without bypassing controls', async () => {
    let calls = 0;
    const source = {
      async listConversations() {
        calls += 1;
        const err = new Error('CAPTCHA required');
        err.code = 'CAPTCHA_REQUIRED';
        err.status = 403;
        throw err;
      },
      async fetchConversationDetail() {
        throw new Error('Should not be called');
      },
    };

    const { db, engine } = makeEnv(source);
    const { job } = await engine.startScan({
      mode: 'full',
      includeArchived: false,
      syncConfig: { maxRetries: 5, requestDelayMs: 0 },
    });
    assertEq(calls, 1, 'Never retries auth/CAPTCHA challenge');
    assertEq(job.status, 'paused', 'Paused safely');
    assertEq(job.lastError.code, 'CAPTCHA_REQUIRED', 'Honest error code stored');
    await db.close();
  });

  await test('Supports pause, cancel, fetchSelected, and crash recovery', async () => {
    let engineRef = null;
    const source = {
      async listConversations() {
        return {
          items: [{ id: 's1' }, { id: 's2' }],
          nextCursor: null,
          hasMore: false,
        };
      },
      async fetchConversationDetail({ id }) {
        if (id === 's1' && engineRef) {
          engineRef.cancel('cancel_job');
        }
        return makeConvPayload(id, id, 1700000000000);
      },
    };

    const { db, engine } = makeEnv(source);
    engineRef = engine;
    const cancelled = await engine.fetchSelected(['s1', 's2'], { jobId: 'cancel_job' });
    assertEq(cancelled.job.status, 'cancelled', 'Cancellation honored immediately');

    // Simulate crash left in running status
    await db.add('syncJobs', { id: 'stuck_job', status: 'running', mode: 'incremental', cursor: 'pg_9' });
    const rec = await engine.recoverInterruptedJobs();
    assertEq(rec.recoveredSyncJobCount, 1, 'Recovered stuck job');
    assertEq((await engine.getJob('stuck_job')).status, 'interrupted', 'Status transitioned safely');
    await db.close();
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('archive-engine.test.js');

if (isCli) {
  const summary = await runArchiveEngineTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
