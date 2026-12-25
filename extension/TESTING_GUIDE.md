# Super AI Manager – Ultimate Edition (v1.0.0)
## Automated Testing Guide (Step 14)

All tests are zero-dependency ES modules designed to run reproducibly in **Node.js (v20+)** and (for database/IndexedDB checks) inside any modern Chromium browser.

## Running All 16 Suites (Node.js)

```bash
node extension/tests/run-all.mjs
```

To run an individual suite:

```bash
node extension/tests/integration-security.test.js
```

## Running Browser-Native IndexedDB Tests

Open `extension/tests/test-runner.html` from the loaded extension origin (or a local static server serving `extension/`) and click **Run browser tests**. It executes `runDatabaseTests(globalThis.indexedDB)` against real Chromium IndexedDB with strict CSP compatibility (`textContent` only, no inline scripts).

## Test Suites (16 total, 113 tests)

1. `database.test.js` (12) — 10-store schema, CRUD, migrations, duplicates, integrity, recovery, backup/restore
2. `chatgpt-adapter.test.js` (5) — origin validation, route IDs, DOM/composer detection, SPA navigation, observer cleanup
3. `content-script.test.js` (5) — init guards, unsupported hosts, protocol checks, SPA events, explicit prompt insert
4. `service-worker.test.js` (5) — sender auth, context boundaries, DB/settings wiring, startup recovery
5. `conversation-parser.test.js` (8) — mapping graphs, branches, edits, regenerations, timestamps, multimodal refs, iterative 2,500-msg parse
6. `media-manager.test.js` (6) — pointer honesty, filename sanitization, dedupe, orphan/missing detection, safe cleanup
7. `archive-engine.test.js` (6) — pagination, incremental skip, retry/backoff, auth/CAPTCHA/429 halts, pause/cancel/recovery
8. `conversation-manager.test.js` (10) — search, bounded message truncation, folders, tags, bulk ops, 600-chat pagination
9. `prompt-manager.test.js` (8) — CRUD, optimistic lock, variables, inert rendering, history cap, explicit composer insert
10. `export-formats.test.js` (6) — completeness summary, JSON, RFC 4180 CSV + formula guard, escaped HTML, TXT, CRC-32 PKZIP
11. `export-manager.test.js` (6) — scoped exports, honest ZIP packaging, batching/pause/cancel, diagnostics export, import preview/restore
12. `sync-engine.test.js` (6) — consent/destination guards, conflicts, complete-record protection, retry/backoff, halts, recovery
13. `dashboard.test.js` (8) — calendar math, leap years, Dec↔Jan wrap, local TZ bucketing, invalid timestamps, keyboard nav, reader ordering, CSP audit
14. `popup-sidepanel.test.js` (6) — deep-link round-trip, Kiwi `sidePanel` tab fallback, summary normalization, date grouping, `saim.v1` wiring, CSP audit
15. `diagnostics.test.js` (8) — secret/content redaction, error classification, retention cap, filtering/sorting/pagination, confirmed clear, Export Center redaction
16. `integration-security.test.js` (8) — full E2E pipeline (parse→DB→media→org→UI helpers→ZIP/JSON export→fresh-DB restore), v1→v2 migration + orphan integrity, full `saim.v1` permission matrix (40+ actions), rapid SPA navigation, XSS/CSV/ZIP path-traversal guards, sync downgrade protection, diagnostics privacy E2E, Prompt Studio inert preview & manifest audit

## Documented Mocked Browser APIs

- `extension/tests/helpers/memory-indexeddb.js` — In-memory IndexedDB simulator supporting object stores, unique/compound indexes, transactions, and version upgrades. Note: `objectStore.clear()` is omitted in the simulator (handled safely via per-key `delete()` fallback in `lib/diagnostics.js`).
- `extension/tests/helpers/mock-dom-chrome.js` — Lightweight mocks for `window`, `history.pushState`/`replaceState`, `popstate`/`hashchange`, `MutationObserver`, `chrome.runtime`, and `chrome.alarms`.
- **Not mocked / real code:** Every module under `extension/lib/`, `extension/background/`, `extension/content/`, `extension/dashboard/`, `extension/popup/`, and `extension/sidepanel/` runs directly unmodified.
