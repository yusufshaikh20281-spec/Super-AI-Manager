/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/archive-engine.js
 *
 * Resumable, conservative, privacy-first conversation archive engine.
 * Integrates with database.js, settings.js, conversation-parser.js, and media-manager.js.
 *
 * Guarantees:
 * - Never marks an unfinished paginated scan as complete.
 * - Never downgrades complete records with incomplete/partial payloads.
 * - Never bypasses auth, CAPTCHA, access controls, or rate limits.
 * - Never collects cookies, passwords, or auth tokens.
 * - Persists checkpoints to `syncJobs` after every page/item for crash recovery.
 */

import defaultDatabase, { DatabaseError } from './database.js';
import defaultSettings from './settings.js';
import { parseConversation, persistParsedConversation } from './conversation-parser.js';
import { createMediaManager } from './media-manager.js';

const AUTH_OR_SECURITY_CODES = new Set([
  'AUTH_REQUIRED',
  'CAPTCHA_REQUIRED',
  'ACCESS_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
]);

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
  if (err.status === 401 || err.status === 403) return true;
  return false;
}

function isRateLimitError(err) {
  if (!err) return false;
  return err.code === 'RATE_LIMITED' || err.status === 429;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'CANCELLED' || err.code === 'PAUSED'));
}

function validateDateRange(dateFrom, dateTo) {
  const from = dateFrom === undefined || dateFrom === null ? null : Number(dateFrom);
  const to = dateTo === undefined || dateTo === null ? null : Number(dateTo);
  if (from !== null && (!Number.isFinite(from) || from < 0)) {
    throw new DatabaseError('ARCHIVE_INVALID_FILTER', 'dateFrom must be a finite non-negative timestamp.');
  }
  if (to !== null && (!Number.isFinite(to) || to < 0)) {
    throw new DatabaseError('ARCHIVE_INVALID_FILTER', 'dateTo must be a finite non-negative timestamp.');
  }
  if (from !== null && to !== null && from > to) {
    throw new DatabaseError('ARCHIVE_INVALID_FILTER', 'dateFrom cannot be after dateTo.');
  }
  return { from, to };
}

function matchesDateFilter(itemUpdatedAt, range) {
  if (range.from === null && range.to === null) return true;
  if (typeof itemUpdatedAt !== 'number' || !Number.isFinite(itemUpdatedAt)) return true;
  if (range.from !== null && itemUpdatedAt < range.from) return false;
  if (range.to !== null && itemUpdatedAt > range.to) return false;
  return true;
}

