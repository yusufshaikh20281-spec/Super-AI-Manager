/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/diagnostics.js
 *
 * Centralized local-first diagnostics, structured error classification,
 * strict privacy sanitization (never stores passwords, tokens, cookies, or
 * private conversation content), ring-buffer retention, filtering/sorting/
 * pagination, confirmed clearing, and crash/interruption recovery helpers.
 *
 * Reuses the existing `diagnostics` IndexedDB store in SuperAIManagerDB (v1).
 */

import { DatabaseError, assertNoSensitiveData } from './database.js';

export const DIAGNOSTIC_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);

export const ERROR_CATEGORIES = Object.freeze([
  'database',
  'storage',
  'parsing',
  'sync',
  'archive',
  'export',
  'prompt',
  'ui',
  'security',
  'network',
  'system',
]);

const LEVEL_RANK = Object.freeze({
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
});

const DEFAULT_MAX_ENTRIES = 1000;
const MIN_MAX_ENTRIES = 10;
const MAX_MESSAGE_LEN = 500;
const MAX_MODULE_LEN = 64;
const MAX_CODE_LEN = 64;
const MAX_STACK_LEN = 600;
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;

const SENSITIVE_FIELD_NAMES = new Set([
  'password',
  'passwd',
  'pwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'idtoken',
  'authtoken',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'setcookie',
  'apikey',
  'clientsecret',
  'privatekey',
  'secret',
  'sessionid',
  'xauthtoken',
  // Private user conversation / prompt content keys (never logged to diagnostics)
  'content',
  'text',
  'prompttext',
  'renderedtext',
  'messagetext',
  'messages',
  'conversationbody',
  'rawpayload',
  'body',
  'parts',
  'variablevalues',
]);

const SAFE_DETAIL_KEYS = new Set([
  'store',
  'operation',
  'action',
  'status',
  'retryable',
  'recovered',
  'count',
  'errorName',
  'httpStatus',
  'attempt',
  'maxRetries',
  'jobId',
  'format',
  'scope',
  'phase',
]);

let seqCounter = 0;

function normalizeFieldKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Scrubs credentials, bearer/JWT/API tokens, cookies, auth headers, URL query
 * secrets, and oversized text from any diagnostic string.
 */
