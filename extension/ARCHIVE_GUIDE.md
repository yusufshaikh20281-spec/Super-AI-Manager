# Step 6: Archive Engine Guide

- **Module:** `/extension/lib/archive-engine.js`
- **Dependencies:** `database.js`, `settings.js`, `conversation-parser.js`, `media-manager.js`
- **Database Stores Used:** `conversations`, `messages`, `mediaAssets`, `syncJobs` (zero new stores)

---

## 1. Key Guarantees

- **Strict pagination truth:** Never marks a job `complete` if pagination ended early (`maxPages`, pause, cancel, or error). Exact `cursor`, `phase`, and `seenIds` persist in `syncJobs`.
- **Complete-record protection:** Persists through `persistParsedConversation()` with `allowIncompleteDowngrade: false`. Any attempt to overwrite a `complete` conversation with `incomplete`/`partial` data increments `protectedCount` and keeps the original record intact.
- **Auth, CAPTCHA & Rate-Limit Respect:** Immediately pauses on HTTP `401`/`403`, `AUTH_REQUIRED`, `CAPTCHA_REQUIRED`, `ACCESS_DENIED`, or `429 RATE_LIMITED` (when `pauseOnRateLimit` is enabled) without retrying to bypass protections.
- **Zero Credential Collection:** Never accesses cookies, passwords, or access tokens; never transmits data externally.
- **Conservative Backoff & Cancellation:** Supports `AbortController`-backed `pause(jobId)` and `cancel(jobId)`, incremental `updatedAt` skipping, date-range filtering, selected ID fetching, and crash recovery via `recoverInterruptedJobs()`.

---

## 2. Primary API

- `createArchiveEngine({ database, settings, mediaManager, source, sleep })`
- `engine.startScan({ mode, includeArchived, dateFrom, dateTo, pageSize, maxPages, onProgress })`
- `engine.resumeScan(jobId, { retryFailed, maxPages, onProgress })`
- `engine.fetchSelected(conversationIds, { isArchived, onProgress })`
- `engine.pause(jobId)` / `engine.cancel(jobId)`
- `engine.recoverInterruptedJobs()`
