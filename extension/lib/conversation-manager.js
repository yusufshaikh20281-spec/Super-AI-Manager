/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/conversation-manager.js
 *
 * Local-first conversation organization, search, filtering, folder/tag CRUD,
 * pinning/favorites, and atomic bulk operations built strictly on the existing
 * SuperAIManagerDB stores (conversations, messages, folders, tags, mediaAssets).
 */

import defaultDatabase, {
  DatabaseError,
  assertNoSensitiveData,
  normalizeSlug,
  validateRecord,
} from './database.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 500;
export const DEFAULT_MAX_MESSAGE_SCAN = 5000;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function makeId(prefix) {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function assertNonEmptyId(val, label = 'id') {
  if (typeof val !== 'string' || !val.trim()) {
    throw new DatabaseError('MANAGER_INVALID_ID', `Valid non-empty string "${label}" is required.`);
  }
  return val.trim();
}

function assertIdArray(ids, label = 'conversationIds') {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new DatabaseError('MANAGER_INVALID_INPUT', `"${label}" must be a non-empty array of IDs.`);
  }
  const unique = [];
  const seen = new Set();
  for (const raw of ids) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new DatabaseError('MANAGER_INVALID_ID', `Every entry in "${label}" must be a non-empty string ID.`);
    }
    const clean = raw.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  }
  return unique;
}

function validateLabel(raw, fieldName, maxLen) {
  if (typeof raw !== 'string') {
    throw new DatabaseError('MANAGER_INVALID_INPUT', `${fieldName} must be a string.`);
  }
  const clean = raw.trim().replace(/\s+/g, ' ');
  if (!clean) {
    throw new DatabaseError('MANAGER_INVALID_INPUT', `${fieldName} cannot be empty.`);
  }
  if (clean.length > maxLen) {
    throw new DatabaseError('MANAGER_INVALID_INPUT', `${fieldName} cannot exceed ${maxLen} characters.`);
  }
  return clean;
}

function validateOptionalColor(color) {
  if (color === undefined || color === null || color === '') return null;
  if (typeof color !== 'string' || !HEX_COLOR_RE.test(color.trim())) {
    throw new DatabaseError('MANAGER_INVALID_INPUT', 'Color must be a 6-digit hex code (e.g. #0D9488).');
  }
  return color.trim().toUpperCase();
}

function runReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getConversationTimestamp(conv) {
  if (typeof conv.sourceUpdatedAt === 'number' && Number.isFinite(conv.sourceUpdatedAt)) return conv.sourceUpdatedAt;
  if (typeof conv.updatedAt === 'number' && Number.isFinite(conv.updatedAt)) return conv.updatedAt;
  return 0;
}

function getConversationCreatedTimestamp(conv) {
  if (typeof conv.sourceCreatedAt === 'number' && Number.isFinite(conv.sourceCreatedAt)) return conv.sourceCreatedAt;
  if (typeof conv.createdAt === 'number' && Number.isFinite(conv.createdAt)) return conv.createdAt;
  return 0;
}

export class ConversationManager {
  constructor(database = defaultDatabase) {
    this.db = database;
  }

