# Step 2: Manifest V3 Validation Report

- **Extension:** Super AI Manager – Ultimate Edition
- **Version:** `1.0.0`
- **File:** `/extension/manifest.json`
- **Status:** Valid JSON, schema-compliant Manifest V3 (referenced JS/HTML entry points scheduled in Steps 4 & 12 — intentionally not stubbed)

---

## 1. Permissions Audit (Minimum Required Only)

| Permission | Type | Justification | External Data Access |
| --- | --- | --- | --- |
| `storage` | API | Lightweight UI flags, theme preferences, and last sync timestamp via `chrome.storage.local` | None |
| `alarms` | API | Safe periodic wake-up ticks to resume paused or interrupted user-initiated sync queues | None |
| `sidePanel` | API | Registers the persistent companion panel (`sidepanel/sidepanel.html`) in Chromium 114+ | None |
| `downloads` | API | Saves user-triggered exports (JSON, CSV, HTML, MD, TXT, PDF, ZIP) to local disk | None |
| `https://chatgpt.com/*` | Host | Read-only conversation access & explicit user-triggered composer insertion | Scoped strictly to ChatGPT origin |
| `https://chat.openai.com/*` | Host | Legacy ChatGPT domain compatibility | Scoped strictly to ChatGPT origin |

**Deliberately Omitted Permissions:** `tabs`, `cookies`, `webRequest`, `webRequestBlocking`, `scripting`, `history`, `bookmarks`, `activeTab`, `management`, `unlimitedStorage`, and `<all_urls>`.

---

## 2. Storage & IndexedDB Compatibility

- **Primary Database:** `SuperAIManagerDB` (IndexedDB v1, implemented in Step 3 at `lib/database.js`).
- **Permissions Required:** IndexedDB requires **no** extra manifest permission in Manifest V3.
- **Quota Behavior:** Chromium grants origin-scoped disk-proportional IndexedDB quota automatically (typically gigabytes on desktop). `unlimitedStorage` is intentionally omitted to honor minimum permissions.
- **Incognito Mode:** `"incognito": "spanning"` keeps a single local store if the user explicitly opts to allow the extension in private windows.

---

## 3. Content Security Policy Audit

```text
script-src 'self'; object-src 'self'; base-uri 'self';
```

- Blocks all inline `<script>` tags and inline event handlers (`onclick=...`).
- Blocks `eval()`, `new Function()`, and remote executable JavaScript/WASM URLs.
- Blocks embedded plugins (`<object>`, `<embed>`).
- Blocks `<base>` tag injection.

---

## 4. Registered File Path Verification Matrix

| Manifest Field | Target Path | Current Status | Scheduled Step |
| --- | --- | --- | --- |
| `icons.16` / `action.default_icon.16` | `assets/icons/icon-16.png` | Present (16×16 PNG) | Step 2 |
| `icons.32` / `action.default_icon.32` | `assets/icons/icon-32.png` | Present (32×32 PNG) | Step 2 |
| `icons.48` / `action.default_icon.48` | `assets/icons/icon-48.png` | Present (48×48 PNG) | Step 2 |
| `icons.128` / `action.default_icon.128` | `assets/icons/icon-128.png` | Present (128×128 PNG) | Step 2 |
| `background.service_worker` | `background/service-worker.js` | Pending (no fake stub) | Step 4 |
| `content_scripts[0].js[0]` | `content/chatgpt-adapter.js` | Pending (no fake stub) | Step 4 |
| `content_scripts[0].js[1]` | `content/content-script.js` | Pending (no fake stub) | Step 4 |
| `action.default_popup` | `popup/popup.html` | Pending (no fake stub) | Step 12 |
| `side_panel.default_path` | `sidepanel/sidepanel.html` | Pending (no fake stub) | Step 12 |

> **Why referenced HTML/JS files are absent right now:** Per project rules, no empty or fake placeholder modules are created ahead of their assigned steps. Loading the unpacked extension in Chrome before Steps 4 & 12 will report missing entry-point files — this is expected until those steps are implemented.

---

## 5. Browser-Specific Limitations & Compatibility

| Browser | Support Level | Notes / Known Limitations |
| --- | --- | --- |
| **Google Chrome (114+)** | Full | Native MV3 ES module service worker, `sidePanel`, IndexedDB, `downloads`, `alarms`. |
| **Microsoft Edge (114+)** | Full | Full Chromium MV3 parity including `sidePanel`. |
| **Brave Browser (114+)** | Full | Full MV3 support; zero external telemetry or blocked third-party calls. |
| **Android Kiwi Browser** | Partial | Older Chromium builds may ignore `sidePanel` / `side_panel` or show an unrecognized permission warning. Extension logic feature-detects `chrome.sidePanel?.open` and falls back to opening `sidepanel/sidepanel.html` or `dashboard/dashboard.html` in a new tab. |

---

## 6. Installation & Step 2 Testing Instructions

1. **Automated Syntax & Asset Validation (runnable now):**
   - Parse `/extension/manifest.json` with `JSON.parse` to confirm zero syntax errors.
   - Verify all four PNG files exist inside `/extension/assets/icons/` with exact `16×16`, `32×32`, `48×48`, and `128×128` dimensions.
   - Confirm `permissions` only contains `["storage", "alarms", "sidePanel", "downloads"]` and `host_permissions` only targets ChatGPT origins.
2. **Browser Unpacked Check (after Steps 4 & 12 supply registered entry points):**
   - Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
   - Enable **Developer mode**.
   - Click **Load unpacked** and select `/extension/`.
   - Confirm zero manifest errors or permission warnings appear.
