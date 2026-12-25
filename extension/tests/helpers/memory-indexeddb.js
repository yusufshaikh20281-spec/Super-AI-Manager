/**
 * Lightweight, spec-faithful in-memory IndexedDB shim for running the
 * Super AI Manager database unit tests in Node.js (zero external dependencies).
 * In browser environments, tests run directly against native window.indexedDB.
 */

function makeDomError(name, message) {
  const err = new Error(message);
  err.name = name;
  return err;
}

function cloneValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (ArrayBuffer.isView(val)) {
    return new val.constructor(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength));
  }
  if (val instanceof ArrayBuffer) return val.slice(0);
  if (Array.isArray(val)) return val.map(cloneValue);
  const out = {};
  for (const k of Object.keys(val)) out[k] = cloneValue(val[k]);
  return out;
}

function extractKey(record, keyPath) {
  if (Array.isArray(keyPath)) {
    return keyPath.map((kp) => extractKey(record, kp));
  }
  const parts = String(keyPath).split('.');
  let cur = record;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function serializeKey(key) {
  return JSON.stringify(key);
}

function createNameList(getNames) {
  return {
    contains(name) {
      return getNames().includes(name);
    },
    get length() {
      return getNames().length;
    },
    item(i) {
      return getNames()[i] ?? null;
    },
    [Symbol.iterator]() {
      return getNames()[Symbol.iterator]();
    },
  };
}

class MemoryRequest {
  constructor() {
    this.onsuccess = null;
    this.onerror = null;
    this.onupgradeneeded = null;
    this.onblocked = null;
    this.result = undefined;
    this.error = null;
    this.transaction = null;
  }
}

class MemoryIndex {
  constructor(storeHandle, meta) {
    this._store = storeHandle;
    this._meta = meta;
  }

  getAll(query, count) {
    const req = new MemoryRequest();
    this._store._tx._enqueue(() => {
      const matches = [];
      for (const rec of this._store._data.values()) {
        const key = extractKey(rec, this._meta.keyPath);
        if (query === undefined || serializeKey(key) === serializeKey(query)) {
          matches.push(cloneValue(rec));
        }
      }
      req.result = typeof count === 'number' ? matches.slice(0, count) : matches;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  get(query) {
    const req = new MemoryRequest();
    this._store._tx._enqueue(() => {
      let found;
      for (const rec of this._store._data.values()) {
        const key = extractKey(rec, this._meta.keyPath);
        if (serializeKey(key) === serializeKey(query)) {
          found = cloneValue(rec);
          break;
        }
      }
      req.result = found;
      req.onsuccess?.({ target: req });
    });
    return req;
  }
}

class MemoryObjectStore {
  constructor(tx, name, schema) {
    this._tx = tx;
    this.name = name;
    this._schema = schema;
    this._data = tx._workingStores.get(name);
    this.keyPath = schema.keyPath;
    this.indexNames = createNameList(() => Object.keys(this._schema.indexes));
  }

  createIndex(name, keyPath, options = {}) {
    if (this._schema.indexes[name]) {
      throw makeDomError('ConstraintError', `Index "${name}" already exists.`);
    }
    this._schema.indexes[name] = { name, keyPath, options: { unique: Boolean(options.unique) } };
    return new MemoryIndex(this, this._schema.indexes[name]);
  }

  index(name) {
    const meta = this._schema.indexes[name];
    if (!meta) throw makeDomError('NotFoundError', `Index "${name}" not found in "${this.name}".`);
    return new MemoryIndex(this, meta);
  }

  _checkUniqueIndexes(record, existingKeySer) {
    for (const meta of Object.values(this._schema.indexes)) {
      if (!meta.options.unique) continue;
      const incomingIdxKey = extractKey(record, meta.keyPath);
      if (incomingIdxKey === undefined || incomingIdxKey === null) continue;
      const incomingIdxSer = serializeKey(incomingIdxKey);
      for (const [pkSer, other] of this._data.entries()) {
        if (pkSer === existingKeySer) continue;
        const otherIdxKey = extractKey(other, meta.keyPath);
        if (serializeKey(otherIdxKey) === incomingIdxSer) {
          throw makeDomError('ConstraintError', `Unique index "${meta.name}" violation for value ${incomingIdxSer}.`);
        }
      }
    }
  }

  add(record) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      if (this._tx._mode !== 'readwrite') {
        throw makeDomError('ReadOnlyError', 'Cannot add in readonly transaction.');
      }
      const key = extractKey(record, this._schema.keyPath);
      const keySer = serializeKey(key);
      if (this._data.has(keySer)) {
        const err = makeDomError('ConstraintError', `Key ${keySer} already exists in "${this.name}".`);
        req.error = err;
        this._tx._fail(err, req);
        return;
      }
      try {
        this._checkUniqueIndexes(record, null);
      } catch (err) {
        req.error = err;
        this._tx._fail(err, req);
        return;
      }
      this._data.set(keySer, cloneValue(record));
      req.result = key;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  put(record) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      if (this._tx._mode !== 'readwrite') {
        throw makeDomError('ReadOnlyError', 'Cannot put in readonly transaction.');
      }
      const key = extractKey(record, this._schema.keyPath);
      const keySer = serializeKey(key);
      try {
        this._checkUniqueIndexes(record, keySer);
      } catch (err) {
        req.error = err;
        this._tx._fail(err, req);
        return;
      }
      this._data.set(keySer, cloneValue(record));
      req.result = key;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  get(key) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      const rec = this._data.get(serializeKey(key));
      req.result = rec !== undefined ? cloneValue(rec) : undefined;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  getAll(query, count) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      const out = [];
      for (const [kSer, rec] of this._data.entries()) {
        if (query === undefined || kSer === serializeKey(query)) {
          out.push(cloneValue(rec));
        }
      }
      req.result = typeof count === 'number' ? out.slice(0, count) : out;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  count(query) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      if (query === undefined) {
        req.result = this._data.size;
      } else {
        req.result = this._data.has(serializeKey(query)) ? 1 : 0;
      }
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  delete(key) {
    const req = new MemoryRequest();
    this._tx._enqueue(() => {
      if (this._tx._mode !== 'readwrite') {
        throw makeDomError('ReadOnlyError', 'Cannot delete in readonly transaction.');
      }
      this._data.delete(serializeKey(key));
      req.result = undefined;
      req.onsuccess?.({ target: req });
    });
    return req;
  }
}

class MemoryTransaction {
  constructor(dbRecord, storeNames, mode) {
    this._dbRecord = dbRecord;
    this._storeNames = storeNames;
    this._mode = mode;
    this.error = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this._aborted = false;
    this._finished = false;
    this._pending = 0;
    this._flushScheduled = false;
    this._queue = [];

    // Snapshot stores so aborts roll back atomically.
    this._workingStores = new Map();
    for (const name of storeNames) {
      const orig = dbRecord.data.get(name);
      const copy = new Map();
      if (orig) {
        for (const [k, v] of orig.entries()) copy.set(k, cloneValue(v));
      }
      this._workingStores.set(name, copy);
    }

    // Snapshot schema for versionchange rollback.
    this._workingSchema = cloneValue(dbRecord.schema);
  }

  objectStore(name) {
    const schema = this._workingSchema[name];
    if (!schema) throw makeDomError('NotFoundError', `Object store "${name}" not found.`);
    if (!this._workingStores.has(name)) {
      this._workingStores.set(name, new Map());
    }
    return new MemoryObjectStore(this, name, schema);
  }

  _enqueue(task) {
    if (this._aborted || this._finished) {
      throw makeDomError('TransactionInactiveError', 'Transaction is no longer active.');
    }
    this._pending += 1;
    this._queue.push(task);
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
    }
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    queueMicrotask(() => {
      this._flushScheduled = false;
      if (this._aborted || this._finished) return;
      while (this._queue.length > 0 && !this._aborted) {
        const job = this._queue.shift();
        try {
          job();
        } catch (err) {
          this._fail(err);
          return;
        }
        this._pending -= 1;
      }
      if (!this._aborted && !this._finished && this._queue.length === 0 && this._pending === 0) {
        // Real IndexedDB auto-commits only after the microtask checkpoint drains.
        // Using a 0ms macrotask allows all chained async/await microtasks inside the
        // transaction callback to enqueue follow-up requests or set callbackResult.
        this._commitTimer = setTimeout(() => {
          this._commitTimer = null;
          if (!this._aborted && !this._finished && this._queue.length === 0 && this._pending === 0) {
            this._commit();
          }
        }, 0);
      }
    });
  }

  _commit() {
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
    }
    if (this._finished || this._aborted) return;
    this._finished = true;
    if (this._mode === 'readwrite' || this._mode === 'versionchange') {
      for (const [name, map] of this._workingStores.entries()) {
        this._dbRecord.data.set(name, map);
      }
      if (this._mode === 'versionchange') {
        this._dbRecord.schema = this._workingSchema;
      }
    }
    this.oncomplete?.({ target: this });
  }

  _fail(err, req = null) {
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
    }
    if (this._aborted || this._finished) return;
    this.error = err;
    if (req) req.onerror?.({ target: req });
    this._aborted = true;
    this._finished = true;
    this.onerror?.({ target: this });
    this.onabort?.({ target: this });
  }

  abort() {
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
    }
    if (this._aborted || this._finished) return;
    this._aborted = true;
    this._finished = true;
    this.error = this.error ?? makeDomError('AbortError', 'Transaction aborted.');
    this.onabort?.({ target: this });
  }
}