export function redactSensitiveText(input, maxLen = MAX_MESSAGE_LEN) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  if (!text) return '';

  // Remove control characters except standard space
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

  // Authorization headers & Bearer tokens
  text = text.replace(/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s,;]+/gi, '$1[REDACTED]');
  text = text.replace(/\bbearer\s+[a-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');

  // JWTs (three base64url segments)
  text = text.replace(/\beyJ[a-zA-Z0-9_-]{6,}\.[a-zA-Z0-9_-]{6,}\.[a-zA-Z0-9_-]{4,}\b/g, '[REDACTED_JWT]');

  // OpenAI / generic API keys (sk-..., pk_live_..., ghp_..., etc.)
  text = text.replace(/\b(?:sk|pk|rk|ghp|gho|xoxb|xoxp)[-_][a-zA-Z0-9_-]{12,}\b/g, '[REDACTED_KEY]');

  // Cookie & Set-Cookie headers or key=value pairs (stop before next URL/whitespace header boundary)
  text = text.replace(/\b((?:set-)?cookie\s*[:=]\s*)[^\n]*?(?=\s+https?:\/\/|\s+[a-z-]+\s*[:=]|$)/gi, '$1[REDACTED]');
  text = text.replace(/\b(session[_-]?id|sid|csrf[_-]?token|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|password|passwd|pwd|client[_-]?secret)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, '$1=[REDACTED]');

  // URL query parameter secrets (?token=..., &key=..., &sig=...)
  text = text.replace(/([?&](?:token|access_token|refresh_token|id_token|key|api_key|apikey|sig|signature|auth|password|cookie)=)[^&\s#]+/gi, '$1[REDACTED]');

  // Collapse whitespace
  text = text.replace(/\s+/g, ' ').trim();

  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(0, maxLen - 1))}…`;
  }
  return text;
}

/**
 * Strips any sensitive or private content keys from structured diagnostic details,
 * retaining only compact, safe operational metadata.
 */
export function sanitizeDiagnosticDetails(rawDetails) {
  if (!rawDetails || typeof rawDetails !== 'object' || Array.isArray(rawDetails)) {
    return null;
  }
  const clean = {};
  for (const key of Object.keys(rawDetails)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const norm = normalizeFieldKey(key);
    if (SENSITIVE_FIELD_NAMES.has(norm)) continue;
    if (!SAFE_DETAIL_KEYS.has(key)) continue;

    const val = rawDetails[key];
    if (typeof val === 'number') {
      if (Number.isFinite(val)) clean[key] = val;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
    } else if (typeof val === 'string') {
      clean[key] = redactSensitiveText(val, 120);
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Sanitizes any diagnostic entry (including legacy rows before export/display).
 */
export function sanitizeDiagnosticEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const level = DIAGNOSTIC_LEVELS.includes(entry.level) ? entry.level : 'info';
  const category = ERROR_CATEGORIES.includes(entry.category)
    ? entry.category
    : inferCategoryFromModuleOrCode(entry.module, entry.code);
  const ts = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && entry.timestamp >= 0
    ? entry.timestamp
    : Date.now();
  const safeModule = typeof entry.module === 'string' && entry.module.trim()
    ? redactSensitiveText(entry.module, MAX_MODULE_LEN)
    : 'system';
  const safeCode = typeof entry.code === 'string' && entry.code.trim()
    ? redactSensitiveText(entry.code, MAX_CODE_LEN).replace(/[^a-zA-Z0-9_.:-]/g, '_')
    : 'EVENT';
  const safeMessage = redactSensitiveText(entry.message ?? '', MAX_MESSAGE_LEN);
  const safeDetails = sanitizeDiagnosticDetails(entry.details);

  const sanitized = {
    id: typeof entry.id === 'string' && entry.id.trim()
      ? entry.id.trim().slice(0, 96)
      : generateDiagId(),
    timestamp: ts,
    level,
    category,
    module: safeModule,
    code: safeCode,
    message: safeMessage,
  };
  if (safeDetails) sanitized.details = safeDetails;
  if (typeof entry.retryable === 'boolean') sanitized.retryable = entry.retryable;
  return sanitized;
}

function generateDiagId() {
  seqCounter += 1;
  return `diag_${Date.now()}_${seqCounter}_${Math.random().toString(36).slice(2, 6)}`;
}

function inferCategoryFromModuleOrCode(moduleName, code) {
  const m = String(moduleName || '').toLowerCase();
  const c = String(code || '').toUpperCase();

  if (c.includes('SECURITY') || c.includes('FORBIDDEN') || c.includes('UNAUTHORIZED') || c.includes('ORIGIN') || c.includes('SENSITIVE')) return 'security';
  if (c.includes('QUOTA') || m.includes('storage')) return 'storage';
  if (c.startsWith('DB_') || m.includes('database')) return 'database';
  if (c.includes('PARSE') || m.includes('parser')) return 'parsing';
  if (c.includes('SYNC') || m.includes('sync')) return 'sync';
  if (c.includes('ARCHIVE') || m.includes('archive') || m.includes('media')) return 'archive';
  if (c.includes('EXPORT') || c.includes('IMPORT') || m.includes('export')) return 'export';
  if (c.includes('PROMPT') || m.includes('prompt')) return 'prompt';
  if (c.includes('NETWORK') || c.includes('FETCH') || c.includes('RATE_LIMIT') || c.includes('HTTP_')) return 'network';
  if (m.includes('dashboard') || m.includes('popup') || m.includes('sidepanel') || m.includes('ui') || m.includes('content')) return 'ui';
  return 'system';
}

/**
 * Classifies any thrown error into a structured, safe diagnostic descriptor
 * with user-safe messaging across database, storage, parsing, sync, archive,
 * export, prompt, UI, security, and network failures.
 */
export function classifyError(err, context = {}) {
  const rawName = String(err?.name || 'Error');
  const rawCode = String(err?.code || rawName || 'UNKNOWN_ERROR');
  const rawMsg = typeof err?.message === 'string' ? err.message : String(err ?? 'Unknown error');
  const moduleName = typeof context.module === 'string' && context.module.trim()
    ? context.module.trim()
    : 'system';

  let category = ERROR_CATEGORIES.includes(context.category)
    ? context.category
    : inferCategoryFromModuleOrCode(moduleName, rawCode);
  let level = 'error';
  let retryable = Boolean(err?.retryable);
  let userMessage = redactSensitiveText(rawMsg, MAX_MESSAGE_LEN) || 'An unexpected error occurred.';

  if (rawName === 'QuotaExceededError' || rawCode === 'DB_QUOTA_EXCEEDED' || /quota/i.test(rawMsg)) {
    category = 'storage';
    retryable = false;
    userMessage = 'Browser storage quota exceeded. Export and remove old items to free local space.';
  } else if (rawName === 'SyntaxError' && category === 'system') {
    category = 'parsing';
    retryable = false;
    userMessage = 'Data could not be parsed safely.';
  } else if (rawName === 'AbortError' || rawCode === 'ABORTED' || rawCode === 'CANCELLED') {
    level = 'warn';
    retryable = false;
    userMessage = 'Operation was cancelled before completion.';
  } else if (err instanceof DatabaseError) {
    if (rawCode === 'DB_SECURITY_VIOLATION') {
      category = 'security';
      retryable = false;
    } else if (rawCode === 'DB_QUOTA_EXCEEDED') {
      category = 'storage';
      retryable = false;
    } else if (rawCode === 'DB_CONFLICT' || rawCode === 'DB_DUPLICATE_KEY') {
      level = 'warn';
    }
  } else if (/failed to fetch|networkerror|timeout/i.test(rawMsg)) {
    category = 'network';
    retryable = true;
    userMessage = 'A network request failed or timed out. Retry when your connection is stable.';
  } else if (rawName === 'TypeError' && category === 'system') {
    category = moduleName.includes('ui') || moduleName.includes('dashboard') ? 'ui' : 'system';
  }

  const stackHint = typeof err?.stack === 'string'
    ? redactSensitiveText(err.stack.split('\n').slice(0, 2).join(' | '), MAX_STACK_LEN)
    : null;

  return {
    category,
    level,
    code: redactSensitiveText(rawCode, MAX_CODE_LEN).replace(/[^a-zA-Z0-9_.:-]/g, '_') || 'ERROR',
    message: userMessage,
    retryable,
    module: redactSensitiveText(moduleName, MAX_MODULE_LEN),
    details: sanitizeDiagnosticDetails({
      store: err?.store ?? context.store,
      operation: err?.operation ?? context.operation,
      action: context.action,
      errorName: rawName,
      retryable,
      httpStatus: context.httpStatus ?? err?.status,
      phase: context.phase,
    }),
    stackHint,
  };
}

/**
 * Creates a centralized DiagnosticsManager backed by the existing `diagnostics`
 * object store in SuperAIManagerDB (v1).
 */
export function createDiagnosticsManager(database, settings = null) {
  if (!database) {
    throw new DatabaseError('DIAG_NO_DATABASE', 'DiagnosticsManager requires a database instance.');
  }

  async function resolveMaxEntries() {
    if (!settings || typeof settings.getSettings !== 'function') return DEFAULT_MAX_ENTRIES;
    try {
      const cfg = await settings.getSettings();
      const cap = Number(cfg?.privacy?.maxDiagnosticEntries);
      if (Number.isFinite(cap) && cap >= MIN_MAX_ENTRIES) {
        return Math.min(10000, Math.floor(cap));
      }
    } catch {
      // Fall back to safe default without breaking diagnostics
    }
    return DEFAULT_MAX_ENTRIES;
  }

  async function pruneExcess(maxEntries) {
    const all = await database.getAll('diagnostics');
    if (all.length <= maxEntries) return 0;
    all.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0) || String(a.id).localeCompare(String(b.id)));
    const excess = all.length - maxEntries;
    const toRemove = all.slice(0, excess);
    for (const row of toRemove) {
      await database.delete('diagnostics', row.id);
    }
    return excess;
  }

  /**
   * Sanitizes and persists a diagnostic event into the existing `diagnostics` store.
   * Never stores passwords, tokens, cookies, or private conversation content.
   */
  async function recordEvent(input = {}) {
    const level = DIAGNOSTIC_LEVELS.includes(input.level) ? input.level : 'info';
    const moduleName = typeof input.module === 'string' && input.module.trim()
      ? redactSensitiveText(input.module.trim(), MAX_MODULE_LEN)
      : 'extension';
    const code = typeof input.code === 'string' && input.code.trim()
      ? redactSensitiveText(input.code.trim(), MAX_CODE_LEN).replace(/[^a-zA-Z0-9_.:-]/g, '_')
      : 'EVENT';
    const category = ERROR_CATEGORIES.includes(input.category)
      ? input.category
      : inferCategoryFromModuleOrCode(moduleName, code);
    const message = redactSensitiveText(input.message ?? '', MAX_MESSAGE_LEN);
    const details = sanitizeDiagnosticDetails(input.details);

    const ts = typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) && input.timestamp >= 0
      ? input.timestamp
      : Date.now();

    const entry = {
      id: generateDiagId(),
      timestamp: ts,
      level,
      category,
      module: moduleName,
      code,
      message,
    };
    if (details) entry.details = details;
    if (typeof input.retryable === 'boolean') entry.retryable = input.retryable;

    await database.add('diagnostics', entry);
    const maxEntries = await resolveMaxEntries();
    await pruneExcess(maxEntries);
    return entry;
  }

  /**
   * Classifies any error and records it safely without ever throwing if storage fails.
   */
  async function recordError(err, context = {}) {
    const info = classifyError(err, context);
    try {
      const entry = await recordEvent(info);
      return { logged: true, entry };
    } catch (logErr) {
      return {
        logged: false,
        entry: null,
        fallbackError: redactSensitiveText(logErr?.message || 'Unable to persist diagnostic log.', 200),
        classified: info,
      };
    }
  }

  /**
   * Lists diagnostics with filtering, sorting, and pagination.
   */
  async function listEvents(options = {}) {
    assertNoSensitiveData(options, 'diagnostics');

    const levelFilter = options.level && options.level !== 'all' ? String(options.level).toLowerCase() : null;
    if (levelFilter && !DIAGNOSTIC_LEVELS.includes(levelFilter)) {
      throw new DatabaseError('DIAG_INVALID_FILTER', `Invalid diagnostic level filter "${levelFilter}".`);
    }

    const categoryFilter = options.category && options.category !== 'all' ? String(options.category).toLowerCase() : null;
    if (categoryFilter && !ERROR_CATEGORIES.includes(categoryFilter)) {
      throw new DatabaseError('DIAG_INVALID_FILTER', `Invalid diagnostic category filter "${categoryFilter}".`);
    }

    const moduleFilter = typeof options.module === 'string' && options.module.trim()
      ? options.module.trim().toLowerCase()
      : null;
    const query = typeof options.query === 'string' && options.query.trim()
      ? options.query.trim().toLowerCase()
      : null;
    const dateFrom = options.dateFrom !== undefined && options.dateFrom !== null && options.dateFrom !== ''
      ? Number(options.dateFrom)
      : null;
    const dateTo = options.dateTo !== undefined && options.dateTo !== null && options.dateTo !== ''
      ? Number(options.dateTo)
      : null;

    if (dateFrom !== null && (!Number.isFinite(dateFrom) || dateFrom < 0)) {
      throw new DatabaseError('DIAG_INVALID_FILTER', 'dateFrom must be a finite non-negative timestamp.');
    }
    if (dateTo !== null && (!Number.isFinite(dateTo) || dateTo < 0)) {
      throw new DatabaseError('DIAG_INVALID_FILTER', 'dateTo must be a finite non-negative timestamp.');
    }
    if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
      throw new DatabaseError('DIAG_INVALID_FILTER', 'dateFrom cannot be after dateTo.');
    }

    const sortBy = ['timestamp', 'level', 'module', 'code', 'category'].includes(options.sortBy)
      ? options.sortBy
      : 'timestamp';
    const sortDir = options.sortDir === 'asc' ? 'asc' : 'desc';
    const dirMult = sortDir === 'asc' ? 1 : -1;

    const rawPage = typeof options.page === 'number' && Number.isInteger(options.page) && options.page > 0
      ? options.page
      : 1;
    const rawPageSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize)
      ? options.pageSize
      : DEFAULT_PAGE_SIZE;
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, rawPageSize));

    const allRaw = await database.getAll('diagnostics');
    const all = allRaw.map(sanitizeDiagnosticEntry).filter(Boolean);

    const byLevel = { debug: 0, info: 0, warn: 0, error: 0 };
    const byCategory = {};
    const modulesSet = new Set();
    let latestErrorAt = null;
    for (const row of all) {
      byLevel[row.level] = (byLevel[row.level] ?? 0) + 1;
      byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
      if (row.module) modulesSet.add(row.module);
      if (row.level === 'error' && (latestErrorAt === null || row.timestamp > latestErrorAt)) {
        latestErrorAt = row.timestamp;
      }
    }

    const filtered = all.filter((row) => {
      if (levelFilter && row.level !== levelFilter) return false;
      if (categoryFilter && row.category !== categoryFilter) return false;
      if (moduleFilter && !row.module.toLowerCase().includes(moduleFilter)) return false;
      if (dateFrom !== null && row.timestamp < dateFrom) return false;
      if (dateTo !== null && row.timestamp > dateTo) return false;
      if (query) {
        const hay = `${row.code} ${row.module} ${row.category} ${row.message}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      let diff = 0;
      if (sortBy === 'level') {
        diff = (LEVEL_RANK[a.level] ?? 0) - (LEVEL_RANK[b.level] ?? 0);
      } else if (sortBy === 'module' || sortBy === 'code' || sortBy === 'category') {
        diff = String(a[sortBy] || '').localeCompare(String(b[sortBy] || ''), undefined, { sensitivity: 'base' });
      } else {
        diff = (a.timestamp ?? 0) - (b.timestamp ?? 0);
      }
      if (diff !== 0) return diff * dirMult;
      return String(a.id).localeCompare(String(b.id));
    });

    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.min(rawPage, totalPages);
    const startIdx = (safePage - 1) * pageSize;

    return {
      items: filtered.slice(startIdx, startIdx + pageSize),
      pagination: {
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasPrevPage: safePage > 1,
        hasNextPage: safePage < totalPages,
      },
      summary: {
        totalEntries: all.length,
        byLevel,
        byCategory,
        modules: Array.from(modulesSet).sort(),
        latestErrorAt,
      },
      filtersApplied: {
        level: levelFilter ?? 'all',
        category: categoryFilter ?? 'all',
        module: moduleFilter ?? '',
        query: query ?? '',
        sortBy,
        sortDir,
      },
    };
  }

  /**
   * Returns aggregate diagnostics counts paired with a live database integrity check.
   */
  async function getSummary() {
    const [listRes, integrity] = await Promise.all([
      listEvents({ page: 1, pageSize: 1 }),
      database.checkIntegrity(),
    ]);
    return {
      ...listRes.summary,
      integrity,
    };
  }

  /**
   * Atomically clears all diagnostics entries — strictly requires explicit user confirmation.
   */
  async function clearDiagnostics(options = {}) {
    if (options.confirmed !== true) {
      throw new DatabaseError(
        'CONFIRMATION_REQUIRED',
        'Clearing diagnostics requires explicit user confirmation.',
        { store: 'diagnostics', operation: 'clear' }
      );
    }
    const existing = await database.getAll('diagnostics');
    const deletedCount = existing.length;
    if (deletedCount > 0) {
      await database.withTransaction('diagnostics', 'readwrite', (tx) => {
        const store = tx.objectStore('diagnostics');
        if (typeof store.clear === 'function') {
          store.clear();
        } else {
          for (const row of existing) {
            store.delete(row.id);
          }
        }
      }, 'clearDiagnostics');
    }
    return { cleared: true, deletedCount };
  }

  /**
   * Runs database interruption recovery and logs a safe summary event.
   */
  async function recoverInterrupted() {
    const recovery = await database.recoverInterruptedOperations();
    const count = Array.isArray(recovery?.recoveredJobs)
      ? recovery.recoveredJobs.length
      : (typeof recovery?.recovered === 'number' ? recovery.recovered : 0);
    await recordEvent({
      level: count > 0 ? 'warn' : 'info',
      category: 'database',
      module: 'recovery',
      code: 'INTERRUPTED_RECOVERY',
      message: count > 0
        ? `Recovered ${count} interrupted operation(s).`
        : 'No interrupted operations required recovery.',
      details: { recovered: count, operation: 'recoverInterruptedOperations' },
    });
    return recovery;
  }

  return {
    recordEvent,
    recordError,
    listEvents,
    getSummary,
    clearDiagnostics,
    recoverInterrupted,
  };
}
