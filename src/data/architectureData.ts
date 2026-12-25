export interface ArchitectureFile {
  path: string;
  folder: string;
  filename: string;
  step: number;
  layer: 'Extension Host' | 'Page Integration' | 'Data Core' | 'Domain Engine' | 'Presentation' | 'Testing' | 'Assets' | 'Documentation';
  purpose: string;
  dependencies: string[];
  installNote: string;
  status: 'completed' | 'planned';
}

export interface DbStoreSpec {
  name: string;
  keyPath: string;
  indexes: string[];
  purpose: string;
  integrityRule: string;
  retention: string;
}

export interface RoadmapStep {
  step: number;
  title: string;
  deliverables: string[];
  verification: string;
  status: 'current' | 'completed' | 'upcoming';
}

export interface SecurityControl {
  category: string;
  control: string;
  implementation: string;
  scope: string;
}

export const ARCHITECTURE_FILES: ArchitectureFile[] = [
  {
    path: 'extension/ARCHITECTURE.md',
    folder: 'extension/',
    filename: 'ARCHITECTURE.md',
    step: 1,
    layer: 'Documentation',
    purpose: 'Full architectural blueprint covering module layout, IndexedDB v1 schema, message envelopes, privacy rules, and cross-browser fallbacks.',
    dependencies: [],
    installNote: 'Created in Step 1 inside /extension/. Keep updated when schema versions evolve.',
    status: 'completed',
  },
  {
    path: 'extension/README.md',
    folder: 'extension/',
    filename: 'README.md',
    step: 1,
    layer: 'Documentation',
    purpose: 'Project entry point listing browser support, step roadmap, and unpacked extension loading instructions.',
    dependencies: ['ARCHITECTURE.md'],
    installNote: 'Created in Step 1 inside /extension/.',
    status: 'completed',
  },
  {
    path: 'extension/manifest.json',
    folder: 'extension/',
    filename: 'manifest.json',
    step: 2,
    layer: 'Extension Host',
    purpose: 'Manifest V3 definition with minimum permissions, strict CSP, service worker registration, side panel entry, and scoped ChatGPT host permissions.',
    dependencies: ['assets/icons/*'],
    installNote: 'Created in Step 2 at extension root so browsers recognize it via Load unpacked.',
    status: 'completed',
  },
  {
    path: 'extension/MANIFEST_VALIDATION.md',
    folder: 'extension/',
    filename: 'MANIFEST_VALIDATION.md',
    step: 2,
    layer: 'Documentation',
    purpose: 'Step 2 validation report covering permissions audit, CSP verification, registered path status, and browser-specific limitations.',
    dependencies: ['manifest.json'],
    installNote: 'Created in Step 2 inside /extension/.',
    status: 'completed',
  },
  {
    path: 'extension/assets/icons/',
    folder: 'extension/assets/icons/',
    filename: 'icon-{16,32,48,128}.png',
    step: 2,
    layer: 'Assets',
    purpose: 'Original crisp raster icons across standard Chromium toolbar, HiDPI, management, and detail views.',
    dependencies: [],
    installNote: 'Generated locally as 4 valid RGBA PNG files (16×16, 32×32, 48×48, 128×128).',
    status: 'completed',
  },
  {
    path: 'extension/lib/database.js',
    folder: 'extension/lib/',
    filename: 'database.js',
    step: 3,
    layer: 'Data Core',
    purpose: 'IndexedDB primary database wrapper (SuperAIManagerDB v1) with safe version migrations, atomic transaction helpers, duplicate guards, integrity checks, recovery, and JSON backup/restore.',
    dependencies: [],
    installNote: 'Created in Step 3. Imported as an ES module by domain engines and UI controllers.',
    status: 'completed',
  },
  {
    path: 'extension/lib/settings.js',
    folder: 'extension/lib/',
    filename: 'settings.js',
    step: 3,
    layer: 'Data Core',
    purpose: 'Validated user preferences covering theme, export defaults, conservative sync limits, privacy invariants, and safe reset/import/export.',
    dependencies: ['lib/database.js'],
    installNote: 'Created in Step 3. Loaded on startup with non-destructive defaults merging.',
    status: 'completed',
  },
  {
    path: 'extension/DATABASE_GUIDE.md',
    folder: 'extension/',
    filename: 'DATABASE_GUIDE.md',
    step: 3,
    layer: 'Documentation',
    purpose: 'Database schema guide, security invariants, test runner instructions, and 12/12 executed unit test report.',
    dependencies: ['lib/database.js', 'lib/settings.js'],
    installNote: 'Created in Step 3 inside /extension/.',
    status: 'completed',
  },
  {
    path: 'extension/background/service-worker.js',
    folder: 'extension/background/',
    filename: 'service-worker.js',
    step: 4,
    layer: 'Extension Host',
    purpose: 'Central message validation router, sender origin verification, context privilege enforcement, DB/settings integration, and lifecycle recovery.',
    dependencies: ['lib/database.js', 'lib/settings.js'],
    installNote: 'Created in Step 4. Registered as module service worker inside manifest.json.',
    status: 'completed',
  },
  {
    path: 'extension/content/content-script.js',
    folder: 'extension/content/',
    filename: 'content-script.js',
    step: 4,
    layer: 'Page Integration',
    purpose: 'Thin MV3 classic content script bridge with duplicate-injection guards, saim.v1 validation, navigation notifications, and explicit prompt insertion.',
    dependencies: ['content/chatgpt-adapter.js'],
    installNote: 'Created in Step 4. Injected solely on chatgpt.com and chat.openai.com origins.',
    status: 'completed',
  },
  {
    path: 'extension/content/chatgpt-adapter.js',
    folder: 'extension/content/',
    filename: 'chatgpt-adapter.js',
    step: 4,
    layer: 'Page Integration',
    purpose: 'Isolated read-only DOM/SPA adapter for conversation IDs, turns, titles, composers, and safe History/MutationObserver cleanup.',
    dependencies: [],
    installNote: 'Created in Step 4. Classic MV3 script decoupled from UI so selector updates touch one file.',
    status: 'completed',
  },
  {
    path: 'extension/lib/conversation-parser.js',
    folder: 'extension/lib/',
    filename: 'conversation-parser.js',
    step: 5,
    layer: 'Domain Engine',
    purpose: 'Normalizes mapping graphs and flat arrays into validated DB records preserving timestamps, branches, regenerations, edits, tool calls, multimodal refs, and unknown metadata.',
    dependencies: ['lib/database.js'],
    installNote: 'Created in Step 5. Pure zero-DOM module with iterative DFS traversal.',
    status: 'completed',
  },
  {
    path: 'extension/lib/archive-engine.js',
    folder: 'extension/lib/',
    filename: 'archive-engine.js',
    step: 6,
    layer: 'Domain Engine',
    purpose: 'Resumable active/archived scan engine with pagination checkpoints, incremental skipping, date filters, backoff retries, auth/CAPTCHA halts, cancellation, and complete-record protection.',
    dependencies: ['lib/database.js', 'lib/settings.js', 'lib/conversation-parser.js', 'lib/media-manager.js'],
    installNote: 'Created in Step 6. Never marks unfinished pagination as complete.',
    status: 'completed',
  },
  {
    path: 'extension/lib/media-manager.js',
    folder: 'extension/lib/',
    filename: 'media-manager.js',
    step: 6,
    layer: 'Domain Engine',
    purpose: 'Media metadata cataloger, duplicate SHA-256/pointer detector, missing media checker, safe export path organizer, ZIP manifest generator, and guarded temp cleanup.',
    dependencies: ['lib/database.js', 'lib/conversation-parser.js'],
    installNote: 'Created in Step 6. Never fakes private/expired downloads.',
    status: 'completed',
  },
  {
    path: 'extension/lib/conversation-manager.js',
    folder: 'extension/lib/',
    filename: 'conversation-manager.js',
    step: 7,
    layer: 'Domain Engine',
    purpose: 'CRUD operations for folders, folder colors, drag/drop sort order, tags, favorites, pins, advanced filters, bulk organization, and guarded bulk deletion.',
    dependencies: ['lib/database.js'],
    installNote: 'Created in Step 7. All multi-record mutations run inside atomic IndexedDB transactions.',
    status: 'completed',
  },
  {
    path: 'extension/lib/prompt-manager.js',
    folder: 'extension/lib/',
    filename: 'prompt-manager.js',
    step: 8,
    layer: 'Domain Engine',
    purpose: 'Prompt library, categories, favorites, {{variable}} extraction/rendering, ordered multi-step chains, history tracking, and validated collection import/export.',
    dependencies: ['lib/database.js'],
    installNote: 'Created in Step 8. Enforces safe single-pass substitution without eval or HTML execution.',
    status: 'completed',
  },
  {
    path: 'extension/lib/export-manager.js + export-formats.js',
    folder: 'extension/lib/',
    filename: 'export-manager.js, export-formats.js',
    step: 9,
    layer: 'Domain Engine',
    purpose: 'Local generators for JSON, CSV (RFC 4180 + formula guard), HTML (escaped), TXT, and binary PKZIP packages with media manifests, job tracking, and safe import preview/restore.',
    dependencies: ['lib/database.js', 'lib/media-manager.js', 'lib/conversation-parser.js'],
    installNote: 'Created in Step 9. Zero external CDN dependencies; supports scoped selection, bounded batching, and complete-record protection.',
    status: 'completed',
  },
  {
    path: 'extension/lib/sync-engine.js',
    folder: 'extension/lib/',
    filename: 'sync-engine.js',
    step: 10,
    layer: 'Domain Engine',
    purpose: 'Manual, incremental, and resumable sync queue with conservative throttling, exponential backoff, pause/resume/cancel controls, and failed-item recovery.',
    dependencies: ['lib/database.js', 'lib/archive-engine.js', 'lib/settings.js'],
    installNote: 'Created in Step 10. Requires explicit authorized destination & user consent; halts cleanly on auth/rate-limit.',
    status: 'completed',
  },
  {
    path: 'extension/dashboard/dashboard.html',
    folder: 'extension/dashboard/',
    filename: 'dashboard.html',
    step: 11,
    layer: 'Presentation',
    purpose: 'Primary full-tab workspace hosting sidebar navigation, stats, conversation table, folder tree, Prompt Studio, Export Center, Settings, and Diagnostics.',
    dependencies: ['dashboard/dashboard.css', 'dashboard/dashboard.js'],
    installNote: 'Opened from popup, side panel, or Kiwi Browser fallback tab.',
    status: 'completed',
  },
  {
    path: 'extension/dashboard/dashboard.css',
    folder: 'extension/dashboard/',
    filename: 'dashboard.css',
    step: 11,
    layer: 'Presentation',
    purpose: 'Self-contained stylesheet implementing light/dark themes, responsive breakpoints, focus rings, and tabular numeral alignment.',
    dependencies: [],
    installNote: 'No external font CDNs required for strict offline MV3 CSP.',
    status: 'completed',
  },
  {
    path: 'extension/dashboard/dashboard.js',
    folder: 'extension/dashboard/',
    filename: 'dashboard.js',
    step: 11,
    layer: 'Presentation',
    purpose: 'Date-Wise Chat Reader & full 9-view dashboard controller routing strictly via saim.v1 service-worker messages with safe textContent DOM rendering.',
    dependencies: ['background/service-worker.js'],
    installNote: 'Created in Step 11; exports pure helpers for Node.js tests.',
    status: 'completed',
  },
  {
    path: 'extension/popup/popup.html',
    folder: 'extension/popup/',
    filename: 'popup.html',
    step: 12,
    layer: 'Presentation',
    purpose: 'Compact toolbar popup displaying quick archive count, active sync status, instant search, and shortcuts to Dashboard and Side Panel.',
    dependencies: ['popup/popup.js'],
    installNote: 'Registered as action.default_popup inside manifest.json.',
    status: 'completed',
  },
  {
    path: 'extension/popup/popup.js',
    folder: 'extension/popup/',
    filename: 'popup.js',
    step: 12,
    layer: 'Presentation',
    purpose: 'Routes quick search, recent chats, stats, theme toggle, Dashboard deep-links, and Kiwi tab fallback strictly via saim.v1 messages.',
    dependencies: ['dashboard/dashboard.js'],
    installNote: 'Zero direct IndexedDB access; exports pure helpers for Node.js tests.',
    status: 'completed',
  },
  {
    path: 'extension/sidepanel/sidepanel.html',
    folder: 'extension/sidepanel/',
    filename: 'sidepanel.html',
    step: 12,
    layer: 'Presentation',
    purpose: 'Companion browser panel with By Date, Recent, and Search tabs plus quick jumps to Calendar, Archive, and Settings.',
    dependencies: ['sidepanel/sidepanel.css', 'sidepanel/sidepanel.js'],
    installNote: 'Registered via side_panel.default_path in manifest.json.',
    status: 'completed',
  },
  {
    path: 'extension/sidepanel/sidepanel.js',
    folder: 'extension/sidepanel/',
    filename: 'sidepanel.js',
    step: 12,
    layer: 'Presentation',
    purpose: 'Date-wise browsing, recent chats, search with truncation banner, and deep-links into the full Dashboard reader via saim.v1.',
    dependencies: ['dashboard/dashboard.js', 'popup/popup.js'],
    installNote: 'Reuses shared helpers; exports pure date-grouping helpers for Node.js tests.',
    status: 'completed',
  },
  {
    path: 'extension/lib/diagnostics.js',
    folder: 'extension/lib/',
    filename: 'diagnostics.js',
    step: 13,
    layer: 'Data Core',
    purpose: 'Centralized local diagnostic recorder, strict privacy redactor, error classifier, retention ring buffer, filtering/sorting/pagination, confirmed clear, and recovery.',
    dependencies: ['lib/database.js'],
    installNote: 'Created in Step 13; strips passwords, tokens, cookies, and private conversation content.',
    status: 'completed',
  },
  {
    path: 'extension/tests/',
    folder: 'extension/tests/',
    filename: 'run-all.mjs + test-runner.html + 16 suites',
    step: 14,
    layer: 'Testing',
    purpose: 'Zero-dependency automated test suite (113 tests across 16 suites) covering database, parser, archive, media, manager, prompts, exports/ZIP, sync, UI, diagnostics, and full saim.v1 security matrix.',
    dependencies: ['lib/*', 'dashboard/*', 'popup/*', 'sidepanel/*', 'background/*', 'content/*'],
    installNote: 'Run `node extension/tests/run-all.mjs` or open `extension/tests/test-runner.html` in Chromium.',
    status: 'completed',
  },
  {
    path: 'extension/INSTALL_GUIDE.md & DIAGNOSTICS_GUIDE.md',
    folder: 'extension/',
    filename: 'INSTALL_GUIDE.md, DIAGNOSTICS_GUIDE.md',
    step: 15,
    layer: 'Documentation',
    purpose: 'Browser installation guides (Chrome, Edge, Brave, Kiwi), troubleshooting runbook, and packaged v1.0.0 ZIP archive checklist.',
    dependencies: ['All prior steps'],
    installNote: 'Packaged cleanly in final release bundle.',
    status: 'planned',
  },
];