class MemoryDatabase {
  constructor(dbRecord) {
    this._record = dbRecord;
    this._upgradeSchemaRef = null;
    this._upgradeDataRef = null;
    this.name = dbRecord.name;
    this.onversionchange = null;
    this.onclose = null;
    this._closed = false;
  }

  get version() {
    return this._record.version;
  }

  get objectStoreNames() {
    const schema = this._upgradeSchemaRef ?? this._record.schema;
    return createNameList(() => Object.keys(schema));
  }

  createObjectStore(name, options = {}) {
    if (!this._upgradeSchemaRef) {
      throw makeDomError('InvalidStateError', 'createObjectStore only valid during versionchange.');
    }
    if (this._upgradeSchemaRef[name]) {
      throw makeDomError('ConstraintError', `Object store "${name}" already exists.`);
    }
    this._upgradeSchemaRef[name] = { keyPath: options.keyPath, indexes: {} };
    this._upgradeDataRef.set(name, new Map());
    return this._upgradeTx.objectStore(name);
  }

  transaction(storeNames, mode = 'readonly') {
    if (this._closed) throw makeDomError('InvalidStateError', 'Database connection is closed.');
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new MemoryTransaction(this._record, names, mode);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this.onclose?.({ target: this });
  }
}

export function createMemoryIndexedDB() {
  const databases = new Map();

  return {
    open(name, requestedVersion) {
      const req = new MemoryRequest();
      queueMicrotask(() => {
        let rec = databases.get(name);
        const isNew = !rec;
        const oldVersion = isNew ? 0 : rec.version;
        const newVersion = requestedVersion ?? (isNew ? 1 : oldVersion);

        if (!isNew && newVersion < oldVersion) {
          req.error = makeDomError('VersionError', `Requested version ${newVersion} < existing version ${oldVersion}.`);
          req.onerror?.({ target: req });
          return;
        }

        if (isNew) {
          rec = { name, version: 0, schema: {}, data: new Map() };
          databases.set(name, rec);
        }

        const db = new MemoryDatabase(rec);
        if (newVersion > oldVersion) {
          const allStores = Object.keys(rec.schema);
          const tx = new MemoryTransaction(rec, allStores, 'versionchange');
          db._upgradeSchemaRef = tx._workingSchema;
          db._upgradeDataRef = tx._workingStores;
          db._upgradeTx = tx;
          req.result = db;
          req.transaction = tx;

          const prevVersion = rec.version;
          rec.version = newVersion;

          try {
            req.onupgradeneeded?.({ target: req, oldVersion: prevVersion, newVersion });
          } catch (err) {
            tx.abort();
            rec.version = prevVersion;
            if (isNew) databases.delete(name);
            req.error = err;
            req.onerror?.({ target: req });
            return;
          }

          if (tx._aborted) {
            rec.version = prevVersion;
            if (isNew) databases.delete(name);
            req.error = tx.error ?? makeDomError('AbortError', 'Upgrade transaction aborted.');
            req.onerror?.({ target: req });
            return;
          }

          tx._commit();
          db._upgradeSchemaRef = null;
          db._upgradeDataRef = null;
          db._upgradeTx = null;
        }

        req.result = db;
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}
