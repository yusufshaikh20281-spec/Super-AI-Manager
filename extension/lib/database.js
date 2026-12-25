/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/database.js
 *
 * Primary local-first IndexedDB storage layer (SuperAIManagerDB, v1).
 * Manages exactly 10 object stores, schema versioning, safe migrations,
 * atomic transactions, duplicate prevention, secret-key blocking,
 * integrity checks, safe shutdown, backup/restore, and crash recovery.
 */

export const DB_NAME = 'SuperAIManagerDB';
export const DB_VERSION = 1;
export const BACKUP_FORMAT = 'saim.backup.v1';

export const STORE_NAMES = Object.freeze([
  'conversations',
  'messages',
  'folders',
  'tags',
  'prompts',
  'promptHistory',
  'mediaAssets',
  'settings',
  'syncJobs',
  'diagnostics',
]);

/**
 * Exact v1 IndexedDB schema matching ARCHITECTURE.md Section 3.
 * Note: indexes with unique: true prevent duplicate records at the engine level.
 */
export const SCHEMA_DEFINITION = Object.freeze({
  conversations: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'updatedAt', keyPath: 'updatedAt', options: { unique: false } },
      { name: 'createdAt', keyPath: 'createdAt', options: { unique: false } },
      { name: 'folderId', keyPath: 'folderId', options: { unique: false } },
      { name: 'isArchived', keyPath: 'isArchived', options: { unique: false } },
      { name: 'isFavorite', keyPath: 'isFavorite', options: { unique: false } },
      { name: 'isPinned', keyPath: 'isPinned', options: { unique: false } },
      { name: 'syncStatus', keyPath: 'syncStatus', options: { unique: false } },
      { name: 'contentHash', keyPath: 'contentHash', options: { unique: false } },
    ]),
  }),
  messages: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'conversationId', keyPath: 'conversationId', options: { unique: false } },
      { name: 'parentId', keyPath: 'parentId', options: { unique: false } },
      { name: 'createTime', keyPath: 'createTime', options: { unique: false } },
      { name: 'branchId', keyPath: 'branchId', options: { unique: false } },
      { name: 'role', keyPath: 'role', options: { unique: false } },
      { name: 'conversationOrder', keyPath: ['conversationId', 'orderIndex'], options: { unique: false } },
    ]),
  }),
  folders: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'slug', keyPath: 'slug', options: { unique: true } },
      { name: 'parentId', keyPath: 'parentId', options: { unique: false } },
      { name: 'sortOrder', keyPath: 'sortOrder', options: { unique: false } },
    ]),
  }),
  tags: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'slug', keyPath: 'slug', options: { unique: true } },
      { name: 'label', keyPath: 'label', options: { unique: false } },
    ]),
  }),
  prompts: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'category', keyPath: 'category', options: { unique: false } },
      { name: 'isFavorite', keyPath: 'isFavorite', options: { unique: false } },
      { name: 'updatedAt', keyPath: 'updatedAt', options: { unique: false } },
      { name: 'isChain', keyPath: 'isChain', options: { unique: false } },
    ]),
  }),
  promptHistory: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'promptId', keyPath: 'promptId', options: { unique: false } },
      { name: 'usedAt', keyPath: 'usedAt', options: { unique: false } },
    ]),
  }),
  mediaAssets: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'conversationId', keyPath: 'conversationId', options: { unique: false } },
      { name: 'messageId', keyPath: 'messageId', options: { unique: false } },
      { name: 'mimeType', keyPath: 'mimeType', options: { unique: false } },
      { name: 'sha256', keyPath: 'sha256', options: { unique: false } },
    ]),
  }),
  settings: Object.freeze({
    keyPath: 'key',
    indexes: Object.freeze([]),
  }),
  syncJobs: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'status', keyPath: 'status', options: { unique: false } },
      { name: 'startedAt', keyPath: 'startedAt', options: { unique: false } },
      { name: 'mode', keyPath: 'mode', options: { unique: false } },
    ]),
  }),
  diagnostics: Object.freeze({
    keyPath: 'id',
    indexes: Object.freeze([
      { name: 'timestamp', keyPath: 'timestamp', options: { unique: false } },
      { name: 'level', keyPath: 'level', options: { unique: false } },
      { name: 'module', keyPath: 'module', options: { unique: false } },
      { name: 'code', keyPath: 'code', options: { unique: false } },
    ]),
  }),
});

const FORBIDDEN_SECRET_KEYS = new Set([
  'password',
  'passwd',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'idtoken',
  'authtoken',
  'authorization',
  'cookie',
  'cookies',
  'clientsecret',
  'privatekey',
  'apikey',
  'bearer',
  'xauthtoken',
]);

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_SYNC_STATUSES = new Set(['pending', 'running', 'complete', 'incomplete', 'partial', 'failed', 'paused', 'interrupted', 'cancelled']);
const VALID_MEDIA_STATUSES = new Set(['cataloged', 'downloaded', 'unavailable']);
const VALID_DIAG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);

