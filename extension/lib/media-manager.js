/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/media-manager.js
 *
 * Local-first media & attachment metadata manager backed by the existing
 * `mediaAssets`, `conversations`, and `messages` stores in SuperAIManagerDB.
 *
 * Never fakes downloads or assumes private/expired URLs are fetchable.
 */

import defaultDatabase, { DatabaseError, assertNoSensitiveData, validateRecord } from './database.js';
import { computeContentHash } from './conversation-parser.js';

export const MEDIA_MANIFEST_FORMAT = 'saim.media-manifest.v1';

const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/(\*|[a-z0-9!#$&^_.+-]+)$/i;
const VALID_ASSET_TYPES = new Set(['image', 'audio', 'video', 'file']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Produces a path-traversal-safe filename suitable for local ZIP export paths.
 */
export function sanitizeExportFileName(rawName, fallback = 'asset.bin') {
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const base = rawName
    .trim()
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base ? base.slice(0, 120) : fallback;
}

export function sanitizeMimeType(mimeType) {
  if (typeof mimeType !== 'string' || !mimeType.trim()) return 'application/octet-stream';
  const clean = mimeType.trim().toLowerCase();
  return MIME_RE.test(clean) ? clean : 'application/octet-stream';
}

/**
 * Honestly evaluates whether a media pointer/URL is plausibly public HTTPS.
 * Private internal pointers (file-service://, sediment://) and URLs containing
 * credentials or non-HTTPS schemes are never treated as freely downloadable.
 */
export function classifyMediaPointer(pointer) {
  if (typeof pointer !== 'string' || !pointer.trim()) {
    return { kind: 'missing', downloadableHint: false, reason: 'No media reference pointer available.' };
  }
  const trimmed = pointer.trim();
  if (/^(file-service|sediment):\/\//i.test(trimmed)) {
    return {
      kind: 'private_pointer',
      downloadableHint: false,
      reason: 'Private session-scoped pointer cannot be downloaded outside an authorized session.',
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { kind: 'unsupported_scheme', downloadableHint: false, reason: 'Only HTTPS media references are permitted.' };
    }
    if (parsed.username || parsed.password) {
      return { kind: 'unsafe_url', downloadableHint: false, reason: 'URL contains embedded credentials and is rejected.' };
    }
    return { kind: 'https_reference', downloadableHint: true, reason: 'HTTPS reference (availability still subject to expiration/access control).' };
  } catch {
    return { kind: 'opaque_id', downloadableHint: false, reason: 'Opaque attachment identifier; local file bytes are not embedded.' };
  }
}

export class MediaManager {
  constructor(database = defaultDatabase) {
    this.db = database;
  }

  _normalizeAsset(raw) {
    if (!isPlainObject(raw)) {
      throw new DatabaseError('MEDIA_INVALID_INPUT', 'Media asset record must be a plain object.', { store: 'mediaAssets' });
    }
    assertNoSensitiveData(raw, 'mediaAssets');

    const mimeType = sanitizeMimeType(raw.mimeType);
    const derivedType = mimeType.startsWith('image/')
      ? 'image'
      : mimeType.startsWith('audio/')
        ? 'audio'
        : mimeType.startsWith('video/')
          ? 'video'
          : 'file';

    const assetType = VALID_ASSET_TYPES.has(raw.assetType) ? raw.assetType : derivedType;
    const pointerInfo = classifyMediaPointer(raw.assetPointer);
    const safeName = sanitizeExportFileName(raw.fileName, `${raw.id || 'media'}.bin`);

    return validateRecord('mediaAssets', {
      ...raw,
      assetType,
      mimeType,
      fileName: safeName,
      pointerKind: pointerInfo.kind,
      downloadableHint: pointerInfo.downloadableHint,
      availabilityNote: raw.availabilityNote ?? pointerInfo.reason,
      isTemporary: Boolean(raw.isTemporary),
      sizeBytes: typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0 ? raw.sizeBytes : null,
      status: raw.status ?? (pointerInfo.kind === 'missing' ? 'unavailable' : 'cataloged'),
      updatedAt: Date.now(),
    });
  }

  /**
   * Catalogs or updates media metadata without falsely downgrading a verified
   * `downloaded` status back to `cataloged`.
   */
  async catalogAsset(rawAsset) {
    const normalized = this._normalizeAsset(rawAsset);
    const existing = await this.db.get('mediaAssets', normalized.id);

    if (existing && existing.status === 'downloaded' && normalized.status === 'cataloged') {
      normalized.status = 'downloaded';
    }
    return this.db.put('mediaAssets', normalized);
  }

  async catalogAssets(rawAssets) {
    if (!Array.isArray(rawAssets)) {
      throw new DatabaseError('MEDIA_INVALID_INPUT', 'catalogAssets expects an array.', { store: 'mediaAssets' });
    }
    const results = [];
    for (const raw of rawAssets) {
      results.push(await this.catalogAsset(raw));
    }
    return results;
  }

  async markUnavailable(assetId, reason = 'Remote media unavailable or expired.') {
    return this.db.update('mediaAssets', assetId, (existing) => ({
      ...existing,
      status: 'unavailable',
      downloadableHint: false,
      availabilityNote: String(reason).slice(0, 300),
      updatedAt: Date.now(),
    }));
  }

  async getAsset(assetId) {
    return this.db.get('mediaAssets', assetId);
  }

  async listByConversation(conversationId) {
    return this.db.getByIndex('mediaAssets', 'conversationId', conversationId);
  }

  async listByMessage(messageId) {
    return this.db.getByIndex('mediaAssets', 'messageId', messageId);
  }

  async listAll() {
    return this.db.getAll('mediaAssets');
  }

  /**
   * Detects duplicate media records using SHA-256 when present, or a stable
   * metadata fingerprint (pointer / fileName + size + mimeType).
   */
  async findDuplicateMedia() {
    const assets = await this.listAll();
    const byHash = new Map();
    const byFingerprint = new Map();

    for (const a of assets) {
      if (typeof a.sha256 === 'string' && a.sha256.trim()) {
        const key = a.sha256.trim().toLowerCase();
        if (!byHash.has(key)) byHash.set(key, []);
        byHash.get(key).push(a.id);
      } else if (a.assetPointer || (a.fileName && a.sizeBytes !== null)) {
        const fp = a.assetPointer
          ? computeContentHash({ pointer: a.assetPointer })
          : computeContentHash({
              fileName: a.fileName ?? null,
              sizeBytes: a.sizeBytes ?? null,
              mimeType: a.mimeType ?? null,
            });
        if (!byFingerprint.has(fp)) byFingerprint.set(fp, []);
        byFingerprint.get(fp).push(a.id);
      }
    }

    const duplicates = [];
    for (const [sha256, ids] of byHash.entries()) {
      if (ids.length > 1) duplicates.push({ matchBy: 'sha256', key: sha256, assetIds: ids });
    }
    for (const [fp, ids] of byFingerprint.entries()) {
      if (ids.length > 1) duplicates.push({ matchBy: 'fingerprint', key: fp, assetIds: ids });
    }
    return duplicates;
  }

  /**
   * Reports unavailable, unreferenced, or pointer-missing media assets honestly.
   */
  async detectMissingMedia() {
    const [assets, conversations, messages] = await Promise.all([
      this.listAll(),
      this.db.getAll('conversations'),
      this.db.getAll('messages'),
    ]);

    const convIds = new Set(conversations.map((c) => c.id));
    const msgIds = new Set(messages.map((m) => m.id));

    const unavailable = [];
    const missingPointer = [];
    const orphaned = [];

    for (const a of assets) {
      if (a.status === 'unavailable') unavailable.push(a.id);
      if (!a.assetPointer && !a.sha256) missingPointer.push(a.id);
      const missingConv = !convIds.has(a.conversationId);
      const missingMsg = Boolean(a.messageId) && !msgIds.has(a.messageId);
      if (missingConv || missingMsg) orphaned.push(a.id);
    }

    return {
      totalAssets: assets.length,
      unavailable,
      missingPointer,
      orphaned,
      hasIssues: unavailable.length > 0 || missingPointer.length > 0 || orphaned.length > 0,
    };
  }

  async checkMediaIntegrity() {
    const missingReport = await this.detectMissingMedia();
    const duplicates = await this.findDuplicateMedia();
    const assets = await this.listAll();
    const invalidMimeIds = assets.filter((a) => !MIME_RE.test(a.mimeType || '')).map((a) => a.id);

    return {
      healthy: !missingReport.hasIssues && invalidMimeIds.length === 0,
      checkedAt: Date.now(),
      totalAssets: assets.length,
      missingReport,
      duplicateGroups: duplicates,
      invalidMimeIds,
    };
  }

  /**
   * Organizes a conversation's media references into safe deterministic export paths.
   */
  async organizeForExport(conversationId) {
    const assets = await this.listByConversation(conversationId);
    const safeConvId = sanitizeExportFileName(conversationId, 'conversation');
    const seenNames = new Set();

    const files = assets.map((asset, index) => {
      let fileName = sanitizeExportFileName(asset.fileName, `${asset.assetType || 'file'}_${index + 1}.bin`);
      if (seenNames.has(fileName)) {
        const dotIdx = fileName.lastIndexOf('.');
        fileName = dotIdx > 0
          ? `${fileName.slice(0, dotIdx)}_${index + 1}${fileName.slice(dotIdx)}`
          : `${fileName}_${index + 1}`;
      }
      seenNames.add(fileName);

      return {
        assetId: asset.id,
        messageId: asset.messageId ?? null,
        exportPath: `media/${safeConvId}/${fileName}`,
        fileName,
        assetType: asset.assetType ?? 'file',
        mimeType: asset.mimeType ?? 'application/octet-stream',
        sizeBytes: asset.sizeBytes ?? null,
        sha256: asset.sha256 ?? null,
        status: asset.status,
        availabilityNote: asset.availabilityNote ?? null,
      };
    });

    return {
      conversationId,
      folderPath: `media/${safeConvId}/`,
      files,
    };
  }

  /**
   * Generates a complete deterministic export manifest for ZIP packages.
   */
  async buildMediaManifest(options = {}) {
    const filterSet = Array.isArray(options.conversationIds) && options.conversationIds.length > 0
      ? new Set(options.conversationIds)
      : null;

    const allAssets = await this.listAll();
    const scoped = filterSet ? allAssets.filter((a) => filterSet.has(a.conversationId)) : allAssets;
    const convIds = Array.from(new Set(scoped.map((a) => a.conversationId))).sort();

    const manifestEntries = [];
    let totalKnownBytes = 0;
    const countsByStatus = { cataloged: 0, downloaded: 0, unavailable: 0 };

    for (const convId of convIds) {
      const org = await this.organizeForExport(convId);
      for (const f of org.files) {
        manifestEntries.push({ conversationId: convId, ...f });
        if (typeof f.sizeBytes === 'number') totalKnownBytes += f.sizeBytes;
        countsByStatus[f.status] = (countsByStatus[f.status] ?? 0) + 1;
      }
    }

    return {
      format: MEDIA_MANIFEST_FORMAT,
      generatedAt: Date.now(),
      conversationCount: convIds.length,
      totalAssets: manifestEntries.length,
      totalKnownBytes,
      countsByStatus,
      assets: manifestEntries,
    };
  }

  /**
   * Safely removes ONLY unreferenced temporary assets (`isTemporary: true`)
   * whose parent conversation or message no longer exists.
   * Requires explicit `confirmed: true`.
   */
  async cleanupUnreferencedTemporaryAssets(options = {}) {
    if (options.confirmed !== true) {
      throw new DatabaseError(
        'CONFIRMATION_REQUIRED',
        'Cleaning up unreferenced temporary media requires explicit confirmed: true.',
        { store: 'mediaAssets', operation: 'cleanup' }
      );
    }

    const [assets, conversations, messages] = await Promise.all([
      this.listAll(),
      this.db.getAll('conversations'),
      this.db.getAll('messages'),
    ]);

    const convIds = new Set(conversations.map((c) => c.id));
    const msgIds = new Set(messages.map((m) => m.id));

    const toRemove = assets.filter((a) => {
      if (a.isTemporary !== true) return false;
      const missingConv = !convIds.has(a.conversationId);
      const missingMsg = Boolean(a.messageId) && !msgIds.has(a.messageId);
      return missingConv || missingMsg;
    });

    if (toRemove.length === 0) {
      return { removedCount: 0, removedIds: [] };
    }

    await this.db.withTransaction('mediaAssets', 'readwrite', async (tx) => {
      const store = tx.objectStore('mediaAssets');
      for (const item of toRemove) {
        store.delete(item.id);
      }
    }, 'cleanupUnreferencedTemporaryAssets');

    return {
      removedCount: toRemove.length,
      removedIds: toRemove.map((a) => a.id),
    };
  }
}

export function createMediaManager(database = defaultDatabase) {
  return new MediaManager(database);
}

export default new MediaManager(defaultDatabase);
