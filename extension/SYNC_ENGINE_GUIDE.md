# Sync Engine Guide

Module: `extension/lib/sync-engine.js`  
Version: `1.0.0`  
Step: **Step 10 — Sync Engine**

## Overview

`SyncEngine` is a safe, local-first, **manual** synchronization coordinator for `conversations`, `folders`, `tags`, `prompts`, and validated `settings` (plus linked `messages` to preserve date-wise message timestamps). It tracks job progress and checkpoints in the existing `syncJobs` store (`mode: 'sync'`). No new IndexedDB object stores were added, and `ARCHITECTURE.md` / `manifest.json` remain unchanged.

## Security & Authorization Guarantees

- **Zero hidden uploads:** No destination is configured by default, and no background or automatic external transmission occurs.
- **Explicit destination consent:** `configureDestination(dest)` requires `authorized: true` and `userConsentConfirmed: true`, rejects secret/credential fields via `assertNoSensitiveData()`, and accepts only `local_file`, `authorized_endpoint`, or `custom` destination types.
- **Explicit user action:** `startSync()`, `resolveConflicts()`, and `restoreFromRecoveryBackup()` all require `userInitiated: true` (and `confirmed: true` for mutating merges/restores).
- **Auth/CAPTCHA/Rate-limit compliance:** Immediately halts (pauses safely without retrying or bypassing) on `AUTH_REQUIRED`, `CAPTCHA_REQUIRED`, `ACCESS_DENIED`, `UNAUTHORIZED`, `FORBIDDEN`, HTTP `401`/`403`, or `RATE_LIMITED` / HTTP `429`.
- **Settings invariants preserved:** `validateSyncSnapshot()` validates every settings group through `validateSettingsPatch()` so security-locked flags (`localOnly`, `requireExplicitPromptInsert`, `escapeHtml`) can never be weakened.

## Exports

- `SyncEngine` class & `createSyncEngine(options)` factory & default singleton
- Pure helpers: `computeRecordFingerprint(storeName, rec)`, `validateSyncSnapshot(rawSnapshot)`
- Constants: `SYNC_SNAPSHOT_FORMAT = 'saim.sync-snapshot.v1'`, `SYNC_STORES = ['conversations', 'folders', 'tags', 'prompts', 'settings']`

## Core Workflows

### Conflict Detection & Preview
`previewConflicts(remoteSnapshot, { stores })` performs a read-only comparison across local and remote records using:
- `contentHash` (or deterministic `computeContentHash` fallback via `computeRecordFingerprint`)
- `version` (when present, e.g., prompts)
- `sourceUpdatedAt` / `updatedAt` timestamps

Returns `{ toInsert, toPush, unchanged, conflicts, protectedCompleteIds, remoteMessages, summary }`.

### User-Confirmed Conflict Resolution
`resolveConflicts(plan, resolutions, { userInitiated: true, confirmed: true, defaultResolution })`:
- Supports per-record decisions (`keep_local`, `use_remote`, `skip`) keyed by `"<store>:<id>"`.
- Runs atomically inside one IndexedDB transaction (returns early without opening an empty readwrite transaction when there is no work to apply).
- **Unconditionally protects complete conversations** from downgrade even if `use_remote` is passed.
- Preserves date-wise conversation timestamps (`createdAt`, `sourceCreatedAt`, `updatedAt`, `sourceUpdatedAt`) and linked message timestamps.
- Skips duplicate folder/tag slugs safely without aborting unrelated records.

### Manual Sync Lifecycle
- `startSync({ userInitiated: true, direction, stores, confirmConflicts, resolutions })`
  - Pauses safely with `awaitingConflictResolution: true` whenever conflicts are detected and `confirmConflicts !== true`.
  - Uses conservative exponential backoff (`sync.maxRetries`, `sync.backoffBaseMs`, `sync.maxBackoffMs`) for transient retryable errors only.
  - Captures an optional pre-sync `saim.backup.v1` recovery snapshot.
- `pauseSync(jobId)` / `cancelSync(jobId)` — cooperative abort controls persisted to `syncJobs`.
- `resumeSync(jobId, options)` — resumes `paused` or `interrupted` sync jobs from persisted cursor.
- `retryJob(jobId, options)` — retries `failed`, `partial`, or `interrupted` jobs while incrementing `retryCount`.
- `recoverInterruptedJobs()` — transitions stale `running` jobs to `interrupted` safely without deleting data.
- `createRecoveryBackup()` / `restoreFromRecoveryBackup(backup, { userInitiated: true, confirmed: true })`.

## Service Worker (`saim.v1`) Actions

All 6 added actions are restricted strictly to `extension_page` senders (`FORBIDDEN_CONTEXT` returned to `content_script` callers):

`SYNC_JOB_LIST`, `SYNC_RECOVER_INTERRUPTED`, `SYNC_PREVIEW_CONFLICTS`, `SYNC_RESOLVE_CONFLICTS`, `SYNC_PAUSE`, `SYNC_CANCEL`.

## Known Limitations

- Active destination adapters are held in memory rather than persisting credentials or remote URLs into IndexedDB; users explicitly authorize and configure destinations per session.
- Remote transport protocols (e.g. cloud storage SDKs or WebDAV) are intentionally omitted from v1.0.0 to enforce zero hidden uploads and zero third-party runtime dependencies.
