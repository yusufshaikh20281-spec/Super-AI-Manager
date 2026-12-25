# Export Center Guide

Modules:
- `extension/lib/export-formats.js` — pure zero-DOM serializers & PKZIP binary builder
- `extension/lib/export-manager.js` — scoped selection, bounded batching, media reporting, job control, diagnostics export, and safe import preview/restore

Version: `1.0.0`  
Step: **Step 9 — Export Center**

## Overview

The Export Center runs **100% locally** with zero external uploads, telemetry, or CDN dependencies. It reuses the existing 10 IndexedDB object stores (tracking export jobs in `syncJobs` with `mode: 'export'`) and leaves `ARCHITECTURE.md` and `manifest.json` untouched.

## Supported Formats (`lib/export-formats.js`)

- **JSON (`saim.export.v1`)**: Full structured snapshot with metadata, `complete` flag, `incompleteReasons`, `selection`, `summary`, store records, `mediaManifest`, and `mediaReport`.
- **CSV (RFC 4180)**: Flat message table preserving conversation metadata, `parentId`, `orderIndex`, `branchId`, `isActiveBranch`, `isRegenerated`, `isEdited`, timestamps (`timestampStatus`: `present` | `missing`), `contentStatus` (`present` | `empty` | `missing`), tool metadata, and media references. Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) by default.
- **HTML**: Self-contained offline HTML5 document with **strict `escapeHtml()`** on every user-supplied value, zero `<script>` tags, explicit incomplete-export banner, branch/edit/regeneration badges, and media status notes.
- **TXT**: Clean readable plain-text transcript with completeness header, warnings, lineage flags, media references, and optional prompt library.
- **ZIP (`PKZIP` STORE + IEEE CRC-32)**: Valid binary archive bundling selected export formats (`exports/archive.json`, `exports/messages.csv`, `exports/archive.html`, `exports/archive.txt`, optional `exports/prompts.json` & `exports/diagnostics.json`), `media/media-manifest.json`, `media/media-report.json`, verified local downloaded media bytes, and a completeness `README.txt`.

## Honest Media Handling

Integrates `media-manager.js` directly:
- Binary media bytes are embedded inside ZIP archives **only** when `asset.status === 'downloaded'` and a real non-empty `Uint8Array` is provided by `localMediaBytesProvider(asset)`.
- Remote HTTPS pointers (`status: 'cataloged'`) are recorded in `mediaReport.referenceOnlyAssetIds` and never misrepresented as downloaded files.
- Unavailable or missing-pointer assets are reported in `mediaReport.unavailableAssetIds` and `mediaReport.missingPointerAssetIds`, causing `summary.isComplete` to remain `false`.

## Scoped Selection & Bounded Memory

`exportData(options)` requires `userInitiated: true` and supports:
- `scope`: `'all' | 'active' | 'archived' | 'selected'` (`conversationIds` required for `'selected'`)
- `folderId` (including `null` for Unfiled), `tagId` / `tagSlug`, `dateFrom` / `dateTo`
- `includeFolders`, `includeTags`, `includePrompts`, `includePromptHistory`, `includeMedia`, `includeDiagnostics`
- `batchSize` (default `100`, max `500`) with `onProgress` callbacks and cooperative `pauseJob(jobId)` / `cancelJob(jobId)` checks between records and batches
- `resumeExportJob(jobId, options)` safely restarts paused or interrupted export jobs using persisted selection metadata in `syncJobs`

## Safe Import & Restore

Accepts both `saim.backup.v1` and `saim.export.v1` JSON payloads (capped at `100 MiB`):
- `previewImport(rawInput)` validates JSON structure, rejects secret-bearing keys recursively, and reports per-store counts, `newConversations`, `duplicateIds`, `duplicateHashes`, `conflicts`, and `protectedCompleteIds`.
- `importBackup(rawInput, options)` requires **both** `userInitiated: true` AND `confirmed: true`, executes inside one atomic IndexedDB transaction, handles duplicate folder/tag slugs safely, supports `conflictPolicy: 'skip' | 'keep_existing' | 'merge_newer'` (default `'skip'`), and **never** downgrades existing `complete` conversations.

## Diagnostics Export

`exportDiagnosticsReport({ userInitiated: true })` returns a redacted local JSON snapshot (`saim.diagnostics.v1`) combining `db.checkIntegrity()` across all 10 stores with stored `diagnostics` entries.

## Service Worker (`saim.v1`) Actions

All 7 added actions are restricted strictly to `extension_page` senders (`FORBIDDEN_CONTEXT` returned to `content_script` callers):

`EXPORT_RUN`, `EXPORT_JOB_LIST`, `EXPORT_JOB_PAUSE`, `EXPORT_JOB_CANCEL`, `EXPORT_DIAGNOSTICS`, `IMPORT_PREVIEW`, `IMPORT_CONFIRM`.

## Known Limitations

- ZIP output uses standard uncompressed `STORE` mode (method `0`) with IEEE CRC-32 checksums for zero-dependency offline compatibility across all Chromium browsers and unpackers; compressed DEFLATE archives would require an external compression library or streaming `CompressionStream` wrapper in a future version.
- Resuming a paused or interrupted export job restarts extraction cleanly from the persisted `syncJobs` selection rather than persisting partially written binary ZIP chunks in IndexedDB.
- Media binary bytes must be supplied locally via `localMediaBytesProvider` because private ChatGPT pointers (`file-service://`, `sediment://`) are never fetched outside authorized sessions.
