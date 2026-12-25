/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/conversation-parser.js
 *
 * Pure, zero-DOM conversation parser and normalizer compatible with
 * SuperAIManagerDB (conversations, messages, mediaAssets stores).
 *
 * Preserves original order, timestamps, parent-child graphs, branches,
 * regenerations, edits, tool calls, attachments, multimodal blocks, and
 * safe metadata for unknown content types without inventing missing data
 * or marking incomplete conversations as complete.
 */

import { DatabaseError, assertNoSensitiveData, validateRecord } from './database.js';

export const DEFAULT_MAX_MESSAGES = 50000;
export const DEFAULT_MAX_TEXT_LENGTH = 2_000_000;
export const DEFAULT_MAX_RAW_DEPTH = 12;

const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);
const INCOMPLETE_STATUSES = new Set(['in_progress', 'unfinished', 'error', 'interrupted', 'cancelled', 'failed']);
const UNSAFE_MARKUP_RE = /<\s*script\b|javascript\s*:|on[a-z]+\s*=/i;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Escapes HTML special characters for safe downstream rendering or export.
 * Does not alter raw stored conversation text.
 */
export function escapeHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips null bytes and unsafe ASCII control characters while preserving
 * tabs, newlines, carriage returns, and standard Unicode text.
 */
export function sanitizePlainText(input, maxLength = DEFAULT_MAX_TEXT_LENGTH) {
  const str = typeof input === 'string' ? input : String(input ?? '');
  let cleaned = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0 || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      continue;
    }
    cleaned += str[i];
  }
  const truncated = cleaned.length > maxLength;
  return {
    text: truncated ? cleaned.slice(0, maxLength) : cleaned,
    truncated,
    hasUnsafeMarkupPattern: UNSAFE_MARKUP_RE.test(cleaned),
  };
}

/**
 * Normalizes Unix seconds, Unix milliseconds, or ISO date strings to
 * integer milliseconds. Returns null when missing or invalid — never invents timestamps.
 */
export function normalizeTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    // Heuristic: values < 1e12 represent Unix epoch seconds
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n >= 0 ? (n < 1e12 ? Math.round(n * 1000) : Math.round(n)) : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Deterministic, fast 32-bit FNV-1a hex digest for content change / duplicate detection.
 * Works identically in Node.js and all Chromium contexts without async crypto overhead.
 */
export function computeContentHash(input) {
  const str = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * Safely clones arbitrary metadata while enforcing nesting depth limits and
 * blocking circular references / prototype keys.
 */
function safeCloneBounded(value, maxDepth = DEFAULT_MAX_RAW_DEPTH, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') {
    return sanitizePlainText(value, 50_000).text;
  }
  if (t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t !== 'object') return String(value);

  if (depth >= maxDepth) {
    return '[max-depth-truncated]';
  }
  if (seen.has(value)) {
    return '[circular-ref]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => safeCloneBounded(item, maxDepth, depth + 1, seen));
  }

  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = safeCloneBounded(value[key], maxDepth, depth + 1, seen);
  }
  return out;
}

function normalizeRole(rawAuthorOrRole) {
  const rawRole =
    typeof rawAuthorOrRole === 'string'
      ? rawAuthorOrRole
      : isPlainObject(rawAuthorOrRole)
        ? rawAuthorOrRole.role
        : null;
  if (typeof rawRole !== 'string') return 'assistant';
  const lower = rawRole.trim().toLowerCase();
  if (VALID_ROLES.has(lower)) return lower;
  if (lower === 'function') return 'tool';
  return 'assistant';
}

