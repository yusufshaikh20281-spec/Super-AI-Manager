# Step 1: Project Architecture — Super AI Manager – Ultimate Edition

- **Product Name:** Super AI Manager – Ultimate Edition
- **Version:** 1.0.0
- **Standard:** Manifest V3 (ES Modules where supported, vanilla modern JavaScript)
- **Target Browsers:** Chrome, Microsoft Edge, Brave, Android Kiwi Browser (where Manifest V3 APIs such as `sidePanel` gracefully degrade)
- **Storage Engine:** IndexedDB (local-first primary database)
- **Build Target Folder:** `/extension/`

---

## 1. Directory Structure Blueprint

```text
extension/
├── manifest.json                     # Step 2  — MV3 manifest, minimum permissions, CSP
├── README.md                         # Step 1  — Overview and build sequence
├── ARCHITECTURE.md                   # Step 1  — Technical blueprint (this document)
├── INSTALL_GUIDE.md                  # Step 15 — Browser-specific install guide
├── DIAGNOSTICS_GUIDE.md              # Step 15 — Troubleshooting and recovery guide
├── assets/
│   └── icons/
│       ├── icon-16.png               # Step 2  — Toolbar icon (16×16)
│       ├── icon-32.png               # Step 2  — HiDPI toolbar icon (32×32)
│       ├── icon-48.png               # Step 2  — Extensions page icon (48×48)
│       └── icon-128.png              # Step 2  — Store / detail icon (128×128)
├── background/
│   └── service-worker.js             # Step 4  — Message router, sync coordinator, lifecycle
├── content/
│   ├── content-script.js             # Step 4  — Safe DOM bridge, explicit prompt insertion
│   └── chatgpt-adapter.js            # Step 4  — Read-only page adapter & active/archived hooks
├── popup/
│   ├── popup.html                    # Step 12 — Quick status & launcher UI
│   └── popup.js                      # Step 12 — Quick sync, search, dashboard/sidepanel triggers
├── sidepanel/
│   ├── sidepanel.html                # Step 12 — In-context companion panel
│   └── sidepanel.js                  # Step 12 — Quick prompts, folders, active chat actions
├── dashboard/
│   ├── dashboard.html                # Step 11 — Full management workspace
│   ├── dashboard.js                  # Step 11 — State controller, drag/drop, exports, diagnostics
│   └── dashboard.css                 # Step 11 — Light/dark theme tokens & responsive layout
├── lib/
│   ├── database.js                   # Step 3  — IndexedDB v1 schema, migrations, transactions, backup/restore
│   ├── settings.js                   # Step 3  — Typed settings schema, defaults, validation
│   ├── conversation-parser.js        # Step 5  — Tree/branch normalization, timestamps, multimodal extraction
│   ├── archive-engine.js             # Step 6  — Incremental scan, resume checkpoints, integrity checks
│   ├── media-manager.js              # Step 6  — Local media asset cataloging, MIME checks, manifests
│   ├── conversation-manager.js       # Step 7  — Folders, colors, tags, favorites, pins, bulk ops
│   ├── prompt-manager.js             # Step 8  — Templates, categories, {{variables}}, chains, history
│   ├── export-engine.js              # Step 9  — JSON, CSV, HTML (escaped), MD, TXT, PDF, ZIP builder
│   ├── sync-engine.js                # Step 10 — Manual/incremental/resumable queue, backoff, cancel
│   └── diagnostics.js                # Step 13 — Structured local error logs, health checks, repair report
└── tests/
    ├── test-runner.html              # Step 14 — Browser-based zero-dependency test harness
    ├── database.test.js              # Step 14 — Migration, transaction, duplicate & backup tests
    ├── parser.test.js                # Step 14 — Branch, regeneration, timestamp & multimodal tests
    ├── manager.test.js               # Step 14 — Folders, tags, filters, bulk safety tests
    ├── prompts.test.js               # Step 14 — Variable substitution, chains & import validation tests
    ├── export.test.js                # Step 14 — Format escaping, CSV quoting & ZIP manifest tests
    └── sync.test.js                  # Step 14 — Backoff, pause/resume & partial failure tests
```

---

## 2. Layered Architecture & Responsibilities

| Layer | Modules | Responsibility |
| --- | --- | --- |
| **Extension Host** | `manifest.json`, `background/service-worker.js` | Declares minimum permissions, hosts message validation router, manages `alarms`/resume checkpoints, isolates storage writes |
| **Page Integration** | `content/content-script.js`, `content/chatgpt-adapter.js` | Interacts strictly with the open ChatGPT origin (`chatgpt.com`, `chat.openai.com`), reads observable DOM/session-scoped payloads without exfiltrating tokens, inserts prompts only after explicit user action |
| **Local Data Core** | `lib/database.js`, `lib/settings.js`, `lib/diagnostics.js` | Single source of truth in IndexedDB (`SuperAIManagerDB`), atomic transactions, versioned migrations, JSON backup/restore with schema verification |
| **Domain Engines** | `conversation-parser.js`, `archive-engine.js`, `media-manager.js`, `conversation-manager.js`, `prompt-manager.js`, `export-engine.js`, `sync-engine.js` | Pure, testable business logic independent of DOM views so every engine can be verified directly in automated tests |
| **Presentation Views** | `dashboard/*`, `popup/*`, `sidepanel/*` | Zero business-logic duplication; communicates with domain engines via typed internal messages or ES module imports; escapes all untrusted text |