export const DB_STORES: DbStoreSpec[] = [
  {
    name: 'conversations',
    keyPath: 'id',
    indexes: ['updatedAt', 'createdAt', 'folderId', 'isArchived', 'isFavorite', 'isPinned', 'syncStatus', 'contentHash'],
    purpose: 'Master metadata index for active and archived conversations, folder linkage, tags, pin/favorite flags, and sync completeness.',
    integrityRule: 'Refuses downgrading syncStatus from complete to partial/incomplete; verifies contentHash before overwriting.',
    retention: 'Persistent until explicit confirmed deletion.',
  },
  {
    name: 'messages',
    keyPath: 'id',
    indexes: ['conversationId', 'parentId', 'createTime', 'branchId', 'role', '[conversationId, orderIndex]'],
    purpose: 'Ordered conversation turns preserving original timestamps, parent/child graph links, branch identifiers, and regeneration variants.',
    integrityRule: 'Unique compound ordering per branch; orphan checks run during diagnostics.',
    retention: 'Cascades atomically when parent conversation is deleted.',
  },
  {
    name: 'folders',
    keyPath: 'id',
    indexes: ['slug (unique)', 'parentId', 'sortOrder'],
    purpose: 'Hierarchical or flat user folders with validated hex color tokens and drag-and-drop ordering positions.',
    integrityRule: 'Deleting a folder moves member conversations to null (Unfiled) inside one transaction.',
    retention: 'Persistent until explicit deletion.',
  },
  {
    name: 'tags',
    keyPath: 'id',
    indexes: ['slug (unique)', 'label'],
    purpose: 'Reusable conversation labels normalized via lowercase slug to eliminate near-duplicates.',
    integrityRule: 'Case-insensitive unique slug constraint enforced during writes.',
    retention: 'Persistent; optional cleanup of unused tags.',
  },
  {
    name: 'prompts',
    keyPath: 'id',
    indexes: ['category', 'isFavorite', 'updatedAt', 'isChain'],
    purpose: 'Reusable templates supporting {{variable}} placeholders, categories, favorite status, and ordered multi-step chains.',
    integrityRule: 'Strict schema validation on import before merging into store.',
    retention: 'Persistent with JSON collection export/import.',
  },
  {
    name: 'promptHistory',
    keyPath: 'id',
    indexes: ['promptId', 'usedAt'],
    purpose: 'Chronological audit of executed prompts and resolved variable values for quick re-use.',
    integrityRule: 'Bounded retention cap configurable in settings (default 250 items).',
    retention: 'Oldest entries pruned safely when cap is exceeded.',
  },
  {
    name: 'mediaAssets',
    keyPath: 'id',
    indexes: ['conversationId', 'messageId', 'mimeType', 'sha256'],
    purpose: 'Tracks multimodal attachments, SHA-256 deduplication digests, byte sizes, and export availability status.',
    integrityRule: 'Rejects unverified MIME mismatches; records missing files explicitly in manifest.',
    retention: 'Linked to conversation lifecycle.',
  },
  {
    name: 'settings',
    keyPath: 'key',
    indexes: ['key (primary)'],
    purpose: 'Key-value configuration store for theme, sync concurrency limits, retry budgets, and export presets.',
    integrityRule: 'Merged non-destructively with defaults during migrations.',
    retention: 'Never cleared during schema upgrades.',
  },
  {
    name: 'syncJobs',
    keyPath: 'id',
    indexes: ['status', 'startedAt', 'mode'],
    purpose: 'Durable queue state containing pagination cursors, retry queues, progress counters, and cancellation markers.',
    integrityRule: 'Checkpointed after each conversation batch to support safe pause/resume after browser restarts.',
    retention: 'Retains recent job history (default 50 runs).',
  },
  {
    name: 'diagnostics',
    keyPath: 'id',
    indexes: ['timestamp', 'level', 'module', 'code'],
    purpose: 'Local-only structured event log for sync errors, migration checks, and integrity repair summaries.',
    integrityRule: 'Sanitizes payloads to drop auth headers, cookies, tokens, and raw passwords.',
    retention: 'Capped ring buffer (default 1,000 entries).',
  },
];