function extractPointerId(pointer) {
  if (typeof pointer !== 'string') return null;
  const cleaned = pointer.trim();
  if (!cleaned) return null;
  return cleaned.replace(/^(file-service|sediment):\/\//i, '');
}

/**
 * Extracts normalized text, multimodal parts, attachment refs, and safe raw
 * metadata for unknown/unsupported content blocks without discarding anything.
 */
function parseMessageContent(rawContent, rawMetadata, conversationId, messageId, options) {
  const textParts = [];
  const mediaRefs = [];
  const unsupportedBlocks = [];
  let contentState = 'missing';
  let contentType = 'unknown';
  let truncated = false;
  let hasUnsafeMarkupPattern = false;

  const addText = (val) => {
    const s = sanitizePlainText(val, options.maxTextLength);
    if (s.truncated) truncated = true;
    if (s.hasUnsafeMarkupPattern) hasUnsafeMarkupPattern = true;
    textParts.push(s.text);
  };

  if (rawContent === undefined || rawContent === null) {
    contentState = 'missing';
  } else if (typeof rawContent === 'string') {
    contentType = 'text';
    contentState = rawContent.length === 0 ? 'empty' : 'present';
    addText(rawContent);
  } else if (isPlainObject(rawContent)) {
    contentType = typeof rawContent.content_type === 'string' ? rawContent.content_type : 'object';

    if (typeof rawContent.text === 'string') {
      contentState = rawContent.text.length === 0 ? 'empty' : 'present';
      addText(rawContent.text);
    }

    if (Array.isArray(rawContent.parts)) {
      if (rawContent.parts.length === 0 && textParts.length === 0) {
        contentState = 'empty';
      }
      for (let i = 0; i < rawContent.parts.length; i++) {
        const part = rawContent.parts[i];
        if (part === null || part === undefined) continue;
        if (typeof part === 'string') {
          if (part.length > 0 || contentState !== 'present') {
            contentState = part.length === 0 && textParts.length === 0 ? 'empty' : 'present';
          }
          addText(part);
        } else if (isPlainObject(part)) {
          const pType = typeof part.content_type === 'string' ? part.content_type : 'unknown_part';
          if (pType === 'image_asset_pointer' || part.asset_pointer) {
            contentState = 'present';
            const pointer = typeof part.asset_pointer === 'string' ? part.asset_pointer : null;
            const pointerId = extractPointerId(pointer) || `img_${i}`;
            const assetId = `media_${conversationId}_${messageId}_${computeContentHash(pointerId)}`;
            mediaRefs.push({
              id: assetId,
              conversationId,
              messageId,
              assetType: 'image',
              assetPointer: pointer,
              fileName: typeof part.name === 'string' ? sanitizePlainText(part.name, 255).text : null,
              mimeType: typeof part.mime_type === 'string' ? part.mime_type : 'image/*',
              sizeBytes: typeof part.size_bytes === 'number' && Number.isFinite(part.size_bytes) && part.size_bytes >= 0 ? part.size_bytes : null,
              width: typeof part.width === 'number' && Number.isFinite(part.width) ? part.width : null,
              height: typeof part.height === 'number' && Number.isFinite(part.height) ? part.height : null,
              sha256: typeof part.sha256 === 'string' ? part.sha256 : null,
              status: 'cataloged',
            });
          } else if (typeof part.text === 'string') {
            contentState = part.text.length === 0 && textParts.length === 0 ? 'empty' : 'present';
            addText(part.text);
          } else {
            contentState = 'present';
            unsupportedBlocks.push({
              index: i,
              contentType: pType,
              rawMeta: safeCloneBounded(part, options.maxRawDepth),
            });
          }
        } else {
          contentState = 'present';
          unsupportedBlocks.push({ index: i, contentType: typeof part, rawMeta: String(part) });
        }
      }
    } else if (typeof rawContent.text !== 'string') {
      // Non-standard object content (e.g., tether_quote, execution_output, custom plugin object)
      contentState = Object.keys(rawContent).length === 0 ? 'empty' : 'present';
      if (typeof rawContent.result === 'string') {
        addText(rawContent.result);
      } else if (typeof rawContent.summary === 'string') {
        addText(rawContent.summary);
      } else if (contentType !== 'object') {
        unsupportedBlocks.push({
          index: 0,
          contentType,
          rawMeta: safeCloneBounded(rawContent, options.maxRawDepth),
        });
      } else {
        unsupportedBlocks.push({
          index: 0,
          contentType: 'unknown_object',
          rawMeta: safeCloneBounded(rawContent, options.maxRawDepth),
        });
      }
    }
  } else {
    contentState = 'present';
    contentType = typeof rawContent;
    unsupportedBlocks.push({ index: 0, contentType, rawMeta: safeCloneBounded(rawContent, options.maxRawDepth) });
  }

  // Extract explicit metadata attachments (files, documents, audio, images)
  if (isPlainObject(rawMetadata) && Array.isArray(rawMetadata.attachments)) {
    for (let i = 0; i < rawMetadata.attachments.length; i++) {
      const att = rawMetadata.attachments[i];
      if (!isPlainObject(att)) continue;
      const attKey = typeof att.id === 'string' && att.id.trim() ? att.id.trim() : `att_${i}_${att.name ?? 'file'}`;
      const mimeType = typeof att.mimeType === 'string'
        ? att.mimeType
        : typeof att.mime_type === 'string'
          ? att.mime_type
          : 'application/octet-stream';
      const assetType = mimeType.startsWith('image/')
        ? 'image'
        : mimeType.startsWith('audio/')
          ? 'audio'
          : mimeType.startsWith('video/')
            ? 'video'
            : 'file';

      mediaRefs.push({
        id: `media_${conversationId}_${messageId}_${computeContentHash(attKey)}`,
        conversationId,
        messageId,
        assetType,
        assetPointer: typeof att.id === 'string' ? att.id : null,
        fileName: typeof att.name === 'string' ? sanitizePlainText(att.name, 255).text : null,
        mimeType,
        sizeBytes: typeof att.size === 'number' && Number.isFinite(att.size) && att.size >= 0 ? att.size : null,
        width: typeof att.width === 'number' && Number.isFinite(att.width) ? att.width : null,
        height: typeof att.height === 'number' && Number.isFinite(att.height) ? att.height : null,
        sha256: typeof att.sha256 === 'string' ? att.sha256 : null,
        status: 'cataloged',
      });
    }
  }

  const combinedText = textParts.length > 0 ? textParts.join('\n') : contentState === 'empty' ? '' : null;

  return {
    contentType,
    contentState,
    text: combinedText,
    mediaRefs,
    unsupportedBlocks,
    truncated,
    hasUnsafeMarkupPattern,
  };
}

function buildNormalizedMessage(rawNode, conversationId, options) {
  const rawMsg = isPlainObject(rawNode.message) ? rawNode.message : rawNode;
  const msgId = typeof rawMsg.id === 'string' && rawMsg.id.trim()
    ? rawMsg.id.trim()
    : typeof rawNode.id === 'string' && rawNode.id.trim()
      ? rawNode.id.trim()
      : null;

  if (!msgId) return null;

  const role = normalizeRole(rawMsg.author ?? rawMsg.role);
  const authorName =
    isPlainObject(rawMsg.author) && typeof rawMsg.author.name === 'string'
      ? sanitizePlainText(rawMsg.author.name, 128).text
      : typeof rawMsg.toolName === 'string'
        ? sanitizePlainText(rawMsg.toolName, 128).text
        : null;

  const rawMetadata = isPlainObject(rawMsg.metadata) ? rawMsg.metadata : null;
  const createTime = normalizeTimestamp(rawMsg.create_time ?? rawMsg.createTime);
  const updateTime = normalizeTimestamp(rawMsg.update_time ?? rawMsg.updateTime);

  const parsedContent = parseMessageContent(rawMsg.content, rawMetadata, conversationId, msgId, options);
  const status = typeof rawMsg.status === 'string' ? rawMsg.status.trim().toLowerCase() : null;
  const isToolMessage = role === 'tool' || Boolean(rawMsg.recipient && rawMsg.recipient !== 'all');
  const isEditedFlag = Boolean(
    rawMetadata && (rawMetadata.edited === true || rawMetadata.is_edited === true || typeof rawMetadata.edit_of === 'string')
  );

  const parentId =
    typeof rawNode.parent === 'string'
      ? rawNode.parent
      : typeof rawNode.parentId === 'string'
        ? rawNode.parentId
        : null;

  const rawChildren = Array.isArray(rawNode.children)
    ? rawNode.children
    : Array.isArray(rawNode.childrenIds)
      ? rawNode.childrenIds
      : [];
  const childrenIds = Array.from(new Set(rawChildren.filter((c) => typeof c === 'string' && c.trim())));

  const contentHash = computeContentHash({
    role,
    text: parsedContent.text,
    contentType: parsedContent.contentType,
    mediaCount: parsedContent.mediaRefs.length,
    unsupportedCount: parsedContent.unsupportedBlocks.length,
  });

  const message = {
    id: msgId,
    conversationId,
    parentId,
    childrenIds,
    role,
    authorName,
    content: parsedContent.text,
    contentState: parsedContent.contentState, // 'present' | 'empty' | 'missing'
    contentType: parsedContent.contentType,
    createTime, // null when missing — never invented
    updateTime,
    orderIndex: 0,
    branchId: 'main',
    isActiveBranch: true,
    isRegenerated: false,
    regenerationGroupId: null,
    regenerationIndex: 0,
    regenerationCount: 1,
    isEdited: isEditedFlag,
    editGroupId: rawMetadata && typeof rawMetadata.edit_of === 'string' ? rawMetadata.edit_of : null,
    editVersion: 0,
    isToolMessage,
    toolName: isToolMessage ? authorName || (typeof rawMsg.recipient === 'string' ? rawMsg.recipient : null) : null,
    status,
    endTurn: typeof rawMsg.end_turn === 'boolean' ? rawMsg.end_turn : typeof rawMsg.endTurn === 'boolean' ? rawMsg.endTurn : null,
    modelSlug: rawMetadata && typeof rawMetadata.model_slug === 'string' ? rawMetadata.model_slug : null,
    hasAttachments: parsedContent.mediaRefs.length > 0,
    mediaAssetIds: parsedContent.mediaRefs.map((m) => m.id),
    hasUnsupportedContent: parsedContent.unsupportedBlocks.length > 0,
    rawContentMeta: parsedContent.unsupportedBlocks.length > 0 ? parsedContent.unsupportedBlocks : null,
    isTruncated: parsedContent.truncated,
    hasUnsafeMarkupPattern: parsedContent.hasUnsafeMarkupPattern,
    contentHash,
  };

  return { message, mediaRefs: parsedContent.mediaRefs };
}

/**
 * Parses a raw conversation object (either node-`mapping` graph format or flat
 * `messages[]` array format) into normalized records ready for SuperAIManagerDB.
 */
export function parseConversation(rawInput, options = {}) {
  const maxMessages = typeof options.maxMessages === 'number' && options.maxMessages > 0 ? options.maxMessages : DEFAULT_MAX_MESSAGES;
  const maxTextLength = typeof options.maxTextLength === 'number' && options.maxTextLength > 0 ? options.maxTextLength : DEFAULT_MAX_TEXT_LENGTH;
  const maxRawDepth = typeof options.maxRawDepth === 'number' && options.maxRawDepth > 0 ? options.maxRawDepth : DEFAULT_MAX_RAW_DEPTH;
  const opts = { maxMessages, maxTextLength, maxRawDepth };

  if (!isPlainObject(rawInput)) {
    throw new DatabaseError('PARSER_INVALID_INPUT', 'Conversation input must be a plain object.', {
      operation: 'parseConversation',
    });
  }

  // Reject secret-bearing payloads immediately before parsing.
  assertNoSensitiveData(rawInput, 'conversation_parser');

  const rawId = rawInput.conversation_id ?? rawInput.id;
  if (typeof rawId !== 'string' || !rawId.trim()) {
    throw new DatabaseError('PARSER_INVALID_INPUT', 'Conversation must include a non-empty string id.', {
      operation: 'parseConversation',
    });
  }
  const conversationId = rawId.trim();

  const incompleteReasons = new Set();
  const warnings = [];
  const duplicates = [];

  if (rawInput.isIncomplete === true || rawInput.incomplete === true || rawInput.truncated === true) {
    incompleteReasons.add('EXPLICIT_INCOMPLETE_FLAG');
  }

  const rawTitle = rawInput.title;
  let title = '';
  let titleStatus = 'missing';
  if (typeof rawTitle === 'string') {
    const cleaned = sanitizePlainText(rawTitle, 300);
    if (cleaned.text.trim().length === 0) {
      titleStatus = 'empty';
      title = '';
    } else {
      titleStatus = 'present';
      title = cleaned.text.trim();
    }
  }

  const nodeMap = new Map();
  const rawOrderIds = [];
  let sourceFormat = 'unknown';
  let currentNodeId = typeof rawInput.current_node === 'string'
    ? rawInput.current_node
    : typeof rawInput.currentNodeId === 'string'
      ? rawInput.currentNodeId
      : null;

  if (isPlainObject(rawInput.mapping)) {
    sourceFormat = 'mapping';
    const keys = Object.keys(rawInput.mapping);
    if (keys.length > maxMessages) {
      incompleteReasons.add('TRUNCATED_PAYLOAD');
      warnings.push(`Message node count (${keys.length}) exceeded limit (${maxMessages}); truncated.`);
    }

    const sliceKeys = keys.slice(0, maxMessages);
    for (const key of sliceKeys) {
      const node = rawInput.mapping[key];
      if (!isPlainObject(node)) {
        warnings.push(`Skipped malformed mapping node "${key}".`);
        incompleteReasons.add('MALFORMED_NODE');
        continue;
      }
      const nodeId = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : key;
      if (nodeMap.has(nodeId)) {
        duplicates.push({ type: 'node_id', id: nodeId });
        continue;
      }
      nodeMap.set(nodeId, { ...node, id: nodeId });
      rawOrderIds.push(nodeId);
    }

    if (sliceKeys.length > 0 && currentNodeId && !nodeMap.has(currentNodeId)) {
      incompleteReasons.add('MISSING_CURRENT_NODE');
    }
  } else if (Array.isArray(rawInput.messages)) {
    sourceFormat = 'messages_array';
    if (rawInput.messages.length > maxMessages) {
      incompleteReasons.add('TRUNCATED_PAYLOAD');
      warnings.push(`Message count (${rawInput.messages.length}) exceeded limit (${maxMessages}); truncated.`);
    }

    const sliceMsgs = rawInput.messages.slice(0, maxMessages);
    let prevId = null;
    for (let i = 0; i < sliceMsgs.length; i++) {
      const item = sliceMsgs[i];
      if (!isPlainObject(item)) {
        warnings.push(`Skipped malformed message at index ${i}.`);
        incompleteReasons.add('MALFORMED_NODE');
        continue;
      }
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null;
      if (!id) {
        incompleteReasons.add('MISSING_MESSAGE_ID');
        warnings.push(`Message at index ${i} is missing an id.`);
        continue;
      }
      if (nodeMap.has(id)) {
        duplicates.push({ type: 'duplicate_message_id', id, index: i });
        continue;
      }
      let parentId;
      if (Object.hasOwn(item, 'parentId')) {
        parentId = typeof item.parentId === 'string' ? item.parentId : null;
      } else if (Object.hasOwn(item, 'parent')) {
        parentId = typeof item.parent === 'string' ? item.parent : null;
      } else {
        parentId = prevId;
      }
      nodeMap.set(id, {
        ...item,
        id,
        parent: parentId,
        children: Array.isArray(item.childrenIds)
          ? [...item.childrenIds]
          : Array.isArray(item.children)
            ? [...item.children]
            : [],
      });
      if (parentId && nodeMap.has(parentId)) {
        const pNode = nodeMap.get(parentId);
        if (!pNode.children.includes(id)) {
          pNode.children.push(id);
        }
      }
      rawOrderIds.push(id);
      prevId = id;
    }

    if (!currentNodeId && rawOrderIds.length > 0) {
      currentNodeId = rawOrderIds[rawOrderIds.length - 1];
    }
  } else {
    incompleteReasons.add('MISSING_MESSAGES_CONTAINER');
  }

  // Reconcile missing parent/child links and detect broken parent references.
  const structuralChildren = new Map();
  for (const [id, node] of nodeMap.entries()) {
    const kids = new Set(Array.isArray(node.children) ? node.children.filter((c) => typeof c === 'string') : []);
    structuralChildren.set(id, kids);
  }
  for (const [id, node] of nodeMap.entries()) {
    const pId = typeof node.parent === 'string' ? node.parent : typeof node.parentId === 'string' ? node.parentId : null;
    if (pId) {
      if (nodeMap.has(pId)) {
        structuralChildren.get(pId).add(id);
      } else {
        incompleteReasons.add('BROKEN_PARENT_LINK');
        warnings.push(`Node "${id}" references missing parent "${pId}".`);
      }
    }
  }

  // Compute active/current branch set by walking backwards from currentNodeId.
  const activeBranchSet = new Set();
  if (currentNodeId && nodeMap.has(currentNodeId)) {
    let cursor = currentNodeId;
    const guard = new Set();
    while (cursor && nodeMap.has(cursor)) {
      if (guard.has(cursor)) {
        incompleteReasons.add('CYCLE_DETECTED');
        break;
      }
      guard.add(cursor);
      activeBranchSet.add(cursor);
      const node = nodeMap.get(cursor);
      cursor = typeof node.parent === 'string' ? node.parent : typeof node.parentId === 'string' ? node.parentId : null;
    }
  }

  // Traverse nodes in deterministic topological order (roots -> children) to preserve order.
  const orderedIds = [];
  const visited = new Set();
  const inStack = new Set();

  const roots = rawOrderIds.filter((id) => {
    const n = nodeMap.get(id);
    const pId = typeof n.parent === 'string' ? n.parent : typeof n.parentId === 'string' ? n.parentId : null;
    return !pId || !nodeMap.has(pId);
  });

  // Iterative DFS prevents stack overflow on very large/deep conversations.
  for (const rootId of roots) {
    if (visited.has(rootId)) continue;
    const stack = [{ id: rootId, expanded: false }];
    while (stack.length > 0) {
      const frame = stack.pop();
      if (frame.expanded) {
        inStack.delete(frame.id);
        continue;
      }
      if (visited.has(frame.id)) continue;
      if (inStack.has(frame.id)) {
        incompleteReasons.add('CYCLE_DETECTED');
        continue;
      }
      visited.add(frame.id);
      inStack.add(frame.id);
      orderedIds.push(frame.id);
      stack.push({ id: frame.id, expanded: true });

      const kids = Array.from(structuralChildren.get(frame.id) ?? []).filter((kid) => nodeMap.has(kid));
      for (let i = kids.length - 1; i >= 0; i--) {
        if (inStack.has(kids[i])) {
          incompleteReasons.add('CYCLE_DETECTED');
        } else if (!visited.has(kids[i])) {
          stack.push({ id: kids[i], expanded: false });
        }
      }
    }
  }

  // Include any isolated cycle nodes not reached from roots.
  for (const id of rawOrderIds) {
    if (!visited.has(id)) {
      incompleteReasons.add('CYCLE_DETECTED');
      orderedIds.push(id);
      visited.add(id);
    }
  }

  // Build normalized message records & deduplicate media assets by ID.
  const messages = [];
  const mediaAssetsMap = new Map();
  const msgById = new Map();
  const seenContentHashes = new Map();
  let branchCounter = 0;
  const branchIdByNode = new Map();

  for (const nodeId of orderedIds) {
    const node = nodeMap.get(nodeId);
    const hasMessageObject = isPlainObject(node.message) || sourceFormat === 'messages_array';
    if (!hasMessageObject) {
      // Structural root node with message: null in ChatGPT-style mapping graphs is normal.
      continue;
    }

    const built = buildNormalizedMessage(
      { ...node, children: Array.from(structuralChildren.get(nodeId) ?? []) },
      conversationId,
      opts
    );
    if (!built) continue;

    const { message, mediaRefs } = built;
    message.orderIndex = messages.length;
    message.isActiveBranch = activeBranchSet.size === 0 ? true : activeBranchSet.has(nodeId);

    // Assign deterministic branch IDs
    if (message.isActiveBranch) {
      message.branchId = 'main';
      branchIdByNode.set(nodeId, 'main');
    } else {
      const parentBranch = message.parentId ? branchIdByNode.get(message.parentId) : null;
      if (parentBranch && parentBranch !== 'main') {
        message.branchId = parentBranch;
      } else {
        branchCounter += 1;
        message.branchId = `branch_${branchCounter}`;
      }
      branchIdByNode.set(nodeId, message.branchId);
    }

    // Track duplicate content under same parent & role
    const dupKey = `${message.role}|${message.parentId ?? 'root'}|${message.contentHash}`;
    if (seenContentHashes.has(dupKey)) {
      duplicates.push({
        type: 'duplicate_content',
        id: message.id,
        duplicateOf: seenContentHashes.get(dupKey),
      });
    } else {
      seenContentHashes.set(dupKey, message.id);
    }

    if (message.status && INCOMPLETE_STATUSES.has(message.status)) {
      incompleteReasons.add('MESSAGE_STATUS_INCOMPLETE');
    }
    if (message.isTruncated) {
      incompleteReasons.add('TRUNCATED_PAYLOAD');
    }

    for (const ref of mediaRefs) {
      if (!mediaAssetsMap.has(ref.id)) {
        mediaAssetsMap.set(ref.id, ref);
      }
    }

    messages.push(message);
    msgById.set(message.id, message);
  }

  // Detect regenerated assistant responses & edited user messages via shared parent siblings.
  const childrenByParent = new Map();
  for (const msg of messages) {
    const key = msg.parentId ?? '__ROOT__';
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key).push(msg);
  }

  let hasRegenerations = false;
  let hasEdits = false;
  let hasBranches = false;

  for (const [parentKey, siblings] of childrenByParent.entries()) {
    if (siblings.length > 1) {
      hasBranches = true;
      const assistantSiblings = siblings.filter((s) => s.role === 'assistant');
      if (assistantSiblings.length > 1) {
        hasRegenerations = true;
        assistantSiblings.forEach((s, idx) => {
          s.isRegenerated = true;
          s.regenerationGroupId = parentKey === '__ROOT__' ? conversationId : parentKey;
          s.regenerationIndex = idx;
          s.regenerationCount = assistantSiblings.length;
        });
      }

      const userSiblings = siblings.filter((s) => s.role === 'user');
      if (userSiblings.length > 1) {
        hasEdits = true;
        userSiblings.forEach((s, idx) => {
          s.isEdited = true;
          s.editGroupId = parentKey === '__ROOT__' ? conversationId : parentKey;
          s.editVersion = idx;
        });
      }
    }
  }

  if (messages.some((m) => m.isEdited)) hasEdits = true;

  // Check if active final assistant turn explicitly signals end_turn === false.
  if (messages.length > 0) {
    const activeMessages = messages.filter((m) => m.isActiveBranch);
    const lastActive = activeMessages[activeMessages.length - 1];
    if (lastActive && lastActive.role === 'assistant' && lastActive.endTurn === false) {
      incompleteReasons.add('MESSAGE_STATUS_INCOMPLETE');
    }
  }

  const branchIds = Array.from(new Set(messages.map((m) => m.branchId)));
  const mediaAssets = Array.from(mediaAssetsMap.values());
  const isIncomplete = incompleteReasons.size > 0;
  const syncStatus = isIncomplete ? 'incomplete' : 'complete';

  const createdAt = normalizeTimestamp(rawInput.create_time ?? rawInput.createTime);
  const updatedAt = normalizeTimestamp(rawInput.update_time ?? rawInput.updateTime);

  const convContentHash = computeContentHash({
    id: conversationId,
    title,
    messageHashes: messages.map((m) => `${m.id}:${m.contentHash}`),
  });

  const rawConversation = {
    id: conversationId,
    title,
    titleStatus,
    folderId: typeof rawInput.folderId === 'string' ? rawInput.folderId : null,
    isArchived: Boolean(rawInput.is_archived ?? rawInput.isArchived),
    isFavorite: Boolean(rawInput.isFavorite),
    isPinned: Boolean(rawInput.isPinned),
    createdAt: createdAt ?? undefined, // Let DB validator leave/default only when truly required
    updatedAt: updatedAt ?? undefined,
    sourceCreatedAt: createdAt, // Strict preserved timestamp (null if missing)
    sourceUpdatedAt: updatedAt, // Strict preserved timestamp (null if missing)
    currentNodeId,
    modelSlug: typeof rawInput.default_model_slug === 'string' ? rawInput.default_model_slug : null,
    sourceFormat,
    messageCount: messages.length,
    isEmpty: messages.length === 0,
    branchCount: Math.max(branchIds.length, messages.length > 0 ? 1 : 0),
    branchIds,
    hasBranches,
    hasRegenerations,
    hasEdits,
    hasToolMessages: messages.some((m) => m.isToolMessage),
    hasAttachments: mediaAssets.length > 0,
    hasMultimodal: messages.some((m) => m.contentType === 'multimodal_text' || m.hasAttachments),
    hasUnknownContent: messages.some((m) => m.hasUnsupportedContent),
    hasUnsafeMarkupPattern: messages.some((m) => m.hasUnsafeMarkupPattern),
    duplicateMessageCount: duplicates.length,
    incompleteReasons: Array.from(incompleteReasons),
    syncStatus,
    contentHash: convContentHash,
  };

  // Validate every record against the exact SuperAIManagerDB schema before returning.
  const conversation = validateRecord('conversations', rawConversation);
  const validatedMessages = messages.map((m) => validateRecord('messages', m));
  const validatedMediaAssets = mediaAssets.map((a) => validateRecord('mediaAssets', a));

  return {
    conversation,
    messages: validatedMessages,
    mediaAssets: validatedMediaAssets,
    meta: {
      isComplete: !isIncomplete,
      isEmpty: messages.length === 0,
      incompleteReasons: Array.from(incompleteReasons),
      duplicates,
      warnings,
      sourceFormat,
    },
  };
}

