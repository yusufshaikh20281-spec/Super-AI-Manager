/**
 * Step 7 Unit & Integration Test Suite — lib/conversation-manager.js
 * Covers conversation listing, search, sorting, filtering, pagination,
 * details retrieval, folder/tag CRUD, pinning/favorites/archiving,
 * atomic bulk operations, error rollback, scale, and service worker routing.
 */
import { createDatabaseManager } from '../lib/database.js';
import { createSettingsManager } from '../lib/settings.js';
import { createConversationManager } from '../lib/conversation-manager.js';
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
  if (expectedCode) {
    assertEq(caught.code, expectedCode, `${msg} (wrong error code)`);
  }
  return caught;
}

function makeEnv(dbName) {
  const idb = createMemoryIndexedDB();
  const database = createDatabaseManager({ dbName, indexedDB: idb });
  const settings = createSettingsManager(database);
  const manager = createConversationManager(database);
  const rt = createMockRuntime('saim_ext_mgr');
  const alarms = { onAlarm: createMockEventEmitter() };
  const sw = createServiceWorkerController({
    database,
    settings,
    conversationManager: manager,
    runtime: rt.runtime,
    alarms,
  });
  const extSender = { id: 'saim_ext_mgr', url: 'chrome-extension://saim_ext_mgr/dashboard/dashboard.html' };
  const tabSender = {
    id: 'saim_ext_mgr',
    tab: { id: 11, url: 'https://chatgpt.com/c/conv_11' },
    url: 'https://chatgpt.com/c/conv_11',
  };
  return { database, settings, manager, sw, extSender, tabSender };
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

async function seedSampleData(database) {
  await database.add('folders', { id: 'f_work', name: 'Work', slug: 'work', color: '#0D9488', parentId: null, sortOrder: 0 });
  await database.add('folders', { id: 'f_research', name: 'Research', slug: 'research', color: '#2563EB', parentId: 'f_work', sortOrder: 1 });

  await database.add('tags', { id: 't_code', label: 'Code Review', slug: 'code-review', color: '#7C3AED' });
  await database.add('tags', { id: 't_sql', label: 'SQL', slug: 'sql', color: '#D97706' });
  await database.add('tags', { id: 't_design', label: 'UI Design', slug: 'ui-design', color: '#DB2777' });

  const convs = [
    {
      id: 'c1',
      title: 'Beta Architecture Notes',
      folderId: 'f_work',
      tagIds: ['t_code'],
      modelSlug: 'gpt-4o',
      isArchived: false,
      isFavorite: true,
      isPinned: false,
      syncStatus: 'complete',
      sourceCreatedAt: 1000,
      sourceUpdatedAt: 5000,
      createdAt: 1000,
      updatedAt: 5000,
    },
    {
      id: 'c2',
      title: 'Alpha Quick Script',
      folderId: 'f_work',
      tagIds: ['t_code', 't_sql'],
      modelSlug: 'gpt-4o-mini',
      isArchived: false,
      isFavorite: false,
      isPinned: true,
      syncStatus: 'complete',
      sourceCreatedAt: 3000,
      sourceUpdatedAt: 2000,
      createdAt: 3000,
      updatedAt: 2000,
    },
    {
      id: 'c3',
      title: 'Gamma Archived Thread',
      folderId: 'f_research',
      tagIds: ['t_design'],
      modelSlug: 'o1-preview',
      isArchived: true,
      isFavorite: false,
      isPinned: false,
      syncStatus: 'incomplete',
      sourceCreatedAt: 2000,
      sourceUpdatedAt: 4000,
      createdAt: 2000,
      updatedAt: 4000,
    },
    {
      id: 'c4',
      title: 'Delta Unfiled Ideas',
      folderId: null,
      tagIds: [],
      modelSlug: 'gpt-4o',
      isArchived: false,
      isFavorite: false,
      isPinned: false,
      syncStatus: 'pending',
      sourceCreatedAt: 4000,
      sourceUpdatedAt: 3000,
      createdAt: 4000,
      updatedAt: 3000,
    },
  ];
  for (const c of convs) await database.add('conversations', c);

  await database.add('messages', { id: 'm1', conversationId: 'c1', role: 'user', orderIndex: 0, content: 'Inspect IndexedDB schema', isActiveBranch: true });
  await database.add('messages', { id: 'm2', conversationId: 'c1', role: 'assistant', orderIndex: 1, content: 'Old regenerated branch reply', isActiveBranch: false });
  await database.add('messages', { id: 'm3', conversationId: 'c1', role: 'assistant', orderIndex: 2, content: 'Final active reply with secretphrase', isActiveBranch: true });
  await database.add('messages', { id: 'm4', conversationId: 'c4', role: 'user', orderIndex: 0, content: 'Another note mentioning secretphrase', isActiveBranch: true });

  await database.add('mediaAssets', { id: 'ma1', conversationId: 'c1', messageId: 'm3', mimeType: 'image/png', fileName: 'diagram.png', status: 'cataloged' });
  await database.add('mediaAssets', { id: 'ma2', conversationId: 'c3', messageId: null, mimeType: 'image/jpeg', fileName: 'sketch.jpg', status: 'cataloged' });
}

export async function runConversationManagerTests() {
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

  await test('Lists, sorts (updatedAt, createdAt, title, pinFirst), and paginates conversations', async () => {
    const { database, manager } = makeEnv(`CM_List_${++seq}`);
    await seedSampleData(database);

    // Default: updatedAt desc, pinFirst true -> c2 (pinned) first, then c1 (5000), c3 (4000), c4 (3000)
    const def = await manager.listConversations();
    assertEq(def.items.map((c) => c.id), ['c2', 'c1', 'c3', 'c4'], 'Default pinned-first updatedAt desc order');
    assertEq(def.pagination, { page: 1, pageSize: 50, totalItems: 4, totalPages: 1, hasNextPage: false, hasPrevPage: false }, 'Pagination metadata');

    // Disable pinFirst, sort by createdAt asc -> c1 (1000), c3 (2000), c2 (3000), c4 (4000)
    const byCreated = await manager.listConversations({ sortBy: 'createdAt', sortDir: 'asc', pinFirst: false });
    assertEq(byCreated.items.map((c) => c.id), ['c1', 'c3', 'c2', 'c4'], 'createdAt asc without pinFirst');

    // Sort by title asc without pinFirst
    const byTitle = await manager.listConversations({ sortBy: 'title', sortDir: 'asc', pinFirst: false });
    assertEq(byTitle.items.map((c) => c.id), ['c2', 'c1', 'c4', 'c3'], 'title asc order');

    // Paginate 2 per page and clamp out-of-range page
    const p2 = await manager.listConversations({ page: 2, pageSize: 2, pinFirst: false, sortBy: 'updatedAt', sortDir: 'desc' });
    assertEq(p2.items.map((c) => c.id), ['c4', 'c2'], 'Page 2 items');
    assertEq(p2.pagination, { page: 2, pageSize: 2, totalItems: 4, totalPages: 2, hasNextPage: false, hasPrevPage: true }, 'Page 2 metadata');

    const clamped = await manager.listConversations({ page: 99, pageSize: 2, pinFirst: false });
    assertEq(clamped.pagination.page, 2, 'Out-of-range page clamped to last page');

    await database.close();
  });

  await test('Supports case-insensitive metadata/tag/bounded-message search and combined filters', async () => {
    const { database, manager } = makeEnv(`CM_Search_${++seq}`);
    await seedSampleData(database);

    const byTitle = await manager.listConversations({ query: 'GAMMA' });
    assertEq(byTitle.items.map((c) => c.id), ['c3'], 'Case-insensitive title search');

    const byTag = await manager.listConversations({ query: 'code review' });
    assertEq(byTag.items.map((c) => c.id), ['c2', 'c1'], 'Tag label search matches pinned first');

    const byModel = await manager.listConversations({ query: 'o1-preview' });
    assertEq(byModel.items.map((c) => c.id), ['c3'], 'Model slug search');

    const msgOff = await manager.listConversations({ query: 'SECRETPHRASE', searchMessages: false });
    assertEq(msgOff.items.length, 0, 'Message search off does not scan message bodies');

    const msgOn = await manager.listConversations({ query: 'SECRETPHRASE', searchMessages: true, pinFirst: false });
    assertEq(msgOn.items.map((c) => c.id), ['c1', 'c4'], 'Bounded message search finds matching conversations');
    assertEq(msgOn.messageSearchTruncated, false, 'Not truncated when under cap');

    const msgTrunc = await manager.listConversations({ query: 'indexeddb', searchMessages: true, maxMessageScan: 1 });
    assertEq(msgTrunc.messageSearchTruncated, true, 'Reports messageSearchTruncated when cap exceeded');
    assertEq(msgTrunc.items.map((c) => c.id), ['c1'], 'Still returns hit within scanned window');

    // Combined filters
    const activeWork = await manager.listConversations({ status: 'active', folderId: 'f_work', tagSlug: 'code-review' });
    assertEq(activeWork.items.map((c) => c.id), ['c2', 'c1'], 'Active + folder + tagSlug filter');

    const archivedOnly = await manager.listConversations({ status: 'archived' });
    assertEq(archivedOnly.items.map((c) => c.id), ['c3'], 'Archived filter');

    const unfiledOnly = await manager.listConversations({ folderId: null });
    assertEq(unfiledOnly.items.map((c) => c.id), ['c4'], 'Unfiled (folderId: null) filter');

    const favOnly = await manager.listConversations({ isFavorite: true });
    assertEq(favOnly.items.map((c) => c.id), ['c1'], 'Favorite filter');

    const pinnedOnly = await manager.listConversations({ isPinned: true });
    assertEq(pinnedOnly.items.map((c) => c.id), ['c2'], 'Pinned filter');

    const byStatus = await manager.listConversations({ syncStatus: 'incomplete' });
    assertEq(byStatus.items.map((c) => c.id), ['c3'], 'syncStatus filter');

    const byRange = await manager.listConversations({ dateFrom: 3000, dateTo: 4500, pinFirst: false });
    assertEq(byRange.items.map((c) => c.id), ['c3', 'c4'], 'Date range filter');

    await database.close();
  });

  await test('Retrieves full conversation details with ordered messages, branch scoping, tags, folder, and media', async () => {
    const { database, manager } = makeEnv(`CM_Details_${++seq}`);
    await seedSampleData(database);

    const allBranch = await manager.getConversationDetails('c1');
    assert(allBranch !== null, 'Found conversation details');
    assertEq(allBranch.folder.id, 'f_work', 'Resolved folder');
    assertEq(allBranch.tags.map((t) => t.id), ['t_code'], 'Resolved tags');
    assertEq(allBranch.messages.map((m) => m.id), ['m1', 'm2', 'm3'], 'Messages ordered by orderIndex');
    assertEq(allBranch.mediaAssets.map((a) => a.id), ['ma1'], 'Resolved media assets');

    const curBranch = await manager.getConversationDetails('c1', { branchScope: 'current' });
    assertEq(curBranch.messages.map((m) => m.id), ['m1', 'm3'], 'Current branch filters inactive reply');

    const metaOnly = await manager.getConversationDetails('c1', { includeMessages: false, includeMedia: false });
    assertEq(metaOnly.messages.length, 0, 'includeMessages: false skips messages');
    assertEq(metaOnly.mediaAssets.length, 0, 'includeMedia: false skips media');

    const missing = await manager.getConversationDetails('does_not_exist');
    assertEq(missing, null, 'Missing conversation returns null');

    await database.close();
  });

  await test('Folder CRUD enforces validation, unique slugs, live counts, reorder, and confirmed atomic delete', async () => {
    const { database, manager } = makeEnv(`CM_Folder_${++seq}`);
    await seedSampleData(database);

    const initial = await manager.listFolders();
    assertEq(initial.map((f) => [f.id, f.conversationCount]), [['f_work', 2], ['f_research', 1]], 'Live folder counts');

    const created = await manager.createFolder({ name: 'Personal Notes', color: '#0f766e' });
    assertEq(created.slug, 'personal-notes', 'Folder slug normalized');
    assertEq(created.color, '#0F766E', 'Folder hex color normalized uppercase');

    await assertRejects(() => manager.createFolder({ name: 'personal notes' }), 'DB_DUPLICATE_KEY', 'Duplicate folder slug rejected');
    await assertRejects(() => manager.createFolder({ name: 'Bad Color', color: 'teal' }), 'MANAGER_INVALID_INPUT', 'Invalid hex color rejected');
    await assertRejects(() => manager.updateFolder('f_work', { parentId: 'f_work' }), 'MANAGER_INVALID_INPUT', 'Self-parent rejected');

    const renamed = await manager.renameFolder(created.id, 'Archive Ideas');
    assertEq(renamed.name, 'Archive Ideas', 'Folder renamed');
    assertEq(renamed.slug, 'archive-ideas', 'Folder slug updated');

    await manager.reorderFolders([created.id, 'f_research', 'f_work']);
    const reordered = await manager.listFolders();
    assertEq(reordered.map((f) => f.id), [created.id, 'f_research', 'f_work'], 'Folders reordered');

    // Reorder rollback when one ID is missing
    await assertRejects(() => manager.reorderFolders(['f_work', 'missing_folder']), 'DB_NOT_FOUND', 'Reorder rejects missing ID');
    const afterFailedReorder = await manager.listFolders();
    assertEq(afterFailedReorder.map((f) => f.id), [created.id, 'f_research', 'f_work'], 'Failed reorder rolled back cleanly');

    await manager.moveConversationToFolder('c4', created.id);
    assertEq((await database.get('conversations', 'c4')).folderId, created.id, 'Moved conversation into folder');
    await manager.moveConversationToFolder('c4', null);
    assertEq((await database.get('conversations', 'c4')).folderId, null, 'Moved conversation back to Unfiled');

    await assertRejects(() => manager.deleteFolder('f_work'), 'CONFIRMATION_REQUIRED', 'Unconfirmed folder delete blocked');

    const delRes = await manager.deleteFolder('f_work', { confirmed: true });
    assertEq(delRes, { deleted: true, unfiledConversations: 2, reparentedFolders: 1 }, 'Confirmed delete unfiles chats & reparents child folders');
    assertEq((await database.get('conversations', 'c1')).folderId, null, 'c1 unfiled atomically');
    assertEq((await database.get('conversations', 'c2')).folderId, null, 'c2 unfiled atomically');
    assertEq((await database.get('folders', 'f_research')).parentId, null, 'Child folder reparented to root');

    const delMissing = await manager.deleteFolder('f_nope', { confirmed: true });
    assertEq(delMissing.deleted, false, 'Deleting missing folder returns deleted: false');

    await database.close();
  });

  await test('Tag CRUD enforces unique slugs, idempotent multi-tagging, live counts, and confirmed cleanup', async () => {
    const { database, manager } = makeEnv(`CM_Tag_${++seq}`);
    await seedSampleData(database);

    const listed = await manager.listTags();
    assertEq(listed.map((t) => [t.id, t.conversationCount]), [['t_code', 2], ['t_sql', 1], ['t_design', 1]], 'Live tag counts');

    const created = await manager.createTag({ label: 'Urgent Followup', color: '#dc2626' });
    assertEq(created.slug, 'urgent-followup', 'Tag slug normalized');

    await assertRejects(() => manager.createTag({ label: 'urgent-followup' }), 'DB_DUPLICATE_KEY', 'Duplicate tag slug rejected');

    await manager.addTagToConversation('c1', created.id);
    await manager.addTagToConversation('c1', created.id); // idempotent duplicate add
    assertEq((await database.get('conversations', 'c1')).tagIds, ['t_code', created.id], 'Duplicate tag add is idempotent');

    const renamed = await manager.renameTag(created.id, 'High Priority');
    assertEq(renamed.slug, 'high-priority', 'Tag renamed and slug updated');

    await manager.removeTagFromConversation('c1', created.id);
    assertEq((await database.get('conversations', 'c1')).tagIds, ['t_code'], 'Single tag removed');

    await assertRejects(() => manager.deleteTag('t_code'), 'CONFIRMATION_REQUIRED', 'Unconfirmed tag delete blocked');

    const delTag = await manager.deleteTag('t_code', { confirmed: true });
    assertEq(delTag, { deleted: true, updatedConversations: 2 }, 'Tag removed from all referencing conversations');
    assertEq((await database.get('conversations', 'c1')).tagIds, [], 'c1 no longer references t_code');
    assertEq((await database.get('conversations', 'c2')).tagIds, ['t_sql'], 'c2 retains unrelated tag t_sql');

    await database.close();
  });

  await test('Pin, favorite, and archive toggles preserve syncStatus: complete', async () => {
    const { database, manager } = makeEnv(`CM_Flags_${++seq}`);
    await seedSampleData(database);

    const p = await manager.setPinned('c1', true);
    assertEq(p.isPinned, true, 'c1 pinned');
    assertEq(p.syncStatus, 'complete', 'syncStatus preserved on pin');

    const f = await manager.setFavorite('c1', false);
    assertEq(f.isFavorite, false, 'c1 unfavorited');
    assertEq(f.syncStatus, 'complete', 'syncStatus preserved on favorite');

    const a = await manager.setArchived('c1', true);
    assertEq(a.isArchived, true, 'c1 archived');
    assertEq(a.syncStatus, 'complete', 'syncStatus preserved on archive');

    await database.close();
  });

  await test('Atomic bulk operations handle duplicates, missing IDs, rollbacks, and isolated deletes', async () => {
    const { database, manager } = makeEnv(`CM_Bulk_${++seq}`);
    await seedSampleData(database);

    const arch = await manager.bulkArchive(['c1', 'c1', 'c4', 'missing_id'], true);
    assertEq(arch, { updatedCount: 2, updatedIds: ['c1', 'c4'], missingIds: ['missing_id'] }, 'bulkArchive dedupes IDs and reports missing');
    assertEq((await database.get('conversations', 'c1')).isArchived, true, 'c1 archived');
    assertEq((await database.get('conversations', 'c1')).syncStatus, 'complete', 'c1 complete status preserved');

    const moved = await manager.bulkMoveToFolder(['c1', 'c4', 'missing_x'], 'f_research');
    assertEq(moved.updatedCount, 2, 'bulkMoveToFolder updated 2');
    assertEq(moved.missingIds, ['missing_x'], 'bulkMoveToFolder reports missing');

    // Rollback on invalid folder/tag
    await assertRejects(() => manager.bulkMoveToFolder(['c1', 'c2'], 'no_such_folder'), 'DB_NOT_FOUND', 'bulkMoveToFolder rejects unknown folder');
    await assertRejects(() => manager.bulkTag(['c1', 'c2'], ['t_sql', 'no_such_tag']), 'DB_NOT_FOUND', 'bulkTag rejects unknown tag');
    assertEq((await database.get('conversations', 'c1')).tagIds, ['t_code'], 'Failed bulkTag left c1 untouched');

    await manager.bulkTag(['c1', 'c4'], ['t_sql', 't_design']);
    assertEq((await database.get('conversations', 'c4')).tagIds, ['t_sql', 't_design'], 'bulkTag added multiple tags');

    await manager.bulkUntag(['c1', 'c4'], ['t_sql']);
    assertEq((await database.get('conversations', 'c4')).tagIds, ['t_design'], 'bulkUntag removed targeted tag');

    // Bulk delete confirmation & isolation
    await assertRejects(() => manager.bulkDeleteConversations(['c1']), 'CONFIRMATION_REQUIRED', 'Unconfirmed bulk delete blocked');

    const del = await manager.bulkDeleteConversations(['c1', 'ghost'], { confirmed: true });
    assertEq(del, { deletedCount: 1, missingIds: ['ghost'], messagesRemoved: 3, mediaRemoved: 1 }, 'bulkDelete cascades only target conversation');

    // Verify unrelated records completely intact
    assert((await database.get('conversations', 'c3')) !== null, 'Unrelated conversation c3 intact');
    assert((await database.get('conversations', 'c4')) !== null, 'Unrelated conversation c4 intact');
    assert((await database.get('messages', 'm4')) !== null, 'Unrelated message m4 intact');
    assert((await database.get('mediaAssets', 'ma2')) !== null, 'Unrelated media ma2 intact');
    assert((await database.get('folders', 'f_work')) !== null, 'Folder f_work intact');
    assert((await database.get('tags', 't_code')) !== null, 'Tag t_code intact');

    await database.close();
  });

  await test('Rejects invalid inputs, bad IDs, and credential fields', async () => {
    const { database, manager } = makeEnv(`CM_Val_${++seq}`);

    await assertRejects(() => manager.getConversationDetails('   '), 'MANAGER_INVALID_ID', 'Blank ID rejected');
    await assertRejects(() => manager.listConversations({ status: 'deleted' }), 'MANAGER_INVALID_FILTER', 'Invalid status rejected');
    await assertRejects(() => manager.listConversations({ sortBy: 'random' }), 'MANAGER_INVALID_FILTER', 'Invalid sortBy rejected');
    await assertRejects(() => manager.listConversations({ sortDir: 'sideways' }), 'MANAGER_INVALID_FILTER', 'Invalid sortDir rejected');
    await assertRejects(() => manager.listConversations({ dateFrom: 500, dateTo: 100 }), 'MANAGER_INVALID_FILTER', 'Inverted date range rejected');
    await assertRejects(() => manager.listConversations({ accessToken: 'tok_secret' }), 'DB_SECURITY_VIOLATION', 'Secret key rejected in search options');
    await assertRejects(() => manager.createFolder({ name: 'Safe', password: 'pw' }), 'DB_SECURITY_VIOLATION', 'Secret key rejected in createFolder');
    await assertRejects(() => manager.createTag({ label: '' }), 'MANAGER_INVALID_INPUT', 'Empty tag label rejected');
    await assertRejects(() => manager.bulkArchive([], true), 'MANAGER_INVALID_INPUT', 'Empty bulk ID array rejected');

    await database.close();
  });

  await test('Handles large collection (600 conversations) with clean pagination and sorting', async () => {
    const { database, manager } = makeEnv(`CM_Scale_${++seq}`);
    const total = 600;
    const records = [];
    for (let i = 0; i < total; i++) {
      records.push({
        id: `bulk_${String(i).padStart(4, '0')}`,
        title: `Thread ${String(i).padStart(4, '0')}`,
        folderId: null,
        tagIds: [],
        isArchived: i % 5 === 0,
        isPinned: i === 42,
        isFavorite: i % 10 === 0,
        syncStatus: 'complete',
        sourceCreatedAt: 1_700_000_000_000 + i * 1000,
        sourceUpdatedAt: 1_700_000_000_000 + i * 1000,
      });
    }
    await database.bulkPut('conversations', records);

    const page1 = await manager.listConversations({ page: 1, pageSize: 50, sortBy: 'updatedAt', sortDir: 'desc', pinFirst: true });
    assertEq(page1.pagination.totalItems, 600, 'Total items 600');
    assertEq(page1.pagination.totalPages, 12, '12 total pages of 50');
    assertEq(page1.items.length, 50, 'Page 1 returns 50 items');
    assertEq(page1.items[0].id, 'bulk_0042', 'Pinned thread stays first');
    assertEq(page1.items[1].id, 'bulk_0599', 'Newest thread follows pinned');

    const lastPage = await manager.listConversations({ page: 12, pageSize: 50, sortBy: 'updatedAt', sortDir: 'desc', pinFirst: true });
    assertEq(lastPage.items.length, 50, 'Last page returns 50 items');
    assertEq(lastPage.pagination.hasNextPage, false, 'Last page has no next page');
    assertEq(lastPage.pagination.hasPrevPage, true, 'Last page has prev page');

    const activeCount = await manager.listConversations({ status: 'active', pageSize: 500 });
    assertEq(activeCount.pagination.totalItems, 480, '480 active conversations (120 archived)');

    await database.close();
  });

  await test('Service worker routes Step 7 saim.v1 actions and enforces extension_page privilege', async () => {
    const { database, sw, extSender, tabSender } = makeEnv(`CM_SW_${++seq}`);
    await seedSampleData(database);

    // Content script must be denied all privileged manager actions
    const deniedActions = [
      ['CONVERSATION_SEARCH', { query: 'Beta' }],
      ['CONVERSATION_GET_DETAILS', { id: 'c1' }],
      ['FOLDER_CREATE', { name: 'Injected' }],
      ['FOLDER_DELETE', { id: 'f_work', confirmed: true }],
      ['TAG_CREATE', { label: 'Injected' }],
      ['CONVERSATION_BULK_DELETE', { conversationIds: ['c1'], confirmed: true }],
    ];
    for (const [type, payload] of deniedActions) {
      const resp = await sw.dispatchMessage(envelope(type, payload), tabSender);
      assert(!resp.ok && resp.error.code === 'FORBIDDEN_CONTEXT', `Content script blocked from ${type}`);
    }

    // Extension page executes full workflow through saim.v1
    const searchResp = await sw.dispatchMessage(envelope('CONVERSATION_SEARCH', { query: 'Beta' }), extSender);
    assert(searchResp.ok && searchResp.data.items.length === 1 && searchResp.data.items[0].id === 'c1', 'CONVERSATION_SEARCH ok');

    const detailResp = await sw.dispatchMessage(envelope('CONVERSATION_GET_DETAILS', { id: 'c1', options: { branchScope: 'current' } }), extSender);
    assert(detailResp.ok && detailResp.data.details.messages.length === 2, 'CONVERSATION_GET_DETAILS ok');

    const pinResp = await sw.dispatchMessage(envelope('CONVERSATION_SET_PIN', { id: 'c1', isPinned: true }), extSender);
    assert(pinResp.ok && pinResp.data.conversation.isPinned === true, 'CONVERSATION_SET_PIN ok');

    const fldResp = await sw.dispatchMessage(envelope('FOLDER_CREATE', { name: 'SW Folder', color: '#0891b2' }), extSender);
    assert(fldResp.ok && fldResp.data.folder.slug === 'sw-folder', 'FOLDER_CREATE ok');

    const tagResp = await sw.dispatchMessage(envelope('TAG_CREATE', { label: 'SW Tag' }), extSender);
    assert(tagResp.ok && tagResp.data.tag.slug === 'sw-tag', 'TAG_CREATE ok');

    const tagAddResp = await sw.dispatchMessage(envelope('TAG_ADD', { conversationId: 'c1', tagId: tagResp.data.tag.id }), extSender);
    assert(tagAddResp.ok && tagAddResp.data.updatedCount === 1, 'TAG_ADD ok');

    const bulkMoveResp = await sw.dispatchMessage(
      envelope('CONVERSATION_BULK_MOVE_FOLDER', { conversationIds: ['c1', 'c4'], folderId: fldResp.data.folder.id }),
      extSender
    );
    assert(bulkMoveResp.ok && bulkMoveResp.data.updatedCount === 2, 'CONVERSATION_BULK_MOVE_FOLDER ok');

    const fldDelDenied = await sw.dispatchMessage(envelope('FOLDER_DELETE', { id: fldResp.data.folder.id, confirmed: false }), extSender);
    assert(!fldDelDenied.ok && fldDelDenied.error.code === 'CONFIRMATION_REQUIRED', 'Unconfirmed FOLDER_DELETE rejected');

    const fldDelOk = await sw.dispatchMessage(envelope('FOLDER_DELETE', { id: fldResp.data.folder.id, confirmed: true }), extSender);
    assert(fldDelOk.ok && fldDelOk.data.deleted === true && fldDelOk.data.unfiledConversations === 2, 'Confirmed FOLDER_DELETE ok');

    const bulkDelDenied = await sw.dispatchMessage(
      envelope('CONVERSATION_BULK_DELETE', { conversationIds: ['c4'], confirmed: false }),
      extSender
    );
    assert(!bulkDelDenied.ok && bulkDelDenied.error.code === 'CONFIRMATION_REQUIRED', 'Unconfirmed CONVERSATION_BULK_DELETE rejected');

    const bulkDelOk = await sw.dispatchMessage(
      envelope('CONVERSATION_BULK_DELETE', { conversationIds: ['c4'], confirmed: true }),
      extSender
    );
    assert(bulkDelOk.ok && bulkDelOk.data.deletedCount === 1, 'Confirmed CONVERSATION_BULK_DELETE ok');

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
  process.argv[1].endsWith('conversation-manager.test.js');

if (isCli) {
  const summary = await runConversationManagerTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