/**
 * Structured database error for consistent handling across UI, worker, and tests.
 */
export class DatabaseError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'DatabaseError';
    this.code = code;
    this.store = options.store ?? null;
    this.operation = options.operation ?? null;
    this.retryable = Boolean(options.retryable);
    this.details = options.details ?? null;
    this.timestamp = Date.now();
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      store: this.store,
      operation: this.operation,
      retryable: this.retryable,
      details: this.details,
      timestamp: this.timestamp,
    };
  }
}

function normalizeKeyName(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepCloneSafe(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (ArrayBuffer.isView(value)) {
    return new value.constructor(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }
  if (seen.has(value)) {
    throw new DatabaseError('DB_VALIDATION_FAILED', 'Circular references are not allowed in database records.');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => deepCloneSafe(item, seen));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = deepCloneSafe(value[key], seen);
  }
  return out;
}

/**
 * Recursively blocks prototype pollution keys, non-finite numbers,
 * and credentials/tokens from ever being persisted in IndexedDB.
 */
export function assertNoSensitiveData(value, storeName = null, path = '$', seen = new WeakSet()) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new DatabaseError(
      'DB_VALIDATION_FAILED',
      `Non-finite number rejected at ${path}.`,
      { store: storeName, operation: 'validate' }
    );
  }
  if (value === null || typeof value !== 'object') return;
  if (value instanceof Date || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return;

  if (seen.has(value)) {
    throw new DatabaseError(
      'DB_VALIDATION_FAILED',
      `Circular reference rejected at ${path}.`,
      { store: storeName, operation: 'validate' }
    );
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSensitiveData(value[i], storeName, `${path}[${i}]`, seen);
    }
    return;
  }

  for (const key of Object.keys(value)) {
    if (PROTO_POLLUTION_KEYS.has(key)) {
      throw new DatabaseError(
        'DB_SECURITY_VIOLATION',
        `Forbidden prototype property "${key}" rejected at ${path}.`,
        { store: storeName, operation: 'validate' }
      );
    }
    const normalized = normalizeKeyName(key);
    if (FORBIDDEN_SECRET_KEYS.has(normalized)) {
      throw new DatabaseError(
        'DB_SECURITY_VIOLATION',
        `Sensitive credential field "${key}" is never permitted in local database storage.`,
        { store: storeName, operation: 'validate', details: { path: `${path}.${key}` } }
      );
    }
    assertNoSensitiveData(value[key], storeName, `${path}.${key}`, seen);
  }
}

export function normalizeSlug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-_]/g, '');
}

function assertNonEmptyString(val, field, storeName) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new DatabaseError(
      'DB_VALIDATION_FAILED',
      `Field "${field}" in store "${storeName}" must be a non-empty string.`,
      { store: storeName, operation: 'validate' }
    );
  }
}

function assertValidTimestamp(val, field, storeName) {
  if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
    throw new DatabaseError(
      'DB_VALIDATION_FAILED',
      `Field "${field}" in store "${storeName}" must be a non-negative finite timestamp.`,
      { store: storeName, operation: 'validate' }
    );
  }
}

function assertStoreName(storeName) {
  if (!SCHEMA_DEFINITION[storeName]) {
    throw new DatabaseError(
      'DB_INVALID_STORE',
      `Unknown object store "${String(storeName)}". Allowed stores: ${STORE_NAMES.join(', ')}.`,
      { store: String(storeName) }
    );
  }
}

/**
 * Validates and normalizes a record before writing to its target store.
 */