/**
 * Persists a parsed conversation bundle atomically into SuperAIManagerDB.
 * Respects database.js complete -> incomplete overwrite protection.
 */
export async function persistParsedConversation(database, parsed, options = {}) {
  if (!parsed || !parsed.conversation || !Array.isArray(parsed.messages)) {
    throw new DatabaseError('PARSER_INVALID_INPUT', 'Expected parsed conversation bundle.');
  }

  const validConv = validateRecord('conversations', parsed.conversation);
  const validMsgs = parsed.messages.map((m) => validateRecord('messages', m));
  const validMedia = (parsed.mediaAssets ?? []).map((a) => validateRecord('mediaAssets', a));

  await database.withTransaction(
    ['conversations', 'messages', 'mediaAssets'],
    'readwrite',
    async (tx) => {
      const convStore = tx.objectStore('conversations');
      const existing = await new Promise((resolve, reject) => {
        const req = convStore.get(validConv.id);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });

      if (
        existing &&
        existing.syncStatus === 'complete' &&
        (validConv.syncStatus === 'incomplete' || validConv.syncStatus === 'partial') &&
        !options.allowIncompleteDowngrade
      ) {
        throw new DatabaseError(
          'DB_INTEGRITY_GUARD',
          `Refused to overwrite complete conversation "${validConv.id}" with ${validConv.syncStatus} parsed data.`,
          { store: 'conversations', operation: 'persistParsedConversation' }
        );
      }

      const msgStore = tx.objectStore('messages');
      const mediaStore = tx.objectStore('mediaAssets');
      convStore.put(validConv);
      for (const m of validMsgs) msgStore.put(m);
      for (const a of validMedia) mediaStore.put(a);
    },
    'persistParsedConversation'
  );

  return {
    conversationId: validConv.id,
    messagesSaved: validMsgs.length,
    mediaAssetsSaved: validMedia.length,
    syncStatus: validConv.syncStatus,
  };
}

export default {
  parseConversation,
  persistParsedConversation,
  normalizeTimestamp,
  sanitizePlainText,
  escapeHtml,
  computeContentHash,
};
