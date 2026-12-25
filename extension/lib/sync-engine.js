/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/sync-engine.js
 *
 * Safe, local-first manual Sync Engine for conversations, folders, tags,
 * prompts, and validated settings (plus optional linked messages).
 *
 * Reuses existing `syncJobs` store (mode: 'sync') and adds ZERO new stores.
 * Guarantees:
 * - Zero hidden uploads or automatic external transmission.
 * - Requires explicit authorized destination AND user consent (`userInitiated: true`).
 * - Detects conflicts via updatedAt, version, and deterministic content fingerprints.
 * - Never silently overwrites or downgrades complete conversations.
 * - Halts immediately on auth, CAPTCHA, access-control, or 429 rate-limit signals.
 * - Never transmits passwords, cookies, or authentication tokens.
 * - Preserves date-wise conversation timestamps intact.
 */

import defaultDatabase, {
  BACKUP_FORMAT,
  DatabaseError,
  SCHEMA_DEFINITION,
  assertNoSensitiveData,
  normalizeSlug,
  validateRecord,
} from './database.js';
import defaultSettings, { DEFAULT_SETTINGS, validateSettingsPatch } from './settings.js';
import { computeContentHash } from './conversation-parser.js';

export const SYNC_SNAPSHOT_FORMAT = 'saim.sync-snapshot.v1';
export const SYNC_STORES = Object.freeze(['conversations', 'folders', 'tags', 'prompts', 'settings']);
const ALLOWED_DEST_TYPES = new Set(['local_file', 'authorized_endpoint', 'custom']);
const ALLOWED_DIRECTIONS = new Set(['bidirectional', 'pull', 'push']);
const ALLOWED_RESOLUTIONS = new Set(['keep_local', 'use_remote', 'skip']);
const AUTH_OR_SECURITY_CODES = new Set(['AUTH_REQUIRED', 'CAPTCHA_REQUIRED', 'ACCESS_DENIED', 'UNAUTHORIZED', 'FORBIDDEN']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeJobId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `syn_${globalThis.crypto.randomUUID()}`;
  }
  return `syn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function runReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Sleep aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException('Sleep aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function isAuthOrSecurityError(err) {
  if (!err) return false;
  if (AUTH_OR_SECURITY_CODES.has(err.code)) return true;
  return err.status === 401 || err.status === 403;
}

function isRateLimitError(err) {
  return Boolean(err && (err.code === 'RATE_LIMITED' || err.status === 429));
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'CANCELLED' || err.code === 'PAUSED'));
}

function getRecordTimestamp(storeName, rec) {
  if (!rec) return 0;
  if (storeName === 'conversations') {
    if (typeof rec.sourceUpdatedAt === 'number' && Number.isFinite(rec.sourceUpdatedAt)) return rec.sourceUpdatedAt;
  }
  if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)) return rec.updatedAt;
  if (typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)) return rec.createdAt;
  return 0;
}

function getRecordVersion(rec) {
  return typeof rec?.version === 'number' && Number.isFinite(rec.version) ? rec.version : null;
}

/**
 * Computes a deterministic content fingerprint for conflict detection.
 * Excludes volatile transport timestamps so identical synced payloads do not conflict.
 */
export function computeRecordFingerprint(storeName, rec) {
  if (!rec || typeof rec !== 'object') return '';
  if (storeName === 'conversations') {
    if (typeof rec.contentHash === 'string' && rec.contentHash.trim()) {
      return rec.contentHash.trim();
    }
    return computeContentHash({
      id: rec.id,
      title: rec.title ?? '',
      folderId: rec.folderId ?? null,
      tagIds: Array.isArray(rec.tagIds) ? [...rec.tagIds].sort() : [],
      isArchived: Boolean(rec.isArchived),
      isFavorite: Boolean(rec.isFavorite),
      isPinned: Boolean(rec.isPinned),
      syncStatus: rec.syncStatus ?? 'pending',
      messageCount: rec.messageCount ?? 0,
      sourceCreatedAt: rec.sourceCreatedAt ?? null,
      sourceUpdatedAt: rec.sourceUpdatedAt ?? null,
    });
  }
  if (storeName === 'folders') {
    return computeContentHash({
      id: rec.id,
      name: rec.name ?? '',
      slug: rec.slug ?? normalizeSlug(rec.name),
      color: rec.color ?? null,
      parentId: rec.parentId ?? null,
      sortOrder: rec.sortOrder ?? 0,
    });
  }
  if (storeName === 'tags') {
    return computeContentHash({
      id: rec.id,
      label: rec.label ?? '',
      slug: rec.slug ?? normalizeSlug(rec.label),
      color: rec.color ?? null,
    });
  }
  if (storeName === 'prompts') {
    return computeContentHash({
      id: rec.id,
      title: rec.title ?? '',
      content: rec.content ?? '',
      category: rec.category ?? 'General',
      tags: Array.isArray(rec.tags) ? [...rec.tags].sort() : [],
      isFavorite: Boolean(rec.isFavorite),
      isPinned: Boolean(rec.isPinned),
      isChain: Boolean(rec.isChain),
      steps: Array.isArray(rec.steps) ? rec.steps : [],
      version: rec.version ?? 1,
    });
  }
  if (storeName === 'settings') {
    return computeContentHash({ key: rec.key, value: rec.value });
  }
  return computeContentHash(rec);
}

/**
 * Validates and normalizes an inbound/remote sync snapshot recursively.
 * Rejects secret-bearing keys, invalid store records, and weakened security settings.
 */
export function validateSyncSnapshot(rawSnapshot) {
  if (!isPlainObject(rawSnapshot)) {
    throw new DatabaseError('SYNC_INVALID_SNAPSHOT', 'Sync snapshot must be a plain object.');
  }
  assertNoSensitiveData(rawSnapshot, 'sync');

  const rawStores = isPlainObject(rawSnapshot.stores) ? rawSnapshot.stores : rawSnapshot;
  const stores = {};

  for (const storeName of SYNC_STORES) {
    const list = rawStores[storeName];
    if (list === undefined) {
      stores[storeName] = [];
      continue;
    }
    if (!Array.isArray(list)) {
      throw new DatabaseError('SYNC_INVALID_SNAPSHOT', `Sync snapshot store "${storeName}" must be an array.`);
    }

    const seenKeys = new Set();
    const pk = SCHEMA_DEFINITION[storeName].keyPath;
    const cleaned = [];

    for (const rawRec of list) {
      const validated = validateRecord(storeName, rawRec);
      if (storeName === 'settings' && typeof validated.key === 'string' && validated.key.startsWith('group:')) {
        const group = validated.key.slice('group:'.length);
        if (DEFAULT_SETTINGS[group]) {
          validateSettingsPatch({ [group]: validated.value });
        }
      }
      const keyVal = validated[pk];
      if (seenKeys.has(keyVal)) {
        // Deduplicate exact repeated keys inside the same snapshot cleanly
        continue;
      }
      seenKeys.add(keyVal);
      cleaned.push(validated);
    }

    stores[storeName] = cleaned;
  }

  // Optional linked messages (never drops date-wise timestamps)
  const messages = [];
  if (rawStores.messages !== undefined) {
    if (!Array.isArray(rawStores.messages)) {
      throw new DatabaseError('SYNC_INVALID_SNAPSHOT', 'Sync snapshot store "messages" must be an array.');
    }
    const seenMsgIds = new Set();
    for (const rawMsg of rawStores.messages) {
      const validMsg = validateRecord('messages', rawMsg);
      if (!seenMsgIds.has(validMsg.id)) {
        seenMsgIds.add(validMsg.id);
        messages.push(validMsg);
      }
    }
  }
  stores.messages = messages;

  return {
    format: rawSnapshot.format ?? SYNC_SNAPSHOT_FORMAT,
    createdAt: typeof rawSnapshot.createdAt === 'number' ? rawSnapshot.createdAt : Date.now(),
    stores,
  };
}

function conflictKey(storeName, id) {
  return `${storeName}:${id}`;
}

export class SyncEngine {
  constructor(options = {}) {
    this.db = options.database ?? defaultDatabase;
    this.settings = options.settings ?? defaultSettings;
    this.sleep = options.sleep ?? defaultSleep;
    this._destination = null;
    this._activeControllers = new Map(); // jobId -> { abortController, intent: 'pause' | 'cancel' | null }
  }

  /**
   * Explicitly configures an authorized sync destination.
   * Rejects destinations missing explicit authorization or user consent,
   * and rejects any embedded credential/token fields.
   */
  configureDestination(destination) {
    if (!isPlainObject(destination)) {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', 'Destination must be a plain object.');
    }
    assertNoSensitiveData(destination, 'sync_destination');

    if (destination.authorized !== true || destination.userConsentConfirmed !== true) {
      throw new DatabaseError(
        'SYNC_NOT_AUTHORIZED',
        'Sync destination requires explicit authorized: true and userConsentConfirmed: true.'
      );
    }
    if (typeof destination.id !== 'string' || !destination.id.trim()) {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', 'Destination requires a non-empty string id.');
    }
    const type = destination.type ?? 'custom';
    if (!ALLOWED_DEST_TYPES.has(type)) {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', `Unsupported destination type "${type}".`);
    }
    if (typeof destination.pull !== 'function' && typeof destination.push !== 'function') {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', 'Destination must provide pull() and/or push() functions.');
    }

    this._destination = {
      id: destination.id.trim(),
      label: typeof destination.label === 'string' && destination.label.trim() ? destination.label.trim().slice(0, 100) : destination.id.trim(),
      type,
      authorized: true,
      userConsentConfirmed: true,
      configuredAt: Date.now(),
      pull: destination.pull ?? null,
      push: destination.push ?? null,
    };

    return {
      id: this._destination.id,
      label: this._destination.label,
      type: this._destination.type,
      authorized: true,
      configuredAt: this._destination.configuredAt,
    };
  }

  clearDestination() {
    this._destination = null;
    return { cleared: true };
  }

  getDestinationInfo() {
    if (!this._destination) return null;
    return {
      id: this._destination.id,
      label: this._destination.label,
      type: this._destination.type,
      authorized: this._destination.authorized,
      configuredAt: this._destination.configuredAt,
    };
  }

  _requireAuthorizedDestination(direction) {
    if (!this._destination || this._destination.authorized !== true || this._destination.userConsentConfirmed !== true) {
      throw new DatabaseError(
        'SYNC_DESTINATION_NOT_CONFIGURED',
        'No explicitly authorized sync destination configured. External or hidden sync is disabled.'
      );
    }
    if ((direction === 'pull' || direction === 'bidirectional') && typeof this._destination.pull !== 'function') {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', 'Configured destination does not support pull().');
    }
    if ((direction === 'push' || direction === 'bidirectional') && typeof this._destination.push !== 'function') {
      throw new DatabaseError('SYNC_INVALID_DESTINATION', 'Configured destination does not support push().');
    }
  }

  async _callWithBackoff(fn, syncConfig, signal) {
    const maxRetries = Math.max(0, syncConfig.maxRetries ?? 3);
    const baseMs = Math.max(0, syncConfig.backoffBaseMs ?? 1500);
    const maxBackoffMs = Math.max(baseMs, syncConfig.maxBackoffMs ?? 30000);

    let attempt = 0;
    while (true) {
      if (signal?.aborted) throw new DOMException('Sync aborted', 'AbortError');
      try {
        return await fn();
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw err;

        // Never retry or bypass authentication, CAPTCHA, or access-control walls.
        if (isAuthOrSecurityError(err)) {
          throw new DatabaseError(
            err.code && AUTH_OR_SECURITY_CODES.has(err.code) ? err.code : 'AUTH_REQUIRED',
            err.message || 'Authentication or access check required; sync paused safely.',
            { retryable: false, cause: err }
          );
        }

        if (isRateLimitError(err) && syncConfig.pauseOnRateLimit !== false) {
          throw new DatabaseError(
            'RATE_LIMITED',
            err.message || 'Rate limit reached; sync paused safely.',
            { retryable: true, cause: err }
          );
        }

        const retryable = err.retryable !== false;
        if (!retryable || attempt >= maxRetries) throw err;

        attempt += 1;
        const delay = Math.min(maxBackoffMs, baseMs * Math.pow(2, attempt - 1));
        await this.sleep(delay, signal);
      }
    }
  }

  async _persistJob(job) {
    const next = validateRecord('syncJobs', { ...job, updatedAt: Date.now() });
    await this.db.put('syncJobs', next);
    return next;
  }

  // -------------------- Local Snapshot & Recovery Backup --------------------

  async buildLocalSnapshot(selectedStores = SYNC_STORES) {
    const stores = {};
    for (const storeName of SYNC_STORES) {
      if (selectedStores.includes(storeName)) {
        const records = await this.db.getAll(storeName);
        // Validate outgoing records so secrets can never leave local storage
        stores[storeName] = records.map((r) => validateRecord(storeName, r));
      } else {
        stores[storeName] = [];
      }
    }
    if (selectedStores.includes('conversations')) {
      const msgs = await this.db.getAll('messages');
      stores.messages = msgs.map((m) => validateRecord('messages', m));
    } else {
      stores.messages = [];
    }

    return {
      format: SYNC_SNAPSHOT_FORMAT,
      createdAt: Date.now(),
      stores,
    };
  }

  async createRecoveryBackup() {
    return this.db.exportBackup();
  }

  async restoreFromRecoveryBackup(backupData, options = {}) {
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Backup recovery requires explicit userInitiated: true.');
    }
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Backup recovery requires explicit confirmed: true.');
    }
    if (!isPlainObject(backupData) || backupData.format !== BACKUP_FORMAT) {
      throw new DatabaseError('DB_BACKUP_INVALID', `Expected backup format "${BACKUP_FORMAT}".`);
    }
    return this.db.importBackup(backupData, { allowIncompleteDowngrade: false });
  }

  // -------------------- Conflict Detection & Preview --------------------

  async previewConflicts(rawRemoteSnapshot, options = {}) {
    const remote = validateSyncSnapshot(rawRemoteSnapshot);
    const activeStores = Array.isArray(options.stores) && options.stores.length > 0
      ? options.stores.filter((s) => SYNC_STORES.includes(s))
      : [...SYNC_STORES];

    const conflicts = [];
    const toInsert = [];
    const toPush = [];
    const unchanged = [];
    const protectedCompleteIds = [];

    for (const storeName of activeStores) {
      const pk = SCHEMA_DEFINITION[storeName].keyPath;
      const localList = await this.db.getAll(storeName);
      const localById = new Map(localList.map((r) => [r[pk], r]));
      const remoteById = new Map(remote.stores[storeName].map((r) => [r[pk], r]));

      for (const remoteRec of remote.stores[storeName]) {
        const id = remoteRec[pk];
        const localRec = localById.get(id);
        if (!localRec) {
          toInsert.push({ store: storeName, id, record: remoteRec });
          continue;
        }

        const localFp = computeRecordFingerprint(storeName, localRec);
        const remoteFp = computeRecordFingerprint(storeName, remoteRec);
        if (localFp === remoteFp) {
          unchanged.push({ store: storeName, id });
          continue;
        }

        const localTs = getRecordTimestamp(storeName, localRec);
        const remoteTs = getRecordTimestamp(storeName, remoteRec);
        const localVer = getRecordVersion(localRec);
        const remoteVer = getRecordVersion(remoteRec);
        const protectedComplete =
          storeName === 'conversations' && localRec.syncStatus === 'complete' && remoteRec.syncStatus !== 'complete';

        if (protectedComplete) protectedCompleteIds.push(id);

        conflicts.push({
          key: conflictKey(storeName, id),
          store: storeName,
          id,
          reason: protectedComplete
            ? 'Incoming incomplete/partial conversation cannot downgrade local complete record'
            : localVer !== null && remoteVer !== null && localVer !== remoteVer
              ? 'Version and content fingerprint differ'
              : localTs !== remoteTs
                ? 'Timestamp and content fingerprint differ'
                : 'Content fingerprint differs',
          localUpdatedAt: localTs,
          remoteUpdatedAt: remoteTs,
          localVersion: localVer,
          remoteVersion: remoteVer,
          localFingerprint: localFp,
          remoteFingerprint: remoteFp,
          localSyncStatus: localRec.syncStatus ?? null,
          remoteSyncStatus: remoteRec.syncStatus ?? null,
          protectedComplete,
          localRecord: localRec,
          remoteRecord: remoteRec,
        });
      }

      for (const localRec of localList) {
        const id = localRec[pk];
        if (!remoteById.has(id)) {
          toPush.push({ store: storeName, id, record: localRec });
        }
      }
    }

    return {
      createdAt: Date.now(),
      stores: activeStores,
      toInsert,
      toPush,
      unchanged,
      conflicts,
      protectedCompleteIds,
      remoteMessages: remote.stores.messages ?? [],
      summary: {
        insertCount: toInsert.length,
        pushCount: toPush.length,
        unchangedCount: unchanged.length,
        conflictCount: conflicts.length,
        protectedCompleteCount: protectedCompleteIds.length,
      },
    };
  }

  /**
   * Applies a validated conflict plan atomically after explicit user confirmation.
   * Never silently overwrites records and unconditionally protects complete conversations.
   */
  async resolveConflicts(plan, resolutions = {}, options = {}) {
    assertNoSensitiveData(resolutions, 'sync_resolutions');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Resolving sync conflicts requires explicit userInitiated: true.');
    }
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Applying sync changes requires explicit confirmed: true.');
    }
    if (!isPlainObject(plan) || !Array.isArray(plan.toInsert) || !Array.isArray(plan.conflicts)) {
      throw new DatabaseError('SYNC_INVALID_PLAN', 'Valid conflict preview plan is required.');
    }

    const defaultResolution = ALLOWED_RESOLUTIONS.has(options.defaultResolution) ? options.defaultResolution : 'keep_local';
    const txStores = [...SYNC_STORES, 'messages'];
    const result = {
      appliedAt: Date.now(),
      inserted: 0,
      updated: 0,
      keptLocal: 0,
      skipped: 0,
      protectedCompleteIds: [],
      slugConflicts: [],
      messagesInserted: 0,
    };

    const hasWork =
      plan.toInsert.length > 0 ||
      plan.conflicts.length > 0 ||
      (Array.isArray(plan.remoteMessages) && plan.remoteMessages.length > 0);
    if (!hasWork) {
      return result;
    }

    await this.db.withTransaction(txStores, 'readwrite', async (tx) => {
      // 1. Insert genuinely new remote records (checking unique slug collision on folders/tags)
      for (const item of plan.toInsert) {
        if (!SYNC_STORES.includes(item.store)) continue;
        const store = tx.objectStore(item.store);
        const pk = SCHEMA_DEFINITION[item.store].keyPath;
        const validated = validateRecord(item.store, item.record);
        const existing = await runReq(store.get(validated[pk]));
        if (existing) {
          result.skipped += 1;
          continue;
        }
        if (item.store === 'folders' || item.store === 'tags') {
          const dupSlug = await runReq(store.index('slug').get(validated.slug));
          if (dupSlug) {
            result.slugConflicts.push({ store: item.store, id: validated[pk], slug: validated.slug });
            result.skipped += 1;
            continue;
          }
        }
        await runReq(store.add(validated));
        result.inserted += 1;
      }

      // 2. Apply user-confirmed conflict decisions
      for (const conflict of plan.conflicts) {
        if (!SYNC_STORES.includes(conflict.store)) continue;
        const choice = resolutions[conflict.key] ?? defaultResolution;
        if (!ALLOWED_RESOLUTIONS.has(choice)) {
          throw new DatabaseError('SYNC_INVALID_RESOLUTION', `Invalid resolution "${choice}" for ${conflict.key}.`);
        }

        const store = tx.objectStore(conflict.store);
        const existing = await runReq(store.get(conflict.id));
        if (!existing) {
          result.skipped += 1;
          continue;
        }

        if (choice === 'keep_local') {
          result.keptLocal += 1;
          continue;
        }
        if (choice === 'skip') {
          result.skipped += 1;
          continue;
        }

        // choice === 'use_remote': STILL protect local complete conversations from downgrade!
        const incoming = validateRecord(conflict.store, conflict.remoteRecord);
        if (conflict.store === 'conversations' && existing.syncStatus === 'complete' && incoming.syncStatus !== 'complete') {
          result.protectedCompleteIds.push(conflict.id);
          result.keptLocal += 1;
          continue;
        }

        if (conflict.store === 'conversations') {
          // Preserve sourceCreatedAt / createdAt when missing on incoming record
          if (incoming.sourceCreatedAt === undefined && existing.sourceCreatedAt !== undefined) {
            incoming.sourceCreatedAt = existing.sourceCreatedAt;
          }
          if (incoming.sourceUpdatedAt === undefined && existing.sourceUpdatedAt !== undefined) {
            incoming.sourceUpdatedAt = existing.sourceUpdatedAt;
          }
        }

        await runReq(store.put(incoming));
        result.updated += 1;
      }

      // 3. Merge linked messages without overwriting existing messages or losing timestamps
      if (Array.isArray(plan.remoteMessages) && plan.remoteMessages.length > 0) {
        const msgStore = tx.objectStore('messages');
        for (const rawMsg of plan.remoteMessages) {
          const msg = validateRecord('messages', rawMsg);
          const existing = await runReq(msgStore.get(msg.id));
          if (!existing) {
            await runReq(msgStore.add(msg));
            result.messagesInserted += 1;
          }
        }
      }
    }, 'syncEngine.resolveConflicts');

    return result;
  }

  // -------------------- Manual Sync Lifecycle --------------------

  async listSyncJobs() {
    const jobs = await this.db.getByIndex('syncJobs', 'mode', 'sync');
    return [...jobs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  }

  async recoverInterruptedJobs() {
    return this.db.recoverInterruptedOperations();
  }

  pauseSync(jobId) {
    const ctrl = this._activeControllers.get(jobId);
    if (!ctrl) return false;
    ctrl.intent = 'pause';
    ctrl.abortController.abort();
    return true;
  }

  cancelSync(jobId) {
    const ctrl = this._activeControllers.get(jobId);
    if (!ctrl) return false;
    ctrl.intent = 'cancel';
    ctrl.abortController.abort();
    return true;
  }

  async startSync(options = {}) {
    assertNoSensitiveData(options, 'sync');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Sync requires explicit user action (userInitiated: true).');
    }

    const direction = options.direction ?? 'bidirectional';
    if (!ALLOWED_DIRECTIONS.has(direction)) {
      throw new DatabaseError('SYNC_INVALID_OPTION', 'direction must be "bidirectional", "pull", or "push".');
    }
    this._requireAuthorizedDestination(direction);

    const activeStores = Array.isArray(options.stores) && options.stores.length > 0
      ? options.stores.filter((s) => SYNC_STORES.includes(s))
      : [...SYNC_STORES];
    if (activeStores.length === 0) {
      throw new DatabaseError('SYNC_INVALID_OPTION', 'At least one valid sync store must be selected.');
    }

    const allSettings = await this.settings.getSettings();
    const syncConfig = { ...allSettings.sync, ...(options.syncConfig ?? {}) };

    const jobId = options.jobId ?? makeJobId();
    const abortController = new AbortController();
    const ctrl = { abortController, intent: null };
    this._activeControllers.set(jobId, ctrl);

    let job = {
      id: jobId,
      mode: 'sync',
      direction,
      destinationId: this._destination.id,
      status: 'running',
      phase: direction === 'push' ? 'push' : 'pull',
      cursor: options.cursor ?? null,
      stores: activeStores,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      processedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      pushedCount: 0,
      conflictCount: 0,
      protectedCompleteCount: 0,
      retryCount: options.retryCount ?? 0,
      failedItems: [],
      lastError: null,
    };
    job = await this._persistJob(job);

    let recoveryBackup = null;

    try {
      if (options.createRecoveryBackup !== false) {
        recoveryBackup = await this.createRecoveryBackup();
      }

      let conflictPlan = null;
      let resolutionResult = null;

      // PULL PHASE
      if (direction === 'pull' || direction === 'bidirectional') {
        job.phase = 'pull';
        job = await this._persistJob(job);

        const pullRes = await this._callWithBackoff(
          () => this._destination.pull({ stores: activeStores, cursor: job.cursor, signal: abortController.signal }),
          syncConfig,
          abortController.signal
        );

        const remoteSnapshot = pullRes?.snapshot ?? pullRes;
        conflictPlan = await this.previewConflicts(remoteSnapshot, { stores: activeStores });
        job.cursor = pullRes?.nextCursor ?? job.cursor;
        job.conflictCount = conflictPlan.summary.conflictCount;
        job.protectedCompleteCount = conflictPlan.summary.protectedCompleteCount;

        // If conflicts exist and user has NOT confirmed resolution yet, pause safely for review!
        if (conflictPlan.summary.conflictCount > 0 && options.confirmConflicts !== true) {
          job.status = 'paused';
          job.phase = 'awaiting_conflict_resolution';
          job = await this._persistJob(job);
          return {
            jobId: job.id,
            status: 'paused',
            awaitingConflictResolution: true,
            plan: conflictPlan,
            recoveryBackup,
            job,
          };
        }

        if (options.dryRun !== true) {
          resolutionResult = await this.resolveConflicts(
            conflictPlan,
            options.resolutions ?? {},
            {
              userInitiated: true,
              confirmed: true,
              defaultResolution: options.defaultResolution ?? 'keep_local',
            }
          );
          job.insertedCount = resolutionResult.inserted;
          job.updatedCount = resolutionResult.updated;
          job.protectedCompleteCount = resolutionResult.protectedCompleteIds.length;
          job.processedCount += resolutionResult.inserted + resolutionResult.updated + resolutionResult.keptLocal;
        }
      }

      // PUSH PHASE
      if ((direction === 'push' || direction === 'bidirectional') && options.dryRun !== true) {
        if (abortController.signal.aborted) throw new DOMException('Sync aborted', 'AbortError');
        job.phase = 'push';
        job = await this._persistJob(job);

        const localSnapshot = await this.buildLocalSnapshot(activeStores);
        const pushRes = await this._callWithBackoff(
          () => this._destination.push({ snapshot: localSnapshot, cursor: job.cursor, signal: abortController.signal }),
          syncConfig,
          abortController.signal
        );
        if (pushRes?.accepted === false) {
          throw new DatabaseError('SYNC_PUSH_REJECTED', pushRes.reason || 'Authorized destination rejected push snapshot.', {
            retryable: Boolean(pushRes.retryable),
          });
        }
        job.pushedCount = activeStores.reduce((sum, s) => sum + (localSnapshot.stores[s]?.length ?? 0), 0);
        job.processedCount += job.pushedCount;
      }

      job.status = 'complete';
      job.phase = 'done';
      job.completedAt = Date.now();
      job = await this._persistJob(job);

      return {
        jobId: job.id,
        status: 'complete',
        plan: conflictPlan,
        resolutionResult,
        recoveryBackup,
        job,
      };
    } catch (err) {
      if (isAbortError(err) || ctrl.intent !== null) {
        job.status = ctrl.intent === 'pause' ? 'paused' : 'cancelled';
        job.lastError = ctrl.intent === 'pause' ? 'Paused by user' : 'Cancelled by user';
        job = await this._persistJob(job);
        return { jobId: job.id, status: job.status, paused: job.status === 'paused', cancelled: job.status === 'cancelled', job };
      }

      if (isAuthOrSecurityError(err) || isRateLimitError(err)) {
        job.status = 'paused';
        job.lastError = { code: err.code || 'PAUSED', message: err.message };
        job = await this._persistJob(job);
        return { jobId: job.id, status: 'paused', haltedForSafety: true, error: job.lastError, job };
      }

      job.status = 'failed';
      job.lastError = { code: err.code || 'SYNC_FAILED', message: err.message };
      job = await this._persistJob(job);
      throw err;
    } finally {
      this._activeControllers.delete(jobId);
    }
  }

  async resumeSync(jobId, options = {}) {
    const existing = await this.db.get('syncJobs', jobId);
    if (!existing || existing.mode !== 'sync') {
      throw new DatabaseError('DB_NOT_FOUND', `Sync job "${jobId}" not found.`, { store: 'syncJobs' });
    }
    if (!['paused', 'interrupted'].includes(existing.status)) {
      throw new DatabaseError('SYNC_INVALID_STATE', `Sync job "${jobId}" cannot be resumed from status "${existing.status}".`);
    }
    return this.startSync({
      ...options,
      jobId,
      direction: options.direction ?? existing.direction ?? 'bidirectional',
      stores: options.stores ?? existing.stores ?? [...SYNC_STORES],
      cursor: existing.cursor ?? null,
      retryCount: existing.retryCount ?? 0,
    });
  }

  async retryJob(jobId, options = {}) {
    const existing = await this.db.get('syncJobs', jobId);
    if (!existing || existing.mode !== 'sync') {
      throw new DatabaseError('DB_NOT_FOUND', `Sync job "${jobId}" not found.`, { store: 'syncJobs' });
    }
    if (!['failed', 'partial', 'interrupted'].includes(existing.status)) {
      throw new DatabaseError('SYNC_INVALID_STATE', `Sync job "${jobId}" cannot be retried from status "${existing.status}".`);
    }
    return this.startSync({
      ...options,
      jobId,
      direction: options.direction ?? existing.direction ?? 'bidirectional',
      stores: options.stores ?? existing.stores ?? [...SYNC_STORES],
      cursor: existing.cursor ?? null,
      retryCount: (existing.retryCount ?? 0) + 1,
    });
  }
}

export function createSyncEngine(options = {}) {
  return new SyncEngine(options);
}

export default new SyncEngine();
