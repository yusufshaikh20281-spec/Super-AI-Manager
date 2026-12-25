/**
 * Step 5 Unit Test Suite — lib/conversation-parser.js
 */
import {
  parseConversation,
  persistParsedConversation,
  normalizeTimestamp,
  escapeHtml,
} from '../lib/conversation-parser.js';
import { createDatabaseManager } from '../lib/database.js';
import { createMemoryIndexedDB } from './helpers/memory-indexeddb.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}
function assertThrowsCode(fn, code, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) throw new Error(`${msg} (expected ${code}, did not throw)`);
  if (caught.code !== code) throw new Error(`${msg} (expected ${code}, got ${caught.code}: ${caught.message})`);
}

export async function runParserTests() {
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

  await test('Parses simple conversation and persists atomically to SuperAIManagerDB', async () => {
    const parsed = parseConversation({
      id: 'conv_simple',
      title: 'Quick Question',
      create_time: 1700000000,
      update_time: 1700000060,
      messages: [
        { id: 'm1', role: 'user', content: 'What is IndexedDB?', create_time: 1700000001 },
        { id: 'm2', role: 'assistant', content: 'A transactional browser database.', create_time: 1700000010, end_turn: true },
      ],
    });

    assertEq(parsed.conversation.syncStatus, 'complete', 'Simple conversation is complete');
    assertEq(parsed.conversation.sourceCreatedAt, 1700000000000, 'Seconds converted to ms');
    assertEq(parsed.messages.length, 2, 'Two messages extracted');
    assertEq(parsed.messages[0].orderIndex, 0, 'Order index 0');
    assertEq(parsed.messages[1].orderIndex, 1, 'Order index 1');
    assertEq(parsed.messages[1].parentId, 'm1', 'Parent relationship preserved');

    const db = createDatabaseManager({ dbName: 'ParserPersistTest', indexedDB: createMemoryIndexedDB() });
    const saved = await persistParsedConversation(db, parsed);
    assertEq(saved.messagesSaved, 2, 'Two messages persisted');
    assertEq(await db.count('conversations'), 1, 'Conversation stored');
    assertEq(await db.count('messages'), 2, 'Messages stored');
    await db.close();
  });

  await test('Parses multi-message mapping graph, preserves branch order, and detects edits & regenerations', async () => {
    const mapping = {
      root: { id: 'root', message: null, parent: null, children: ['u1', 'u1_edit'] },
      u1: {
        id: 'u1',
        parent: 'root',
        children: ['a1_old', 'a1_new'],
        message: {
          id: 'u1',
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Original prompt'] },
          create_time: 1700000100,
          status: 'finished_successfully',
        },
      },
      u1_edit: {
        id: 'u1_edit',
        parent: 'root',
        children: [],
        message: {
          id: 'u1_edit',
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Edited prompt'] },
          create_time: 1700000150,
          status: 'finished_successfully',
        },
      },
      a1_old: {
        id: 'a1_old',
        parent: 'u1',
        children: [],
        message: {
          id: 'a1_old',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['First draft reply'] },
          create_time: 1700000110,
          status: 'finished_successfully',
          end_turn: true,
        },
      },
      a1_new: {
        id: 'a1_new',
        parent: 'u1',
        children: ['tool1'],
        message: {
          id: 'a1_new',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Regenerated reply'] },
          create_time: 1700000120,
          status: 'finished_successfully',
          end_turn: true,
        },
      },
      tool1: {
        id: 'tool1',
        parent: 'a1_new',
        children: [],
        message: {
          id: 'tool1',
          author: { role: 'tool', name: 'python' },
          content: { content_type: 'execution_output', text: '42' },
          create_time: 1700000125,
          status: 'finished_successfully',
        },
      },
    };

    const parsed = parseConversation({
      id: 'conv_branch',
      title: 'Branching Test',
      current_node: 'tool1',
      mapping,
    });

    assertEq(parsed.conversation.syncStatus, 'complete', 'Complete mapping graph');
    assert(parsed.conversation.hasBranches, 'Branches detected');
    assert(parsed.conversation.hasRegenerations, 'Regenerations detected');
    assert(parsed.conversation.hasEdits, 'Edits detected');
    assert(parsed.conversation.hasToolMessages, 'Tool message detected');

    const byId = new Map(parsed.messages.map((m) => [m.id, m]));
    assertEq(byId.get('a1_new').branchId, 'main', 'Active reply on main branch');
    assert(byId.get('a1_new').isActiveBranch === true, 'Active flag true');
    assert(byId.get('a1_old').isActiveBranch === false, 'Old reply on alternate branch');
    assert(byId.get('a1_old').branchId.startsWith('branch_'), 'Alternate branch ID assigned');
    assert(byId.get('a1_old').isRegenerated && byId.get('a1_new').isRegenerated, 'Both sibling assistant replies flagged regenerated');
    assertEq(byId.get('a1_new').regenerationCount, 2, 'Regeneration count is 2');
    assert(byId.get('u1').isEdited && byId.get('u1_edit').isEdited, 'Sibling user turns flagged edited');
    assert(byId.get('tool1').isToolMessage && byId.get('tool1').toolName === 'python', 'Tool metadata extracted');
  });

  await test('Preserves missing timestamps as null and distinguishes missing vs empty content', async () => {
    const parsed = parseConversation({
      id: 'conv_nulls',
      messages: [
        { id: 'm_missing', role: 'user', content: null },
        { id: 'm_empty', role: 'assistant', content: '' },
      ],
    });

    assertEq(parsed.conversation.sourceCreatedAt, null, 'Missing conversation createTime stays null');
    assertEq(parsed.messages[0].createTime, null, 'Missing message createTime stays null');
    assertEq(parsed.messages[0].contentState, 'missing', 'Null content flagged missing');
    assertEq(parsed.messages[0].content, null, 'Null content remains null');
    assertEq(parsed.messages[1].contentState, 'empty', 'Empty string content flagged empty');
    assertEq(parsed.messages[1].content, '', 'Empty string remains empty string');
    assertEq(normalizeTimestamp('2026-01-15T10:00:00Z'), Date.parse('2026-01-15T10:00:00Z'), 'ISO timestamp parsed');
    assertEq(normalizeTimestamp(undefined), null, 'Undefined timestamp returns null');
  });

  await test('Detects duplicate message IDs and duplicate content under same parent', async () => {
    const parsed = parseConversation({
      id: 'conv_dups',
      messages: [
        { id: 'm1', role: 'user', parentId: null, content: 'Same text' },
        { id: 'm1', role: 'user', parentId: null, content: 'Duplicate ID ignored' },
        { id: 'm2', role: 'user', parentId: null, content: 'Same text' },
      ],
    });
    assertEq(parsed.messages.length, 2, 'Duplicate ID deduplicated');
    assert(parsed.meta.duplicates.some((d) => d.type === 'duplicate_message_id'), 'Duplicate ID logged');
    assert(parsed.meta.duplicates.some((d) => d.type === 'duplicate_content'), 'Duplicate content logged');
  });

  await test('Extracts attachments, multimodal image pointers, and preserves unknown content safely', async () => {
    const parsed = parseConversation({
      id: 'conv_media',
      title: 'Multimodal Chat',
      messages: [
        {
          id: 'm_img',
          role: 'user',
          content: {
            content_type: 'multimodal_text',
            parts: [
              'Analyze this screenshot',
              { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file_img_01', width: 1280, height: 720, size_bytes: 54321 },
              { content_type: 'custom_widget_v2', widgetId: 'w_9', label: 'Chart' },
            ],
          },
          metadata: {
            attachments: [{ id: 'file_pdf_01', name: 'spec.pdf', mimeType: 'application/pdf', size: 12000 }],
          },
        },
      ],
    });

    assertEq(parsed.mediaAssets.length, 2, 'Extracted 1 image pointer + 1 file attachment');
    assert(parsed.conversation.hasMultimodal, 'Conversation flagged multimodal');
    assert(parsed.conversation.hasAttachments, 'Conversation flagged with attachments');
    assert(parsed.conversation.hasUnknownContent, 'Unknown block preserved and flagged');
    assertEq(parsed.messages[0].rawContentMeta[0].contentType, 'custom_widget_v2', 'Unknown block raw meta kept');
  });

  await test('Flags incomplete conversations accurately and refuses overwriting complete DB records', async () => {
    const broken = parseConversation({
      id: 'conv_inc',
      current_node: 'missing_node',
      mapping: {
        m1: { id: 'm1', parent: 'ghost_parent', children: [], message: { id: 'm1', author: { role: 'assistant' }, status: 'in_progress', content: 'Cut off...' } },
      },
    });
    assertEq(broken.conversation.syncStatus, 'incomplete', 'Marked incomplete');
    assert(broken.meta.incompleteReasons.includes('MISSING_CURRENT_NODE'), 'Missing current_node flagged');
    assert(broken.meta.incompleteReasons.includes('BROKEN_PARENT_LINK'), 'Broken parent flagged');
    assert(broken.meta.incompleteReasons.includes('MESSAGE_STATUS_INCOMPLETE'), 'in_progress status flagged');

    // Attempt overwriting complete conversation in DB
    const db = createDatabaseManager({ dbName: 'ParserGuardDB', indexedDB: createMemoryIndexedDB() });
    await db.put('conversations', { id: 'conv_inc', title: 'Full Saved', syncStatus: 'complete' });
    let guardErr = null;
    try {
      await persistParsedConversation(db, broken);
    } catch (err) {
      guardErr = err;
    }
    assert(guardErr && guardErr.code === 'DB_INTEGRITY_GUARD', 'Complete conversation protected from incomplete overwrite');
    await db.close();
  });

  await test('Handles empty conversations, invalid inputs, secret blocking, and unsafe markup escaping', async () => {
    const empty = parseConversation({ id: 'conv_empty', title: '', messages: [] });
    assert(empty.conversation.isEmpty, 'Empty flag true');
    assertEq(empty.conversation.syncStatus, 'complete', 'Explicit empty conversation is valid complete');
    assertEq(empty.conversation.titleStatus, 'empty', 'Empty title distinguished from missing');

    assertThrowsCode(() => parseConversation(null), 'PARSER_INVALID_INPUT', 'Null rejected');
    assertThrowsCode(() => parseConversation({ title: 'No ID' }), 'PARSER_INVALID_INPUT', 'Missing id rejected');
    assertThrowsCode(
      () => parseConversation({ id: 'c_sec', accessToken: 'secret', messages: [] }),
      'DB_SECURITY_VIOLATION',
      'Secret-bearing payload rejected'
    );

    const xss = parseConversation({
      id: 'conv_xss',
      messages: [{ id: 'm1', role: 'user', content: '<script>alert(1)</script>\u0000Hello' }],
    });
    assert(xss.messages[0].hasUnsafeMarkupPattern, 'Unsafe markup pattern flagged');
    assert(!xss.messages[0].content.includes('\u0000'), 'Null byte stripped');
    assertEq(escapeHtml('<script>"x"</script>'), '&lt;script&gt;&quot;x&quot;&lt;/script&gt;', 'HTML escaped safely');
  });

  await test('Parses large conversations (2,500 messages) iteratively without stack overflow', async () => {
    const count = 2500;
    const mapping = {};
    for (let i = 0; i < count; i++) {
      const id = `n_${i}`;
      mapping[id] = {
        id,
        parent: i === 0 ? null : `n_${i - 1}`,
        children: i === count - 1 ? [] : [`n_${i + 1}`],
        message: {
          id,
          author: { role: i % 2 === 0 ? 'user' : 'assistant' },
          content: { content_type: 'text', parts: [`Message #${i}`] },
          create_time: 1700000000 + i,
          status: 'finished_successfully',
        },
      };
    }
    const parsed = parseConversation({
      id: 'conv_large',
      title: 'Large Thread',
      current_node: `n_${count - 1}`,
      mapping,
    });
    assertEq(parsed.messages.length, count, 'All 2,500 messages parsed');
    assertEq(parsed.messages[0].id, 'n_0', 'First message preserved');
    assertEq(parsed.messages[count - 1].orderIndex, count - 1, 'Last orderIndex exact');
    assertEq(parsed.conversation.syncStatus, 'complete', 'Large thread marked complete');
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('conversation-parser.test.js');

if (isCli) {
  const summary = await runParserTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
