# Super AI Manager – Ultimate Edition (v1.0.0)
## Popup & Side Panel Guide (Step 12)

Both the toolbar **Popup** and the browser **Side Panel** provide fast local-first access to your archived ChatGPT conversations without duplicating IndexedDB storage, adding permissions, or bypassing `saim.v1` message validation.

## Extension Popup (`/extension/popup/`)

- `popup.html`, `popup.css`, `popup.js` (registered at `action.default_popup` in `manifest.json`)
- **Open Date-Wise Chat Reader:** Launches `dashboard/dashboard.html?view=calendar`.
- **Archive Summary:** Shows real local counts (`conversations`, `messages`, `prompts`) via `DB_GET_COUNTS`.
- **Recent Conversations:** Lists latest local conversations via `CONVERSATION_SEARCH`; clicking any row opens that conversation directly in the full Dashboard reader (`?view=calendar&conversation=<id>`).
- **Quick Search:** Searches titles and message text via `CONVERSATION_SEARCH`, showing clear loading/empty/error states and an explicit truncation warning when `messageSearchTruncated === true`.
- **Quick Access:** Buttons for **Dashboard**, **Side Panel**, **Archive** (`?view=archive`), **Settings** (`?view=settings`), and light/dark theme toggle persisted via `SETTINGS_UPDATE`.
- **Kiwi Browser Fallback:** Feature-detects `chrome.sidePanel.open`; when unavailable or rejected, opens `sidepanel/sidepanel.html` in a browser tab and displays `"Tab fallback active"`.

## Browser Side Panel (`/extension/sidepanel/`)

- `sidepanel.html`, `sidepanel.css`, `sidepanel.js` (registered at `side_panel.default_path` in `manifest.json`)
- **By Date Tab:** Local-timezone date picker, previous/next day and **Today** buttons, newest-first clickable date chips with conversation/archive counts, and exact local-date conversation cards.
- **Recent Tab:** Latest local conversations with manual refresh.
- **Search Tab:** Title search with optional message-text checkbox, truncation banner, and clear empty/error states.
- **Deep-Link to Reader:** Clicking any conversation opens it inside the full Dashboard reader (`dashboard/dashboard.html?view=calendar&date=<YYYY-MM-DD>&conversation=<id>`).
- **Footer Links:** Quick jumps to **Calendar**, **Archive**, and **Settings**.

## Shared Pure Helpers & Deep-Link Support

- Popup and Side Panel reuse pure helpers exported from `dashboard/dashboard.js` (`sendSaimMessage`, `toLocalDateKey`, `parseLocalDateKey`, `getLocalDayBounds`, `getLocalTimeZoneLabel`, `getConversationDateTs`, `formatLocalDateTime`, `escapeText`).
- Added `parseDashboardLaunchParams(search)` to `dashboard/dashboard.js` so `?view=`, `?date=`, and `?conversation=` deep-links are validated against whitelisted views, real calendar dates, and bounded IDs on boot.

## Security, Privacy & Accessibility

- Zero direct IndexedDB access; all data operations route through validated `saim.v1` messages with `extension_page` privilege.
- Zero inline scripts, zero inline event handlers, zero remote CDNs, and zero `innerHTML`/`outerHTML`/`document.write` sinks.
- Light/dark theme tokens (`html.theme-dark`), responsive narrow-width layouts, focus-visible outlines, `aria-live="polite"` status regions, and `prefers-reduced-motion: reduce`.
