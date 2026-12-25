# Prompt Studio Guide

Module: `extension/lib/prompt-manager.js`  
Version: `1.0.0`  
Step: **Step 8 — Prompt Studio**

## Overview

`PromptManager` implements the local-first Prompt Studio engine backed strictly by the existing `prompts` and `promptHistory` stores in `SuperAIManagerDB` v1. No new IndexedDB stores were added, and `ARCHITECTURE.md` / `manifest.json` remain unchanged.

## Exports

- `PromptManager` class
- `createPromptManager(database, settingsManager)` factory
- Default singleton instance
- Pure variable helpers: `validateVariableName`, `extractVariables`, `renderPromptContent`
- Limits: `DEFAULT_PROMPT_PAGE_SIZE` (`50`), `MAX_PROMPT_PAGE_SIZE` (`500`), `DEFAULT_MAX_PROMPT_HISTORY` (`250`), `MAX_CONTENT_LENGTH` (`100,000`), `MAX_COMPOSER_TEXT_LENGTH` (`50,000`), `MAX_VARIABLE_VALUE_LENGTH` (`20,000`), `MAX_TAGS_PER_PROMPT` (`25`), `MAX_CHAIN_STEPS` (`50`)

## Capabilities

### Prompt CRUD & Concurrency Safety
- `createPrompt(input, options)` — validates title, description, content, category, deduplicated tags, optional `isChain` `steps[]`, auto-extracts `variables`, uses `add()` to prevent accidental ID overwrites, and logs a `'created'` snapshot inside `promptHistory` in one atomic transaction.
- `getPrompt(promptId)` — returns the prompt or `null`.
- `updatePrompt(promptId, patch, options)` — supports optimistic concurrency via `options.expectedUpdatedAt` (throws `PROMPT_VERSION_CONFLICT` on stale edits), preserves `createdAt`, increments `version`, re-extracts variables, and records an `'edited'` snapshot atomically.
- `duplicatePrompt(promptId, overrides, options)` — creates a clean copy with a new ID, `Copy of <title>`, reset `isFavorite`/`isPinned`, and `version: 1`.
- `deletePrompt(promptId, { confirmed: true, deleteHistory = true })` — requires explicit `confirmed: true` and removes only that prompt's own history entries when `deleteHistory` is enabled.
- `setFavorite(promptId, isFavorite)` / `setPinned(promptId, isPinned)`.

### Organization, Search & Pagination
- `listPrompts(options)` — case-insensitive search across title, content, description, category, tags, and chain steps; filters by `category`, `tag` (slug-normalized), `isFavorite`, `isPinned`, `isChain`; sorts by `updatedAt`, `createdAt`, or `title` with `pinFirst` enabled by default; returns pagination metadata with clamped out-of-range page numbers.
- `listCategories()` and `listTags()` — live counts derived from stored prompts.

### Safe `{{variable}}` Placeholders
- Valid names match `/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/` and reject prototype-pollution (`__proto__`, `constructor`, `prototype`) and credential-like names (`password`, `accessToken`, `apiKey`, etc.).
- `extractVariables(content, { strict })` returns `{ variables, invalidVariables }`; `strict: true` throws `PROMPT_INVALID_VARIABLE`.
- `renderPromptContent(content, variableValues, options)` performs **single-pass** literal regex replacement via callback function:
  - Zero `eval`, `new Function`, HTML execution, or shell execution.
  - Prevents recursive re-interpolation when user input contains `{{otherVar}}`.
  - Treats `$&`, `$$`, `<script>`, and `$(...)` purely as inert plain text.
  - Returns `previewHtml` escaped via `escapeHtml()` alongside plain-text `renderedText`, `missingVariables`, `invalidVariables`, and `hasUnsafeInputPattern`.
- `previewPrompt(promptId, variableValues, options)` renders single prompts and multi-step chains without mutating stored data.

### Bounded Prompt History & Restore
- Actions recorded in `promptHistory`: `'created'`, `'edited'`, `'used'`, `'restored'`.
- `getPromptHistory(promptId, { limit = 50, action })` returns entries newest-first.
- `recordPromptUsage(promptId, { variableValues, targetConversationId })` validates against secrets and enforces the configured history cap atomically.
- `restorePromptVersion(promptId, historyId)` restores title, content, category, tags, chain steps, and variables inside one atomic transaction, increments `version`, and logs a new `'restored'` entry while keeping prior versions intact.
- Pruning respects `settings.privacy.maxPromptHistory` (default `250`, bounds `10..5000`) or an explicit test override.

### Explicit ChatGPT Composer Insertion (No Auto-Send)
- `prepareComposerInsert(promptId, options)` requires `userInitiated: true` and a valid integer `tabId`, checks non-empty rendered length (`<= 50,000`), sets `autoSend: false`, optionally records usage, and forwards only `COMPOSER_INSERT_PROMPT` with `{ renderedText, userInitiated: true }`.
- Prompts are **never** auto-sent; users always review and edit text in the composer.

## Service Worker (`saim.v1`) Actions

All 13 added actions are restricted strictly to `extension_page` senders (`FORBIDDEN_CONTEXT` for `content_script` callers):

`PROMPT_LIST`, `PROMPT_GET`, `PROMPT_CREATE`, `PROMPT_UPDATE`, `PROMPT_DUPLICATE`, `PROMPT_DELETE`, `PROMPT_SET_FAVORITE`, `PROMPT_SET_PIN`, `PROMPT_PREVIEW`, `PROMPT_HISTORY_LIST`, `PROMPT_HISTORY_RESTORE`, `PROMPT_RECORD_USAGE`, `PROMPT_INSERT_TO_COMPOSER`.
