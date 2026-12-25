# Step 3: Database & Settings Layer Guide

- **Database Name:** `SuperAIManagerDB`
- **Schema Version:** `1`
- **Modules:** `/extension/lib/database.js`, `/extension/lib/settings.js`
- **Tests:** `/extension/tests/database.test.js`, `/extension/tests/database-runner.html`, `/extension/tests/database-runner.js`, `/extension/tests/helpers/memory-indexeddb.js`
- **Permissions Added:** None (IndexedDB requires zero extra Manifest V3 permissions)

---

## 1. Object Stores (Exactly 10)

| # | Store | Primary Key | Indexes | Duplicate / Integrity Guarantees |
| --- | --- | --- | --- | --- |
| 1 | `conversations` | `id` | `updatedAt`, `createdAt`, `folderId`, `isArchived`, `isFavorite`, `isPinned`, `syncStatus`, `contentHash` | Refuses downgrading `complete` conversations with `incomplete`/`partial`/`pending` payloads |
| 2 | `messages` | `id` | `conversationId`, `parentId`, `createTime`, `branchId`, `role`, `conversationOrder` (`[conversationId, orderIndex]`) | Role & integer `orderIndex` validation; cascade delete helper available only on explicit call |
| 3 | `folders` | `id` | `slug` *(unique)*, `parentId`, `sortOrder` | Normalized unique slug prevents duplicate names; 6-digit hex color check |
| 4 | `tags` | `id` | `slug` *(unique)*, `label` | Case-insensitive unique slug prevents duplicate tags |
| 5 | `prompts` | `id` | `category`, `isFavorite`, `updatedAt`, `isChain` | Chain prompts require explicit `steps[]` array |
| 6 | `promptHistory` | `id` | `promptId`, `usedAt` | Bounded ring cap configured via `privacy.maxPromptHistory` |
| 7 | `mediaAssets` | `id` | `conversationId`, `messageId`, `mimeType`, `sha256` | Validated status (`cataloged`, `downloaded`, `unavailable`) |
| 8 | `settings` | `key` | *(primary key only)* | Validated group snapshots (`group:<name>`); merged non-destructively with defaults |
| 9 | `syncJobs` | `id` | `status`, `startedAt`, `mode` | Preserves cursor across unexpected close; recovered safely via `recoverInterruptedOperations()` |
| 10 | `diagnostics` | `id` | `timestamp`, `level`, `module`, `code` | Local-only capped entries; blocks secret/token fields recursively |

---

## 2. Security & Reliability Guarantees

- **Zero Credential Storage:** `assertNoSensitiveData()` recursively rejects fields such as `password`, `accessToken`, `refreshToken`, `sessionToken`, `idToken`, `authToken`, `authorization`, `cookie`, `cookies`, `apiKey`, `privateKey`, and prototype pollution keys (`__proto__`, `constructor`, `prototype`).
- **Security-Locked Settings:** In v1.0.0, `privacy.localOnly`, `privacy.requireExplicitPromptInsert`, and `export.escapeHtml` are locked to `true` and reject any mutation attempting to disable them (`SETTINGS_SECURITY_LOCKED`).
- **No Silent Data Loss:** No code path invokes `indexedDB.deleteDatabase()`. `resetSettings()` modifies only the `settings` store. `importBackup()` merges records safely and rejects malformed backups.
- **Safe Migrations:** `DEFAULT_MIGRATIONS` runs sequentially (`oldVersion < v <= newVersion`) inside the atomic upgrade transaction. Any error aborts the upgrade cleanly and leaves existing data intact.
- **Safe Shutdown & Recovery:** `close()` waits for active transactions before releasing the handle. `recoverInterruptedOperations()` transitions stuck `running` sync jobs into `interrupted` while preserving cursors.

---

## 3. Running Tests

### Option A — Node.js CLI (Zero Dependencies)
```bash
node extension/tests/database.test.js
```

### Option B — Browser Native IndexedDB Runner
Serve `/extension/` locally (ES modules require `http://`) and open:
```text
/extension/tests/database-runner.html
```
Click **Run Database Tests** to execute the exact same `runDatabaseTests()` suite directly against native Chromium `window.indexedDB`.

---

## 4. Actual Executed Test Report (Step 3)

Executed via `node extension/tests/database.test.js`:

| Test Case | Result | Time |
| --- | --- | --- |
| Initialization opens SuperAIManagerDB v1 and deduplicates concurrent calls | PASS | 2 ms |
| Creates exactly 10 required object stores and all schema indexes | PASS | 21 ms |
| Supports add, get, getAll, getByIndex, count, update, delete across all 10 stores | PASS | 43 ms |
| Rejects invalid stores, bad field types, circular objects, and secret/token keys | PASS | 1 ms |
| Prevents duplicate primary keys, duplicate unique slugs, and detects hash duplicates | PASS | 7 ms |
| Refuses downgrading complete conversations with incomplete or partial payloads | PASS | 4 ms |
| Rolls back entire transaction when an operation fails mid-transaction | PASS | 7 ms |
| Applies v1 -> v2 migrations non-destructively and aborts cleanly on failure | PASS | 7 ms |
| Settings persist across reconnects, enforce validation & security locks, and reset safely | PASS | 25 ms |
| Detects integrity issues and recovers interrupted running sync jobs without data loss | PASS | 30 ms |
| Exports and merges saim.backup.v1 snapshots safely and rejects malformed backups | PASS | 26 ms |
| DatabaseError produces safe serializable structured JSON | PASS | 0 ms |

**Summary:** `12/12 passed, 0 failed.`
