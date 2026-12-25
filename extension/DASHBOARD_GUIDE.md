# Super AI Manager – Ultimate Edition (v1.0.0)
## Dashboard UI & Date-Wise Chat Reader Guide (Step 11)

The Dashboard UI is the primary full-tab workspace for **Super AI Manager – Ultimate Edition**. It lives in `/extension/dashboard/` and runs strictly under the extension's offline-safe Manifest V3 Content Security Policy (`script-src 'self'; object-src 'self'; base-uri 'self';`).

## Files

- `extension/dashboard/dashboard.html` — Semantic shell with skip link, desktop sidebar + mobile drawer, top bar, `aria-live="polite"` status banner, view container, and accessible confirmation `alertdialog`.
- `extension/dashboard/dashboard.css` — Self-contained light/dark stylesheet using CSS custom properties (`html.theme-dark`), tabular numerals, 7-column calendar grid, reader layout, responsive breakpoints (`960px` drawer, `640px` mobile), and `prefers-reduced-motion: reduce`.
- `extension/dashboard/dashboard.js` — ES module controller and pure exported date/calendar/reader helpers. Zero direct IndexedDB access; all persistence routes through validated `saim.v1` service-worker messages. Zero `innerHTML` with dynamic content.

## Primary Feature: Date-Wise Chat Reader

1. **Monthly Calendar (`Calendar` view — default)**
   - Navigate with **Prev**, **Today**, and **Next** (wraps cleanly across Dec ↔ Jan and leap years).
   - Displays local timezone label detected via `Intl.DateTimeFormat().resolvedOptions().timeZone`.
   - Highlights dates that contain conversations, displays total counts and archived counts, and marks days containing incomplete conversations.
   - Supports **From date**, **To date**, and **Archived only** filters using inclusive local-day boundaries (`00:00:00.000`–`23:59:59.999`).
   - Isolates conversations with missing or corrupt timestamps and displays a clear warning banner instead of silently dropping or crashing on them.
   - Full keyboard grid navigation: `ArrowLeft`/`ArrowRight` (±1 day), `ArrowUp`/`ArrowDown` (±7 days), `Home` (Sunday), `End` (Saturday).

2. **Conversation Reader**
   - Clicking a conversation on any date (or in search results) opens the full chronological reader.
   - Preserves original message ordering, timestamps (or explicit `"Timestamp unavailable"`), branch relationships, regenerated responses, edited messages, tool outputs, and multimodal/attachment references.
   - Includes a branch toggle (**Show active branch only** / **Show all branches**), incomplete-conversation warning banner, pin/favorite/archive toggles, and a clear **Back to Calendar** button.

## Search & Workspace Navigation

- **All Conversations / Archive:** Title search with optional message text search (`searchMessages: true`), folder, tag, date-range, sort, and pagination controls. Displays an explicit warning banner whenever `messageSearchTruncated === true`.
- **Folders & Tags:** Create, rename, and confirmation-guarded delete with live conversation counts.
- **Prompt Studio:** Create, edit, duplicate, search, confirmation-guarded delete, and safe single-pass `{{variable}}` live preview (never uses `eval`).
- **Export Center:** Explicit user-initiated export in `JSON`, `HTML`, `CSV`, `TXT`, or `ZIP`, scoped by status/date/prompts, job history, redacted diagnostics report, and backup import preview + confirmed restore.
- **Sync:** Job queue overview, pause/cancel controls, interrupted-job recovery, and explicit local-first privacy notice (no automatic cloud uploads).
- **Settings:** Theme mode (`system` / `light` / `dark`), compact density, pagination size, default export format, sync retry cap, prompt history cap, and confirmed reset to defaults.

## Security & Privacy Guarantees

- All reads and mutations go exclusively through `chrome.runtime.sendMessage` using `saim.v1` envelopes (`extension_page` privilege).
- Zero remote fonts, CDNs, inline scripts, or inline event handlers.
- Zero fake conversation data in production UI; clean empty states appear when IndexedDB stores are empty.
