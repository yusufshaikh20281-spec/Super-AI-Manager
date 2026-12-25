# Conversation Manager Guide

Module: `extension/lib/conversation-manager.js`  
Version: `1.0.0`  
Step: **Step 7 — Chat Manager**

## Overview

`ConversationManager` provides local-first listing, search, filtering, sorting, pagination, detail retrieval, folder/tag CRUD, pin/favorite/archive toggles, and atomic bulk operations over the existing `SuperAIManagerDB` v1 stores (`conversations`, `messages`, `folders`, `tags`, `mediaAssets`). No new IndexedDB stores were added, and `ARCHITECTURE.md` / `manifest.json` remain unchanged.

## Exports

- `ConversationManager` class
- `createConversationManager(database)` factory (used in tests and service worker DI)
- Default singleton instance (`export default new ConversationManager(defaultDatabase)`)
- Constants: `DEFAULT_PAGE_SIZE = 50`, `MAX_PAGE_SIZE = 500`, `DEFAULT_MAX_MESSAGE_SCAN = 5000`

## Public API

### Listing, Search, Filtering & Pagination
- `listConversations(options)` — supports:
  - `query` (case-insensitive substring match against title, `modelSlug`, tag label/slug)
  - `searchMessages` (`false` by default) + `maxMessageScan` (capped at `25000`) — returns `messageSearchTruncated: true` when the message store exceeds the scan cap
  - `status`: `'all' | 'active' | 'archived'`
  - `folderId`: string ID, `null` for Unfiled only, or `undefined` for all
  - `tagId` / `tagSlug`
  - `isFavorite`, `isPinned`, `syncStatus`
  - `dateFrom`, `dateTo` (non-negative finite timestamps, `dateFrom <= dateTo`)
  - `sortBy`: `'updatedAt' | 'createdAt' | 'title'`
  - `sortDir`: `'asc' | 'desc'`
  - `pinFirst`: defaults to `true`
  - `page`, `pageSize` (clamped `1..500`, out-of-range page clamped to `totalPages`)

Returns `{ items, pagination: { page, pageSize, totalItems, totalPages, hasNextPage, hasPrevPage }, messageSearchTruncated, filtersApplied }`.

### Detail Retrieval
- `getConversationDetails(conversationId, { includeMessages = true, includeMedia = true, branchScope = 'all' })`
  - Returns `{ conversation, folder, tags, messages, mediaAssets }`, or `null` if the conversation does not exist.
  - Messages are sorted ascending by `orderIndex`; `branchScope: 'current'` filters out `isActiveBranch === false`.

### Flags
- `setPinned(conversationId, isPinned)`
- `setFavorite(conversationId, isFavorite)`
- `setArchived(conversationId, isArchived)`

All flag updates preserve `syncStatus: 'complete'`.

### Folders
- `listFolders()` — sorted by `sortOrder` then `name`, includes live `conversationCount`.
- `createFolder({ name, color?, parentId?, sortOrder?, id? })` — enforces normalized unique `slug`, valid 6-digit hex color, and existing `parentId`.
- `renameFolder(folderId, newName)`
- `updateFolder(folderId, patch)` — blocks self-parenting (`parentId === folderId`).
- `reorderFolders(orderedIds)` — atomic transaction; rolls back completely if any ID is missing.
- `deleteFolder(folderId, { confirmed: true })` — atomic transaction that unfiles member conversations (`folderId: null`), reparents child folders (`parentId: null`), and deletes the folder. Requires `confirmed: true`.
- `moveConversationToFolder(conversationId, folderId | null)`

### Tags
- `listTags()` — sorted by `label`, includes live `conversationCount`.
- `createTag({ label, color?, id? })` — enforces normalized unique `slug` and optional 6-digit hex color.
- `renameTag(tagId, newLabel)`
- `deleteTag(tagId, { confirmed: true })` — atomic transaction removing the tag ID from all referencing conversations before deleting the tag record. Requires `confirmed: true`.
- `addTagToConversation(conversationId, tagId)` — idempotent (deduplicates `tagIds`).
- `removeTagFromConversation(conversationId, tagId)`

### Atomic Bulk Operations
- `bulkArchive(conversationIds, isArchived = true)`
- `bulkMoveToFolder(conversationIds, folderId | null)`
- `bulkTag(conversationIds, tagIds)` — atomic validation (rolls back if any tag ID is missing).
- `bulkUntag(conversationIds, tagIds)`
- `bulkDeleteConversations(conversationIds, { confirmed: true })` — cascades only the target conversations' own `messages` and `mediaAssets`; unrelated conversations, messages, media, folders, and tags remain untouched.

## Service Worker (`saim.v1`) Integration

All 23 manager actions added in `background/service-worker.js` are restricted strictly to `extension_page` senders (`FORBIDDEN_CONTEXT` returned to `content_script` callers):

`CONVERSATION_SEARCH`, `CONVERSATION_GET_DETAILS`, `CONVERSATION_SET_PIN`, `CONVERSATION_SET_FAVORITE`, `CONVERSATION_SET_ARCHIVED`, `CONVERSATION_MOVE_FOLDER`, `CONVERSATION_BULK_ARCHIVE`, `CONVERSATION_BULK_MOVE_FOLDER`, `CONVERSATION_BULK_TAG`, `CONVERSATION_BULK_UNTAG`, `CONVERSATION_BULK_DELETE`, `FOLDER_LIST`, `FOLDER_CREATE`, `FOLDER_RENAME`, `FOLDER_UPDATE`, `FOLDER_REORDER`, `FOLDER_DELETE`, `TAG_LIST`, `TAG_CREATE`, `TAG_RENAME`, `TAG_DELETE`, `TAG_ADD`, `TAG_REMOVE`.

## Security & Data Integrity

- Rejects credential/token fields and prototype-pollution keys via `assertNoSensitiveData`.
- Validates IDs, labels, hex colors, filter enums, date bounds, and bulk ID arrays.
- Requires explicit `confirmed: true` for `deleteFolder`, `deleteTag`, and `bulkDeleteConversations`.
- Uses atomic IndexedDB transactions for all multi-record mutations.
- Never downgrades `syncStatus: 'complete'`.

## Known Limitations

- IndexedDB has no native full-text search index. When `searchMessages: true` is passed, `listConversations` performs a bounded in-memory lowercase substring scan up to `maxMessageScan` (default `5,000`, max `25,000`) and reports `messageSearchTruncated: true` if more records exist.
- Date-range filters compare `sourceUpdatedAt` when present, falling back to local `updatedAt`.
