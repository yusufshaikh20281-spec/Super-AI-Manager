/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/export-manager.js
 *
 * Local-first Export Center engine coordinating scoped dataset selection,
 * bounded-memory batched reading, media manifest & availability integration,
 * export job tracking via existing `syncJobs` store (mode: 'export'),
 * pause/cancel/resume controls, diagnostics export, and safe validated
 * import preview + merge/restore protecting complete conversations.
 *
 * Never uploads data externally, never fakes inaccessible media downloads,
 * and never adds new IndexedDB object stores.
 */

import defaultDatabase, {
  BACKUP_FORMAT,
  DatabaseError,
  SCHEMA_DEFINITION,
  STORE_NAMES,
  assertNoSensitiveData,
  normalizeSlug,
  validateRecord,
} from './database.js';
import defaultMediaManager from './media-manager.js';
import defaultSettings from './settings.js';
import {
  EXPORT_SCHEMA_FORMAT,
  buildExportCompletenessSummary,
  createZipArchive,
  formatExportCsv,
  formatExportHtml,
  formatExportJson,
  formatExportTxt,
  sanitizeDownloadFileName,
  utf8ToBytes,
} from './export-formats.js';
import { sanitizeDiagnosticEntry } from './diagnostics.js';

export const DEFAULT_EXPORT_BATCH_SIZE = 100;
export const MAX_EXPORT_BATCH_SIZE = 500;
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024; // 100 MiB safety cap
const VALID_FORMATS = new Set(['json', 'csv', 'html', 'txt', 'zip']);
const VALID_SCOPES = new Set(['all', 'active', 'archived', 'selected']);
const VALID_CONFLICT_POLICIES = new Set(['skip', 'keep_existing', 'merge_newer']);