export const ROADMAP_STEPS: RoadmapStep[] = [
  {
    step: 1,
    title: 'Project architecture',
    deliverables: ['extension/ARCHITECTURE.md', 'extension/README.md', 'Schema & message contracts'],
    verification: 'Every required module, store, permission, and cross-browser fallback is accounted for.',
    status: 'completed',
  },
  {
    step: 2,
    title: 'Manifest V3',
    deliverables: ['extension/manifest.json', 'extension/assets/icons/*', 'extension/MANIFEST_VALIDATION.md'],
    verification: '16/16 JSON, CSP, permissions, and PNG dimension checks passed.',
    status: 'completed',
  },
  {
    step: 3,
    title: 'Database layer',
    deliverables: ['lib/database.js', 'lib/settings.js', 'DATABASE_GUIDE.md', 'tests/database.test.js'],
    verification: '12/12 automated unit tests passed covering all 10 stores, migrations, rollback & recovery.',
    status: 'completed',
  },
  {
    step: 4,
    title: 'ChatGPT integration',
    deliverables: ['background/service-worker.js', 'content/content-script.js', 'content/chatgpt-adapter.js', 'STEP4_TEST_REPORT.md'],
    verification: '15/15 new integration tests passed (27/27 total with Step 3 regression).',
    status: 'completed',
  },
  {
    step: 5,
    title: 'Conversation parser',
    deliverables: ['lib/conversation-parser.js', 'tests/conversation-parser.test.js', 'PARSER_GUIDE.md', 'STEP5_TEST_REPORT.md'],
    verification: '8/8 new parser tests passed (35/35 total with regression suites).',
    status: 'completed',
  },
  {
    step: 6,
    title: 'Archive engine',
    deliverables: ['lib/archive-engine.js', 'lib/media-manager.js', 'ARCHIVE_GUIDE.md', 'MEDIA_GUIDE.md', 'STEP6_TEST_REPORT.md'],
    verification: '12/12 new archive & media tests passed (47/47 total with regression suites).',
    status: 'completed',
  },
  {
    step: 7,
    title: 'Chat manager',
    deliverables: ['lib/conversation-manager.js', 'tests/conversation-manager.test.js', 'CONVERSATION_MANAGER_GUIDE.md', 'STEP7_TEST_REPORT.md'],
    verification: '10/10 new manager & service-worker tests passed (57/57 total with regression suites).',
    status: 'completed',
  },
  {
    step: 8,
    title: 'Prompt Studio',
    deliverables: ['lib/prompt-manager.js', 'tests/prompt-manager.test.js', 'PROMPT_STUDIO_GUIDE.md', 'STEP8_TEST_REPORT.md'],
    verification: '8/8 new Prompt Studio & service-worker tests passed (65/65 total with regression suites).',
    status: 'completed',
  },
  {
    step: 9,
    title: 'Export Center',
    deliverables: ['lib/export-manager.js', 'lib/export-formats.js', 'tests/export-*.test.js', 'EXPORT_CENTER_GUIDE.md', 'STEP9_TEST_REPORT.md'],
    verification: '12/12 new Export Center & format tests passed (77/77 total with regression suites).',
    status: 'completed',
  },
  {
    step: 10,
    title: 'Sync engine',
    deliverables: ['lib/sync-engine.js', 'tests/sync-engine.test.js', 'SYNC_ENGINE_GUIDE.md', 'STEP10_TEST_REPORT.md'],
    verification: '6/6 new Sync Engine & service-worker tests passed (83/83 total with regression suites).',
    status: 'completed',
  },
  {
    step: 11,
    title: 'Dashboard UI',
    deliverables: ['dashboard/dashboard.html', 'dashboard/dashboard.css', 'dashboard/dashboard.js', 'DASHBOARD_GUIDE.md', 'STEP11_TEST_REPORT.md'],
    verification: '8/8 new Dashboard & Date-Wise Reader tests passed (91/91 total across 13 suites).',
    status: 'completed',
  },
  {
    step: 12,
    title: 'Popup and Side Panel',
    deliverables: ['popup/popup.{html,css,js}', 'sidepanel/sidepanel.{html,css,js}', 'POPUP_SIDEPANEL_GUIDE.md', 'STEP12_TEST_REPORT.md'],
    verification: '6/6 new Popup & Side Panel tests passed (97/97 total across 14 suites).',
    status: 'completed',
  },
  {
    step: 13,
    title: 'Diagnostics and error handling',
    deliverables: ['lib/diagnostics.js', 'tests/diagnostics.test.js', 'DIAGNOSTICS_GUIDE.md', 'STEP13_TEST_REPORT.md'],
    verification: '8/8 new Diagnostics & privacy tests passed (105/105 total across 15 suites).',
    status: 'completed',
  },
  {
    step: 14,
    title: 'Automated tests',
    deliverables: ['tests/integration-security.test.js', 'tests/run-all.mjs', 'tests/test-runner.{html,js}', 'TESTING_GUIDE.md', 'STEP14_TEST_REPORT.md'],
    verification: '113/113 tests passed across 16 suites (0 failed suites).',
    status: 'current',
  },
  {
    step: 15,
    title: 'Final ZIP and installation guide',
    deliverables: ['INSTALL_GUIDE.md', 'DIAGNOSTICS_GUIDE.md', 'v1.0.0 ZIP archive'],
    verification: 'Full clean install verification across Chrome, Edge, Brave, and Kiwi fallback path.',
    status: 'upcoming',
  },
];