---

## 3. IndexedDB Schema Design (`SuperAIManagerDB`, Schema Version `1`)

| Object Store | `keyPath` | Key Indexes | Integrity Rules |
| --- | --- | --- | --- |
| `conversations` | `id` | `updatedAt`, `createdAt`, `folderId`, `isArchived`, `isFavorite`, `isPinned`, `syncStatus`, `contentHash` | Never overwrite a `complete` conversation with an `incomplete` payload; deduplicate by canonical `id` and compare `contentHash` |
| `messages` | `id` | `conversationId`, `parentId`, `createTime`, `branchId`, `role`, `[conversationId, orderIndex]` | Preserve original timestamps and tree linkage (`parentId`, `childrenIds`) to reconstruct both current and alternate branches |
| `folders` | `id` | `name` (unique normalized via `slug`), `parentId`, `sortOrder` | Folder deletion moves assigned conversations to `null` (Unfiled) atomically inside one transaction |
| `tags` | `id` | `slug` (unique), `label` | Normalized lowercase slug prevents case-duplicate tags |
| `prompts` | `id` | `category`, `isFavorite`, `updatedAt`, `isChain` | Supports `{{variable}}` templates and ordered multi-step `steps[]` chains |
| `promptHistory` | `id` | `promptId`, `usedAt` | Bounded ring history (configurable max count) storing resolved inputs and target conversation metadata |
| `mediaAssets` | `id` | `conversationId`, `messageId`, `mimeType`, `sha256` | Deduplicated by `sha256`; tracks `status` (`cataloged`, `downloaded`, `unavailable`) |
| `settings` | `key` | *(primary key)* | Validated against defaults schema on load; never wiped during database upgrades |
| `syncJobs` | `id` | `status`, `startedAt`, `mode` | Persists cursor, pending queue, retry counters, and last error so interrupted syncs resume safely |
| `diagnostics` | `id` | `timestamp`, `level`, `module`, `code` | Local-only capped diagnostic entries with zero secrets, cookies, or authorization headers |

---

## 4. Security, Privacy & Platform Compatibility

1. **Minimum Permissions (Manifest V3):**
   - `storage` — lightweight UI flags & last sync metadata.
   - `alarms` — optional safe resume ticks for user-initiated sync queues.
   - `sidePanel` — optional panel view (checked via `chrome.sidePanel?.open` so Kiwi Browser / older Chromium never crash).
   - `downloads` — saving user-requested exports cleanly.
   - `host_permissions` scoped strictly to `https://chatgpt.com/*` and `https://chat.openai.com/*`.
2. **Zero Exfiltration & Token Safety:**
   - No external analytics, telemetry, remote scripts, or backend servers.
   - Never reads, stores, or transmits passwords, cookies, or access tokens externally.
   - No automated CAPTCHA bypass, rate-limit circumvention, or access-control evasion.
3. **XSS & Import Safety:**
   - Strict Extension CSP (`script-src 'self'; object-src 'self'`).
   - All user/conversation text rendered through safe DOM APIs (`textContent`) or explicit HTML escaping (`escapeHtml`) for HTML/PDF exports.
   - All imported JSON/ZIP/prompt files are schema-validated before touching IndexedDB.
4. **Destructive Action Guards:**
   - Bulk delete, database restore, and folder deletion require explicit confirmation dialogs and atomic transactions.
   - No code path calls `indexedDB.deleteDatabase` automatically.

---

## 5. Typed Message-Passing Contract

All cross-context messages between `content-script`, `popup`, `sidepanel`, `dashboard`, and `service-worker` follow one validated envelope:

```js
{
  protocol: "saim.v1",
  requestId: "uuid-v4",
  type: "DOMAIN_ACTION",
  payload: {},
  timestamp: 1735148539000
}
```

- `service-worker.js` rejects any message where `sender.id !== chrome.runtime.id` or `protocol !== "saim.v1"`.
- Responses strictly follow `{ ok: true, data }` or `{ ok: false, error: { code, message, retryable } }`.
- Prompt insertion (`COMPOSER_INSERT_PROMPT`) is never triggered automatically; it requires an explicit button click in the UI.

---

## 6. Cross-Browser Compatibility Strategy

- **Chrome / Edge / Brave:** Full Manifest V3 support including `sidePanel`, ES module service worker, IndexedDB, and `downloads`.
- **Android Kiwi Browser:** Feature-detect `chrome.sidePanel`; when unavailable, fall back seamlessly to opening `dashboard/dashboard.html` or `sidepanel/sidepanel.html` in a new extension tab.
- **No Proprietary Dependencies:** Zero runtime CDN dependencies; all ZIP/PDF/CSV/Markdown generation happens 100% locally via self-contained modules.

---

## 7. Step 1 Verification Checklist

- [x] Every required module from the specification is mapped to a unique file and exact step.
- [x] IndexedDB schema defines all 10 required object stores with versioning and migration safety.
- [x] Minimum MV3 permissions and local-first privacy boundaries are explicitly defined.
- [x] Cross-browser fallback strategy covers Chrome, Edge, Brave, and Android Kiwi Browser.
- [x] No placeholder JS files or incomplete implementations introduced ahead of their assigned steps.