function makeId(prefix) {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function runReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getConversationTimestamp(conv) {
  if (typeof conv.sourceUpdatedAt === 'number' && Number.isFinite(conv.sourceUpdatedAt)) return conv.sourceUpdatedAt;
  if (typeof conv.updatedAt === 'number' && Number.isFinite(conv.updatedAt)) return conv.updatedAt;
  return 0;
}

function normalizeJsonInput(rawInput) {
  if (typeof rawInput === 'string') {
    const byteLen = utf8ToBytes(rawInput).length;
    if (byteLen > MAX_IMPORT_BYTES) {
      throw new DatabaseError('IMPORT_SIZE_LIMIT', `Import payload exceeds maximum allowed size (${MAX_IMPORT_BYTES} bytes).`);
    }
    try {
      return JSON.parse(rawInput);
    } catch {
      throw new DatabaseError('IMPORT_INVALID_JSON', 'Import file is not valid JSON.');
    }
  }
  if (isPlainObject(rawInput)) {
    const serialized = JSON.stringify(rawInput);
    if (utf8ToBytes(serialized).length > MAX_IMPORT_BYTES) {
      throw new DatabaseError('IMPORT_SIZE_LIMIT', `Import payload exceeds maximum allowed size (${MAX_IMPORT_BYTES} bytes).`);
    }
    return rawInput;
  }
  throw new DatabaseError('IMPORT_INVALID_FORMAT', 'Import input must be a JSON string or plain object.');
}

function normalizeImportStores(parsed) {
  if (!isPlainObject(parsed)) {
    throw new DatabaseError('IMPORT_INVALID_FORMAT', 'Import payload must be a plain object.');
  }
  // Check secrets recursively BEFORE inspecting anything else
  assertNoSensitiveData(parsed, 'import');

  if (parsed.format !== BACKUP_FORMAT && parsed.format !== EXPORT_SCHEMA_FORMAT) {
    throw new DatabaseError(
      'IMPORT_INVALID_FORMAT',
      `Unsupported backup/export format "${String(parsed.format)}". Expected "${BACKUP_FORMAT}" or "${EXPORT_SCHEMA_FORMAT}".`
    );
  }
  if (!isPlainObject(parsed.stores)) {
    throw new DatabaseError('IMPORT_INVALID_FORMAT', 'Import payload must include a "stores" object.');
  }

  const normalizedStores = {};
  for (const storeName of STORE_NAMES) {
    const rawList = parsed.stores[storeName];
    if (rawList === undefined) {
      normalizedStores[storeName] = [];
      continue;
    }
    if (!Array.isArray(rawList)) {
      throw new DatabaseError('IMPORT_INVALID_FORMAT', `Import store "${storeName}" must be an array.`);
    }
    normalizedStores[storeName] = rawList.map((rec) => validateRecord(storeName, rec));
  }

  return {
    format: parsed.format,
    exportedAt: typeof parsed.exportedAt === 'number' ? parsed.exportedAt : null,
    stores: normalizedStores,
  };
}

export class ExportManager {
  constructor(database = defaultDatabase, mediaManager = defaultMediaManager, settingsManager = defaultSettings) {
    this.db = database;
    this.media = mediaManager;
    this.settings = settingsManager;
    this._jobSignals = new Map(); // jobId -> { paused: boolean, cancelled: boolean }
  }

  // -------------------- Job Control (syncJobs mode: 'export') --------------------

  async listExportJobs() {
    const jobs = await this.db.getByIndex('syncJobs', 'mode', 'export');
    return [...jobs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  }

  pauseJob(jobId) {
    const sig = this._jobSignals.get(jobId);
    if (!sig) return false;
    sig.paused = true;
    return true;
  }

  cancelJob(jobId) {
    const sig = this._jobSignals.get(jobId);
    if (!sig) return false;
    sig.cancelled = true;
    return true;
  }

  async _updateJob(job) {
    return this.db.put('syncJobs', validateRecord('syncJobs', job));
  }

  // -------------------- Scoped Bounded-Memory Selection --------------------

  async selectDataset(options = {}, controls = {}) {
    assertNoSensitiveData(options, 'export');

    const scope = options.scope ?? 'all';
    if (!VALID_SCOPES.has(scope)) {
      throw new DatabaseError('EXPORT_INVALID_FILTER', 'scope must be "all", "active", "archived", or "selected".');
    }

    const dateFrom = options.dateFrom === undefined || options.dateFrom === null ? null : Number(options.dateFrom);
    const dateTo = options.dateTo === undefined || options.dateTo === null ? null : Number(options.dateTo);
    if (dateFrom !== null && (!Number.isFinite(dateFrom) || dateFrom < 0)) {
      throw new DatabaseError('EXPORT_INVALID_FILTER', 'dateFrom must be a finite non-negative timestamp.');
    }
    if (dateTo !== null && (!Number.isFinite(dateTo) || dateTo < 0)) {
      throw new DatabaseError('EXPORT_INVALID_FILTER', 'dateTo must be a finite non-negative timestamp.');
    }
    if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
      throw new DatabaseError('EXPORT_INVALID_FILTER', 'dateFrom cannot be after dateTo.');
    }

    const batchSize =
      typeof options.batchSize === 'number' && Number.isInteger(options.batchSize) && options.batchSize > 0
        ? Math.min(MAX_EXPORT_BATCH_SIZE, options.batchSize)
        : DEFAULT_EXPORT_BATCH_SIZE;

    const selectedIdSet =
      scope === 'selected'
        ? new Set(Array.isArray(options.conversationIds) ? options.conversationIds : [])
        : null;
    if (scope === 'selected' && selectedIdSet.size === 0) {
      throw new DatabaseError('EXPORT_INVALID_INPUT', 'scope "selected" requires a non-empty conversationIds array.');
    }

    const tagSlugFilter = typeof options.tagSlug === 'string' && options.tagSlug.trim() ? normalizeSlug(options.tagSlug) : null;
    const tagIdFilter = typeof options.tagId === 'string' && options.tagId.trim() ? options.tagId.trim() : null;

    const [allConversations, allTags] = await Promise.all([
      this.db.getAll('conversations'),
      this.db.getAll('tags'),
    ]);
    const tagMap = new Map(allTags.map((t) => [t.id, t]));

    const matchedConversations = allConversations.filter((conv) => {
      if (scope === 'active' && conv.isArchived) return false;
      if (scope === 'archived' && !conv.isArchived) return false;
      if (selectedIdSet && !selectedIdSet.has(conv.id)) return false;

      if (options.folderId !== undefined) {
        if (options.folderId === null) {
          if (conv.folderId !== null && conv.folderId !== undefined) return false;
        } else if (conv.folderId !== options.folderId) {
          return false;
        }
      }

      const convTags = Array.isArray(conv.tagIds) ? conv.tagIds : [];
      if (tagIdFilter && !convTags.includes(tagIdFilter)) return false;
      if (tagSlugFilter && !convTags.some((tid) => tagMap.get(tid)?.slug === tagSlugFilter)) return false;

      const ts = getConversationTimestamp(conv);
      if (dateFrom !== null && ts < dateFrom) return false;
      if (dateTo !== null && ts > dateTo) return false;

      return true;
    });

    matchedConversations.sort((a, b) => a.id.localeCompare(b.id));
    const startCursor = typeof options.resumeCursorIndex === 'number' && options.resumeCursorIndex > 0 ? options.resumeCursorIndex : 0;

    const conversations = [];
    const messages = [];
    const mediaAssets = [];
    let pausedAtCursor = null;
    let cancelled = false;

    for (let i = 0; i < matchedConversations.length; i += batchSize) {
      if (controls.signal?.cancelled) {
        cancelled = true;
        break;
      }
      if (controls.signal?.paused) {
        pausedAtCursor = i;
        break;
      }

      const batch = matchedConversations.slice(i, i + batchSize);
      for (const conv of batch) {
        if (controls.signal?.cancelled) {
          cancelled = true;
          break;
        }
        if (controls.signal?.paused) {
          pausedAtCursor = conversations.length;
          break;
        }

        conversations.push(conv);
        const [convMsgs, convMedia] = await Promise.all([
          this.db.getByIndex('messages', 'conversationId', conv.id),
          options.includeMedia !== false ? this.db.getByIndex('mediaAssets', 'conversationId', conv.id) : Promise.resolve([]),
        ]);
        convMsgs.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
        for (const m of convMsgs) messages.push(m);
        for (const a of convMedia) mediaAssets.push(a);
      }

      if (typeof controls.onBatchProgress === 'function') {
        await controls.onBatchProgress({
          processedConversations: conversations.length,
          totalConversations: matchedConversations.length,
          messagesCollected: messages.length,
          cursorIndex: conversations.length,
          resumedFrom: startCursor,
        });
      }

      if (cancelled || pausedAtCursor !== null) break;
    }

    const includeFolders = options.includeFolders !== false;
    const includeTags = options.includeTags !== false;
    const includePrompts = options.includePrompts === true;
    const includePromptHistory = options.includePromptHistory === true;
    const includeDiagnostics = options.includeDiagnostics === true;

    const [folders, prompts, promptHistory, diagnostics] = await Promise.all([
      includeFolders ? this.db.getAll('folders') : Promise.resolve([]),
      includePrompts ? this.db.getAll('prompts') : Promise.resolve([]),
      includePromptHistory ? this.db.getAll('promptHistory') : Promise.resolve([]),
      includeDiagnostics ? this.db.getAll('diagnostics') : Promise.resolve([]),
    ]);

    return {
      dataset: {
        conversations,
        messages,
        folders,
        tags: includeTags ? allTags : [],
        prompts,
        promptHistory,
        mediaAssets,
        diagnostics,
      },
      totalMatchedConversations: matchedConversations.length,
      cancelled,
      pausedAtCursor,
    };
  }

  // -------------------- Media Reporting & Optional Local Bytes --------------------

  async _collectMediaReport(dataset, options = {}) {
    const convIds = dataset.conversations.map((c) => c.id);
    const mediaManifest = await this.media.buildMediaManifest({ conversationIds: convIds });

    const includedLocalFiles = [];
    const referenceOnlyAssetIds = [];
    const unavailableAssetIds = [];
    const missingPointerAssetIds = [];

    const bytesProvider = typeof options.localMediaBytesProvider === 'function' ? options.localMediaBytesProvider : null;
    const pathByAssetId = new Map(mediaManifest.assets.map((entry) => [entry.assetId, entry.exportPath]));

    for (const asset of dataset.mediaAssets ?? []) {
      const exportPath = pathByAssetId.get(asset.id) ?? null;

      if (!asset.assetPointer && !asset.sha256 && asset.status !== 'downloaded') {
        missingPointerAssetIds.push(asset.id);
      }
      if (asset.status === 'unavailable') {
        unavailableAssetIds.push(asset.id);
        continue;
      }

      // STRICT HONESTY: Only embed bytes when status === 'downloaded' AND real bytes exist.
      if (asset.status === 'downloaded' && bytesProvider) {
        const bytes = await bytesProvider(asset);
        if (bytes instanceof Uint8Array && bytes.length > 0 && exportPath) {
          includedLocalFiles.push({ assetId: asset.id, exportPath, sizeBytes: bytes.length, bytes });
          continue;
        }
        unavailableAssetIds.push(asset.id);
        continue;
      }

      referenceOnlyAssetIds.push(asset.id);
    }

    return {
      mediaManifest,
      mediaReport: {
        totalAssets: (dataset.mediaAssets ?? []).length,
        includedLocalFiles: includedLocalFiles.map(({ assetId, exportPath, sizeBytes }) => ({
          assetId,
          exportPath,
          sizeBytes,
        })),
        referenceOnlyAssetIds,
        unavailableAssetIds,
        missingPointerAssetIds,
      },
      binaryEntries: includedLocalFiles.map(({ exportPath, bytes }) => ({
        path: exportPath,
        data: bytes,
      })),
    };
  }

  // -------------------- Main Export Entry Point --------------------

  async exportData(options = {}) {
    assertNoSensitiveData(options, 'export');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Export requires explicit user action (userInitiated: true).');
    }

    const format = String(options.format ?? 'json').toLowerCase();
    if (!VALID_FORMATS.has(format)) {
      throw new DatabaseError('EXPORT_INVALID_FORMAT', `Unsupported export format "${format}". Allowed: json, csv, html, txt, zip.`);
    }

    const jobId = options.jobId ? String(options.jobId) : makeId('exp');
    const startedAt = Date.now();
    const signal = { paused: false, cancelled: false };
    this._jobSignals.set(jobId, signal);

    const jobRecord = {
      id: jobId,
      mode: 'export',
      format,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
      processedConversations: 0,
      totalConversations: 0,
      cursor: 0,
      selection: {
        scope: options.scope ?? 'all',
        folderId: options.folderId ?? null,
        tagId: options.tagId ?? null,
        tagSlug: options.tagSlug ?? null,
      },
    };
    await this._updateJob(jobRecord);

    try {
      const selected = await this.selectDataset(options, {
        signal,
        onBatchProgress: async (progress) => {
          jobRecord.processedConversations = progress.processedConversations;
          jobRecord.totalConversations = progress.totalConversations;
          jobRecord.cursor = progress.cursorIndex;
          jobRecord.updatedAt = Date.now();
          await this._updateJob(jobRecord);
          if (typeof options.onProgress === 'function') {
            await options.onProgress({ jobId, ...progress });
          }
        },
      });

      if (selected.cancelled) {
        jobRecord.status = 'cancelled';
        jobRecord.updatedAt = Date.now();
        await this._updateJob(jobRecord);
        return { jobId, status: 'cancelled', format, cancelled: true, summary: null };
      }

      if (selected.pausedAtCursor !== null) {
        jobRecord.status = 'paused';
        jobRecord.cursor = selected.pausedAtCursor;
        jobRecord.updatedAt = Date.now();
        await this._updateJob(jobRecord);
        return { jobId, status: 'paused', format, paused: true, cursor: selected.pausedAtCursor, summary: null };
      }

      const exportedAt = Date.now();
      const { mediaManifest, mediaReport, binaryEntries } = await this._collectMediaReport(selected.dataset, options);
      const summary = buildExportCompletenessSummary(selected.dataset, mediaReport);

      const baseName = sanitizeDownloadFileName(
        options.fileNameBase || `super-ai-manager-export-${new Date(exportedAt).toISOString().slice(0, 10)}`,
        'super-ai-manager-export'
      );

      let outputBytes;
      let outputText = null;
      let mimeType;
      let fileName;

      if (format === 'json') {
        outputText = formatExportJson(selected.dataset, {
          exportedAt,
          selection: jobRecord.selection,
          summary,
          mediaManifest,
          mediaReport,
          pretty: options.pretty !== false,
        });
        outputBytes = utf8ToBytes(outputText);
        mimeType = 'application/json';
        fileName = `${baseName}.json`;
      } else if (format === 'csv') {
        outputText = formatExportCsv(selected.dataset, {
          neutralizeFormulas: options.neutralizeFormulas !== false,
        });
        outputBytes = utf8ToBytes(outputText);
        mimeType = 'text/csv;charset=utf-8';
        fileName = `${baseName}.csv`;
      } else if (format === 'html') {
        outputText = formatExportHtml(selected.dataset, {
          exportedAt,
          title: options.title || 'Super AI Manager — Archive Export',
          summary,
          mediaReport,
        });
        outputBytes = utf8ToBytes(outputText);
        mimeType = 'text/html;charset=utf-8';
        fileName = `${baseName}.html`;
      } else if (format === 'txt') {
        outputText = formatExportTxt(selected.dataset, {
          exportedAt,
          summary,
          mediaReport,
        });
        outputBytes = utf8ToBytes(outputText);
        mimeType = 'text/plain;charset=utf-8';
        fileName = `${baseName}.txt`;
      } else {
        // ZIP package containing selected formats, deterministic media manifest,
        // verified local downloaded media bytes only, and completeness README.
        const includeZipFormats = Array.isArray(options.zipFormats) && options.zipFormats.length > 0
          ? options.zipFormats.filter((f) => ['json', 'csv', 'html', 'txt'].includes(f))
          : ['json', 'csv', 'html', 'txt'];

        const zipEntries = [];
        if (includeZipFormats.includes('json')) {
          zipEntries.push({
            path: 'exports/archive.json',
            data: formatExportJson(selected.dataset, { exportedAt, selection: jobRecord.selection, summary, mediaManifest, mediaReport }),
          });
        }
        if (includeZipFormats.includes('csv')) {
          zipEntries.push({
            path: 'exports/messages.csv',
            data: formatExportCsv(selected.dataset, { neutralizeFormulas: options.neutralizeFormulas !== false }),
          });
        }
        if (includeZipFormats.includes('html')) {
          zipEntries.push({
            path: 'exports/archive.html',
            data: formatExportHtml(selected.dataset, { exportedAt, summary, mediaReport }),
          });
        }
        if (includeZipFormats.includes('txt')) {
          zipEntries.push({
            path: 'exports/archive.txt',
            data: formatExportTxt(selected.dataset, { exportedAt, summary, mediaReport }),
          });
        }
        if (options.includePrompts === true && selected.dataset.prompts.length > 0) {
          zipEntries.push({
            path: 'exports/prompts.json',
            data: JSON.stringify({ prompts: selected.dataset.prompts, promptHistory: selected.dataset.promptHistory }, null, 2),
          });
        }
        if (options.includeDiagnostics === true) {
          zipEntries.push({
            path: 'exports/diagnostics.json',
            data: JSON.stringify({ diagnostics: selected.dataset.diagnostics }, null, 2),
          });
        }

        zipEntries.push({
          path: 'media/media-manifest.json',
          data: JSON.stringify(mediaManifest, null, 2),
        });
        zipEntries.push({
          path: 'media/media-report.json',
          data: JSON.stringify(mediaReport, null, 2),
        });
        for (const bin of binaryEntries) {
          zipEntries.push(bin);
        }

        const readmeLines = [
          'Super AI Manager – Ultimate Edition (v1.0.0) Export Package',
          `Exported: ${new Date(exportedAt).toISOString()}`,
          `Completeness: ${summary.isComplete ? 'COMPLETE' : 'INCOMPLETE'}`,
          `Conversations: ${summary.conversationCount} | Messages: ${summary.messageCount}`,
          `Local Media Bytes Included: ${mediaReport.includedLocalFiles.length}`,
          `Reference-Only Media (not downloaded): ${mediaReport.referenceOnlyAssetIds.length}`,
          `Unavailable / Inaccessible Media: ${mediaReport.unavailableAssetIds.length}`,
          `Missing Pointer Media: ${mediaReport.missingPointerAssetIds.length}`,
        ];
        if (!summary.isComplete) {
          readmeLines.push('', 'Incomplete Reasons:');
          for (const r of summary.incompleteReasons) readmeLines.push(`- ${r}`);
        }
        zipEntries.push({ path: 'README.txt', data: readmeLines.join('\n') });

        outputBytes = createZipArchive(zipEntries, { timestamp: exportedAt });
        mimeType = 'application/zip';
        fileName = `${baseName}.zip`;
      }

      jobRecord.status = summary.isComplete ? 'complete' : 'incomplete';
      jobRecord.completedAt = Date.now();
      jobRecord.updatedAt = jobRecord.completedAt;
      jobRecord.byteSize = outputBytes.length;
      jobRecord.isCompleteExport = summary.isComplete;
      await this._updateJob(jobRecord);

      return {
        jobId,
        status: jobRecord.status,
        format,
        fileName,
        mimeType,
        bytes: outputBytes,
        text: outputText,
        summary,
        mediaManifest,
        mediaReport,
      };
    } catch (err) {
      jobRecord.status = 'failed';
      jobRecord.error = String(err?.message ?? 'Export failed').slice(0, 300);
      jobRecord.updatedAt = Date.now();
      await this._updateJob(jobRecord);
      throw err;
    } finally {
      this._jobSignals.delete(jobId);
    }
  }

  /**
   * Resumes a paused or interrupted export job safely by restarting cleanly
   * with its saved selection scope.
   */
  async resumeExportJob(jobId, options = {}) {
    const existing = await this.db.get('syncJobs', jobId);
    if (!existing || existing.mode !== 'export') {
      throw new DatabaseError('DB_NOT_FOUND', `Export job "${jobId}" not found.`, { store: 'syncJobs' });
    }
    if (existing.status !== 'paused' && existing.status !== 'interrupted') {
      throw new DatabaseError('EXPORT_INVALID_STATE', `Export job "${jobId}" cannot be resumed from status "${existing.status}".`);
    }
    return this.exportData({
      ...options,
      jobId,
      format: options.format ?? existing.format ?? 'json',
      scope: options.scope ?? existing.selection?.scope ?? 'all',
      folderId: options.folderId !== undefined ? options.folderId : (existing.selection?.folderId ?? undefined),
      tagId: options.tagId ?? existing.selection?.tagId ?? undefined,
      tagSlug: options.tagSlug ?? existing.selection?.tagSlug ?? undefined,
    });
  }

  // -------------------- Diagnostics Export --------------------

  async exportDiagnosticsReport(options = {}) {
    assertNoSensitiveData(options, 'diagnostics');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Diagnostics export requires explicit user action.');
    }
    const [integrity, diagnostics] = await Promise.all([
      this.db.checkIntegrity(),
      this.db.getAll('diagnostics'),
    ]);
    const safeEntries = diagnostics
      .map(sanitizeDiagnosticEntry)
      .filter(Boolean)
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
    const report = {
      format: 'saim.diagnostics.v1',
      exportedAt: Date.now(),
      sanitized: true,
      integrity,
      entryCount: safeEntries.length,
      entries: safeEntries,
    };
    const text = JSON.stringify(report, null, 2);
    return {
      format: 'json',
      fileName: `super-ai-manager-diagnostics-${new Date(report.exportedAt).toISOString().slice(0, 10)}.json`,
      mimeType: 'application/json',
      bytes: utf8ToBytes(text),
      text,
      report,
    };
  }

  // -------------------- Safe Import Preview & Merge Restore --------------------

  async previewImport(rawInput) {
    const parsed = normalizeJsonInput(rawInput);
    const normalized = normalizeImportStores(parsed);

    const existingConvs = await this.db.getAll('conversations');
    const existingById = new Map(existingConvs.map((c) => [c.id, c]));
    const existingHashes = new Set(existingConvs.filter((c) => c.contentHash).map((c) => c.contentHash));

    const duplicateIds = [];
    const duplicateHashes = [];
    const conflicts = [];
    const protectedCompleteIds = [];
    let newConversations = 0;

    for (const incoming of normalized.stores.conversations) {
      const existing = existingById.get(incoming.id);
      if (!existing) {
        if (incoming.contentHash && existingHashes.has(incoming.contentHash)) {
          duplicateHashes.push(incoming.id);
        } else {
          newConversations += 1;
        }
        continue;
      }

      duplicateIds.push(incoming.id);
      if (existing.syncStatus === 'complete' && incoming.syncStatus !== 'complete') {
        protectedCompleteIds.push(incoming.id);
      }

      const contentDiffers =
        existing.contentHash && incoming.contentHash
          ? existing.contentHash !== incoming.contentHash
          : existing.title !== incoming.title || existing.messageCount !== incoming.messageCount;
      if (contentDiffers) {
        conflicts.push({
          id: incoming.id,
          existingTitle: existing.title ?? '',
          incomingTitle: incoming.title ?? '',
          existingSyncStatus: existing.syncStatus ?? 'unknown',
          incomingSyncStatus: incoming.syncStatus ?? 'unknown',
        });
      }
    }

    const counts = {};
    for (const storeName of STORE_NAMES) {
      counts[storeName] = normalized.stores[storeName].length;
    }

    return {
      format: normalized.format,
      exportedAt: normalized.exportedAt,
      counts,
      newConversations,
      duplicateIds,
      duplicateHashes,
      conflicts,
      protectedCompleteIds,
      hasConflicts: conflicts.length > 0 || protectedCompleteIds.length > 0,
    };
  }

  /**
   * Safely merges a validated JSON export/backup into IndexedDB.
   * Requires explicit `userInitiated: true` AND `confirmed: true`.
   * Never silently overwrites existing records and never downgrades complete conversations.
   */
  async importBackup(rawInput, options = {}) {
    assertNoSensitiveData(options, 'import');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Import requires explicit user action (userInitiated: true).');
    }
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Import requires explicit confirmed: true after preview.');
    }

    const conflictPolicy = options.conflictPolicy ?? 'skip';
    if (!VALID_CONFLICT_POLICIES.has(conflictPolicy)) {
      throw new DatabaseError('IMPORT_INVALID_POLICY', 'conflictPolicy must be "skip", "keep_existing", or "merge_newer".');
    }

    const parsed = normalizeJsonInput(rawInput);
    const normalized = normalizeImportStores(parsed);

    const report = {
      importedAt: Date.now(),
      format: normalized.format,
      conflictPolicy,
      inserted: {},
      updated: {},
      skipped: {},
      protectedCompleteIds: [],
      conflicts: [],
    };

    for (const storeName of STORE_NAMES) {
      report.inserted[storeName] = 0;
      report.updated[storeName] = 0;
      report.skipped[storeName] = 0;
    }

    await this.db.withTransaction(STORE_NAMES, 'readwrite', async (tx) => {
      for (const storeName of STORE_NAMES) {
        const store = tx.objectStore(storeName);
        const pk = SCHEMA_DEFINITION[storeName].keyPath;
        const incomingList = normalized.stores[storeName];

        for (const rec of incomingList) {
          const existing = await runReq(store.get(rec[pk]));

          if (!existing) {
            // Check unique slug collision on folders/tags gracefully when merging
            if (storeName === 'folders' || storeName === 'tags') {
              const dupSlug = await runReq(store.index('slug').get(rec.slug));
              if (dupSlug) {
                report.skipped[storeName] += 1;
                report.conflicts.push({ store: storeName, id: rec[pk], reason: `Duplicate slug "${rec.slug}"` });
                continue;
              }
            }
            await runReq(store.add(rec));
            report.inserted[storeName] += 1;
            continue;
          }

          if (storeName === 'conversations') {
            // Strict complete-record downgrade protection
            if (existing.syncStatus === 'complete' && rec.syncStatus !== 'complete') {
              report.protectedCompleteIds.push(rec.id);
              report.skipped.conversations += 1;
              continue;
            }

            if (conflictPolicy === 'skip' || conflictPolicy === 'keep_existing') {
              report.skipped.conversations += 1;
              if (existing.contentHash !== rec.contentHash || existing.title !== rec.title) {
                report.conflicts.push({ store: 'conversations', id: rec.id, reason: 'Existing record preserved' });
              }
              continue;
            }

            // merge_newer: only replace when incoming record has a strictly newer timestamp
            const existingTs = getConversationTimestamp(existing);
            const incomingTs = getConversationTimestamp(rec);
            if (incomingTs > existingTs) {
              await runReq(store.put(rec));
              report.updated.conversations += 1;
            } else {
              report.skipped.conversations += 1;
            }
            continue;
          }

          // Non-conversation stores never silently overwrite existing records under skip/keep_existing
          if (conflictPolicy === 'merge_newer' && typeof rec.updatedAt === 'number' && rec.updatedAt > (existing.updatedAt ?? 0)) {
            await runReq(store.put(rec));
            report.updated[storeName] += 1;
          } else {
            report.skipped[storeName] += 1;
          }
        }
      }
    }, 'exportCenter.importBackup');

    return report;
  }
}

export function createExportManager(
  database = defaultDatabase,
  mediaManager = defaultMediaManager,
  settingsManager = defaultSettings
) {
  return new ExportManager(database, mediaManager, settingsManager);
}

export default new ExportManager(defaultDatabase, defaultMediaManager, defaultSettings);
