# Step 6: Media Manager Guide

- **Module:** `/extension/lib/media-manager.js`
- **Dependencies:** `database.js`, `conversation-parser.js`
- **Database Stores Used:** `mediaAssets`, `conversations`, `messages` (zero new stores)
- **Manifest Format:** `saim.media-manifest.v1`

---

## 1. Core Capabilities

- **Honest Pointer Classification:** `classifyMediaPointer()` treats `file-service://`, `sediment://`, non-HTTPS URLs, and credential-bearing URLs as non-downloadable references. Never fakes successful downloads.
- **Path-Traversal Protection:** `sanitizeExportFileName()` strips `..`, slashes, null bytes, and reserved filename characters to prevent Zip-Slip vulnerabilities in exports.
- **Status Preservation:** Re-cataloging an asset never downgrades a verified `downloaded` status back to `cataloged`.
- **Duplicate Detection:** `findDuplicateMedia()` groups duplicates by SHA-256 digest when available, or by `assetPointer` / metadata fingerprint fallback.
- **Missing & Integrity Checks:** `detectMissingMedia()` and `checkMediaIntegrity()` identify unavailable assets, missing pointers, invalid MIME types, and orphaned records.
- **Export Organization & Manifests:** `organizeForExport(conversationId)` and `buildMediaManifest({ conversationIds })` produce collision-free paths (`media/<convId>/<fileName>`) and byte/status summaries.
- **Guarded Temporary Cleanup:** `cleanupUnreferencedTemporaryAssets({ confirmed: true })` deletes only orphaned assets explicitly marked `isTemporary: true`.