  /**
   * Lists, searches, filters, sorts, and paginates conversations cleanly.
   * Supports optional bounded message text search (`searchMessages: true`).
   */
  async listConversations(options = {}) {
    assertNoSensitiveData(options, 'conversation_manager');

    const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
    const searchMessages = Boolean(options.searchMessages && query);
    const maxMessageScan =
      typeof options.maxMessageScan === 'number' && options.maxMessageScan > 0
        ? Math.min(options.maxMessageScan, 25000)
        : DEFAULT_MAX_MESSAGE_SCAN;

    const status = options.status ?? 'all';
    if (!['all', 'active', 'archived'].includes(status)) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'status must be "all", "active", or "archived".');
    }

    const sortBy = options.sortBy ?? 'updatedAt';
    if (!['updatedAt', 'createdAt', 'title'].includes(sortBy)) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'sortBy must be "updatedAt", "createdAt", or "title".');
    }

    const sortDir = options.sortDir ?? 'desc';
    if (!['asc', 'desc'].includes(sortDir)) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'sortDir must be "asc" or "desc".');
    }

    const dateFrom = options.dateFrom === undefined || options.dateFrom === null ? null : Number(options.dateFrom);
    const dateTo = options.dateTo === undefined || options.dateTo === null ? null : Number(options.dateTo);
    if (dateFrom !== null && (!Number.isFinite(dateFrom) || dateFrom < 0)) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'dateFrom must be a finite non-negative timestamp.');
    }
    if (dateTo !== null && (!Number.isFinite(dateTo) || dateTo < 0)) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'dateTo must be a finite non-negative timestamp.');
    }
    if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
      throw new DatabaseError('MANAGER_INVALID_FILTER', 'dateFrom cannot be after dateTo.');
    }

    const page = typeof options.page === 'number' && Number.isInteger(options.page) && options.page > 0 ? options.page : 1;
    const rawPageSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) ? options.pageSize : DEFAULT_PAGE_SIZE;
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, rawPageSize));
    const pinFirst = options.pinFirst !== false;

    const [allConversations, allTags] = await Promise.all([
      this.db.getAll('conversations'),
      this.db.getAll('tags'),
    ]);

    const tagMap = new Map(allTags.map((t) => [t.id, t]));
    const tagSlugFilter = typeof options.tagSlug === 'string' && options.tagSlug.trim() ? normalizeSlug(options.tagSlug) : null;
    const tagIdFilter = typeof options.tagId === 'string' && options.tagId.trim() ? options.tagId.trim() : null;

    let messageMatchedConvIds = null;
    let messageSearchTruncated = false;

    if (searchMessages) {
      messageMatchedConvIds = new Set();
      const scannedMessages = await this.db.getAll('messages', { limit: maxMessageScan + 1 });
      if (scannedMessages.length > maxMessageScan) {
        messageSearchTruncated = true;
      }
      const limit = Math.min(scannedMessages.length, maxMessageScan);
      for (let i = 0; i < limit; i++) {
        const msg = scannedMessages[i];
        if (typeof msg.content === 'string' && msg.content.toLowerCase().includes(query)) {
          messageMatchedConvIds.add(msg.conversationId);
        }
      }
    }

    const filtered = allConversations.filter((conv) => {
      if (status === 'active' && conv.isArchived) return false;
      if (status === 'archived' && !conv.isArchived) return false;

      if (options.folderId !== undefined) {
        if (options.folderId === null) {
          if (conv.folderId !== null && conv.folderId !== undefined) return false;
        } else if (conv.folderId !== options.folderId) {
          return false;
        }
      }

      if (typeof options.isFavorite === 'boolean' && Boolean(conv.isFavorite) !== options.isFavorite) return false;
      if (typeof options.isPinned === 'boolean' && Boolean(conv.isPinned) !== options.isPinned) return false;
      if (typeof options.syncStatus === 'string' && conv.syncStatus !== options.syncStatus) return false;

      const convTagIds = Array.isArray(conv.tagIds) ? conv.tagIds : [];
      if (tagIdFilter && !convTagIds.includes(tagIdFilter)) return false;
      if (tagSlugFilter) {
        const matchesSlug = convTagIds.some((tid) => tagMap.get(tid)?.slug === tagSlugFilter);
        if (!matchesSlug) return false;
      }

      const ts = getConversationTimestamp(conv);
      if (dateFrom !== null && ts < dateFrom) return false;
      if (dateTo !== null && ts > dateTo) return false;

      if (query) {
        const titleHit = typeof conv.title === 'string' && conv.title.toLowerCase().includes(query);
        const modelHit = typeof conv.modelSlug === 'string' && conv.modelSlug.toLowerCase().includes(query);
        const tagHit = convTagIds.some((tid) => {
          const t = tagMap.get(tid);
          return t && (t.label.toLowerCase().includes(query) || t.slug.includes(query));
        });
        const msgHit = messageMatchedConvIds ? messageMatchedConvIds.has(conv.id) : false;
        if (!titleHit && !modelHit && !tagHit && !msgHit) return false;
      }

      return true;
    });

    const dirMultiplier = sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (pinFirst && Boolean(a.isPinned) !== Boolean(b.isPinned)) {
        return a.isPinned ? -1 : 1;
      }
      if (sortBy === 'title') {
        const cmp = String(a.title ?? '').localeCompare(String(b.title ?? ''), undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp * dirMultiplier : a.id.localeCompare(b.id);
      }
      if (sortBy === 'createdAt') {
        const diff = getConversationCreatedTimestamp(a) - getConversationCreatedTimestamp(b);
        return diff !== 0 ? diff * dirMultiplier : a.id.localeCompare(b.id);
      }
      const diff = getConversationTimestamp(a) - getConversationTimestamp(b);
      return diff !== 0 ? diff * dirMultiplier : a.id.localeCompare(b.id);
    });

    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const items = filtered.slice(startIdx, startIdx + pageSize);

    return {
      items,
      pagination: {
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
      },
      messageSearchTruncated,
      filtersApplied: {
        query,
        searchMessages,
        status,
        folderId: options.folderId ?? null,
        tagId: tagIdFilter,
        tagSlug: tagSlugFilter,
        sortBy,
        sortDir,
      },
    };
  }

  /**
   * Retrieves full conversation metadata, resolved folder/tags, ordered messages,
   * and media asset references. Returns null if the conversation does not exist.
   */
  async getConversationDetails(conversationId, options = {}) {
    const id = assertNonEmptyId(conversationId, 'conversationId');
    const conversation = await this.db.get('conversations', id);
    if (!conversation) return null;

    const includeMessages = options.includeMessages !== false;
    const includeMedia = options.includeMedia !== false;
    const branchScope = options.branchScope === 'current' ? 'current' : 'all';

    const [folder, allTags, rawMessages, mediaAssets] = await Promise.all([
      conversation.folderId ? this.db.get('folders', conversation.folderId) : Promise.resolve(null),
      this.db.getAll('tags'),
      includeMessages ? this.db.getByIndex('messages', 'conversationId', id) : Promise.resolve([]),
      includeMedia ? this.db.getByIndex('mediaAssets', 'conversationId', id) : Promise.resolve([]),
    ]);

    const tagSet = new Set(Array.isArray(conversation.tagIds) ? conversation.tagIds : []);
    const tags = allTags.filter((t) => tagSet.has(t.id));

    let messages = [...rawMessages].sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
    if (branchScope === 'current') {
      messages = messages.filter((m) => m.isActiveBranch !== false);
    }

    return { conversation, folder, tags, messages, mediaAssets };
  }

  // -------------------- Pin / Favorite / Archive --------------------

  async setPinned(conversationId, isPinned) {
    const id = assertNonEmptyId(conversationId, 'conversationId');
    return this.db.update('conversations', id, { isPinned: Boolean(isPinned), updatedAt: Date.now() });
  }

  async setFavorite(conversationId, isFavorite) {
    const id = assertNonEmptyId(conversationId, 'conversationId');
    return this.db.update('conversations', id, { isFavorite: Boolean(isFavorite), updatedAt: Date.now() });
  }

  async setArchived(conversationId, isArchived) {
    const id = assertNonEmptyId(conversationId, 'conversationId');
    return this.db.update('conversations', id, { isArchived: Boolean(isArchived), updatedAt: Date.now() });
  }

  // -------------------- Folder Operations --------------------

  async listFolders() {
    const [folders, conversations] = await Promise.all([
      this.db.getAll('folders'),
      this.db.getAll('conversations'),
    ]);
    const counts = new Map();
    for (const c of conversations) {
      if (c.folderId) counts.set(c.folderId, (counts.get(c.folderId) ?? 0) + 1);
    }

    return folders
      .map((f) => ({ ...f, conversationCount: counts.get(f.id) ?? 0 }))
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name));
  }

  async createFolder(input = {}) {
    assertNoSensitiveData(input, 'folders');
    const name = validateLabel(input.name, 'Folder name', 100);
    const slug = normalizeSlug(name);
    if (!slug) {
      throw new DatabaseError('MANAGER_INVALID_INPUT', 'Folder name must contain alphanumeric characters.');
    }
    const color = validateOptionalColor(input.color);
    const parentId = input.parentId ? assertNonEmptyId(input.parentId, 'parentId') : null;

    if (parentId) {
      const parent = await this.db.get('folders', parentId);
      if (!parent) {
        throw new DatabaseError('DB_NOT_FOUND', `Parent folder "${parentId}" not found.`, { store: 'folders' });
      }
    }

    const existingCount = await this.db.count('folders');
    const folder = {
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : makeId('fld'),
      name,
      slug,
      color,
      parentId,
      sortOrder: typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder) ? input.sortOrder : existingCount,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    return this.db.add('folders', folder);
  }

  async renameFolder(folderId, newName) {
    const id = assertNonEmptyId(folderId, 'folderId');
    const name = validateLabel(newName, 'Folder name', 100);
    const slug = normalizeSlug(name);
    if (!slug) {
      throw new DatabaseError('MANAGER_INVALID_INPUT', 'Folder name must contain alphanumeric characters.');
    }
    return this.db.update('folders', id, { name, slug, updatedAt: Date.now() });
  }

  async updateFolder(folderId, patch = {}) {
    const id = assertNonEmptyId(folderId, 'folderId');
    assertNoSensitiveData(patch, 'folders');

    const updates = { updatedAt: Date.now() };
    if (patch.name !== undefined) {
      const name = validateLabel(patch.name, 'Folder name', 100);
      const slug = normalizeSlug(name);
      if (!slug) throw new DatabaseError('MANAGER_INVALID_INPUT', 'Folder name must contain alphanumeric characters.');
      updates.name = name;
      updates.slug = slug;
    }
    if (patch.color !== undefined) {
      updates.color = validateOptionalColor(patch.color);
    }
    if (patch.sortOrder !== undefined) {
      if (typeof patch.sortOrder !== 'number' || !Number.isFinite(patch.sortOrder)) {
        throw new DatabaseError('MANAGER_INVALID_INPUT', 'sortOrder must be a finite number.');
      }
      updates.sortOrder = patch.sortOrder;
    }
    if (patch.parentId !== undefined) {
      if (patch.parentId === null) {
        updates.parentId = null;
      } else {
        const parentId = assertNonEmptyId(patch.parentId, 'parentId');
        if (parentId === id) {
          throw new DatabaseError('MANAGER_INVALID_INPUT', 'A folder cannot be its own parent.');
        }
        const parent = await this.db.get('folders', parentId);
        if (!parent) throw new DatabaseError('DB_NOT_FOUND', `Parent folder "${parentId}" not found.`, { store: 'folders' });
        updates.parentId = parentId;
      }
    }

    return this.db.update('folders', id, updates);
  }

  async reorderFolders(orderedIds) {
    const ids = assertIdArray(orderedIds, 'orderedIds');
    return this.db.withTransaction('folders', 'readwrite', async (tx) => {
      const store = tx.objectStore('folders');
      const updated = [];
      for (let i = 0; i < ids.length; i++) {
        const existing = await runReq(store.get(ids[i]));
        if (!existing) {
          throw new DatabaseError('DB_NOT_FOUND', `Folder "${ids[i]}" not found.`, { store: 'folders' });
        }
        const next = validateRecord('folders', { ...existing, sortOrder: i, updatedAt: Date.now() });
        store.put(next);
        updated.push(next);
      }
      return updated;
    }, 'reorderFolders');
  }

  /**
   * Deletes a folder atomically and moves member conversations to Unfiled (null).
   * Requires explicit `confirmed: true`.
   */
  async deleteFolder(folderId, options = {}) {
    const id = assertNonEmptyId(folderId, 'folderId');
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Deleting a folder requires explicit confirmed: true.', {
        store: 'folders',
      });
    }

    return this.db.withTransaction(['folders', 'conversations'], 'readwrite', async (tx) => {
      const folderStore = tx.objectStore('folders');
      const convStore = tx.objectStore('conversations');

      const existing = await runReq(folderStore.get(id));
      if (!existing) {
        return { deleted: false, unfiledConversations: 0, reparentedFolders: 0 };
      }

      const memberConvs = await runReq(convStore.index('folderId').getAll(id));
      for (const conv of memberConvs) {
        convStore.put(validateRecord('conversations', { ...conv, folderId: null, updatedAt: Date.now() }));
      }

      const childFolders = await runReq(folderStore.index('parentId').getAll(id));
      for (const child of childFolders) {
        folderStore.put(validateRecord('folders', { ...child, parentId: null, updatedAt: Date.now() }));
      }

      folderStore.delete(id);
      return {
        deleted: true,
        unfiledConversations: memberConvs.length,
        reparentedFolders: childFolders.length,
      };
    }, 'deleteFolder');
  }

  async moveConversationToFolder(conversationId, folderId) {
    const convId = assertNonEmptyId(conversationId, 'conversationId');
    const targetFolderId = folderId === null ? null : assertNonEmptyId(folderId, 'folderId');

    if (targetFolderId !== null) {
      const folder = await this.db.get('folders', targetFolderId);
      if (!folder) {
        throw new DatabaseError('DB_NOT_FOUND', `Folder "${targetFolderId}" not found.`, { store: 'folders' });
      }
    }

    return this.db.update('conversations', convId, { folderId: targetFolderId, updatedAt: Date.now() });
  }

  // -------------------- Tag Operations --------------------

  async listTags() {
    const [tags, conversations] = await Promise.all([
      this.db.getAll('tags'),
      this.db.getAll('conversations'),
    ]);
    const counts = new Map();
    for (const c of conversations) {
      const list = Array.isArray(c.tagIds) ? c.tagIds : [];
      for (const tid of list) counts.set(tid, (counts.get(tid) ?? 0) + 1);
    }

    return tags
      .map((t) => ({ ...t, conversationCount: counts.get(t.id) ?? 0 }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  async createTag(input = {}) {
    assertNoSensitiveData(input, 'tags');
    const label = validateLabel(input.label, 'Tag label', 64);
    const slug = normalizeSlug(label);
    if (!slug) {
      throw new DatabaseError('MANAGER_INVALID_INPUT', 'Tag label must contain alphanumeric characters.');
    }
    const color = validateOptionalColor(input.color);
    const tag = {
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : makeId('tag'),
      label,
      slug,
      color,
      createdAt: Date.now(),
    };
    return this.db.add('tags', tag);
  }

  async renameTag(tagId, newLabel) {
    const id = assertNonEmptyId(tagId, 'tagId');
    const label = validateLabel(newLabel, 'Tag label', 64);
    const slug = normalizeSlug(label);
    if (!slug) {
      throw new DatabaseError('MANAGER_INVALID_INPUT', 'Tag label must contain alphanumeric characters.');
    }
    return this.db.update('tags', id, { label, slug });
  }

  async deleteTag(tagId, options = {}) {
    const id = assertNonEmptyId(tagId, 'tagId');
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Deleting a tag requires explicit confirmed: true.', {
        store: 'tags',
      });
    }

    return this.db.withTransaction(['tags', 'conversations'], 'readwrite', async (tx) => {
      const tagStore = tx.objectStore('tags');
      const convStore = tx.objectStore('conversations');

      const existing = await runReq(tagStore.get(id));
      if (!existing) return { deleted: false, updatedConversations: 0 };

      const convs = await runReq(convStore.getAll());
      let updatedConversations = 0;
      for (const conv of convs) {
        if (Array.isArray(conv.tagIds) && conv.tagIds.includes(id)) {
          const nextTagIds = conv.tagIds.filter((tid) => tid !== id);
          convStore.put(validateRecord('conversations', { ...conv, tagIds: nextTagIds, updatedAt: Date.now() }));
          updatedConversations += 1;
        }
      }

      tagStore.delete(id);
      return { deleted: true, updatedConversations };
    }, 'deleteTag');
  }

  async addTagToConversation(conversationId, tagId) {
    return this.bulkTag([conversationId], [tagId]);
  }

  async removeTagFromConversation(conversationId, tagId) {
    return this.bulkUntag([conversationId], [tagId]);
  }

  // -------------------- Atomic Bulk Operations --------------------

  async bulkArchive(conversationIds, isArchived = true) {
    const ids = assertIdArray(conversationIds, 'conversationIds');
    const flag = Boolean(isArchived);

    return this.db.withTransaction('conversations', 'readwrite', async (tx) => {
      const store = tx.objectStore('conversations');
      const updatedIds = [];
      const missingIds = [];
      const now = Date.now();

      for (const id of ids) {
        const existing = await runReq(store.get(id));
        if (!existing) {
          missingIds.push(id);
          continue;
        }
        store.put(validateRecord('conversations', { ...existing, isArchived: flag, updatedAt: now }));
        updatedIds.push(id);
      }
      return { updatedCount: updatedIds.length, updatedIds, missingIds };
    }, 'bulkArchive');
  }

  async bulkMoveToFolder(conversationIds, folderId) {
    const ids = assertIdArray(conversationIds, 'conversationIds');
    const targetFolderId = folderId === null ? null : assertNonEmptyId(folderId, 'folderId');

    return this.db.withTransaction(['conversations', 'folders'], 'readwrite', async (tx) => {
      const convStore = tx.objectStore('conversations');
      const folderStore = tx.objectStore('folders');

      if (targetFolderId !== null) {
        const folder = await runReq(folderStore.get(targetFolderId));
        if (!folder) {
          throw new DatabaseError('DB_NOT_FOUND', `Folder "${targetFolderId}" not found.`, { store: 'folders' });
        }
      }

      const updatedIds = [];
      const missingIds = [];
      const now = Date.now();

      for (const id of ids) {
        const existing = await runReq(convStore.get(id));
        if (!existing) {
          missingIds.push(id);
          continue;
        }
        convStore.put(validateRecord('conversations', { ...existing, folderId: targetFolderId, updatedAt: now }));
        updatedIds.push(id);
      }
      return { updatedCount: updatedIds.length, updatedIds, missingIds, folderId: targetFolderId };
    }, 'bulkMoveToFolder');
  }

  async bulkTag(conversationIds, tagIds) {
    const convIds = assertIdArray(conversationIds, 'conversationIds');
    const cleanTagIds = assertIdArray(tagIds, 'tagIds');

    return this.db.withTransaction(['conversations', 'tags'], 'readwrite', async (tx) => {
      const convStore = tx.objectStore('conversations');
      const tagStore = tx.objectStore('tags');

      for (const tid of cleanTagIds) {
        const tag = await runReq(tagStore.get(tid));
        if (!tag) {
          throw new DatabaseError('DB_NOT_FOUND', `Tag "${tid}" not found.`, { store: 'tags' });
        }
      }

      const updatedIds = [];
      const missingIds = [];
      const now = Date.now();

      for (const cid of convIds) {
        const existing = await runReq(convStore.get(cid));
        if (!existing) {
          missingIds.push(cid);
          continue;
        }
        const merged = Array.from(new Set([...(Array.isArray(existing.tagIds) ? existing.tagIds : []), ...cleanTagIds]));
        convStore.put(validateRecord('conversations', { ...existing, tagIds: merged, updatedAt: now }));
        updatedIds.push(cid);
      }
      return { updatedCount: updatedIds.length, updatedIds, missingIds };
    }, 'bulkTag');
  }

  async bulkUntag(conversationIds, tagIds) {
    const convIds = assertIdArray(conversationIds, 'conversationIds');
    const removeSet = new Set(assertIdArray(tagIds, 'tagIds'));

    return this.db.withTransaction('conversations', 'readwrite', async (tx) => {
      const convStore = tx.objectStore('conversations');
      const updatedIds = [];
      const missingIds = [];
      const now = Date.now();

      for (const cid of convIds) {
        const existing = await runReq(convStore.get(cid));
        if (!existing) {
          missingIds.push(cid);
          continue;
        }
        const nextTags = (Array.isArray(existing.tagIds) ? existing.tagIds : []).filter((tid) => !removeSet.has(tid));
        convStore.put(validateRecord('conversations', { ...existing, tagIds: nextTags, updatedAt: now }));
        updatedIds.push(cid);
      }
      return { updatedCount: updatedIds.length, updatedIds, missingIds };
    }, 'bulkUntag');
  }

  /**
   * Explicitly confirmed atomic bulk deletion of conversations and their own
   * dependent messages and media metadata. Never touches unrelated records.
   */
  async bulkDeleteConversations(conversationIds, options = {}) {
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Bulk deleting conversations requires explicit confirmed: true.', {
        store: 'conversations',
      });
    }
    const ids = assertIdArray(conversationIds, 'conversationIds');

    return this.db.withTransaction(['conversations', 'messages', 'mediaAssets'], 'readwrite', async (tx) => {
      const convStore = tx.objectStore('conversations');
      const msgStore = tx.objectStore('messages');
      const mediaStore = tx.objectStore('mediaAssets');

      let deletedCount = 0;
      let messagesRemoved = 0;
      let mediaRemoved = 0;
      const missingIds = [];

      for (const id of ids) {
        const existing = await runReq(convStore.get(id));
        if (!existing) {
          missingIds.push(id);
          continue;
        }
        const msgs = await runReq(msgStore.index('conversationId').getAll(id));
        const assets = await runReq(mediaStore.index('conversationId').getAll(id));
        for (const m of msgs) msgStore.delete(m.id);
        for (const a of assets) mediaStore.delete(a.id);
        convStore.delete(id);

        deletedCount += 1;
        messagesRemoved += msgs.length;
        mediaRemoved += assets.length;
      }

      return { deletedCount, missingIds, messagesRemoved, mediaRemoved };
    }, 'bulkDeleteConversations');
  }
}

export function createConversationManager(database = defaultDatabase) {
  return new ConversationManager(database);
}

export default new ConversationManager(defaultDatabase);
