/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/export-formats.js
 *
 * Pure, zero-DOM, offline-capable export serializers for JSON, HTML (escaped),
 * CSV (RFC 4180 + formula-injection guarded), TXT, and standards-compliant
 * binary PKZIP packages (STORE method with IEEE CRC-32 checksums).
 *
 * No external dependencies, network requests, or telemetry.
 */

import { DatabaseError } from './database.js';
import { escapeHtml } from './conversation-parser.js';
import { sanitizeExportFileName } from './media-manager.js';

export const EXPORT_SCHEMA_FORMAT = 'saim.export.v1';
export const EXPORT_SCHEMA_VERSION = 1;
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_ZIP_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MiB safety ceiling

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const UTF8_ENCODER = new TextEncoder();

// Precompute IEEE 802.3 CRC-32 table once
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function utf8ToBytes(str) {
  return UTF8_ENCODER.encode(String(str ?? ''));
}

/**
 * Sanitizes a filename safely for downloads and ZIP archives,
 * blocking path traversal, control bytes, and Windows reserved device names.
 */
export function sanitizeDownloadFileName(rawName, fallback = 'export.bin') {
  const cleaned = sanitizeExportFileName(rawName, fallback);
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    return `_${cleaned}`;
  }
  return cleaned;
}

/**
 * Sanitizes a multi-segment relative path inside a ZIP package.
 * Strictly forbids absolute paths, drive letters, and `..` traversal segments.
 */
export function sanitizeZipEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new DatabaseError('EXPORT_INVALID_PATH', 'ZIP entry path must be a non-empty string.');
  }
  let normalized = rawPath.trim().replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new DatabaseError('EXPORT_INVALID_PATH', `Absolute ZIP entry path rejected: "${rawPath}".`);
  }
  const rawSegments = normalized.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    throw new DatabaseError('EXPORT_INVALID_PATH', `Invalid empty ZIP entry path: "${rawPath}".`);
  }
  const safeSegments = rawSegments.map((seg) => {
    if (seg === '.' || seg === '..') {
      throw new DatabaseError('EXPORT_INVALID_PATH', `Path traversal segment rejected in ZIP path: "${rawPath}".`);
    }
    return sanitizeDownloadFileName(seg, 'entry');
  });
  return safeSegments.join('/');
}

/**
 * RFC 4180 CSV cell escaping with optional spreadsheet formula neutralization.
 */
