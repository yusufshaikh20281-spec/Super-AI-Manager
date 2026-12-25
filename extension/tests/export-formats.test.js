/**
 * Step 9 Unit Test Suite — lib/export-formats.js
 * Covers JSON, CSV (RFC 4180 + formula neutralization), HTML (strict XSS escaping),
 * TXT, completeness summary honesty, path/filename sanitization, CRC-32,
 * and valid binary PKZIP creation & inspection.
 */
import {
  EXPORT_SCHEMA_FORMAT,
  buildExportCompletenessSummary,
  crc32,
  createZipArchive,
  csvEscapeCell,
  formatExportCsv,
  formatExportHtml,
  formatExportJson,
  formatExportTxt,
  inspectZipArchive,
  sanitizeDownloadFileName,
  sanitizeZipEntryPath,
  utf8ToBytes,
} from '../lib/export-formats.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}
function assertThrows(fn, expectedCode, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${msg} (expected throw ${expectedCode})`);
  if (expectedCode) assertEq(caught.code, expectedCode, `${msg} (wrong code)`);
}

function sampleDataset() {
  return {
    conversations: [
      {
        id: 'c1',
        title: 'Security <script>alert(1)</script> Review',
        syncStatus: 'complete',
        isArchived: false,
        folderId: 'f1',
        tagIds: ['t1'],
        modelSlug: 'gpt-4o',
      },
      {
        id: 'c2',
        title: 'Partial Thread',
        syncStatus: 'incomplete',
        isArchived: true,
        folderId: null,
        tagIds: [],
      },
    ],
    messages: [
      {
        id: 'm1',
        conversationId: 'c1',
        parentId: null,
        orderIndex: 0,
        role: 'user',
        branchId: 'main',
        isActiveBranch: true,
        isRegenerated: false,
        isEdited: true,
        createTime: 1735000000000,
        content: '=SUM(A1:A2), "quoted"\nline2',
      },
      {
        id: 'm2',
        conversationId: 'c1',
        parentId: 'm1',
        orderIndex: 1,
        role: 'assistant',
        branchId: 'alt_1',
        isActiveBranch: false,
        isRegenerated: true,
        isEdited: false,
        createTime: null,
        content: '',
        toolName: 'python',
        toolMetadata: { exitCode: 0 },
      },
      {
        id: 'm3',
        conversationId: 'c2',
        parentId: null,
        orderIndex: 0,
        role: 'assistant',
        branchId: 'main',
        isActiveBranch: true,
        createTime: null,
        content: undefined,
      },
    ],
    folders: [{ id: 'f1', name: 'Work <b>Ops</b>' }],
    tags: [{ id: 't1', label: 'Audit', slug: 'audit' }],
    prompts: [{ id: 'p1', title: 'Prompt <img src=x onerror=alert(1)>', category: 'Security', tags: ['xss'], content: 'Check {{target}}' }],
    promptHistory: [],
    mediaAssets: [
      { id: 'a1', conversationId: 'c1', messageId: 'm1', fileName: 'chart.png', mimeType: 'image/png', status: 'unavailable', availabilityNote: 'Expired link' },
    ],
    diagnostics: [],
  };
}

export async function runExportFormatsTests() {
  const results = [];

  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
    }
  }

  await test('Computes honest completeness summary and flags incomplete/unavailable records', () => {
    const ds = sampleDataset();
    const summary = buildExportCompletenessSummary(ds, {
      totalAssets: 1,
      includedLocalFiles: [],
      referenceOnlyAssetIds: [],
      unavailableAssetIds: ['a1'],
      missingPointerAssetIds: [],
    });
    assertEq(summary.isComplete, false, 'Never reports complete when incomplete conversation or unavailable media exists');
    assertEq(summary.incompleteConversationIds, ['c2'], 'Identifies incomplete conversation');
    assertEq(summary.media.unavailableCount, 1, 'Reports unavailable media count');

    const cleanSummary = buildExportCompletenessSummary(
      { conversations: [ds.conversations[0]], messages: [ds.messages[0]], folders: [], tags: [], prompts: [], mediaAssets: [] },
      { totalAssets: 0, includedLocalFiles: [], referenceOnlyAssetIds: [], unavailableAssetIds: [], missingPointerAssetIds: [] }
    );
    assertEq(cleanSummary.isComplete, true, 'Reports complete when all conversations and media checks pass');
  });

  await test('Formats JSON export preserving metadata, branches, tools, prompts, and incomplete flags', () => {
    const ds = sampleDataset();
    const jsonText = formatExportJson(ds, {
      exportedAt: 1735100000000,
      selection: { scope: 'all' },
      mediaReport: { totalAssets: 1, includedLocalFiles: [], referenceOnlyAssetIds: [], unavailableAssetIds: ['a1'], missingPointerAssetIds: [] },
    });
    const parsed = JSON.parse(jsonText);
    assertEq(parsed.format, EXPORT_SCHEMA_FORMAT, 'Correct export format identifier');
    assertEq(parsed.complete, false, 'Honest complete=false flag');
    assertEq(parsed.stores.conversations.length, 2, 'Conversations preserved');
    assertEq(parsed.stores.messages.length, 3, 'Messages preserved');
    assertEq(parsed.stores.prompts.length, 1, 'Prompts preserved');
    assertEq(parsed.stores.messages[1].isRegenerated, true, 'Regenerated flag preserved');
    assertEq(parsed.stores.messages[1].toolName, 'python', 'Tool metadata preserved');
  });

  await test('Formats CSV with RFC 4180 quoting, formula neutralization, and missing vs empty distinction', () => {
    assertEq(csvEscapeCell('=CMD()'), "'=CMD()", 'Formula prefix neutralized');
    assertEq(csvEscapeCell('a,"b"\nc'), '"a,""b""\nc"', 'Quotes and newlines escaped RFC 4180');

    const csv = formatExportCsv(sampleDataset());
    const rows = csv.split('\r\n');
    assert(rows[0].startsWith('conversationId,conversationTitle,conversationSyncStatus'), 'Header row present');
    assert(csv.includes('"\'=SUM(A1:A2), ""quoted""\nline2"'), 'Formula cell neutralized and quoted properly');
    assert(csv.includes(',missing,empty,'), 'Empty content distinguished from missing content with missing timestamp');
    assert(csv.includes(',missing,missing,'), 'Missing content marked missing');
    assert(csv.includes('chart.png [unavailable]'), 'Media reference preserved in CSV');
  });

  await test('Formats HTML with strict XSS escaping, zero scripts, and incomplete warning banner', () => {
    const html = formatExportHtml(sampleDataset(), {
      exportedAt: 1735100000000,
      mediaReport: { totalAssets: 1, includedLocalFiles: [], referenceOnlyAssetIds: [], unavailableAssetIds: ['a1'], missingPointerAssetIds: [] },
    });
    assert(!html.includes('<script>'), 'No unescaped script tags anywhere');
    assert(!html.includes('<img src=x'), 'No unescaped img tag from prompt title');
    assert(!html.includes('<b>Ops</b>'), 'Folder name escaped');
    assert(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Title XSS escaped');
    assert(html.includes('Incomplete export notice:'), 'Incomplete banner shown');
    assert(html.includes('alt branch') && html.includes('regenerated') && html.includes('edited'), 'Message flags shown');
    assert(html.includes('[content missing]') && html.includes('[empty content]'), 'Missing vs empty distinguished');
  });

  await test('Formats TXT transcript preserving metadata, flags, media notes, and prompts', () => {
    const txt = formatExportTxt(sampleDataset(), { exportedAt: 1735100000000 });
    assert(txt.includes('Completeness: INCOMPLETE'), 'Honest TXT completeness header');
    assert(txt.includes('alt-branch, regenerated, tool:python'), 'Message flags included');
    assert(txt.includes('MEDIA REFERENCES:') && txt.includes('Expired link'), 'Media note included');
    assert(txt.includes('PROMPT LIBRARY') && txt.includes('Check {{target}}'), 'Prompts section included');
  });

  await test('Sanitizes filenames, blocks path traversal, verifies CRC-32, and builds valid binary PKZIP', () => {
    assert(!sanitizeDownloadFileName('../../etc/passwd').includes('..'), 'Traversal dots stripped');
    assert(!sanitizeDownloadFileName('../../etc/passwd').includes('/'), 'Path separators stripped');
    assertEq(sanitizeDownloadFileName('CON.txt'), '_CON.txt', 'Windows reserved name prefixed');
    assertThrows(() => sanitizeZipEntryPath('../evil.txt'), 'EXPORT_INVALID_PATH', 'Rejects parent traversal in ZIP path');
    assertThrows(() => sanitizeZipEntryPath('/abs/path.txt'), 'EXPORT_INVALID_PATH', 'Rejects absolute ZIP path');
    assertEq(sanitizeZipEntryPath('media\\conv 1\\pic.png'), 'media/conv 1/pic.png', 'Normalizes Windows separators');

    // Known IEEE CRC-32 test vector: "123456789" -> 0xCBF43926
    assertEq(crc32(utf8ToBytes('123456789')), 0xcbf43926, 'CRC-32 matches IEEE 802.3 vector');

    const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zip = createZipArchive([
      { path: 'exports/archive.json', data: '{"hello":"world"}' },
      { path: 'media/c1/test.png', data: binary },
    ]);

    // Check PKZIP magic signatures: local header (PK\x03\x04) and EOCD (PK\x05\x06)
    assertEq([zip[0], zip[1], zip[2], zip[3]], [0x50, 0x4b, 0x03, 0x04], 'Starts with PK local header');
    const eocdView = new DataView(zip.buffer, zip.byteLength - 22, 22);
    assertEq(eocdView.getUint32(0, true), 0x06054b50, 'Ends with EOCD signature');
    assertEq(eocdView.getUint16(10, true), 2, 'EOCD reports 2 entries');

    const inspected = inspectZipArchive(zip);
    assertEq(inspected.map((e) => e.path), ['exports/archive.json', 'media/c1/test.png'], 'Inspected entries match');
    assertEq(Array.from(inspected[1].data), Array.from(binary), 'Binary entry round-trips identically');

    assertThrows(
      () => createZipArchive([{ path: 'a.txt', data: '1' }, { path: 'a.txt', data: '2' }]),
      'EXPORT_DUPLICATE_PATH',
      'Rejects duplicate ZIP entry paths'
    );
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('export-formats.test.js');

if (isCli) {
  const summary = await runExportFormatsTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