export function validateRecord(storeName, record) {
  assertStoreName(storeName);
  if (!isPlainObject(record)) {
    throw new DatabaseError(
      'DB_VALIDATION_FAILED',
      `Record for store "${storeName}" must be a plain object.`,
      { store: storeName, operation: 'validate' }
    );
  }

  assertNoSensitiveData(record, storeName);
  const spec = SCHEMA_DEFINITION[storeName];
  const pk = spec.keyPath;
  assertNonEmptyString(record[pk], pk, storeName);

  const normalized = deepCloneSafe(record);

  switch (storeName) {
    case 'conversations':
      assertValidTimestamp(normalized.createdAt, 'createdAt', storeName);
      assertValidTimestamp(normalized.updatedAt, 'updatedAt', storeName);
      if (normalized.syncStatus !== undefined && !VALID_SYNC_STATUSES.has(normalized.syncStatus)) {
        throw new DatabaseError(
          'DB_VALIDATION_FAILED',
          `Invalid syncStatus "${normalized.syncStatus}" for conversation.`,
          { store: storeName, operation: 'validate' }
        );
      }
      if (normalized.folderId !== undefined && normalized.folderId !== null && typeof normalized.folderId !== 'string') {
        throw new DatabaseError('DB_VALIDATION_FAILED', 'folderId must be a string or null.', { store: storeName });
      }
      normalized.isArchived = Boolean(normalized.isArchived);
      normalized.isFavorite = Boolean(normalized.isFavorite);
      normalized.isPinned = Boolean(normalized.isPinned);
      normalized.updatedAt = normalized.updatedAt ?? Date.now();
      normalized.createdAt = normalized.createdAt ?? normalized.updatedAt;
      normalized.syncStatus = normalized.syncStatus ?? 'pending';
      break;

    case 'messages':
      assertNonEmptyString(normalized.conversationId, 'conversationId', storeName);
      assertValidTimestamp(normalized.createTime, 'createTime', storeName);
      if (normalized.role !== undefined && !VALID_ROLES.has(normalized.role)) {
        throw new DatabaseError(
          'DB_VALIDATION_FAILED',
          `Invalid message role "${normalized.role}".`,
          { store: storeName, operation: 'validate' }
        );
      }
      if (normalized.orderIndex !== undefined && (typeof normalized.orderIndex !== 'number' || !Number.isInteger(normalized.orderIndex) || normalized.orderIndex < 0)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', 'orderIndex must be a non-negative integer.', { store: storeName });
      }
      normalized.orderIndex = normalized.orderIndex ?? 0;
      normalized.branchId = normalized.branchId ?? 'main';
      break;

    case 'folders':
      assertNonEmptyString(normalized.name, 'name', storeName);
      normalized.slug = normalized.slug ? normalizeSlug(normalized.slug) : normalizeSlug(normalized.name);
      assertNonEmptyString(normalized.slug, 'slug', storeName);
      if (normalized.color !== undefined && normalized.color !== null) {
        if (typeof normalized.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(normalized.color)) {
          throw new DatabaseError('DB_VALIDATION_FAILED', 'Folder color must be a valid 6-digit hex color (e.g. #0D9488).', { store: storeName });
        }
      }
      normalized.parentId = normalized.parentId ?? null;
      normalized.sortOrder = typeof normalized.sortOrder === 'number' && Number.isFinite(normalized.sortOrder) ? normalized.sortOrder : 0;
      break;

    case 'tags':
      assertNonEmptyString(normalized.label, 'label', storeName);
      normalized.slug = normalized.slug ? normalizeSlug(normalized.slug) : normalizeSlug(normalized.label);
      assertNonEmptyString(normalized.slug, 'slug', storeName);
      break;

    case 'prompts':
      assertNonEmptyString(normalized.title, 'title', storeName);
      assertValidTimestamp(normalized.updatedAt, 'updatedAt', storeName);
      normalized.category = typeof normalized.category === 'string' && normalized.category.trim() ? normalized.category.trim() : 'General';
      normalized.isFavorite = Boolean(normalized.isFavorite);
      normalized.isChain = Boolean(normalized.isChain);
      if (normalized.isChain && !Array.isArray(normalized.steps)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', 'Chain prompts must provide a steps array.', { store: storeName });
      }
      normalized.updatedAt = normalized.updatedAt ?? Date.now();
      break;

    case 'promptHistory':
      assertNonEmptyString(normalized.promptId, 'promptId', storeName);
      assertValidTimestamp(normalized.usedAt, 'usedAt', storeName);
      normalized.usedAt = normalized.usedAt ?? Date.now();
      break;

    case 'mediaAssets':
      assertNonEmptyString(normalized.conversationId, 'conversationId', storeName);
      if (normalized.status !== undefined && !VALID_MEDIA_STATUSES.has(normalized.status)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', `Invalid media asset status "${normalized.status}".`, { store: storeName });
      }
      normalized.status = normalized.status ?? 'cataloged';
      break;

    case 'settings':
      if (!('value' in normalized)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', 'Settings entry must include a "value" property.', { store: storeName });
      }
      normalized.updatedAt = normalized.updatedAt ?? Date.now();
      break;

    case 'syncJobs':
      if (normalized.status !== undefined && !VALID_SYNC_STATUSES.has(normalized.status)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', `Invalid sync job status "${normalized.status}".`, { store: storeName });
      }
      assertValidTimestamp(normalized.startedAt, 'startedAt', storeName);
      normalized.status = normalized.status ?? 'pending';
      normalized.startedAt = normalized.startedAt ?? Date.now();
      normalized.mode = normalized.mode ?? 'manual';
      break;

    case 'diagnostics':
      assertValidTimestamp(normalized.timestamp, 'timestamp', storeName);
      if (normalized.level !== undefined && !VALID_DIAG_LEVELS.has(normalized.level)) {
        throw new DatabaseError('DB_VALIDATION_FAILED', `Invalid diagnostic level "${normalized.level}".`, { store: storeName });
      }
      normalized.timestamp = normalized.timestamp ?? Date.now();
      normalized.level = normalized.level ?? 'info';
      normalized.module = typeof normalized.module === 'string' && normalized.module.trim() ? normalized.module.trim() : 'core';
      normalized.code = typeof normalized.code === 'string' && normalized.code.trim() ? normalized.code.trim() : 'EVENT';
      break;
  }

  return normalized;
}

