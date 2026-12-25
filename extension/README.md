# Super AI Manager – Ultimate Edition

Version: `1.0.0`  
Platform: Manifest V3 (Chrome, Microsoft Edge, Brave, Android Kiwi Browser where supported)  
Status: **Step 14 Complete — Automated Testing (113/113 passed across 16 suites)**

## Overview

**Super AI Manager – Ultimate Edition** is an independent, local-first browser extension designed for organizing, archiving, searching, exporting, and managing ChatGPT conversations and reusable prompt workflows without external telemetry or unauthorized access.

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) (Step 1), [`MANIFEST_VALIDATION.md`](./MANIFEST_VALIDATION.md) (Step 2), [`DATABASE_GUIDE.md`](./DATABASE_GUIDE.md) (Step 3), [`INTEGRATION_GUIDE.md`](./INTEGRATION_GUIDE.md) / [`STEP4_TEST_REPORT.md`](./STEP4_TEST_REPORT.md) (Step 4), [`PARSER_GUIDE.md`](./PARSER_GUIDE.md) / [`STEP5_TEST_REPORT.md`](./STEP5_TEST_REPORT.md) (Step 5), [`ARCHIVE_GUIDE.md`](./ARCHIVE_GUIDE.md) / [`MEDIA_GUIDE.md`](./MEDIA_GUIDE.md) / [`STEP6_TEST_REPORT.md`](./STEP6_TEST_REPORT.md) (Step 6), [`CONVERSATION_MANAGER_GUIDE.md`](./CONVERSATION_MANAGER_GUIDE.md) / [`STEP7_TEST_REPORT.md`](./STEP7_TEST_REPORT.md) (Step 7), [`PROMPT_STUDIO_GUIDE.md`](./PROMPT_STUDIO_GUIDE.md) / [`STEP8_TEST_REPORT.md`](./STEP8_TEST_REPORT.md) (Step 8), [`EXPORT_CENTER_GUIDE.md`](./EXPORT_CENTER_GUIDE.md) / [`STEP9_TEST_REPORT.md`](./STEP9_TEST_REPORT.md) (Step 9), [`SYNC_ENGINE_GUIDE.md`](./SYNC_ENGINE_GUIDE.md) / [`STEP10_TEST_REPORT.md`](./STEP10_TEST_REPORT.md) (Step 10), [`DASHBOARD_GUIDE.md`](./DASHBOARD_GUIDE.md) / [`STEP11_TEST_REPORT.md`](./STEP11_TEST_REPORT.md) (Step 11), [`POPUP_SIDEPANEL_GUIDE.md`](./POPUP_SIDEPANEL_GUIDE.md) / [`STEP12_TEST_REPORT.md`](./STEP12_TEST_REPORT.md) (Step 12), [`DIAGNOSTICS_GUIDE.md`](./DIAGNOSTICS_GUIDE.md) / [`STEP13_TEST_REPORT.md`](./STEP13_TEST_REPORT.md) (Step 13), and [`TESTING_GUIDE.md`](./TESTING_GUIDE.md) / [`STEP14_TEST_REPORT.md`](./STEP14_TEST_REPORT.md) (Step 14 — 113/113 passing tests across 16 suites).

## Development Workflow

This repository is built step by step. Each step delivers complete, tested code in its exact target location:

1. Project architecture (`ARCHITECTURE.md`, `README.md`) — **Complete**
2. Manifest V3 (`manifest.json`, `assets/icons/*`, `MANIFEST_VALIDATION.md`) — **Complete**
3. Database layer (`lib/database.js`, `lib/settings.js`, `DATABASE_GUIDE.md`, database tests) — **Complete**
4. ChatGPT integration (`content/chatgpt-adapter.js`, `content/content-script.js`, `background/service-worker.js`, `INTEGRATION_GUIDE.md`, `STEP4_TEST_REPORT.md`) — **Complete**
5. Conversation parser (`lib/conversation-parser.js`, `PARSER_GUIDE.md`, `STEP5_TEST_REPORT.md`) — **Complete**
6. Archive engine (`lib/archive-engine.js`, `lib/media-manager.js`, `ARCHIVE_GUIDE.md`, `MEDIA_GUIDE.md`, `STEP6_TEST_REPORT.md`) — **Complete**
7. Chat manager (`lib/conversation-manager.js`, `CONVERSATION_MANAGER_GUIDE.md`, `STEP7_TEST_REPORT.md`) — **Complete**
8. Prompt Studio (`lib/prompt-manager.js`, `PROMPT_STUDIO_GUIDE.md`, `STEP8_TEST_REPORT.md`) — **Complete**
9. Export Center (`lib/export-manager.js`, `lib/export-formats.js`, `EXPORT_CENTER_GUIDE.md`, `STEP9_TEST_REPORT.md`) — **Complete**
10. Sync engine (`lib/sync-engine.js`, `SYNC_ENGINE_GUIDE.md`, `STEP10_TEST_REPORT.md`) — **Complete**
11. Dashboard UI (`dashboard/dashboard.html`, `dashboard/dashboard.js`, `dashboard/dashboard.css`, `DASHBOARD_GUIDE.md`, `STEP11_TEST_REPORT.md`) — **Complete**
12. Popup and Side Panel (`popup/*`, `sidepanel/*`, `POPUP_SIDEPANEL_GUIDE.md`, `STEP12_TEST_REPORT.md`) — **Complete**
13. Diagnostics and error handling (`lib/diagnostics.js`, `DIAGNOSTICS_GUIDE.md`, `STEP13_TEST_REPORT.md`) — **Complete**
14. Automated tests (`tests/*`, `tests/run-all.mjs`, `tests/test-runner.html`, `TESTING_GUIDE.md`, `STEP14_TEST_REPORT.md`) — **Current step**
15. Final ZIP and installation guide (`INSTALL_GUIDE.md`, `DIAGNOSTICS_GUIDE.md`, release archive)

## Browser Support & Limitations

- **Chrome / Edge / Brave (Chromium 114+):** Full Manifest V3 support including ES module service worker, `sidePanel`, IndexedDB, `storage`, `alarms`, and `downloads`.
- **Android Kiwi Browser:** Some builds lack `chrome.sidePanel` support; the extension feature-detects the API and falls back to opening panel/dashboard views in a browser tab.

## Loading Unpacked

1. Note: `manifest.json` references real entry-point files built in Steps 4 (`background/`, `content/`) and 12 (`popup/`, `sidepanel/`). No fake placeholder files are included.
2. Once those steps are completed, open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `extension/` folder.
