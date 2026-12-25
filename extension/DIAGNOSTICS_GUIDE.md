# Super AI Manager – Ultimate Edition (v1.0.0)
## Diagnostics & Error Handling Guide (Step 13)

`extension/lib/diagnostics.js` provides centralized, local-first event collection, structured error classification, privacy redaction, retention management, filtering/sorting/pagination, confirmed clearing, and interrupted-operation recovery using the existing `diagnostics` IndexedDB store (`SuperAIManagerDB` v1).

## Core Guarantees

- **Zero New Storage:** Reuses the existing `diagnostics` object store (exact 10-store schema unchanged).
- **Strict Privacy Redaction:** `redactSensitiveText()` and `sanitizeDiagnosticDetails()` automatically scrub passwords, bearer/JWT tokens, API keys (`sk-`, `pk_`, `ghp_`, etc.), `Cookie`/`Set-Cookie` headers, `Authorization` headers, and URL query secrets, and strip private conversation/prompt fields (`content`, `text`, `promptText`, `renderedText`, `messageText`, `messages`, `body`, `parts`, `variableValues`).
- **Structured Classification:** `classifyError()` categorizes failures across `database`, `storage` (`QuotaExceededError`), `parsing` (`SyntaxError`), `sync`, `archive`, `export`, `prompt`, `ui`, `security`, `network`, and `system` with normalized severity (`debug`, `info`, `warn`, `error`), retryability flag, and safe user-facing messages.
- **Ring-Buffer Retention:** Enforces `privacy.maxDiagnosticEntries` from `settings.js` (range `50–10000`, default `1000`) by pruning oldest records first.
- **Non-Fatal Logging:** `recordError()` never throws if IndexedDB is closing or unavailable.

## Service-Worker Message Contracts (`saim.v1`)

- `DIAGNOSTIC_LOG` (`extension_page`, `content_script`) — sanitizes and stores an event via `DiagnosticsManager.recordEvent()`.
- `DIAGNOSTIC_LIST` (`extension_page`) — filters by severity, category, module, date range, and query; sorts by timestamp/level/module/code/category; returns paginated results + summary counts.
- `DIAGNOSTIC_SUMMARY` (`extension_page`) — returns counts by level/category, module list, latest error timestamp, and live `db.checkIntegrity()` result.
- `DIAGNOSTIC_CLEAR` (`extension_page`) — requires `{ confirmed: true }`; clears the `diagnostics` store atomically via `store.clear()` with per-key `store.delete()` fallback.
- `DIAGNOSTIC_RECOVER` (`extension_page`) — runs `db.recoverInterruptedOperations()` and logs a safe recovery summary event.
- `EXPORT_DIAGNOSTICS` (`extension_page`, existing Export Center) — now passes every entry through `sanitizeDiagnosticEntry()` so even legacy unsanitized rows are scrubbed prior to JSON export (`sanitized: true`).

## Dashboard Diagnostics View

Open **Diagnostics** in the Dashboard sidebar (`extension/dashboard/dashboard.html`) to inspect counts and database health, filter/sort/paginate events, run **Check integrity**, run **Recover interrupted**, trigger **Export diagnostics** via the Export Center, and clear logs behind an accessible confirmation dialog.