export const SECURITY_CONTROLS: SecurityControl[] = [
  {
    category: 'Minimum Permissions',
    control: 'Scoped MV3 permissions',
    implementation: 'Requests only storage, alarms, sidePanel, downloads, and host_permissions for chatgpt.com and chat.openai.com.',
    scope: 'manifest.json',
  },
  {
    category: 'Local-First Privacy',
    control: 'Zero external data transmission',
    implementation: 'All indexing, parsing, search, prompt templating, ZIP creation, and diagnostics execute locally with no remote servers or analytics.',
    scope: 'All modules',
  },
  {
    category: 'Credential Isolation',
    control: 'No token or cookie exfiltration',
    implementation: 'Never collects, persists, or transmits passwords, cookies, or authorization tokens outside the active browser origin.',
    scope: 'chatgpt-adapter.js & diagnostics.js',
  },
  {
    category: 'Rate-Limit Compliance',
    control: 'Conservative throttled sync',
    implementation: 'Serial/bounded concurrency with jittered exponential backoff, explicit pause/cancel controls, and immediate halt on CAPTCHA or auth walls.',
    scope: 'sync-engine.js',
  },
  {
    category: 'XSS Prevention',
    control: 'Strict CSP and HTML escaping',
    implementation: "Extension CSP locks scripts to 'self'; UI uses textContent and HTML/PDF exports escape all user-generated markup.",
    scope: 'manifest.json, dashboard.js, export-engine.js',
  },
  {
    category: 'Input Validation',
    control: 'Schema-checked imports & messages',
    implementation: 'Rejects cross-extension messages without protocol saim.v1 and validates imported JSON/ZIP manifests before database writes.',
    scope: 'service-worker.js, database.js, prompt-manager.js',
  },
  {
    category: 'Data Safety',
    control: 'Guarded destructive operations',
    implementation: 'Requires explicit confirmation for bulk delete, folder deletion, and database restore; never runs automatic deleteDatabase calls.',
    scope: 'conversation-manager.js, dashboard.js',
  },
];

