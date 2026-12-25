/**
 * Step 6 Unit Test Suite — lib/media-manager.js
 */
import { createDatabaseManager } from '../lib/database.js';
import {
  createMediaManager,
  sanitizeExportFileName,
  classifyMediaPointer,
  MEDIA_MANIFEST_FORMAT,
} from '../lib/media-manager.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}
async function assertRejectsCode(fn, code, msg) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) throw new Error(`${msg} (expected ${code})`);
  if (caught.code !== code) throw new Error(`${msg} (expected ${code}, got ${caught.code}: ${caught.message})`);
}

export async function runMediaManagerTests() {
  const results = [];
  let seq = 0;
  const makeEnv = () => {
    const db = createDatabaseManager({ dbName: `MediaDB_${++seq}`, indexedDB: createMemoryIndexedDB() });
    const media = createMediaManager(db);
    return { db, media };
  };

  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
    }
  }

  await test('Classifies private/expired/unsafe pointers honestly without faking downloadability', async () => {
    assert(!classifyMediaPointer('file-service://abc').downloadableHint, 'file-service pointer not freely downloadable');
    assert(!classifyMediaPointer('sediment://xyz').downloadableHint, 'sediment pointer not freely downloadable');
    assert(!classifyMediaPointer('http://example.com/img.png').downloadableHint, 'HTTP rejected');
    assert(!classifyMediaPointer('https://user:pass@example.com/img.png').downloadableHint, 'Embedded creds rejected');
    assert(!classifyMediaPointer('').downloadableHint, 'Missing pointer rejected');
    assert(classifyMediaPointer('https://cdn.example.com/a.png').downloadableHint, 'Public HTTPS marked hint');
  });

  await test('Sanitizes filenames against path traversal and stores media relationships', async () => {
    const { db, media } = makeEnv();
    assert(!sanitizeExportFileName('../../etc/passwd').includes('..'), 'Traversal neutralized');
    assert(!sanitizeExportFileName('dir/sub\\file:name?.png').includes('/'), 'Slashes neutralized');

    await db.add('conversations', { id: 'c1', syncStatus: 'complete' });
    await db.add('messages', { id: 'm1', conversationId: 'c1', role: 'user' });

    const saved = await media.catalogAsset({
      id: 'med_1',
      conversationId: 'c1',
      messageId: 'm1',
      fileName: '../report?.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      assetPointer: 'file-service://pdf_1',
    });

    assertEq(saved.status, 'cataloged', 'Private pointer remains cataloged (never fake downloaded)');
    assertEq(saved.assetType, 'file', 'MIME mapped to file');
    assert(!saved.fileName.includes('..'), 'Stored filename sanitized');
    assertEq((await media.listByConversation('c1')).length, 1, 'Conversation lookup works');
    assertEq((await media.listByMessage('m1')).length, 1, 'Message lookup works');

    // Verify downloaded status is never downgraded to cataloged on re-catalog
    await db.update('mediaAssets', 'med_1', { status: 'downloaded' });
    const recat = await media.catalogAsset({
      id: 'med_1',
      conversationId: 'c1',
      messageId: 'm1',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      assetPointer: 'file-service://pdf_1',
    });
    assertEq(recat.status, 'downloaded', 'Downloaded status preserved');
    await db.close();
  });

  await test('Detects duplicate media by SHA-256 and metadata fingerprint', async () => {
    const { db, media } = makeEnv();
    await media.catalogAssets([
      { id: 'd1', conversationId: 'c1', sha256: 'hash_same', fileName: 'a.png', mimeType: 'image/png' },
      { id: 'd2', conversationId: 'c2', sha256: 'hash_same', fileName: 'a_copy.png', mimeType: 'image/png' },
      { id: 'f1', conversationId: 'c1', assetPointer: 'file-service://same_ptr', mimeType: 'image/png' },
      { id: 'f2', conversationId: 'c2', assetPointer: 'file-service://same_ptr', mimeType: 'image/png' },
    ]);

    const dups = await media.findDuplicateMedia();
    assertEq(dups.length, 2, 'Found SHA-256 and fingerprint duplicate groups');
    assert(dups.some((g) => g.matchBy === 'sha256' && g.assetIds.length === 2), 'SHA-256 group detected');
    assert(dups.some((g) => g.matchBy === 'fingerprint' && g.assetIds.length === 2), 'Fingerprint group detected');
    await db.close();
  });

  await test('Detects missing/unavailable/orphaned media and generates deterministic export manifests', async () => {
    const { db, media } = makeEnv();
    await db.add('conversations', { id: 'c1', syncStatus: 'complete' });
    await db.add('messages', { id: 'm1', conversationId: 'c1', role: 'assistant' });

    await media.catalogAssets([
      { id: 'a1', conversationId: 'c1', messageId: 'm1', fileName: 'chart.png', mimeType: 'image/png', sizeBytes: 1000, assetPointer: 'file-service://1' },
      { id: 'a2', conversationId: 'c1', messageId: 'm1', fileName: 'chart.png', mimeType: 'image/png', sizeBytes: 2000, assetPointer: 'file-service://2' },
      { id: 'a3', conversationId: 'c_gone', messageId: 'm_gone', fileName: 'orphan.png', mimeType: 'image/png' },
    ]);
    await media.markUnavailable('a2', 'Signed URL expired');

    const missing = await media.detectMissingMedia();
    assert(missing.hasIssues, 'Missing report flags issues');
    assertEq(missing.unavailable, ['a2', 'a3'], 'Unavailable assets detected (explicit + missing pointer)');
    assertEq(missing.missingPointer, ['a3'], 'Missing pointer detected');
    assertEq(missing.orphaned, ['a3'], 'Orphaned asset detected');

    const manifest = await media.buildMediaManifest({ conversationIds: ['c1'] });
    assertEq(manifest.format, MEDIA_MANIFEST_FORMAT, 'Manifest format valid');
    assertEq(manifest.totalAssets, 2, 'Scoped to c1');
    assertEq(manifest.totalKnownBytes, 3000, 'Total known bytes summed');
    assertEq(manifest.countsByStatus.cataloged, 1, 'Cataloged count');
    assertEq(manifest.countsByStatus.unavailable, 1, 'Unavailable count');
    assert(manifest.assets[0].exportPath !== manifest.assets[1].exportPath, 'Duplicate filenames disambiguated in export paths');

    const integrity = await media.checkMediaIntegrity();
    assert(!integrity.healthy, 'Integrity reflects missing/orphan issues');
    await db.close();
  });

  await test('Guards temporary cleanup behind explicit confirmation and never deletes real assets', async () => {
    const { db, media } = makeEnv();
    await db.add('conversations', { id: 'c_keep', syncStatus: 'complete' });
    await db.add('messages', { id: 'm_keep', conversationId: 'c_keep', role: 'user' });

    await media.catalogAssets([
      { id: 'real_orphan', conversationId: 'c_missing', isTemporary: false, mimeType: 'image/png' },
      { id: 'temp_linked', conversationId: 'c_keep', messageId: 'm_keep', isTemporary: true, mimeType: 'image/png' },
      { id: 'temp_orphan', conversationId: 'c_missing', isTemporary: true, mimeType: 'image/png' },
    ]);

    await assertRejectsCode(
      () => media.cleanupUnreferencedTemporaryAssets({ confirmed: false }),
      'CONFIRMATION_REQUIRED',
      'Cleanup refused without confirmation'
    );

    const res = await media.cleanupUnreferencedTemporaryAssets({ confirmed: true });
    assertEq(res.removedCount, 1, 'Only unreferenced temporary asset removed');
    assertEq(res.removedIds, ['temp_orphan'], 'Exact orphan temp asset deleted');
    assert((await media.getAsset('real_orphan')) !== null, 'Non-temporary asset preserved');
    assert((await media.getAsset('temp_linked')) !== null, 'Linked temporary asset preserved');
    await db.close();
  });

  await test('Rejects invalid inputs and secret-bearing fields', async () => {
    const { db, media } = makeEnv();
    await assertRejectsCode(() => media.catalogAsset(null), 'MEDIA_INVALID_INPUT', 'Null rejected');
    await assertRejectsCode(
      () => media.catalogAsset({ id: 'm_sec', conversationId: 'c1', accessToken: 'tok_bad' }),
      'DB_SECURITY_VIOLATION',
      'Secret token blocked'
    );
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
  process.argv[1].endsWith('media-manager.test.js');

if (isCli) {
  const summary = await runMediaManagerTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
