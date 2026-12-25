# Step 4: ChatGPT Integration Guide

- **Modules:**
  - `/extension/content/chatgpt-adapter.js` (Classic MV3 content script)
  - `/extension/content/content-script.js` (Classic MV3 content script)
  - `/extension/background/service-worker.js` (MV3 ES module service worker)
- **Manifest Changes Required:** None — existing `/extension/manifest.json` paths match verbatim.
- **Supported Origins:** `https://chatgpt.com/*` and `https://chat.openai.com/*` (HTTPS only).

---

## 1. Module Roles & Loading Order

1. **`content/chatgpt-adapter.js`** *(loaded first)*
   - Exposes `globalThis.SuperAIManagerAdapter`.
   - Verifies exact HTTPS origin matches (`chatgpt.com`, `chat.openai.com`).
   - Parses conversation IDs from `/c/<id>`, `/g/<gptId>/c/<id>`, and `/share/<id>` while stripping query strings/hashes from `safeUrl`.
   - Uses resilient multi-selector fallbacks for message containers, turns, titles, and composers (`textarea` and `contenteditable`) with zero private/undocumented API calls.
   - Detects SPA route transitions via `history.pushState`, `history.replaceState`, `popstate`, `hashchange`, and debounced `MutationObserver`, restoring native History methods on `destroy()`.
   - `insertPromptText(text, { userInitiated })` strictly requires `userInitiated === true`, never uses `innerHTML`, and never auto-clicks Send.

2. **`content/content-script.js`** *(loaded second)*
   - Guards against duplicate injection via `__SAIM_CONTENT_SCRIPT_BOOTED__` and internal `_initialized` state.
   - Refuses to attach listeners or observers on unsupported websites.
   - Communicates via validated `saim.v1` envelopes (`PAGE_PING`, `PAGE_GET_CONTEXT`, `PAGE_GET_VISIBLE_TURNS`, `COMPOSER_INSERT_PROMPT`).
   - Emits `PAGE_NAVIGATED` and lightweight `CONVERSATION_UPSERT_METADATA` notifications to the service worker, swallowing disconnected-context errors cleanly.
   - Cleans up listeners and observers automatically on `pagehide`.

3. **`background/service-worker.js`** *(MV3 `"type": "module"`)*
   - Validates every incoming message for extension ID ownership, origin allowlist, `saim.v1` protocol, required fields, and recursive credential blocking (`assertNoSensitiveData`).
   - Enforces context privileges:
     - **`content_script`:** allowed `HEALTH_PING`, `PAGE_NAVIGATED`, `CONVERSATION_UPSERT_METADATA`, `DIAGNOSTIC_LOG` only.
     - **`extension_page`:** additionally allowed DB queries/backups, settings updates/resets, confirmed cascade deletes, and forwarding explicit `COMPOSER_INSERT_PROMPT` commands.
   - Never downgrades a `complete` conversation to `pending` / `incomplete` when receiving page metadata.
   - Handles MV3 lifecycle hooks (`onInstalled`, `onStartup`, `onSuspend`, `onAlarm`) to recover interrupted sync jobs and close IndexedDB gracefully.

---

## 2. Running Integration Tests

```bash
node extension/tests/database.test.js
node extension/tests/chatgpt-adapter.test.js
node extension/tests/content-script.test.js
node extension/tests/service-worker.test.js
```

See [`STEP4_TEST_REPORT.md`](./STEP4_TEST_REPORT.md) for the exact executed results.

---

## 3. Manual Browser Check (After Step 12 Supplies Popup/Side Panel)

1. Load `/extension/` unpacked in `chrome://extensions` with Developer mode enabled.
2. Open `https://chatgpt.com` and inspect the service worker DevTools console — confirm zero errors or CSP warnings.
3. Open a conversation and switch between two chats via the sidebar — confirm no page lag, zero duplicate observers, and normal ChatGPT typing/sending.
4. Confirm `chrome.runtime` logs show no cookies, passwords, or auth headers stored in IndexedDB.