export const DIRECTORY_TREE_TEXT = `extension/
├── manifest.json                     (Step 2)
├── README.md                         (Step 1)
├── ARCHITECTURE.md                   (Step 1)
├── INSTALL_GUIDE.md                  (Step 15)
├── DIAGNOSTICS_GUIDE.md              (Step 15)
├── assets/
│   └── icons/
│       ├── icon-16.png               (Step 2)
│       ├── icon-32.png               (Step 2)
│       ├── icon-48.png               (Step 2)
│       └── icon-128.png              (Step 2)
├── background/
│   └── service-worker.js             (Step 4)
├── content/
│   ├── content-script.js             (Step 4)
│   └── chatgpt-adapter.js            (Step 4)
├── popup/
│   ├── popup.html                    (Step 12)
│   └── popup.js                      (Step 12)
├── sidepanel/
│   ├── sidepanel.html                (Step 12)
│   └── sidepanel.js                  (Step 12)
├── dashboard/
│   ├── dashboard.html                (Step 11)
│   ├── dashboard.js                  (Step 11)
│   └── dashboard.css                 (Step 11)
├── lib/
│   ├── database.js                   (Step 3)
│   ├── settings.js                   (Step 3)
│   ├── conversation-parser.js        (Step 5)
│   ├── archive-engine.js             (Step 6)
│   ├── media-manager.js              (Step 6)
│   ├── conversation-manager.js       (Step 7)
│   ├── prompt-manager.js             (Step 8)
│   ├── export-engine.js              (Step 9)
│   ├── sync-engine.js                (Step 10)
│   └── diagnostics.js                (Step 13)
└── tests/
    ├── test-runner.html              (Step 14)
    ├── database.test.js              (Step 14)
    ├── parser.test.js                (Step 14)
    ├── manager.test.js               (Step 14)
    ├── prompts.test.js               (Step 14)
    ├── export.test.js                (Step 14)
    └── sync.test.js                  (Step 14)`;