/**
 * Ensures all stores and indexes for schema v1 exist without ever deleting
 * existing stores or user records.
 */
function ensureSchemaV1(db, upgradeTx) {
  for (const storeName of STORE_NAMES) {
    const spec = SCHEMA_DEFINITION[storeName];
    let store;
    if (!db.objectStoreNames.contains(storeName)) {
      store = db.createObjectStore(storeName, { keyPath: spec.keyPath });
    } else {
      store = upgradeTx.objectStore(storeName);
    }
    for (const idx of spec.indexes) {
      if (!store.indexNames.contains(idx.name)) {
        store.createIndex(idx.name, idx.keyPath, idx.options);
      }
    }
  }
}

/**
 * Built-in safe migration registry. Future schema changes append version 2, 3, ...
 * Migrations are strictly additive/transformative and never drop user data silently.
 */
export const DEFAULT_MIGRATIONS = Object.freeze({
  1: ensureSchemaV1,
});

function runRequest(request, context) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(mapDomError(request.error, context));
  });
}

function mapDomError(err, { store = null, operation = null } = {}) {
  if (err instanceof DatabaseError) return err;
  const name = err?.name ?? 'Error';
  const msg = err?.message ?? 'IndexedDB operation failed.';

  if (name === 'ConstraintError') {
    return new DatabaseError('DB_DUPLICATE_KEY', `Duplicate key or unique index constraint violated: ${msg}`, {
      store,
      operation,
      retryable: false,
      cause: err,
    });
  }
  if (name === 'QuotaExceededError') {
    return new DatabaseError('DB_QUOTA_EXCEEDED', `Local browser storage quota exceeded: ${msg}`, {
      store,
      operation,
      retryable: false,
      cause: err,
    });
  }
  if (name === 'VersionError') {
    return new DatabaseError('DB_VERSION_ERROR', `Database version mismatch: ${msg}`, {
      store,
      operation,
      retryable: false,
      cause: err,
    });
  }
  if (name === 'NotFoundError') {
    return new DatabaseError('DB_NOT_FOUND', `Object store or index not found: ${msg}`, {
      store,
      operation,
      retryable: false,
      cause: err,
    });
  }
  if (name === 'AbortError' || name === 'TransactionInactiveError') {
    return new DatabaseError('DB_TRANSACTION_FAILED', `Transaction aborted: ${msg}`, {
      store,
      operation,
      retryable: true,
      cause: err,
    });
  }
  return new DatabaseError('DB_OPERATION_FAILED', msg, {
    store,
    operation,
    retryable: true,
    cause: err,
  });
}

function normalizeConversationGuard(existing, incoming, options) {
  if (
    existing &&
    existing.syncStatus === 'complete' &&
    (incoming.syncStatus === 'incomplete' || incoming.syncStatus === 'partial' || incoming.syncStatus === 'pending') &&
    !options.allowIncompleteDowngrade
  ) {
    throw new DatabaseError(
      'DB_INTEGRITY_GUARD',
      `Refused to overwrite complete conversation "${incoming.id}" with ${incoming.syncStatus} data.`,
      { store: 'conversations', operation: 'put' }
    );
  }
}

export class DatabaseManager {
  constructor(options = {}) {
    this.dbName = options.dbName ?? DB_NAME;
    this.version = options.version ?? DB_VERSION;
    this.indexedDBFactory = options.indexedDB ?? (typeof globalThis !== 'undefined' ? globalThis.indexedDB : null);
    this.migrations = { ...DEFAULT_MIGRATIONS, ...(options.migrations ?? {}) };
    this._db = null;
    this._openPromise = null;
    this._activeTransactions = new Set();
    this._closing = false;
  }

  isOpen() {
    return this._db !== null && !this._closing;
  }

  getActiveTransactionCount() {
    return this._activeTransactions.size;
  }