export function csvEscapeCell(value, { neutralizeFormulas = true } = {}) {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'string' ? value : String(value);
  if (neutralizeFormulas && CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatIsoOrMissing(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) return null;
  try {
    return new Date(ts).toISOString();
  } catch {
    return null;
  }
}

function getDosDateTime(timestampMs = Date.now()) {
  const d = new Date(timestampMs);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Computes an honest completeness summary. Never reports complete: true if
 * any source conversation is incomplete/partial/pending/failed or if any
 * cataloged media asset is missing or unavailable.
 */
export function buildExportCompletenessSummary(dataset, mediaReport = null) {
  const conversations = Array.isArray(dataset.conversations) ? dataset.conversations : [];
  const messages = Array.isArray(dataset.messages) ? dataset.messages : [];
  const incompleteConversationIds = [];
  const incompleteReasons = [];

  for (const c of conversations) {
    if (c.syncStatus !== 'complete') {
      incompleteConversationIds.push(c.id);
      incompleteReasons.push(`Conversation "${c.id}" has syncStatus="${c.syncStatus ?? 'unknown'}".`);
    } else if (c.isIncomplete === true) {
      incompleteConversationIds.push(c.id);
      incompleteReasons.push(`Conversation "${c.id}" is flagged incomplete.`);
    }
  }

  const unavailableCount = mediaReport?.unavailableAssetIds?.length ?? 0;
  const missingCount = mediaReport?.missingPointerAssetIds?.length ?? 0;
  const referenceOnlyCount = mediaReport?.referenceOnlyAssetIds?.length ?? 0;
  const downloadedIncludedCount = mediaReport?.includedLocalFiles?.length ?? 0;

  if (unavailableCount > 0) {
    incompleteReasons.push(`${unavailableCount} media asset(s) marked unavailable or inaccessible.`);
  }
  if (missingCount > 0) {
    incompleteReasons.push(`${missingCount} media asset(s) have missing file/pointer references.`);
  }

  const isComplete = incompleteConversationIds.length === 0 && unavailableCount === 0 && missingCount === 0;

  return {
    isComplete,
    conversationCount: conversations.length,
    messageCount: messages.length,
    folderCount: Array.isArray(dataset.folders) ? dataset.folders.length : 0,
    tagCount: Array.isArray(dataset.tags) ? dataset.tags.length : 0,
    promptCount: Array.isArray(dataset.prompts) ? dataset.prompts.length : 0,
    promptHistoryCount: Array.isArray(dataset.promptHistory) ? dataset.promptHistory.length : 0,
    incompleteConversationIds,
    incompleteReasons,
    media: {
      totalAssets: mediaReport?.totalAssets ?? (Array.isArray(dataset.mediaAssets) ? dataset.mediaAssets.length : 0),
      downloadedIncludedCount,
      referenceOnlyCount,
      unavailableCount,
      missingCount,
    },
  };
}

/**
 * Serializes export dataset to structured local JSON (`saim.export.v1`).
 */
export function formatExportJson(dataset, options = {}) {
  const summary = options.summary ?? buildExportCompletenessSummary(dataset, options.mediaReport ?? null);
  const payload = {
    format: EXPORT_SCHEMA_FORMAT,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: options.exportedAt ?? Date.now(),
    complete: summary.isComplete,
    incompleteReasons: summary.incompleteReasons,
    selection: options.selection ?? {},
    summary,
    stores: {
      conversations: dataset.conversations ?? [],
      messages: dataset.messages ?? [],
      folders: dataset.folders ?? [],
      tags: dataset.tags ?? [],
      prompts: dataset.prompts ?? [],
      promptHistory: dataset.promptHistory ?? [],
      mediaAssets: dataset.mediaAssets ?? [],
      diagnostics: dataset.diagnostics ?? [],
    },
    mediaManifest: options.mediaManifest ?? null,
    mediaReport: options.mediaReport ?? null,
  };
  const space = options.pretty !== false ? 2 : 0;
  return JSON.stringify(payload, null, space);
}

/**
 * Serializes messages into an RFC 4180 CSV table preserving lineage, edits,
 * regenerations, branch state, tool metadata, and media references.
 */
export function formatExportCsv(dataset, options = {}) {
  const neutralizeFormulas = options.neutralizeFormulas !== false;
  const conversations = new Map((dataset.conversations ?? []).map((c) => [c.id, c]));
  const folders = new Map((dataset.folders ?? []).map((f) => [f.id, f]));
  const tags = new Map((dataset.tags ?? []).map((t) => [t.id, t]));
  const mediaByMsg = new Map();
  for (const a of dataset.mediaAssets ?? []) {
    if (!a.messageId) continue;
    if (!mediaByMsg.has(a.messageId)) mediaByMsg.set(a.messageId, []);
    mediaByMsg.get(a.messageId).push(a);
  }

  const headers = [
    'conversationId',
    'conversationTitle',
    'conversationSyncStatus',
    'conversationArchived',
    'folderName',
    'tagLabels',
    'messageId',
    'parentId',
    'orderIndex',
    'role',
    'branchId',
    'isActiveBranch',
    'isRegenerated',
    'isEdited',
    'createTimeMs',
    'createTimeIso',
    'timestampStatus',
    'contentStatus',
    'content',
    'toolName',
    'toolMetadata',
    'attachmentCount',
    'mediaReferences',
  ];

  const lines = [headers.map((h) => csvEscapeCell(h, { neutralizeFormulas: false })).join(',')];

  const sortedMessages = [...(dataset.messages ?? [])].sort((a, b) => {
    if (a.conversationId !== b.conversationId) {
      return String(a.conversationId).localeCompare(String(b.conversationId));
    }
    return (a.orderIndex ?? 0) - (b.orderIndex ?? 0);
  });

  for (const msg of sortedMessages) {
    const conv = conversations.get(msg.conversationId) ?? {};
    const folder = conv.folderId ? folders.get(conv.folderId) : null;
    const tagLabels = Array.isArray(conv.tagIds)
      ? conv.tagIds.map((tid) => tags.get(tid)?.label ?? tid).join('; ')
      : '';
    const msgMedia = mediaByMsg.get(msg.id) ?? [];
    const mediaRefs = msgMedia
      .map((a) => `${a.fileName || a.id} [${a.status}]`)
      .join('; ');
    const iso = formatIsoOrMissing(msg.createTime);
    const hasContent = typeof msg.content === 'string';
    const contentStatus = !hasContent ? 'missing' : msg.content.length === 0 ? 'empty' : 'present';
    const toolMeta = msg.toolMetadata ?? msg.rawMetadata?.tool ?? null;
    const attachmentCount = Array.isArray(msg.attachments) ? msg.attachments.length : msgMedia.length;

    const row = [
      msg.conversationId,
      conv.title ?? '',
      conv.syncStatus ?? 'unknown',
      Boolean(conv.isArchived),
      folder?.name ?? '',
      tagLabels,
      msg.id,
      msg.parentId ?? '',
      msg.orderIndex ?? 0,
      msg.role ?? 'unknown',
      msg.branchId ?? 'main',
      msg.isActiveBranch !== false,
      Boolean(msg.isRegenerated),
      Boolean(msg.isEdited),
      msg.createTime ?? '',
      iso ?? '',
      iso ? 'present' : 'missing',
      contentStatus,
      hasContent ? msg.content : '',
      msg.toolName ?? '',
      toolMeta ? JSON.stringify(toolMeta) : '',
      attachmentCount,
      mediaRefs,
    ];

    lines.push(row.map((cell) => csvEscapeCell(cell, { neutralizeFormulas })).join(','));
  }

  return lines.join('\r\n');
}

/**
 * Serializes export dataset into a self-contained, strictly HTML-escaped
 * offline HTML5 archive (zero scripts, zero external resources).
 */
export function formatExportHtml(dataset, options = {}) {
  const summary = options.summary ?? buildExportCompletenessSummary(dataset, options.mediaReport ?? null);
  const folders = new Map((dataset.folders ?? []).map((f) => [f.id, f]));
  const tags = new Map((dataset.tags ?? []).map((t) => [t.id, t]));
  const msgsByConv = new Map();
  for (const m of dataset.messages ?? []) {
    if (!msgsByConv.has(m.conversationId)) msgsByConv.set(m.conversationId, []);
    msgsByConv.get(m.conversationId).push(m);
  }
  const mediaByConv = new Map();
  for (const a of dataset.mediaAssets ?? []) {
    if (!mediaByConv.has(a.conversationId)) mediaByConv.set(a.conversationId, []);
    mediaByConv.get(a.conversationId).push(a);
  }

  const parts = [];
  parts.push('<!doctype html>');
  parts.push('<html lang="en"><head><meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  parts.push(`<title>${escapeHtml(options.title || 'Super AI Manager — Archive Export')}</title>`);
  parts.push(
    '<style>' +
      'body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#0f172a;background:#f8fafc}' +
      '.banner{border:1px solid #d97706;background:#fef3c7;color:#78350f;padding:.75rem 1rem;border-radius:6px;margin-bottom:1.5rem}' +
      '.banner.ok{border-color:#0d9488;background:#ccfbf1;color:#115e59}' +
      'article{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:1.25rem;margin-bottom:1.5rem}' +
      '.meta{font-size:.82rem;color:#475569;margin-bottom:1rem}' +
      '.msg{border-top:1px solid #e2e8f0;padding:.75rem 0}' +
      '.msg-head{font-size:.8rem;color:#334155;font-weight:600;margin-bottom:.25rem}' +
      '.msg-alt{opacity:.82;border-left:2px solid #94a3b8;padding-left:.75rem}' +
      'pre{white-space:pre-wrap;word-break:break-word;margin:.25rem 0 0;font-family:ui-monospace,monospace;font-size:.88rem}' +
      '.media-list{font-size:.82rem;color:#475569;margin-top:.75rem;padding-top:.5rem;border-top:1px dashed #cbd5e1}' +
      '</style></head><body>'
  );

  parts.push(`<h1>${escapeHtml(options.title || 'Super AI Manager — Archive Export')}</h1>`);
  parts.push(
    `<p class="meta">Exported: ${escapeHtml(formatIsoOrMissing(options.exportedAt ?? Date.now()) ?? 'unknown')}` +
      ` · Conversations: ${summary.conversationCount}` +
      ` · Messages: ${summary.messageCount}` +
      ` · Prompts: ${summary.promptCount}</p>`
  );

  if (summary.isComplete) {
    parts.push('<div class="banner ok">All exported records and media checks reported complete.</div>');
  } else {
    parts.push('<div class="banner"><strong>Incomplete export notice:</strong><ul>');
    for (const reason of summary.incompleteReasons) {
      parts.push(`<li>${escapeHtml(reason)}</li>`);
    }
    parts.push('</ul></div>');
  }

  for (const conv of dataset.conversations ?? []) {
    const folder = conv.folderId ? folders.get(conv.folderId) : null;
    const tagList = Array.isArray(conv.tagIds) ? conv.tagIds.map((tid) => tags.get(tid)?.label ?? tid) : [];
    const convMsgs = (msgsByConv.get(conv.id) ?? []).sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
    const convMedia = mediaByConv.get(conv.id) ?? [];

    parts.push(`<article data-conversation-id="${escapeHtml(conv.id)}">`);
    parts.push(`<h2>${escapeHtml(conv.title || 'Untitled conversation')}</h2>`);
    parts.push(
      `<div class="meta">ID: <code>${escapeHtml(conv.id)}</code>` +
        ` · Status: ${escapeHtml(conv.syncStatus ?? 'unknown')}` +
        ` · Archived: ${conv.isArchived ? 'yes' : 'no'}` +
        (folder ? ` · Folder: ${escapeHtml(folder.name)}` : ' · Folder: Unfiled') +
        (tagList.length > 0 ? ` · Tags: ${escapeHtml(tagList.join(', '))}` : '') +
        (conv.modelSlug ? ` · Model: ${escapeHtml(conv.modelSlug)}` : '') +
        '</div>'
    );

    if (convMsgs.length === 0) {
      parts.push('<p class="meta"><em>No messages available for this conversation.</em></p>');
    } else {
      for (const m of convMsgs) {
        const flags = [];
        if (m.isActiveBranch === false) flags.push('alt branch');
        if (m.isRegenerated) flags.push('regenerated');
        if (m.isEdited) flags.push('edited');
        if (m.toolName) flags.push(`tool:${m.toolName}`);
        const tsLabel = formatIsoOrMissing(m.createTime) ?? 'timestamp missing';
        const contentDisplay =
          typeof m.content !== 'string'
            ? '[content missing]'
            : m.content.length === 0
              ? '[empty content]'
              : m.content;

        parts.push(`<div class="msg${m.isActiveBranch === false ? ' msg-alt' : ''}">`);
        parts.push(
          `<div class="msg-head">${escapeHtml(m.role ?? 'unknown')} · #${m.orderIndex ?? 0}` +
            ` · ${escapeHtml(tsLabel)}` +
            (flags.length > 0 ? ` · ${escapeHtml(flags.join(', '))}` : '') +
            '</div>'
        );
        parts.push(`<pre>${escapeHtml(contentDisplay)}</pre>`);
        parts.push('</div>');
      }
    }

    if (convMedia.length > 0) {
      parts.push('<div class="media-list"><strong>Media References:</strong><ul>');
      for (const a of convMedia) {
        parts.push(
          `<li>${escapeHtml(a.fileName || a.id)} (${escapeHtml(a.mimeType || 'unknown')}) — ` +
            `status: ${escapeHtml(a.status || 'unknown')}` +
            (a.availabilityNote ? ` · ${escapeHtml(a.availabilityNote)}` : '') +
            '</li>'
        );
      }
      parts.push('</ul></div>');
    }

    parts.push('</article>');
  }

  if (Array.isArray(dataset.prompts) && dataset.prompts.length > 0) {
    parts.push('<section><h2>Prompt Library</h2>');
    for (const p of dataset.prompts) {
      parts.push('<article>');
      parts.push(`<h3>${escapeHtml(p.title || 'Untitled prompt')}</h3>`);
      parts.push(
        `<div class="meta">Category: ${escapeHtml(p.category || 'General')}` +
          (Array.isArray(p.tags) && p.tags.length > 0 ? ` · Tags: ${escapeHtml(p.tags.join(', '))}` : '') +
          (p.isChain ? ' · Chain prompt' : '') +
          '</div>'
      );
      parts.push(`<pre>${escapeHtml(p.content || '')}</pre>`);
      parts.push('</article>');
    }
    parts.push('</section>');
  }

  parts.push('</body></html>');
  return parts.join('\n');
}

/**
 * Serializes export dataset into clean readable plain text preserving
 * metadata, timestamps, branches, edits, regenerations, tool info, and media notes.
 */
export function formatExportTxt(dataset, options = {}) {
  const summary = options.summary ?? buildExportCompletenessSummary(dataset, options.mediaReport ?? null);
  const folders = new Map((dataset.folders ?? []).map((f) => [f.id, f]));
  const tags = new Map((dataset.tags ?? []).map((t) => [t.id, t]));
  const msgsByConv = new Map();
  for (const m of dataset.messages ?? []) {
    if (!msgsByConv.has(m.conversationId)) msgsByConv.set(m.conversationId, []);
    msgsByConv.get(m.conversationId).push(m);
  }
  const mediaByConv = new Map();
  for (const a of dataset.mediaAssets ?? []) {
    if (!mediaByConv.has(a.conversationId)) mediaByConv.set(a.conversationId, []);
    mediaByConv.get(a.conversationId).push(a);
  }

  const lines = [
    'Super AI Manager — Archive Export',
    `Exported: ${formatIsoOrMissing(options.exportedAt ?? Date.now()) ?? 'unknown'}`,
    `Completeness: ${summary.isComplete ? 'COMPLETE' : 'INCOMPLETE'}`,
    `Conversations: ${summary.conversationCount} | Messages: ${summary.messageCount} | Prompts: ${summary.promptCount}`,
  ];
  if (!summary.isComplete) {
    lines.push('Warnings:');
    for (const reason of summary.incompleteReasons) {
      lines.push(`  - ${reason}`);
    }
  }
  lines.push('');

  for (const conv of dataset.conversations ?? []) {
    const folder = conv.folderId ? folders.get(conv.folderId) : null;
    const tagList = Array.isArray(conv.tagIds) ? conv.tagIds.map((tid) => tags.get(tid)?.label ?? tid) : [];
    const convMsgs = (msgsByConv.get(conv.id) ?? []).sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
    const convMedia = mediaByConv.get(conv.id) ?? [];

    lines.push('='.repeat(72));
    lines.push(`TITLE: ${conv.title || 'Untitled conversation'}`);
    lines.push(`ID: ${conv.id} | STATUS: ${conv.syncStatus ?? 'unknown'} | ARCHIVED: ${conv.isArchived ? 'yes' : 'no'}`);
    lines.push(`FOLDER: ${folder?.name ?? 'Unfiled'} | TAGS: ${tagList.length ? tagList.join(', ') : '(none)'}`);
    lines.push('-'.repeat(72));

    if (convMsgs.length === 0) {
      lines.push('[No messages available]');
    } else {
      for (const m of convMsgs) {
        const flags = [];
        if (m.isActiveBranch === false) flags.push('alt-branch');
        if (m.isRegenerated) flags.push('regenerated');
        if (m.isEdited) flags.push('edited');
        if (m.toolName) flags.push(`tool:${m.toolName}`);
        const tsLabel = formatIsoOrMissing(m.createTime) ?? 'missing';
        const body = typeof m.content !== 'string' ? '[content missing]' : m.content.length === 0 ? '[empty content]' : m.content;
        lines.push(`[#${m.orderIndex ?? 0} ${String(m.role ?? 'unknown').toUpperCase()} | ${tsLabel}${flags.length ? ` | ${flags.join(', ')}` : ''}]`);
        lines.push(body);
        lines.push('');
      }
    }

    if (convMedia.length > 0) {
      lines.push('MEDIA REFERENCES:');
      for (const a of convMedia) {
        lines.push(`  - ${a.fileName || a.id} (${a.mimeType || 'unknown'}) [${a.status}]${a.availabilityNote ? ` — ${a.availabilityNote}` : ''}`);
      }
      lines.push('');
    }
  }

  if (Array.isArray(dataset.prompts) && dataset.prompts.length > 0) {
    lines.push('='.repeat(72));
    lines.push('PROMPT LIBRARY');
    lines.push('='.repeat(72));
    for (const p of dataset.prompts) {
      lines.push(`## ${p.title || 'Untitled prompt'} [${p.category || 'General'}]`);
      if (p.content) lines.push(p.content);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Builds a valid, standards-compliant uncompressed PKZIP binary archive (Uint8Array).
 * Uses STORE method (0), UTF-8 filenames (flag 0x0800), and IEEE CRC-32 checksums.
 */
export function createZipArchive(rawEntries, options = {}) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new DatabaseError('EXPORT_INVALID_INPUT', 'ZIP archive requires at least one entry.');
  }
  if (rawEntries.length > MAX_ZIP_ENTRIES) {
    throw new DatabaseError('EXPORT_LIMIT_EXCEEDED', `ZIP entry count (${rawEntries.length}) exceeds limit (${MAX_ZIP_ENTRIES}).`);
  }

  const { dosTime, dosDate } = getDosDateTime(options.timestamp ?? Date.now());
  const seenPaths = new Set();
  const prepared = [];
  let totalPayloadBytes = 0;

  for (const entry of rawEntries) {
    const entryPath = sanitizeZipEntryPath(entry.path);
    if (seenPaths.has(entryPath)) {
      throw new DatabaseError('EXPORT_DUPLICATE_PATH', `Duplicate ZIP entry path "${entryPath}".`);
    }
    seenPaths.add(entryPath);

    let dataBytes;
    if (entry.data instanceof Uint8Array) {
      dataBytes = entry.data;
    } else if (typeof entry.data === 'string') {
      dataBytes = utf8ToBytes(entry.data);
    } else if (entry.data instanceof ArrayBuffer) {
      dataBytes = new Uint8Array(entry.data);
    } else {
      throw new DatabaseError('EXPORT_INVALID_INPUT', `ZIP entry "${entryPath}" data must be string, Uint8Array, or ArrayBuffer.`);
    }

    totalPayloadBytes += dataBytes.length;
    if (totalPayloadBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new DatabaseError('EXPORT_LIMIT_EXCEEDED', `ZIP total size exceeds limit (${MAX_ZIP_TOTAL_BYTES} bytes).`);
    }

    const nameBytes = utf8ToBytes(entryPath);
    prepared.push({
      nameBytes,
      dataBytes,
      crc: crc32(dataBytes),
      offset: 0,
    });
  }

  // Compute exact total byte size
  let localTotal = 0;
  let cdTotal = 0;
  for (const item of prepared) {
    localTotal += 30 + item.nameBytes.length + item.dataBytes.length;
    cdTotal += 46 + item.nameBytes.length;
  }
  const eocdSize = 22;
  const output = new Uint8Array(localTotal + cdTotal + eocdSize);
  const view = new DataView(output.buffer);

  // Write local file records
  let offset = 0;
  for (const item of prepared) {
    item.offset = offset;
    view.setUint32(offset, 0x04034b50, true); // Local file header signature
    view.setUint16(offset + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(offset + 6, 0x0800, true); // General purpose bit flag: UTF-8
    view.setUint16(offset + 8, 0, true); // Compression method: STORE (0)
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.dataBytes.length, true); // Compressed size
    view.setUint32(offset + 22, item.dataBytes.length, true); // Uncompressed size
    view.setUint16(offset + 26, item.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true); // Extra field length
    offset += 30;
    output.set(item.nameBytes, offset);
    offset += item.nameBytes.length;
    output.set(item.dataBytes, offset);
    offset += item.dataBytes.length;
  }

  // Write central directory
  const cdOffset = offset;
  for (const item of prepared) {
    view.setUint32(offset, 0x02014b50, true); // Central directory signature
    view.setUint16(offset + 4, 20, true); // Version made by
    view.setUint16(offset + 6, 20, true); // Version needed
    view.setUint16(offset + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(offset + 10, 0, true); // STORE
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.dataBytes.length, true);
    view.setUint32(offset + 24, item.dataBytes.length, true);
    view.setUint16(offset + 28, item.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true); // Extra length
    view.setUint16(offset + 32, 0, true); // File comment length
    view.setUint16(offset + 34, 0, true); // Disk number start
    view.setUint16(offset + 36, 0, true); // Internal file attributes
    view.setUint32(offset + 38, 0, true); // External file attributes
    view.setUint32(offset + 42, item.offset, true); // Relative offset of local header
    offset += 46;
    output.set(item.nameBytes, offset);
    offset += item.nameBytes.length;
  }

  // Write End of Central Directory record
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 4, 0, true); // Disk number
  view.setUint16(offset + 6, 0, true); // CD disk number
  view.setUint16(offset + 8, prepared.length, true); // Entries on this disk
  view.setUint16(offset + 10, prepared.length, true); // Total entries
  view.setUint32(offset + 12, cdTotal, true); // CD size
  view.setUint32(offset + 16, cdOffset, true); // CD offset
  view.setUint16(offset + 20, 0, true); // Comment length

  return output;
}

/**
 * Lightweight local ZIP inspector used by tests and diagnostics to verify
 * generated archives without relying on external unzip binaries.
 */
export function inspectZipArchive(zipBytes) {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.length < 22) {
    throw new DatabaseError('EXPORT_INVALID_ZIP', 'Invalid ZIP byte buffer.');
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let offset = 0;

  while (offset + 30 <= zipBytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const crc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const uncompSize = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const path = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    const data = zipBytes.subarray(dataStart, dataStart + compSize);
    const computedCrc = crc32(data);
    if (computedCrc !== crc) {
      throw new DatabaseError('EXPORT_CORRUPT_ZIP', `CRC mismatch for ZIP entry "${path}".`);
    }
    entries.push({ path, size: uncompSize, crc, data });
    offset = dataStart + compSize;
  }

  return entries;
}
