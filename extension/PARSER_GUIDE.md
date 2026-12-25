# Step 5: Conversation Parser Guide

- **Module:** `/extension/lib/conversation-parser.js`
- **Tests:** `/extension/tests/conversation-parser.test.js`
- **Dependencies:** `/extension/lib/database.js` (`DatabaseError`, `assertNoSensitiveData`, `validateRecord`)
- **Output Stores:** `conversations`, `messages`, `mediaAssets`

---

## 1. Supported Input Formats

1. **Node `mapping` Graph Format** (`{ id, title, current_node, mapping: { [nodeId]: { id, parent, children, message } } }`)
2. **Flat `messages[]` Array Format** (`{ id, title, messages: [{ id, role, content, parentId, createTime }] }`)

---

## 2. Exported API

- `parseConversation(rawInput, options)` — Normalizes raw input into `{ conversation, messages, mediaAssets, meta }`. Validates every output record through `validateRecord()` before returning.
- `persistParsedConversation(database, parsed, options)` — Atomically writes `conversation`, `messages`, and `mediaAssets` in one `readwrite` transaction while enforcing the `complete` → `incomplete` overwrite guard.
- `normalizeTimestamp(raw)` — Converts Unix seconds, Unix milliseconds, or ISO date strings to integer milliseconds; returns `null` when missing or invalid (never invents timestamps).
- `sanitizePlainText(input, maxLength)` — Strips null bytes and unsafe ASCII control characters, truncates safely past `maxLength`, and detects unsafe markup patterns (`<script`, `javascript:`, inline `on*=`).
- `escapeHtml(input)` — Escapes HTML entities for safe downstream rendering/export.
- `computeContentHash(input)` — Deterministic fast hash for duplicate detection and sync comparisons.

---

## 3. Data Integrity & Incomplete Detection Rules

A parsed conversation is flagged `syncStatus: 'incomplete'` (with exact codes in `meta.incompleteReasons` and `conversation.incompleteReasons`) whenever any of these occur:

- `MISSING_MESSAGES_CONTAINER`
- `MISSING_CURRENT_NODE`
- `BROKEN_PARENT_LINK`
- `CYCLE_DETECTED`
- `MALFORMED_NODE`
- `MISSING_MESSAGE_ID`
- `MESSAGE_STATUS_INCOMPLETE` (`in_progress`, `unfinished`, `error`, `interrupted`, `failed`, or active final assistant turn with `end_turn === false`)
- `TRUNCATED_PAYLOAD`
- `EXPLICIT_INCOMPLETE_FLAG`

---

## 4. Security Safeguards

- Secret-bearing fields (`password`, `accessToken`, `cookie`, `apiKey`, etc.) are rejected immediately via `assertNoSensitiveData()`.
- Unknown/unsupported content blocks are never executed or discarded — they are cloned safely with nesting-depth limits into `rawContentMeta`.
- Iterative DFS traversal handles multi-thousand-message graphs without call-stack overflow.
- `contentState` distinguishes `'missing'` (`null`), `'empty'` (`""`), and `'present'` explicitly.