  async open() {
    if (this._db && !this._closing) return this._db;
    if (this._openPromise) return this._openPromise;

    if (!this.indexedDBFactory || typeof this.indexedDBFactory.open !== 'function') {
      throw new DatabaseError(
        'DB_UNAVAILABLE',
        'IndexedDB is not available in this browser context.',
        { operation: 'open' }
      );
    }

    this._closing = false;
    this._openPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = this.indexedDBFactory.open(this.dbName, this.version);
      } catch (err) {
        this._openPromise = null;
        reject(mapDomError(err, { operation: 'open' }));
        return;
      }

      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;
        const oldVersion = event.oldVersion ?? 0;
        const newVersion = event.newVersion ?? this.version;

        try {
          const versions = Object.keys(this.migrations)
            .map((v) => Number(v))
            .filter((v) => Number.isInteger(v) && v > oldVersion && v <= newVersion)
            .sort((a, b) => a - b);

          for (const v of versions) {
            const migrate = this.migrations[v];
            if (typeof migrate === 'function') {
              migrate(db, tx, oldVersion, newVersion);
            }
          }
        } catch (err) {
          if (tx && typeof tx.abort === 'function') {
            try {
              tx.abort();
            } catch {
              // Ignore abort secondary error
            }
          }
          reject(
            err instanceof DatabaseError
              ? err
              : new DatabaseError('DB_MIGRATION_FAILED', `Migration from v${oldVersion} to v${newVersion} failed: ${err.message}`, {
                  operation: 'migrate',
                  cause: err,
                })
          );
        }
      };

      req.onblocked = () => {
        reject(
          new DatabaseError(
            'DB_BLOCKED',
            'Database upgrade is blocked by another open tab. Close other extension tabs and retry.',
            { operation: 'open', retryable: true }
          )
        );
      };

      req.onerror = () => {
        this._openPromise = null;
        reject(mapDomError(req.error, { operation: 'open' }));
      };

      req.onsuccess = () => {
        const db = req.result;
        this._db = db;
        this._openPromise = null;

        db.onversionchange = () => {
          // Close gracefully so upgrades in another tab can proceed without deadlocking.
          this.resetConnection();
        };
        db.onclose = () => {
          this._db = null;
          this._openPromise = null;
        };

        resolve(db);
      };
    });

    return this._openPromise;
  }

  /**
   * Immediately drops the cached connection handle (e.g., after tab crash/versionchange)
   * without modifying or deleting any persisted user data.
   */
  resetConnection() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // Ignore already-closed handle errors
      }
    }
    this._db = null;
    this._openPromise = null;
    this._closing = false;
  }

  /**
   * Safe shutdown: waits for in-flight transactions to finish before closing the DB handle.
   */
  async close(timeoutMs = 5000) {
    if (!this._db && !this._openPromise) return;
    this._closing = true;

    const deadline = Date.now() + timeoutMs;
    while (this._activeTransactions.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    this.resetConnection();
  }

  /**
   * Executes callback inside an atomic IndexedDB transaction with full error mapping.
   */
  async withTransaction(storeNames, mode, fn, operation = 'transaction') {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    for (const s of names) assertStoreName(s);
    if (mode !== 'readonly' && mode !== 'readwrite') {
      throw new DatabaseError('DB_INVALID_MODE', `Invalid transaction mode "${mode}".`, { operation });
    }

    const db = await this.open();
    if (this._closing) {
      throw new DatabaseError('DB_CLOSING', 'Database connection is shutting down.', {
        operation,
        retryable: true,
      });
    }

    return new Promise((resolve, reject) => {
      let tx;
      let settled = false;
      let callbackResult;
      let callbackError = null;

      try {
        tx = db.transaction(names, mode);
      } catch (err) {
        reject(mapDomError(err, { store: names.join(','), operation }));
        return;
      }

      this._activeTransactions.add(tx);

      const finish = (isOk, value) => {
        if (settled) return;
        settled = true;
        this._activeTransactions.delete(tx);
        if (isOk) resolve(value);
        else reject(value);
      };

      tx.oncomplete = () => {
        if (callbackError) {
          finish(false, callbackError);
        } else {
          finish(true, callbackResult);
        }
      };

      tx.onerror = () => {
        finish(
          false,
          callbackError ?? mapDomError(tx.error, { store: names.join(','), operation })
        );
      };

      tx.onabort = () => {
        finish(
          false,
          callbackError ??
            mapDomError(tx.error ?? new DOMException('Transaction aborted', 'AbortError'), {
              store: names.join(','),
              operation,
            })
        );
      };

      Promise.resolve()
        .then(() => fn(tx))
        .then((res) => {
          callbackResult = res;
        })
        .catch((err) => {
          callbackError = mapDomError(err, { store: names.join(','), operation });
          try {
            tx.abort();
          } catch {
            finish(false, callbackError);
          }
        });
    });
  }

  async add(storeName, record) {
    const valid = validateRecord(storeName, record);
    return this.withTransaction(
      storeName,
      'readwrite',
      async (tx) => {
        const store = tx.objectStore(storeName);
        await runRequest(store.add(valid), { store: storeName, operation: 'add' });
        return valid;
      },
      'add'
    );
  }

  async put(storeName, record, options = {}) {
    const valid = validateRecord(storeName, record);
    const pk = SCHEMA_DEFINITION[storeName].keyPath;

    return this.withTransaction(
      storeName,
      'readwrite',
      async (tx) => {
        const store = tx.objectStore(storeName);
        if (storeName === 'conversations') {
          const existing = await runRequest(store.get(valid[pk]), { store: storeName, operation: 'put:check' });
          normalizeConversationGuard(existing, valid, options);
        }
        await runRequest(store.put(valid), { store: storeName, operation: 'put' });
        return valid;
      },
      'put'
    );
  }

  async bulkPut(storeName, records, options = {}) {
    assertStoreName(storeName);
    if (!Array.isArray(records)) {
      throw new DatabaseError('DB_VALIDATION_FAILED', 'bulkPut requires an array of records.', { store: storeName });
    }
    const validRecords = records.map((r) => validateRecord(storeName, r));
    const pk = SCHEMA_DEFINITION[storeName].keyPath;

    return this.withTransaction(
      storeName,
      'readwrite',
      async (tx) => {
        const store = tx.objectStore(storeName);
        for (const valid of validRecords) {
          if (storeName === 'conversations') {
            const existing = await runRequest(store.get(valid[pk]), { store: storeName, operation: 'bulkPut:check' });
            normalizeConversationGuard(existing, valid, options);
          }
          await runRequest(store.put(valid), { store: storeName, operation: 'bulkPut' });
        }
        return validRecords.length;
      },
      'bulkPut'
    );
  }

  async get(storeName, key) {
    assertStoreName(storeName);
    if (key === undefined || key === null || key === '') {
      throw new DatabaseError('DB_VALIDATION_FAILED', `Invalid key provided for store "${storeName}".`, {
        store: storeName,
        operation: 'get',
      });
    }
    return this.withTransaction(
      storeName,
      'readonly',
      async (tx) => {
        const result = await runRequest(tx.objectStore(storeName).get(key), { store: storeName, operation: 'get' });
        return result ?? null;
      },
      'get'
    );
  }

  async getAll(storeName, options = {}) {
    assertStoreName(storeName);
    const { indexName = null, query = undefined, limit = null } = options;

    return this.withTransaction(
      storeName,
      'readonly',
      async (tx) => {
        const store = tx.objectStore(storeName);
        const source = indexName ? store.index(indexName) : store;
        const count = typeof limit === 'number' && limit > 0 ? limit : undefined;
        const res = await runRequest(source.getAll(query, count), { store: storeName, operation: 'getAll' });
        return res ?? [];
      },
      'getAll'
    );
  }

  async getByIndex(storeName, indexName, value) {
    assertStoreName(storeName);
    return this.withTransaction(
      storeName,
      'readonly',
      async (tx) => {
        const index = tx.objectStore(storeName).index(indexName);
        const res = await runRequest(index.getAll(value), { store: storeName, operation: 'getByIndex' });
        return res ?? [];
      },
      'getByIndex'
    );
  }

  async count(storeName, query = undefined) {
    assertStoreName(storeName);
    return this.withTransaction(
      storeName,
      'readonly',
      (tx) => runRequest(tx.objectStore(storeName).count(query), { store: storeName, operation: 'count' }),
      'count'
    );
  }

  async update(storeName, key, updaterOrPatch, options = {}) {
    assertStoreName(storeName);
    const pk = SCHEMA_DEFINITION[storeName].keyPath;

    return this.withTransaction(
      storeName,
      'readwrite',
      async (tx) => {
        const store = tx.objectStore(storeName);
        const existing = await runRequest(store.get(key), { store: storeName, operation: 'update:get' });
        if (!existing) {
          throw new DatabaseError('DB_NOT_FOUND', `Record "${key}" not found in store "${storeName}".`, {
            store: storeName,
            operation: 'update',
          });
        }

        const nextRaw =
          typeof updaterOrPatch === 'function'
            ? updaterOrPatch(deepCloneSafe(existing))
            : { ...existing, ...updaterOrPatch };

        if (!isPlainObject(nextRaw)) {
          throw new DatabaseError('DB_VALIDATION_FAILED', 'Update result must be a plain object.', {
            store: storeName,
            operation: 'update',
          });
        }

        if (nextRaw[pk] !== existing[pk]) {
          throw new DatabaseError('DB_VALIDATION_FAILED', `Primary key "${pk}" cannot be changed during update.`, {
            store: storeName,
            operation: 'update',
          });
        }

        const valid = validateRecord(storeName, nextRaw);
        if (storeName === 'conversations') {
          normalizeConversationGuard(existing, valid, options);
        }
        await runRequest(store.put(valid), { store: storeName, operation: 'update:put' });
        return valid;
      },
      'update'
    );
  }

  async delete(storeName, key) {
    assertStoreName(storeName);
    if (key === undefined || key === null || key === '') {
      throw new DatabaseError('DB_VALIDATION_FAILED', `Invalid key provided for delete in "${storeName}".`, {
        store: storeName,
        operation: 'delete',
      });
    }
    return this.withTransaction(
      storeName,
      'readwrite',
      async (tx) => {
        await runRequest(tx.objectStore(storeName).delete(key), { store: storeName, operation: 'delete' });
        return true;
      },
      'delete'
    );
  }

  /**
   * Explicit atomic deletion of a conversation and its dependent messages/media metadata.
   * Never invoked automatically.
   */
  async deleteConversationCascade(conversationId) {
    assertNonEmptyString(conversationId, 'conversationId', 'conversations');
    return this.withTransaction(
      ['conversations', 'messages', 'mediaAssets'],
      'readwrite',
      async (tx) => {
        const convStore = tx.objectStore('conversations');
        const msgStore = tx.objectStore('messages');
        const mediaStore = tx.objectStore('mediaAssets');

        const existing = await runRequest(convStore.get(conversationId), { store: 'conversations', operation: 'cascade' });
        if (!existing) return { deleted: false, messagesRemoved: 0, mediaRemoved: 0 };

        const msgs = await runRequest(msgStore.index('conversationId').getAll(conversationId), { store: 'messages' });
        const assets = await runRequest(mediaStore.index('conversationId').getAll(conversationId), { store: 'mediaAssets' });

        for (const m of msgs) await runRequest(msgStore.delete(m.id), { store: 'messages' });
        for (const a of assets) await runRequest(mediaStore.delete(a.id), { store: 'mediaAssets' });
        await runRequest(convStore.delete(conversationId), { store: 'conversations' });

        return { deleted: true, messagesRemoved: msgs.length, mediaRemoved: assets.length };
      },
      'deleteConversationCascade'
    );
  }

  /**
   * Detects duplicate entries by a given field (e.g. contentHash, sha256, slug).
   */
  async findDuplicates(storeName, field) {
    assertStoreName(storeName);
    const records = await this.getAll(storeName);
    const groups = new Map();
    const pk = SCHEMA_DEFINITION[storeName].keyPath;

    for (const r of records) {
      const value = r[field];
      if (value === undefined || value === null || value === '') continue;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(r[pk]);
    }

    const duplicates = [];
    for (const [value, keys] of groups.entries()) {
      if (keys.length > 1) {
        duplicates.push({ field, value, keys });
      }
    }
    return duplicates;
  }

  /**
   * Transitions any sync jobs left in "running" state after an unexpected close/crash
   * into "interrupted" so sync can safely resume from their persisted cursor.
   * Never deletes user records.
   */
  async recoverInterruptedOperations() {
    const recoveredJobs = [];
    await this.withTransaction(
      'syncJobs',
      'readwrite',
      async (tx) => {
        const store = tx.objectStore('syncJobs');
        const runningJobs = await runRequest(store.index('status').getAll('running'), {
          store: 'syncJobs',
          operation: 'recover',
        });

        const now = Date.now();
        for (const job of runningJobs) {
          const updated = {
            ...job,
            status: 'interrupted',
            interruptedAt: now,
            recoveryNote: 'Recovered after unexpected shutdown; ready to resume from saved cursor.',
          };
          await runRequest(store.put(updated), { store: 'syncJobs', operation: 'recover:put' });
          recoveredJobs.push(updated.id);
        }
      },
      'recoverInterruptedOperations'
    );

    return {
      recoveredAt: Date.now(),
      recoveredSyncJobCount: recoveredJobs.length,
      recoveredJobIds: recoveredJobs,
    };
  }

  /**
   * Verifies schema presence, index completeness, store counts, orphan messages,
   * missing folder references, and interrupted sync jobs.
   */
  async checkIntegrity() {
    const db = await this.open();
    const issues = [];
    const stores = {};

    for (const storeName of STORE_NAMES) {
      const exists = db.objectStoreNames.contains(storeName);
      if (!exists) {
        issues.push({ severity: 'error', code: 'MISSING_STORE', store: storeName, message: `Missing required store "${storeName}".` });
        stores[storeName] = { exists: false, count: 0, missingIndexes: SCHEMA_DEFINITION[storeName].indexes.map((i) => i.name) };
        continue;
      }

      const missingIndexes = [];
      const count = await this.withTransaction(storeName, 'readonly', async (tx) => {
        const st = tx.objectStore(storeName);
        for (const idx of SCHEMA_DEFINITION[storeName].indexes) {
          if (!st.indexNames.contains(idx.name)) {
            missingIndexes.push(idx.name);
            issues.push({
              severity: 'error',
              code: 'MISSING_INDEX',
              store: storeName,
              message: `Missing index "${idx.name}" on store "${storeName}".`,
            });
          }
        }
        return runRequest(st.count(), { store: storeName, operation: 'integrity:count' });
      });

      stores[storeName] = { exists: true, count, missingIndexes };
    }

    if (issues.every((i) => i.code !== 'MISSING_STORE')) {
      const [conversations, messages, folders, runningJobs] = await Promise.all([
        this.getAll('conversations'),
        this.getAll('messages'),
        this.getAll('folders'),
        this.getByIndex('syncJobs', 'status', 'running'),
      ]);

      const convIds = new Set(conversations.map((c) => c.id));
      const folderIds = new Set(folders.map((f) => f.id));

      const orphanMessageIds = messages.filter((m) => !convIds.has(m.conversationId)).map((m) => m.id);
      if (orphanMessageIds.length > 0) {
        issues.push({
          severity: 'warn',
          code: 'ORPHAN_MESSAGES',
          store: 'messages',
          count: orphanMessageIds.length,
          message: `Found ${orphanMessageIds.length} message(s) referencing missing conversations.`,
        });
      }

      const danglingFolderRefs = conversations
        .filter((c) => c.folderId !== null && c.folderId !== undefined && !folderIds.has(c.folderId))
        .map((c) => c.id);
      if (danglingFolderRefs.length > 0) {
        issues.push({
          severity: 'warn',
          code: 'DANGLING_FOLDER_REF',
          store: 'conversations',
          count: danglingFolderRefs.length,
          message: `Found ${danglingFolderRefs.length} conversation(s) referencing deleted folders.`,
        });
      }

      if (runningJobs.length > 0) {
        issues.push({
          severity: 'warn',
          code: 'INTERRUPTED_SYNC_JOBS',
          store: 'syncJobs',
          count: runningJobs.length,
          message: `Found ${runningJobs.length} sync job(s) left in "running" state.`,
        });
      }
    }

    return {
      healthy: issues.length === 0,
      checkedAt: Date.now(),
      dbName: this.dbName,
      schemaVersion: db.version,
      storeCount: STORE_NAMES.length,
      stores,
      issues,
    };
  }

  /**
   * Produces a full local backup snapshot of all 10 object stores.
   */
  async exportBackup() {
    const stores = {};
    for (const storeName of STORE_NAMES) {
      stores[storeName] = await this.getAll(storeName);
    }
    return {
      format: BACKUP_FORMAT,
      dbName: this.dbName,
      dbVersion: this.version,
      exportedAt: Date.now(),
      stores,
    };
  }

  /**
   * Validates and merges a backup snapshot into IndexedDB atomically.
   * Never clears existing user records.
   */
  async importBackup(backupData, options = {}) {
    if (!isPlainObject(backupData) || backupData.format !== BACKUP_FORMAT || !isPlainObject(backupData.stores)) {
      throw new DatabaseError('DB_BACKUP_INVALID', 'Invalid backup format. Expected saim.backup.v1 JSON object.', {
        operation: 'importBackup',
      });
    }

    const allowIncompleteDowngrade = Boolean(options.allowIncompleteDowngrade);
    const validatedStores = {};
    for (const storeName of STORE_NAMES) {
      const list = backupData.stores[storeName] ?? [];
      if (!Array.isArray(list)) {
        throw new DatabaseError('DB_BACKUP_INVALID', `Backup store "${storeName}" must be an array.`, {
          store: storeName,
          operation: 'importBackup',
        });
      }
      validatedStores[storeName] = list.map((rec) => validateRecord(storeName, rec));
    }

    const counts = {};
    await this.withTransaction(
      STORE_NAMES,
      'readwrite',
      async (tx) => {
        for (const storeName of STORE_NAMES) {
          const store = tx.objectStore(storeName);
          const pk = SCHEMA_DEFINITION[storeName].keyPath;
          const items = validatedStores[storeName];
          for (const rec of items) {
            if (storeName === 'conversations') {
              const existing = await runRequest(store.get(rec[pk]), { store: storeName, operation: 'import:check' });
              normalizeConversationGuard(existing, rec, { allowIncompleteDowngrade });
            }
            await runRequest(store.put(rec), { store: storeName, operation: 'import:put' });
          }
          counts[storeName] = items.length;
        }
      },
      'importBackup'
    );

    return { importedAt: Date.now(), counts };
  }
}

export function createDatabaseManager(options = {}) {
  return new DatabaseManager(options);
}

const defaultDatabase = new DatabaseManager();
export default defaultDatabase;