function createJobId() {
  return `arc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export class ArchiveEngine {
  constructor(options = {}) {
    this.db = options.database ?? defaultDatabase;
    this.settings = options.settings ?? defaultSettings;
    this.media = options.mediaManager ?? createMediaManager(this.db);
    this.source = options.source ?? null;
    this.sleep = options.sleep ?? defaultSleep;
    this._activeControllers = new Map(); // jobId -> { abortController, intent: 'pause' | 'cancel' | null }
  }

  _requireSource() {
    if (
      !this.source ||
      typeof this.source.listConversations !== 'function' ||
      typeof this.source.fetchConversationDetail !== 'function'
    ) {
      throw new DatabaseError(
        'ARCHIVE_SOURCE_MISSING',
        'An authorized ChatGPT conversation source provider is required to run archive scans.'
      );
    }
  }

  /**
   * Executes a source request with conservative retries and exponential backoff.
   * Immediately stops without retrying on auth, CAPTCHA, or abort signals.
   */
  async _callWithBackoff(fn, syncConfig, signal) {
    const maxRetries = Math.max(0, syncConfig.maxRetries ?? 3);
    const baseMs = Math.max(0, syncConfig.backoffBaseMs ?? 1500);
    const maxBackoffMs = Math.max(baseMs, syncConfig.maxBackoffMs ?? 30000);

    let attempt = 0;
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Operation aborted', 'AbortError');
      }
      try {
        return await fn();
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw err;

        // Never retry or bypass authentication, CAPTCHA, or access-control walls.
        if (isAuthOrSecurityError(err)) {
          throw new DatabaseError(
            err.code && AUTH_OR_SECURITY_CODES.has(err.code) ? err.code : 'AUTH_REQUIRED',
            err.message || 'Authentication or access check required; scan paused safely.',
            { retryable: false, cause: err }
          );
        }

        if (isRateLimitError(err) && syncConfig.pauseOnRateLimit !== false) {
          throw new DatabaseError(
            'RATE_LIMITED',
            err.message || 'Rate limit reached; scan paused safely to respect service limits.',
            { retryable: true, cause: err }
          );
        }

        const retryable = err.retryable !== false;
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }

        attempt += 1;
        const expDelay = Math.min(maxBackoffMs, baseMs * Math.pow(2, attempt - 1));
        await this.sleep(expDelay, signal);
      }
    }
  }

  async _persistJob(job) {
    const updated = { ...job, updatedAt: Date.now() };
    await this.db.put('syncJobs', updated);
    return updated;
  }

  _buildProgressSnapshot(job) {
    const totalKnown = job.totalDiscovered || job.scannedCount;
    const processed = job.fetchedCount + job.skippedCount + job.incompleteCount + job.failedItems.length;
    const percentEstimate =
      job.paginationComplete && totalKnown > 0
        ? Math.min(100, Math.round((processed / totalKnown) * 100))
        : job.status === 'complete'
          ? 100
          : null;

    return {
      jobId: job.id,
      status: job.status,
      mode: job.mode,
      phase: job.phase,
      cursor: job.cursor,
      paginationComplete: Boolean(job.paginationComplete),
      archivedSupported: job.archivedSupported,
      scannedCount: job.scannedCount,
      fetchedCount: job.fetchedCount,
      skippedCount: job.skippedCount,
      incompleteCount: job.incompleteCount,
      protectedCount: job.protectedCount,
      failedCount: job.failedItems.length,
      percentEstimate,
      lastError: job.lastError ?? null,
    };
  }

  /**
   * Starts a new full or incremental conversation scan job.
   */
  async startScan(options = {}) {
    this._requireSource();
    const allSettings = await this.settings.getSettings();
    const syncConfig = { ...allSettings.sync, ...(options.syncConfig ?? {}) };
    const mode = options.mode === 'full' ? 'full' : (options.mode === 'incremental' ? 'incremental' : syncConfig.mode);
    const dateRange = validateDateRange(options.dateFrom, options.dateTo);
    const pageSize = Math.max(1, Math.min(100, options.pageSize ?? 25));

    const job = {
      id: options.jobId ?? createJobId(),
      mode,
      status: 'running',
      phase: 'active',
      cursor: null,
      paginationComplete: false,
      archivedSupported: null,
      includeArchived: options.includeArchived ?? syncConfig.syncArchived,
      dateFrom: dateRange.from,
      dateTo: dateRange.to,
      pageSize,
      maxPages: typeof options.maxPages === 'number' && options.maxPages > 0 ? options.maxPages : null,
      pagesScanned: 0,
      seenIds: [],
      pendingItems: [],
      failedItems: [],
      scannedCount: 0,
      totalDiscovered: 0,
      fetchedCount: 0,
      skippedCount: 0,
      incompleteCount: 0,
      protectedCount: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
      lastError: null,
    };

    await this._persistJob(job);
    return this._executeJob(job, syncConfig, options.onProgress ?? null);
  }

  /**
   * Resumes a previously paused, interrupted, or failed job from its saved checkpoint.
   */
  async resumeScan(jobId, options = {}) {
    this._requireSource();
    const existing = await this.db.get('syncJobs', jobId);
    if (!existing) {
      throw new DatabaseError('ARCHIVE_JOB_NOT_FOUND', `Sync job "${jobId}" was not found.`, { store: 'syncJobs' });
    }
    if (existing.status === 'complete') {
      return { job: existing, progress: this._buildProgressSnapshot(existing) };
    }
    if (existing.status === 'cancelled') {
      throw new DatabaseError('ARCHIVE_JOB_CANCELLED', `Cancelled job "${jobId}" cannot be resumed.`, { store: 'syncJobs' });
    }

    const allSettings = await this.settings.getSettings();
    const syncConfig = { ...allSettings.sync, ...(options.syncConfig ?? {}) };

    // Re-queue failed retryable items when resuming explicitly.
    const retryQueue = options.retryFailed !== false
      ? existing.failedItems.filter((f) => f.retryable !== false).map((f) => ({ id: f.id, isArchived: Boolean(f.isArchived), updatedAt: f.updatedAt ?? null }))
      : [];

    const existingPendingIds = new Set((existing.pendingItems ?? []).map((i) => i.id));
    const mergedPending = [...(existing.pendingItems ?? [])];
    for (const item of retryQueue) {
      if (!existingPendingIds.has(item.id)) mergedPending.push(item);
    }

    const nextMaxPages = options.maxPages !== undefined
      ? options.maxPages
      : existing.lastError?.code === 'PAGE_LIMIT_REACHED'
        ? null
        : existing.maxPages;

    const resumedJob = {
      ...existing,
      status: 'running',
      maxPages: nextMaxPages,
      pendingItems: mergedPending,
      failedItems: options.retryFailed !== false ? existing.failedItems.filter((f) => f.retryable === false) : existing.failedItems,
      lastError: null,
    };

    await this._persistJob(resumedJob);
    return this._executeJob(resumedJob, syncConfig, options.onProgress ?? null);
  }

  /**
   * Fetches and archives an explicit list of selected conversation IDs.
   */
  async fetchSelected(conversationIds, options = {}) {
    this._requireSource();
    if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
      throw new DatabaseError('ARCHIVE_INVALID_INPUT', 'fetchSelected requires a non-empty array of conversation IDs.');
    }
    const uniqueIds = Array.from(new Set(conversationIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())));
    if (uniqueIds.length === 0) {
      throw new DatabaseError('ARCHIVE_INVALID_INPUT', 'No valid conversation IDs supplied.');
    }

    const allSettings = await this.settings.getSettings();
    const syncConfig = { ...allSettings.sync, ...(options.syncConfig ?? {}) };

    const job = {
      id: options.jobId ?? createJobId(),
      mode: 'selected',
      status: 'running',
      phase: 'selected',
      cursor: null,
      paginationComplete: true,
      archivedSupported: null,
      includeArchived: false,
      dateFrom: null,
      dateTo: null,
      pageSize: uniqueIds.length,
      maxPages: 1,
      pagesScanned: 0,
      seenIds: uniqueIds,
      pendingItems: uniqueIds.map((id) => ({ id, isArchived: Boolean(options.isArchived), updatedAt: null })),
      failedItems: [],
      scannedCount: uniqueIds.length,
      totalDiscovered: uniqueIds.length,
      fetchedCount: 0,
      skippedCount: 0,
      incompleteCount: 0,
      protectedCount: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
      lastError: null,
    };

    await this._persistJob(job);
    return this._executeJob(job, syncConfig, options.onProgress ?? null);
  }

  pause(jobId) {
    const entry = this._activeControllers.get(jobId);
    if (!entry) return false;
    entry.intent = 'pause';
    entry.abortController.abort();
    return true;
  }

  cancel(jobId) {
    const entry = this._activeControllers.get(jobId);
    if (!entry) return false;
    entry.intent = 'cancel';
    entry.abortController.abort();
    return true;
  }

  async recoverInterruptedJobs() {
    return this.db.recoverInterruptedOperations();
  }

  async getJob(jobId) {
    return this.db.get('syncJobs', jobId);
  }

  async listJobs() {
    return this.db.getAll('syncJobs');
  }

  async _processSingleConversation(job, item, syncConfig, signal) {
    const existing = await this.db.get('conversations', item.id);

    // Incremental mode skips already-complete conversations whose remote updatedAt has not advanced.
    if (
      job.mode === 'incremental' &&
      existing &&
      existing.syncStatus === 'complete' &&
      typeof item.updatedAt === 'number' &&
      typeof existing.sourceUpdatedAt === 'number' &&
      item.updatedAt <= existing.sourceUpdatedAt
    ) {
      job.skippedCount += 1;
      return;
    }

    const rawDetail = await this._callWithBackoff(
      () => this.source.fetchConversationDetail({ id: item.id, isArchived: Boolean(item.isArchived), signal }),
      syncConfig,
      signal
    );

    const parsed = parseConversation({
      ...rawDetail,
      id: rawDetail?.id ?? rawDetail?.conversation_id ?? item.id,
      isArchived: rawDetail?.isArchived ?? rawDetail?.is_archived ?? Boolean(item.isArchived),
    });

    if (parsed.mediaAssets.length > 0) {
      await this.media.catalogAssets(parsed.mediaAssets);
    }

    try {
      await persistParsedConversation(this.db, parsed, { allowIncompleteDowngrade: false });
      if (parsed.conversation.syncStatus === 'complete') {
        job.fetchedCount += 1;
      } else {
        job.incompleteCount += 1;
      }
    } catch (err) {
      if (err instanceof DatabaseError && err.code === 'DB_INTEGRITY_GUARD') {
        // Existing complete record preserved intentionally!
        job.protectedCount += 1;
        return;
      }
      throw err;
    }
  }

  async _executeJob(job, syncConfig, onProgress) {
    const controller = { abortController: new AbortController(), intent: null };
    this._activeControllers.set(job.id, controller);
    const signal = controller.abortController.signal;
    const seenSet = new Set(job.seenIds ?? []);
    const dateRange = { from: job.dateFrom ?? null, to: job.dateTo ?? null };
    const notify = () => {
      if (typeof onProgress === 'function') {
        onProgress(this._buildProgressSnapshot(job));
      }
    };

    try {
      // Phase 1 & 2: Paginated list discovery (skipped for 'selected' mode).
      while (job.phase === 'active' || job.phase === 'archived') {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (job.maxPages !== null && job.pagesScanned >= job.maxPages) {
          // Stopped due to page budget — pagination is NOT finished!
          job.paginationComplete = false;
          job.status = 'paused';
          job.lastError = { code: 'PAGE_LIMIT_REACHED', message: 'Scan paused at configured maxPages limit; resume to continue.' };
          break;
        }

        const isArchivedPhase = job.phase === 'archived';
        let page;
        try {
          page = await this._callWithBackoff(
            () =>
              this.source.listConversations({
                isArchived: isArchivedPhase,
                cursor: job.cursor,
                limit: job.pageSize,
                signal,
              }),
            syncConfig,
            signal
          );
        } catch (err) {
          if (isArchivedPhase && err.code === 'ARCHIVED_UNSUPPORTED') {
            job.archivedSupported = false;
            job.paginationComplete = true;
            job.cursor = null;
            job.phase = 'fetch';
            break;
          }
          throw err;
        }

        if (isArchivedPhase && job.archivedSupported === null) {
          job.archivedSupported = true;
        }

        const items = Array.isArray(page?.items) ? page.items : [];
        job.pagesScanned += 1;

        for (const item of items) {
          if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
          const id = item.id.trim();
          if (seenSet.has(id)) continue;
          seenSet.add(id);
          job.scannedCount += 1;
          if (!matchesDateFilter(item.updatedAt, dateRange)) {
            job.skippedCount += 1;
            continue;
          }
          job.pendingItems.push({
            id,
            isArchived: Boolean(item.isArchived ?? isArchivedPhase),
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
          });
        }
        job.totalDiscovered = job.scannedCount;

        const hasMore = Boolean(page?.hasMore) && page?.nextCursor !== null && page?.nextCursor !== undefined;
        job.cursor = hasMore ? page.nextCursor : null;
        job.seenIds = Array.from(seenSet);
        await this._persistJob(job);
        notify();

        if (!hasMore) {
          if (job.phase === 'active' && job.includeArchived) {
            job.phase = 'archived';
            job.cursor = null;
            job.paginationComplete = false;
          } else {
            job.paginationComplete = true;
            job.phase = 'fetch';
            break;
          }
        } else if (syncConfig.requestDelayMs > 0) {
          await this.sleep(syncConfig.requestDelayMs, signal);
        }
      }

      // Phase 3: Fetch queued conversation details one by one (conservative concurrency).
      if (job.status === 'running' && (job.phase === 'fetch' || job.phase === 'selected')) {
        while (job.pendingItems.length > 0) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const item = job.pendingItems.shift();

          try {
            await this._processSingleConversation(job, item, syncConfig, signal);
          } catch (err) {
            if (isAbortError(err) || signal.aborted) {
              // Put interrupted item back at front so resume retries it.
              job.pendingItems.unshift(item);
              throw err;
            }
            if (isAuthOrSecurityError(err) || isRateLimitError(err)) {
              job.pendingItems.unshift(item);
              throw err;
            }
            job.failedItems.push({
              id: item.id,
              isArchived: Boolean(item.isArchived),
              updatedAt: item.updatedAt ?? null,
              attempts: (syncConfig.maxRetries ?? 3) + 1,
              lastError: err?.message || 'Failed to archive conversation.',
              code: err?.code || 'FETCH_FAILED',
              retryable: err?.retryable !== false,
              failedAt: Date.now(),
            });
          }

          await this._persistJob(job);
          notify();

          if (job.pendingItems.length > 0 && syncConfig.requestDelayMs > 0) {
            await this.sleep(syncConfig.requestDelayMs, signal);
          }
        }

        // Only mark job strictly "complete" when pagination finished AND no failures remain.
        if (job.paginationComplete && job.pendingItems.length === 0) {
          if (job.failedItems.length > 0) {
            job.status = 'partial';
          } else {
            job.status = 'complete';
            job.completedAt = Date.now();
          }
        }
      }
    } catch (err) {
      if (controller.intent === 'cancel') {
        job.status = 'cancelled';
        job.lastError = { code: 'CANCELLED', message: 'Scan cancelled by user.' };
      } else if (controller.intent === 'pause' || isAbortError(err)) {
        job.status = 'paused';
        job.lastError = { code: 'PAUSED', message: 'Scan paused safely with checkpoint preserved.' };
      } else if (isAuthOrSecurityError(err) || isRateLimitError(err)) {
        job.status = 'paused';
        job.lastError = { code: err.code || 'PAUSED', message: err.message };
      } else {
        job.status = 'failed';
        job.lastError = { code: err.code || 'ARCHIVE_FAILED', message: err.message || 'Archive scan failed.' };
      }
    } finally {
      this._activeControllers.delete(job.id);
      job.seenIds = Array.from(seenSet);
      await this._persistJob(job);
      notify();
    }

    return {
      job,
      progress: this._buildProgressSnapshot(job),
    };
  }
}

export function createArchiveEngine(options = {}) {
  return new ArchiveEngine(options);
}

export default new ArchiveEngine();
