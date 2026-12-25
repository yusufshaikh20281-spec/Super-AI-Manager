/**
 * Step 3 Automated Test Suite — Database & Settings Layer
 * Runs in BOTH Node.js (using memory-indexeddb.js) AND browsers (native IndexedDB).
 */

import {
  DB_NAME,
  DB_VERSION,
  STORE_NAMES,
  SCHEMA_DEFINITION,
  DatabaseError,
  createDatabaseManager,
} from '../lib/database.js';
import {
  DEFAULT_SETTINGS,
  createSettingsManager,
} from '../lib/settings.js';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${message}\n  Expected: ${e}\n  Actual:   ${a}`);
  }
}

async function assertRejectsCode(fn, expectedCode, message) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error(`${message} (expected error "${expectedCode}", but resolved)`);
  }
  if (caught.code !== expectedCode) {
    throw new Error(`${message} (expected code "${expectedCode}", got "${caught.code}": ${caught.message})`);
  }
}

export async function runDatabaseTests(indexedDBFactory) {
  const results = [];
  let seq = 0;

  const makeDb = (opts = {}) =>
    createDatabaseManager({
      dbName: opts.dbName ?? `TestDB_${++seq}`,
      version: opts.version ?? DB_VERSION,
      indexedDB: indexedDBFactory,
      migrations: opts.migrations,
    });

  async function test(name, fn) {
    const start = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - start });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - start, error: err.message });
    }
  }

  // 1. Initialization & concurrent open deduplication
  await test('Initialization opens SuperAIManagerDB v1 and deduplicates concurrent calls', async () => {
    const db = makeDb({ dbName: DB_NAME });
    const [conn1, conn2] = await Promise.all([db.open(), db.open()]);
    assert(conn1 === conn2, 'Concurrent open() calls must return the same DB handle');
    assertEqual(conn1.name, DB_NAME, 'Database name mismatch');
    assertEqual(conn1.version, DB_VERSION, 'Database version mismatch');
    assert(db.isOpen(), 'Database should report open');
    await db.close();
    assert(!db.isOpen(), 'Database should report closed after close()');
  });

  // 2. All 10 stores and exact indexes
  await test('Creates exactly 10 required object stores and all schema indexes', async () => {
    const db = makeDb();
    const conn = await db.open();
    assertEqual(STORE_NAMES.length, 10, 'STORE_NAMES must contain exactly 10 stores');
    assertEqual(conn.objectStoreNames.length, 10, 'DB must create exactly 10 object stores');
    for (const storeName of STORE_NAMES) {
      assert(conn.objectStoreNames.contains(storeName), `Missing store: ${storeName}`);
    }
    const integrity = await db.checkIntegrity();
    assert(integrity.healthy, `Expected clean schema integrity: ${JSON.stringify(integrity.issues)}`);
    for (const storeName of STORE_NAMES) {
      assertEqual(integrity.stores[storeName].missingIndexes, [], `Missing indexes on ${storeName}`);
      assertEqual(SCHEMA_DEFINITION[storeName].keyPath, storeName === 'settings' ? 'key' : 'id', `Unexpected keyPath for ${storeName}`);
    }
    await db.close();
  });

  // 3. Full CRUD operations across stores
  await test('Supports add, get, getAll, getByIndex, count, update, delete across all 10 stores', async () => {
    const db = makeDb();
    const now = Date.now();

    await db.add('folders', { id: 'fld_1', name: 'Engineering Notes', color: '#0D9488', sortOrder: 1 });
    await db.add('tags', { id: 'tag_1', label: 'Architecture' });
    await db.add('conversations', {
      id: 'conv_1',
      title: 'MV3 Blueprint',
      folderId: 'fld_1',
      syncStatus: 'complete',
      contentHash: 'hash_abc',
      isFavorite: true,
      createdAt: now - 1000,
      updatedAt: now,
    });
    await db.add('messages', {
      id: 'msg_1',
      conversationId: 'conv_1',
      role: 'user',
      content: 'Design a clean MV3 architecture',
      orderIndex: 0,
      createTime: now,
    });
    await db.add('prompts', {
      id: 'prm_1',
      title: 'Code Review',
      category: 'Engineering',
      template: 'Review {{file}}',
      isChain: false,
    });
    await db.add('promptHistory', { id: 'hist_1', promptId: 'prm_1', usedAt: now });
    await db.add('mediaAssets', { id: 'med_1', conversationId: 'conv_1', mimeType: 'image/png', sha256: 'deadbeef' });
    await db.add('settings', { key: 'custom:flag', value: true });
    await db.add('syncJobs', { id: 'job_1', status: 'complete', mode: 'manual', startedAt: now });
    await db.add('diagnostics', { id: 'diag_1', level: 'info', module: 'test', code: 'OK', timestamp: now });

    for (const s of STORE_NAMES) {
      assertEqual(await db.count(s), 1, `Expected 1 record in ${s}`);
    }

    const updatedConv = await db.update('conversations', 'conv_1', { title: 'MV3 Blueprint Updated', isPinned: true });
    assertEqual(updatedConv.title, 'MV3 Blueprint Updated', 'Updated title mismatch');
    assertEqual(updatedConv.isPinned, true, 'Updated pin mismatch');

    const msgs = await db.getByIndex('messages', 'conversationId', 'conv_1');
    assertEqual(msgs.length, 1, 'Index lookup on messages failed');

    const cascade = await db.deleteConversationCascade('conv_1');
    assertEqual(cascade, { deleted: true, messagesRemoved: 1, mediaRemoved: 1 }, 'Cascade delete mismatch');
    assertEqual(await db.count('conversations'), 0, 'Conversation should be deleted');
    assertEqual(await db.count('messages'), 0, 'Child message should be removed');
    assertEqual(await db.count('mediaAssets'), 0, 'Child media asset should be removed');

    await db.close();
  });

  // 4. Invalid inputs & security validation
  await test('Rejects invalid stores, bad field types, circular objects, and secret/token keys', async () => {
    const db = makeDb();
    await assertRejectsCode(() => db.get('nonexistent', '1'), 'DB_INVALID_STORE', 'Unknown store rejected');
    await assertRejectsCode(() => db.add('conversations', null), 'DB_VALIDATION_FAILED', 'Null record rejected');
    await assertRejectsCode(() => db.add('conversations', { id: '' }), 'DB_VALIDATION_FAILED', 'Empty id rejected');
    await assertRejectsCode(
      () => db.add('folders', { id: 'f1', name: 'Bad', color: 'not-a-hex' }),
      'DB_VALIDATION_FAILED',
      'Invalid folder color rejected'
    );
    await assertRejectsCode(
      () => db.add('messages', { id: 'm1', conversationId: 'c1', role: 'hacker' }),
      'DB_VALIDATION_FAILED',
      'Invalid message role rejected'
    );
    await assertRejectsCode(
      () => db.add('conversations', { id: 'c1', syncStatus: 'complete', accessToken: 'secret123' }),
      'DB_SECURITY_VIOLATION',
      'accessToken must be blocked'
    );
    await assertRejectsCode(
      () => db.add('settings', { key: 'bad', value: { nested: { password: 'pw' } } }),
      'DB_SECURITY_VIOLATION',
      'Nested password must be blocked'
    );
    await assertRejectsCode(
      () => db.add('diagnostics', { id: 'd1', meta: { cookie: 'sid=xyz' } }),
      'DB_SECURITY_VIOLATION',
      'Cookie field must be blocked'
    );

    const circular = { id: 'c_circ' };
    circular.self = circular;
    await assertRejectsCode(() => db.add('conversations', circular), 'DB_VALIDATION_FAILED', 'Circular object rejected');

    const badNum = { id: 'c_nan', updatedAt: Number.NaN };
    await assertRejectsCode(() => db.add('conversations', badNum), 'DB_VALIDATION_FAILED', 'NaN timestamp rejected');

    await db.close();
  });

  // 5. Duplicate prevention & duplicate detection
  await test('Prevents duplicate primary keys, duplicate unique slugs, and detects hash duplicates', async () => {
    const db = makeDb();
    await db.add('folders', { id: 'fld_1', name: 'Research' });
    await assertRejectsCode(
      () => db.add('folders', { id: 'fld_1', name: 'Research Copy' }),
      'DB_DUPLICATE_KEY',
      'Duplicate primary key rejected'
    );
    await assertRejectsCode(
      () => db.add('folders', { id: 'fld_2', name: '  research  ' }),
      'DB_DUPLICATE_KEY',
      'Duplicate normalized unique slug rejected'
    );

    await db.add('tags', { id: 't1', label: 'Important' });
    await assertRejectsCode(
      () => db.add('tags', { id: 't2', label: 'important' }),
      'DB_DUPLICATE_KEY',
      'Duplicate tag slug rejected'
    );

    await db.bulkPut('conversations', [
      { id: 'c1', contentHash: 'dup_hash', syncStatus: 'complete' },
      { id: 'c2', contentHash: 'dup_hash', syncStatus: 'complete' },
      { id: 'c3', contentHash: 'unique_hash', syncStatus: 'complete' },
    ]);
    const dups = await db.findDuplicates('conversations', 'contentHash');
    assertEqual(dups.length, 1, 'Expected 1 duplicate hash group');
    assertEqual(dups[0].keys.sort(), ['c1', 'c2'], 'Expected c1 and c2 flagged');

    await db.close();
  });

  // 6. Conversation integrity guard (never downgrade complete -> incomplete)
  await test('Refuses downgrading complete conversations with incomplete or partial payloads', async () => {
    const db = makeDb();
    await db.put('conversations', { id: 'c_guard', title: 'Full Chat', syncStatus: 'complete' });
    await assertRejectsCode(
      () => db.put('conversations', { id: 'c_guard', title: 'Cut Off', syncStatus: 'incomplete' }),
      'DB_INTEGRITY_GUARD',
      'Should block incomplete overwrite'
    );
    await assertRejectsCode(
      () => db.update('conversations', 'c_guard', { syncStatus: 'partial' }),
      'DB_INTEGRITY_GUARD',
      'Should block partial update downgrade'
    );
    const preserved = await db.get('conversations', 'c_guard');
    assertEqual(preserved.title, 'Full Chat', 'Original complete title must be preserved');
    assertEqual(preserved.syncStatus, 'complete', 'Original complete status must be preserved');
    await db.close();
  });

  // 7. Transaction failure & atomic rollback
  await test('Rolls back entire transaction when an operation fails mid-transaction', async () => {
    const db = makeDb();
    await db.add('conversations', { id: 'c_existing', syncStatus: 'complete' });

    await assertRejectsCode(
      () =>
        db.withTransaction('conversations', 'readwrite', async (tx) => {
          const store = tx.objectStore('conversations');
          store.put({ id: 'c_temp_1', syncStatus: 'complete', createdAt: 1, updatedAt: 1 });
          store.put({ id: 'c_temp_2', syncStatus: 'complete', createdAt: 1, updatedAt: 1 });
          throw new Error('Simulated crash mid-transaction');
        }),
      'DB_OPERATION_FAILED',
      'Simulated error must reject transaction'
    );

    assertEqual(await db.count('conversations'), 1, 'No partial records should commit after rollback');
    assert((await db.get('conversations', 'c_temp_1')) === null, 'Rolled-back record must not exist');
    assert((await db.get('conversations', 'c_existing')) !== null, 'Pre-existing record must remain intact');
    await db.close();
  });

  // 8. Safe migrations (v1 -> v2 preserves data; failed migration rolls back)
  await test('Applies v1 -> v2 migrations non-destructively and aborts cleanly on failure', async () => {
    const name = 'MigrationTestDB';
    const dbV1 = makeDb({ dbName: name, version: 1 });
    await dbV1.add('conversations', { id: 'c_v1', title: 'Legacy Chat', syncStatus: 'complete' });
    await dbV1.close();

    const dbV2 = makeDb({
      dbName: name,
      version: 2,
      migrations: {
        2(database, upgradeTx) {
          const convStore = upgradeTx.objectStore('conversations');
          if (!convStore.indexNames.contains('migrationTag')) {
            convStore.createIndex('migrationTag', 'migrationTag', { unique: false });
          }
          assert(database.objectStoreNames.contains('conversations'), 'v1 store preserved');
        },
      },
    });
    const migratedConn = await dbV2.open();
    assertEqual(migratedConn.version, 2, 'Should upgrade to version 2');
    const rec = await dbV2.get('conversations', 'c_v1');
    assertEqual(rec.title, 'Legacy Chat', 'Existing v1 data must survive upgrade untouched');
    await dbV2.close();

    // Failing v2 -> v3 migration must not destroy v2 data
    const dbV3Fail = makeDb({
      dbName: name,
      version: 3,
      migrations: {
        3() {
          throw new Error('Intentional migration failure');
        },
      },
    });
    await assertRejectsCode(() => dbV3Fail.open(), 'DB_MIGRATION_FAILED', 'Failed migration must reject cleanly');

    const dbV2Again = makeDb({ dbName: name, version: 2 });
    const afterFail = await dbV2Again.get('conversations', 'c_v1');
    assertEqual(afterFail.title, 'Legacy Chat', 'Data must stay intact after failed v3 migration');
    await dbV2Again.close();
  });

  // 9. Settings defaults, persistence, validation, security locks, and reset
  await test('Settings persist across reconnects, enforce validation & security locks, and reset safely', async () => {
    const name = 'SettingsTestDB';
    const db1 = makeDb({ dbName: name });
    const settings1 = createSettingsManager(db1);

    // Also add a conversation to ensure resetting settings never touches user data
    await db1.add('conversations', { id: 'c_safe', title: 'Keep Me', syncStatus: 'complete' });

    const defaults = await settings1.getSettings();
    assertEqual(defaults, DEFAULT_SETTINGS, 'Initial settings must match defaults');

    await settings1.updateSettings({
      theme: { mode: 'dark', accent: 'blue' },
      export: { defaultFormat: 'zip', branchScope: 'all' },
      sync: { mode: 'manual', concurrency: 2, maxRetries: 5, backoffBaseMs: 1000, maxBackoffMs: 20000 },
      privacy: { maxPromptHistory: 500 },
    });
    await db1.close();

    // Reopen fresh instance to verify persistence
    const db2 = makeDb({ dbName: name });
    const settings2 = createSettingsManager(db2);
    const loaded = await settings2.getSettings();
    assertEqual(loaded.theme.mode, 'dark', 'Theme mode persisted');
    assertEqual(loaded.export.defaultFormat, 'zip', 'Export format persisted');
    assertEqual(loaded.sync.concurrency, 2, 'Sync concurrency persisted');
    assertEqual(loaded.privacy.maxPromptHistory, 500, 'Privacy history cap persisted');

    // Invalid updates & security-locked invariants
    await assertRejectsCode(
      () => settings2.updateSettings({ theme: { mode: 'neon' } }),
      'SETTINGS_INVALID_VALUE',
      'Invalid theme enum rejected'
    );
    await assertRejectsCode(
      () => settings2.updateSettings({ sync: { concurrency: 99 } }),
      'SETTINGS_INVALID_VALUE',
      'Out-of-bounds concurrency rejected'
    );
    await assertRejectsCode(
      () => settings2.updateSettings({ sync: { backoffBaseMs: 5000, maxBackoffMs: 2000 } }),
      'SETTINGS_INVALID_VALUE',
      'maxBackoffMs < backoffBaseMs rejected'
    );
    await assertRejectsCode(
      () => settings2.updateSettings({ privacy: { localOnly: false } }),
      'SETTINGS_SECURITY_LOCKED',
      'localOnly security invariant locked'
    );
    await assertRejectsCode(
      () => settings2.updateSettings({ export: { escapeHtml: false } }),
      'SETTINGS_SECURITY_LOCKED',
      'escapeHtml security invariant locked'
    );

    const exported = await settings2.exportSettings();
    assertEqual(exported.format, 'saim.settings.v1', 'Settings export format valid');

    await settings2.resetSettings();
    const afterReset = await settings2.getSettings();
    assertEqual(afterReset, DEFAULT_SETTINGS, 'Settings reset restores defaults');
    assert((await db2.get('conversations', 'c_safe')) !== null, 'Resetting settings must NEVER touch conversations');

    await settings2.importSettings(exported);
    assertEqual((await settings2.getSetting('theme', 'mode')), 'dark', 'Settings import restores dark mode');

    await db2.close();
  });

  // 10. Database recovery & integrity diagnostics
  await test('Detects integrity issues and recovers interrupted running sync jobs without data loss', async () => {
    const db = makeDb();
    await db.add('conversations', { id: 'c1', folderId: 'missing_folder', syncStatus: 'complete' });
    await db.add('messages', { id: 'm_orphan', conversationId: 'missing_conv', role: 'user' });
    await db.add('syncJobs', { id: 'job_stuck', status: 'running', mode: 'incremental', cursor: 'page_4' });

    const beforeReport = await db.checkIntegrity();
    assert(!beforeReport.healthy, 'Expected unhealthy integrity report');
    const codes = beforeReport.issues.map((i) => i.code);
    assert(codes.includes('ORPHAN_MESSAGES'), 'Should detect orphan messages');
    assert(codes.includes('DANGLING_FOLDER_REF'), 'Should detect dangling folder references');
    assert(codes.includes('INTERRUPTED_SYNC_JOBS'), 'Should detect interrupted running sync jobs');

    const recovery = await db.recoverInterruptedOperations();
    assertEqual(recovery.recoveredSyncJobCount, 1, 'Should recover 1 stuck sync job');
    const job = await db.get('syncJobs', 'job_stuck');
    assertEqual(job.status, 'interrupted', 'Job status transitioned safely to interrupted');
    assertEqual(job.cursor, 'page_4', 'Job cursor must be preserved for resume');
    assert((await db.get('conversations', 'c1')) !== null, 'Recovery must never delete conversations');

    await db.close();
  });

  // 11. Backup & restore round-trip
  await test('Exports and merges saim.backup.v1 snapshots safely and rejects malformed backups', async () => {
    const dbSrc = makeDb();
    await dbSrc.add('folders', { id: 'fld_b', name: 'Backups' });
    await dbSrc.add('conversations', { id: 'conv_b', title: 'Archived Chat', folderId: 'fld_b', syncStatus: 'complete' });
    await dbSrc.add('prompts', { id: 'prm_b', title: 'Summary', category: 'Work' });
    const backup = await dbSrc.exportBackup();
    await dbSrc.close();

    const dbDst = makeDb();
    await dbDst.add('conversations', { id: 'conv_existing', title: 'Existing Chat', syncStatus: 'complete' });

    await assertRejectsCode(() => dbDst.importBackup({ bad: true }), 'DB_BACKUP_INVALID', 'Malformed backup rejected');

    await dbDst.importBackup(backup);
    assertEqual(await dbDst.count('conversations'), 2, 'Merge backup must preserve existing conversations');
    assertEqual(await dbDst.count('folders'), 1, 'Backup folder restored');
    assertEqual(await dbDst.count('prompts'), 1, 'Backup prompt restored');
    await dbDst.close();
  });

  // 12. Versioned error objects
  await test('DatabaseError produces safe serializable structured JSON', async () => {
    const err = new DatabaseError('DB_VALIDATION_FAILED', 'Bad record', {
      store: 'conversations',
      operation: 'add',
      retryable: false,
    });
    const json = err.toJSON();
    assertEqual(json.code, 'DB_VALIDATION_FAILED', 'Error code serialized');
    assertEqual(json.store, 'conversations', 'Store serialized');
    assertEqual(json.retryable, false, 'Retryable flag serialized');
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

// Direct Node.js CLI execution
const isNodeCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('database.test.js');

if (isNodeCli) {
  const { createMemoryIndexedDB } = await import('./helpers/memory-indexeddb.js');
  const summary = await runDatabaseTests(createMemoryIndexedDB());
  for (const r of summary.results) {
    const icon = r.status === 'PASS' ? 'PASS' : 'FAIL';
    console.log(`[${icon}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
