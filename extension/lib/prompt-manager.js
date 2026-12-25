/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/prompt-manager.js
 *
 * Local-first Prompt Studio engine backed strictly by the existing
 * `prompts` and `promptHistory` stores in SuperAIManagerDB.
 *
 * Provides validated prompt CRUD, duplicate protection, category/tag
 * organization, favorites/pinning, safe zero-eval {{variable}} extraction
 * and rendering, bounded prompt history with reversible version restore,
 * and explicit user-initiated composer payload preparation (never auto-sends).
 */

import defaultDatabase, {
  DatabaseError,
  assertNoSensitiveData,
  normalizeSlug,
  validateRecord,
} from './database.js';
import defaultSettings from './settings.js';
import { escapeHtml, sanitizePlainText } from './conversation-parser.js';

export const DEFAULT_PROMPT_PAGE_SIZE = 50;
export const MAX_PROMPT_PAGE_SIZE = 500;
export const DEFAULT_MAX_PROMPT_HISTORY = 250;
export const MIN_PROMPT_HISTORY_CAP = 10;
export const MAX_PROMPT_HISTORY_CAP = 5000;

export const MAX_TITLE_LENGTH = 160;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_CONTENT_LENGTH = 100_000;
export const MAX_COMPOSER_TEXT_LENGTH = 50_000;
export const MAX_TAGS_PER_PROMPT = 25;
export const MAX_TAG_LENGTH = 48;
export const MAX_CHAIN_STEPS = 50;
export const MAX_VARIABLE_VALUE_LENGTH = 20_000;

const VALID_VARIABLE_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;
const TOKEN_SCAN_RE = /\{\{([^{}]*)\}\}/g;
const FORBIDDEN_VARIABLE_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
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
const UNSAFE_TEXT_PATTERN_RE = /<\s*script\b|javascript\s*:|on[a-z]+\s*=|\$\(|\beval\s*\(|`[^`]*`/i;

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

function assertNonEmptyId(val, label = 'id') {
  if (typeof val !== 'string' || !val.trim()) {
    throw new DatabaseError('PROMPT_INVALID_ID', `Valid non-empty string "${label}" is required.`, {
      store: 'prompts',
    });
  }
  return val.trim();
}

function normalizeTextField(raw, fieldName, { required = false, maxLength = 200, collapseWhitespace = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', `${fieldName} is required.`, { store: 'prompts' });
    }
    return '';
  }
  if (typeof raw !== 'string') {
    throw new DatabaseError('PROMPT_INVALID_INPUT', `${fieldName} must be a string.`, { store: 'prompts' });
  }
  const cleaned = sanitizePlainText(raw, maxLength + 1);
  let text = collapseWhitespace ? cleaned.text.trim().replace(/\s+/g, ' ') : cleaned.text;
  if (required && !text.trim()) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', `${fieldName} cannot be empty.`, { store: 'prompts' });
  }
  if (cleaned.truncated || text.length > maxLength) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', `${fieldName} cannot exceed ${maxLength} characters.`, {
      store: 'prompts',
    });
  }
  return text;
}

function normalizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return [];
  if (!Array.isArray(rawTags)) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', 'tags must be an array of strings.', { store: 'prompts' });
  }
  if (rawTags.length > MAX_TAGS_PER_PROMPT) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', `A prompt cannot have more than ${MAX_TAGS_PER_PROMPT} tags.`, {
      store: 'prompts',
    });
  }
  const out = [];
  const seen = new Set();
  for (const raw of rawTags) {
    if (typeof raw !== 'string') {
      throw new DatabaseError('PROMPT_INVALID_INPUT', 'Every tag must be a string.', { store: 'prompts' });
    }
    const label = sanitizePlainText(raw, MAX_TAG_LENGTH + 1).text.trim().replace(/\s+/g, ' ');
    if (!label) continue;
    if (label.length > MAX_TAG_LENGTH) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', `Tag "${label.slice(0, 20)}..." exceeds ${MAX_TAG_LENGTH} characters.`, {
        store: 'prompts',
      });
    }
    const slug = normalizeSlug(label);
    if (!slug) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', `Tag "${label}" must contain alphanumeric characters.`, {
        store: 'prompts',
      });
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(label);
    }
  }
  return out;
}

function normalizeChainSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', 'Chain prompts require a non-empty steps array.', {
      store: 'prompts',
    });
  }
  if (rawSteps.length > MAX_CHAIN_STEPS) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', `A prompt chain cannot exceed ${MAX_CHAIN_STEPS} steps.`, {
      store: 'prompts',
    });
  }
  return rawSteps.map((step, idx) => {
    if (!isPlainObject(step)) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', `Chain step at index ${idx} must be a plain object.`, {
        store: 'prompts',
      });
    }
    assertNoSensitiveData(step, 'prompts');
    return {
      id: typeof step.id === 'string' && step.id.trim() ? step.id.trim() : makeId('stp'),
      title: normalizeTextField(step.title ?? `Step ${idx + 1}`, `steps[${idx}].title`, {
        required: true,
        maxLength: MAX_TITLE_LENGTH,
        collapseWhitespace: true,
      }),
      content: normalizeTextField(step.content, `steps[${idx}].content`, {
        required: true,
        maxLength: MAX_CONTENT_LENGTH,
      }),
      orderIndex: idx,
    };
  });
}

function normalizeVariableKey(name) {
  return String(name ?? '').trim();
}

/**
 * Validates a single template variable name. Never permits expressions,
 * whitespace, prototype pollution keys, or credential-like names.
 */
export function validateVariableName(rawName) {
  if (typeof rawName !== 'string') {
    return { valid: false, reason: 'Variable name must be a string.' };
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Variable name cannot be empty.' };
  }
  if (!VALID_VARIABLE_NAME_RE.test(trimmed)) {
    return {
      valid: false,
      reason: `Invalid variable name "${trimmed}". Use letters, numbers, "_", ".", or "-" (starting with a letter or "_").`,
    };
  }
  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (FORBIDDEN_VARIABLE_NAMES.has(trimmed.toLowerCase()) || FORBIDDEN_VARIABLE_NAMES.has(normalized)) {
    return {
      valid: false,
      reason: `Variable name "${trimmed}" is reserved or forbidden for security reasons.`,
    };
  }
  return { valid: true, name: trimmed };
}

/**
 * Automatically detects and extracts unique {{variable}} placeholders from
 * plain text using strict regex scanning (zero code execution).
 */
export function extractVariables(content, options = {}) {
  const text = typeof content === 'string' ? content : '';
  const variables = [];
  const seenValid = new Set();
  const invalidVariables = [];
  const seenInvalid = new Set();

  TOKEN_SCAN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_SCAN_RE.exec(text)) !== null) {
    const rawToken = match[1];
    const check = validateVariableName(rawToken);
    if (check.valid) {
      if (!seenValid.has(check.name)) {
        seenValid.add(check.name);
        variables.push(check.name);
      }
    } else {
      const label = rawToken.trim() || '(empty)';
      if (!seenInvalid.has(label)) {
        seenInvalid.add(label);
        invalidVariables.push({ token: match[0], raw: label, reason: check.reason });
      }
    }
  }

  if (options.strict === true && invalidVariables.length > 0) {
    throw new DatabaseError(
      'PROMPT_INVALID_VARIABLE',
      `Invalid prompt variable placeholder "${invalidVariables[0].token}": ${invalidVariables[0].reason}`,
      { store: 'prompts', details: { invalidVariables } }
    );
  }

  return { variables, invalidVariables };
}

function extractVariablesFromPromptLike(promptLike, strict = false) {
  const parts = [];
  if (typeof promptLike.content === 'string') parts.push(promptLike.content);
  if (promptLike.isChain && Array.isArray(promptLike.steps)) {
    for (const s of promptLike.steps) {
      if (s && typeof s.content === 'string') parts.push(s.content);
    }
  }
  return extractVariables(parts.join('\n'), { strict });
}

/**
 * Safely renders {{variable}} placeholders as literal plain text in a single pass.
 * - Never executes JS, HTML, shell commands, or expressions.
 * - Never re-interpolates user-provided values containing {{other}} markers.
 * - Blocks credential-like keys in variableValues via assertNoSensitiveData.
 */
export function renderPromptContent(content, variableValues = {}, options = {}) {
  const template = typeof content === 'string' ? content : '';
  if (!isPlainObject(variableValues)) {
    throw new DatabaseError('PROMPT_INVALID_INPUT', 'variableValues must be a plain object.', {
      store: 'prompts',
    });
  }
  assertNoSensitiveData(variableValues, 'prompts');

  const { variables, invalidVariables } = extractVariables(template, {
    strict: options.strictVariables === true,
  });

  const cleanValues = Object.create(null);
  let hasUnsafeInputPattern = false;
  const providedKeys = Object.keys(variableValues);

  for (const key of providedKeys) {
    const check = validateVariableName(key);
    if (!check.valid) {
      throw new DatabaseError('PROMPT_INVALID_VARIABLE', check.reason, { store: 'prompts' });
    }
    const rawVal = variableValues[key];
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
      throw new DatabaseError(
        'PROMPT_INVALID_INPUT',
        `Value for variable "${key}" must be a string, number, or boolean.`,
        { store: 'prompts' }
      );
    }
    const strVal = sanitizePlainText(String(rawVal), MAX_VARIABLE_VALUE_LENGTH + 1);
    if (strVal.truncated || strVal.text.length > MAX_VARIABLE_VALUE_LENGTH) {
      throw new DatabaseError(
        'PROMPT_INVALID_INPUT',
        `Value for variable "${key}" exceeds ${MAX_VARIABLE_VALUE_LENGTH} characters.`,
        { store: 'prompts' }
      );
    }
    if (UNSAFE_TEXT_PATTERN_RE.test(strVal.text)) {
      hasUnsafeInputPattern = true;
    }
    cleanValues[check.name] = strVal.text;
  }

  const missingSet = new Set();
  const renderedText = template.replace(TOKEN_SCAN_RE, (fullMatch, rawName) => {
    const key = normalizeVariableKey(rawName);
    const check = validateVariableName(key);
    if (!check.valid) {
      // Leave malformed placeholders untouched as inert plain text
      return fullMatch;
    }
    if (Object.prototype.hasOwnProperty.call(cleanValues, check.name)) {
      return cleanValues[check.name];
    }
    missingSet.add(check.name);
    return options.preserveMissing !== false ? fullMatch : '';
  });

  const missingVariables = Array.from(missingSet);
  const previewHtml = escapeHtml(renderedText);

  if (options.requireAllVariables === true && missingVariables.length > 0) {
    throw new DatabaseError(
      'PROMPT_MISSING_VARIABLES',
      `Missing required prompt variables: ${missingVariables.join(', ')}.`,
      { store: 'prompts', details: { missingVariables } }
    );
  }

  return {
    renderedText,
    previewHtml,
    variables,
    missingVariables,
    invalidVariables,
    providedKeys,
    hasUnsafeInputPattern,
  };
}

function buildHistoryEntry(prompt, action, extras = {}) {
  const now = typeof extras.usedAt === 'number' && Number.isFinite(extras.usedAt) ? extras.usedAt : Date.now();
  return {
    id: makeId('ph'),
    promptId: prompt.id,
    action,
    usedAt: now,
    version: typeof prompt.version === 'number' ? prompt.version : 1,
    title: prompt.title,
    content: prompt.content ?? '',
    category: prompt.category ?? 'General',
    tags: Array.isArray(prompt.tags) ? [...prompt.tags] : [],
    isChain: Boolean(prompt.isChain),
    steps: prompt.isChain && Array.isArray(prompt.steps) ? prompt.steps.map((s) => ({ ...s })) : [],
    variables: Array.isArray(prompt.variables) ? [...prompt.variables] : [],
    variableValues: extras.variableValues ? { ...extras.variableValues } : null,
    targetConversationId:
      typeof extras.targetConversationId === 'string' && extras.targetConversationId.trim()
        ? extras.targetConversationId.trim()
        : null,
    restoredFromHistoryId:
      typeof extras.restoredFromHistoryId === 'string' && extras.restoredFromHistoryId.trim()
        ? extras.restoredFromHistoryId.trim()
        : null,
  };
}

export class PromptManager {
  constructor(database = defaultDatabase, settingsManager = defaultSettings) {
    this.db = database;
    this.settings = settingsManager;
  }

  async _resolveHistoryLimit(overrideCap) {
    if (typeof overrideCap === 'number' && Number.isInteger(overrideCap) && overrideCap > 0) {
      return Math.max(1, Math.min(MAX_PROMPT_HISTORY_CAP, overrideCap));
    }
    try {
      if (this.settings && typeof this.settings.getSetting === 'function') {
        const val = await this.settings.getSetting('privacy', 'maxPromptHistory');
        if (typeof val === 'number' && Number.isInteger(val)) {
          return Math.max(MIN_PROMPT_HISTORY_CAP, Math.min(MAX_PROMPT_HISTORY_CAP, val));
        }
      }
    } catch {
      // Fall back to safe default when settings store is unavailable
    }
    return DEFAULT_MAX_PROMPT_HISTORY;
  }

  async _pruneHistoryInTx(histStore, maxEntries) {
    const all = await runReq(histStore.getAll());
    if (!Array.isArray(all) || all.length <= maxEntries) return 0;

    all.sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0) || b.id.localeCompare(a.id));
    const toRemove = all.slice(maxEntries);
    for (const item of toRemove) {
      histStore.delete(item.id);
    }
    return toRemove.length;
  }

  // -------------------- Prompt CRUD --------------------

  async createPrompt(input = {}, options = {}) {
    if (!isPlainObject(input)) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', 'Prompt input must be a plain object.', {
        store: 'prompts',
      });
    }
    assertNoSensitiveData(input, 'prompts');

    const title = normalizeTextField(input.title, 'Prompt title', {
      required: true,
      maxLength: MAX_TITLE_LENGTH,
      collapseWhitespace: true,
    });
    const description = normalizeTextField(input.description, 'Prompt description', {
      required: false,
      maxLength: MAX_DESCRIPTION_LENGTH,
    });
    const categoryRaw = input.category === undefined || input.category === null || input.category === ''
      ? 'General'
      : normalizeTextField(input.category, 'Prompt category', {
          required: true,
          maxLength: MAX_CATEGORY_LENGTH,
          collapseWhitespace: true,
        });
    const tags = normalizeTags(input.tags);
    const isChain = Boolean(input.isChain);
    const steps = isChain ? normalizeChainSteps(input.steps) : [];
    const content = isChain
      ? normalizeTextField(input.content ?? '', 'Prompt content', { required: false, maxLength: MAX_CONTENT_LENGTH })
      : normalizeTextField(input.content, 'Prompt content', { required: true, maxLength: MAX_CONTENT_LENGTH });

    const { variables } = extractVariablesFromPromptLike(
      { content, isChain, steps },
      options.strictVariables === true
    );

    const now = Date.now();
    const id = input.id !== undefined ? assertNonEmptyId(input.id, 'id') : makeId('prm');
    const prompt = validateRecord('prompts', {
      id,
      title,
      description,
      content,
      category: categoryRaw,
      tags,
      isFavorite: Boolean(input.isFavorite),
      isPinned: Boolean(input.isPinned),
      isChain,
      steps,
      variables,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    const maxHistory = await this._resolveHistoryLimit(options.maxHistory);

    return this.db.withTransaction(['prompts', 'promptHistory'], 'readwrite', async (tx) => {
      const promptStore = tx.objectStore('prompts');
      const histStore = tx.objectStore('promptHistory');

      // Use add() so existing IDs can never be silently overwritten.
      await runReq(promptStore.add(prompt));
      const historyEntry = validateRecord('promptHistory', buildHistoryEntry(prompt, 'created', { usedAt: now }));
      histStore.add(historyEntry);
      await this._pruneHistoryInTx(histStore, maxHistory);
      return prompt;
    }, 'createPrompt');
  }

  async getPrompt(promptId) {
    const id = assertNonEmptyId(promptId, 'promptId');
    return this.db.get('prompts', id);
  }

  async updatePrompt(promptId, patch = {}, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    if (!isPlainObject(patch)) {
      throw new DatabaseError('PROMPT_INVALID_INPUT', 'Prompt update patch must be a plain object.', {
        store: 'prompts',
      });
    }
    assertNoSensitiveData(patch, 'prompts');

    const maxHistory = await this._resolveHistoryLimit(options.maxHistory);

    return this.db.withTransaction(['prompts', 'promptHistory'], 'readwrite', async (tx) => {
      const promptStore = tx.objectStore('prompts');
      const histStore = tx.objectStore('promptHistory');

      const existing = await runReq(promptStore.get(id));
      if (!existing) {
        throw new DatabaseError('DB_NOT_FOUND', `Prompt "${id}" not found.`, { store: 'prompts' });
      }

      if (
        options.expectedUpdatedAt !== undefined &&
        options.expectedUpdatedAt !== null &&
        existing.updatedAt !== options.expectedUpdatedAt
      ) {
        throw new DatabaseError(
          'PROMPT_VERSION_CONFLICT',
          'Prompt was modified since last read. Reload before saving to avoid overwriting changes.',
          { store: 'prompts', details: { expectedUpdatedAt: options.expectedUpdatedAt, actualUpdatedAt: existing.updatedAt } }
        );
      }

      const nextIsChain = patch.isChain !== undefined ? Boolean(patch.isChain) : Boolean(existing.isChain);
      const nextSteps =
        patch.steps !== undefined
          ? (nextIsChain ? normalizeChainSteps(patch.steps) : [])
          : (nextIsChain ? (Array.isArray(existing.steps) ? existing.steps : []) : []);
      if (nextIsChain && nextSteps.length === 0) {
        throw new DatabaseError('PROMPT_INVALID_INPUT', 'Chain prompts require a non-empty steps array.', {
          store: 'prompts',
        });
      }

      const nextTitle =
        patch.title !== undefined
          ? normalizeTextField(patch.title, 'Prompt title', { required: true, maxLength: MAX_TITLE_LENGTH, collapseWhitespace: true })
          : existing.title;
      const nextDescription =
        patch.description !== undefined
          ? normalizeTextField(patch.description, 'Prompt description', { required: false, maxLength: MAX_DESCRIPTION_LENGTH })
          : (existing.description ?? '');
      const nextCategory =
        patch.category !== undefined
          ? normalizeTextField(patch.category || 'General', 'Prompt category', { required: true, maxLength: MAX_CATEGORY_LENGTH, collapseWhitespace: true })
          : (existing.category ?? 'General');
      const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : (Array.isArray(existing.tags) ? [...existing.tags] : []);
      const nextContent =
        patch.content !== undefined
          ? normalizeTextField(patch.content, 'Prompt content', { required: !nextIsChain, maxLength: MAX_CONTENT_LENGTH })
          : (existing.content ?? '');

      const { variables } = extractVariablesFromPromptLike(
        { content: nextContent, isChain: nextIsChain, steps: nextSteps },
        options.strictVariables === true
      );

      const now = Math.max(Date.now(), (existing.updatedAt ?? 0) + 1);
      const updated = validateRecord('prompts', {
        ...existing,
        id: existing.id,
        title: nextTitle,
        description: nextDescription,
        content: nextContent,
        category: nextCategory,
        tags: nextTags,
        isFavorite: patch.isFavorite !== undefined ? Boolean(patch.isFavorite) : Boolean(existing.isFavorite),
        isPinned: patch.isPinned !== undefined ? Boolean(patch.isPinned) : Boolean(existing.isPinned),
        isChain: nextIsChain,
        steps: nextSteps,
        variables,
        version: (typeof existing.version === 'number' ? existing.version : 1) + 1,
        createdAt: existing.createdAt ?? existing.updatedAt ?? now,
        updatedAt: now,
      });

      const contentChanged =
        updated.title !== existing.title ||
        updated.content !== existing.content ||
        updated.category !== existing.category ||
        JSON.stringify(updated.tags) !== JSON.stringify(existing.tags ?? []) ||
        JSON.stringify(updated.steps) !== JSON.stringify(existing.steps ?? []);

      promptStore.put(updated);

      if (contentChanged || options.forceHistory === true) {
        const entry = validateRecord('promptHistory', buildHistoryEntry(updated, 'edited', { usedAt: now }));
        histStore.add(entry);
        await this._pruneHistoryInTx(histStore, maxHistory);
      }

      return updated;
    }, 'updatePrompt');
  }

  async duplicatePrompt(promptId, overrides = {}, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    assertNoSensitiveData(overrides, 'prompts');

    const source = await this.getPrompt(id);
    if (!source) {
      throw new DatabaseError('DB_NOT_FOUND', `Prompt "${id}" not found.`, { store: 'prompts' });
    }

    const rawCopyTitle = typeof overrides.title === 'string' && overrides.title.trim()
      ? overrides.title
      : `Copy of ${source.title}`;
    const trimmedTitle = rawCopyTitle.slice(0, MAX_TITLE_LENGTH);

    return this.createPrompt(
      {
        title: trimmedTitle,
        description: overrides.description ?? source.description ?? '',
        content: source.content ?? '',
        category: overrides.category ?? source.category ?? 'General',
        tags: overrides.tags ?? (Array.isArray(source.tags) ? [...source.tags] : []),
        isFavorite: false,
        isPinned: false,
        isChain: Boolean(source.isChain),
        steps: source.isChain && Array.isArray(source.steps) ? source.steps.map((s) => ({ ...s, id: makeId('stp') })) : [],
      },
      options
    );
  }

  /**
   * Deletes a prompt and (by default) its own promptHistory entries atomically.
   * Requires explicit `confirmed: true`.
   */
  async deletePrompt(promptId, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    if (options.confirmed !== true) {
      throw new DatabaseError('CONFIRMATION_REQUIRED', 'Deleting a prompt requires explicit confirmed: true.', {
        store: 'prompts',
      });
    }
    const deleteHistory = options.deleteHistory !== false;

    return this.db.withTransaction(['prompts', 'promptHistory'], 'readwrite', async (tx) => {
      const promptStore = tx.objectStore('prompts');
      const histStore = tx.objectStore('promptHistory');

      const existing = await runReq(promptStore.get(id));
      if (!existing) {
        return { deleted: false, historyRemoved: 0 };
      }

      let historyRemoved = 0;
      if (deleteHistory) {
        const entries = await runReq(histStore.index('promptId').getAll(id));
        for (const e of entries) {
          histStore.delete(e.id);
        }
        historyRemoved = entries.length;
      }

      promptStore.delete(id);
      return { deleted: true, historyRemoved };
    }, 'deletePrompt');
  }

  async setFavorite(promptId, isFavorite) {
    return this.updatePrompt(promptId, { isFavorite: Boolean(isFavorite) });
  }

  async setPinned(promptId, isPinned) {
    return this.updatePrompt(promptId, { isPinned: Boolean(isPinned) });
  }

  // -------------------- Search, Organization & Pagination --------------------

  async listPrompts(options = {}) {
    assertNoSensitiveData(options, 'prompt_manager');

    const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
    const categoryFilter =
      typeof options.category === 'string' && options.category.trim() ? options.category.trim().toLowerCase() : null;
    const tagSlugFilter =
      typeof options.tag === 'string' && options.tag.trim() ? normalizeSlug(options.tag) : null;

    const sortBy = options.sortBy ?? 'updatedAt';
    if (!['updatedAt', 'createdAt', 'title'].includes(sortBy)) {
      throw new DatabaseError('PROMPT_INVALID_FILTER', 'sortBy must be "updatedAt", "createdAt", or "title".');
    }
    const sortDir = options.sortDir ?? 'desc';
    if (!['asc', 'desc'].includes(sortDir)) {
      throw new DatabaseError('PROMPT_INVALID_FILTER', 'sortDir must be "asc" or "desc".');
    }

    const page = typeof options.page === 'number' && Number.isInteger(options.page) && options.page > 0 ? options.page : 1;
    const rawSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) ? options.pageSize : DEFAULT_PROMPT_PAGE_SIZE;
    const pageSize = Math.max(1, Math.min(MAX_PROMPT_PAGE_SIZE, rawSize));
    const pinFirst = options.pinFirst !== false;

    const allPrompts = await this.db.getAll('prompts');

    const filtered = allPrompts.filter((p) => {
      if (categoryFilter && String(p.category ?? '').toLowerCase() !== categoryFilter) return false;
      if (typeof options.isFavorite === 'boolean' && Boolean(p.isFavorite) !== options.isFavorite) return false;
      if (typeof options.isPinned === 'boolean' && Boolean(p.isPinned) !== options.isPinned) return false;
      if (typeof options.isChain === 'boolean' && Boolean(p.isChain) !== options.isChain) return false;

      const tags = Array.isArray(p.tags) ? p.tags : [];
      if (tagSlugFilter && !tags.some((t) => normalizeSlug(t) === tagSlugFilter)) return false;

      if (query) {
        const titleHit = String(p.title ?? '').toLowerCase().includes(query);
        const contentHit = String(p.content ?? '').toLowerCase().includes(query);
        const descHit = String(p.description ?? '').toLowerCase().includes(query);
        const catHit = String(p.category ?? '').toLowerCase().includes(query);
        const tagHit = tags.some((t) => String(t).toLowerCase().includes(query) || normalizeSlug(t).includes(query));
        const stepHit =
          Boolean(p.isChain) &&
          Array.isArray(p.steps) &&
          p.steps.some(
            (s) =>
              String(s.title ?? '').toLowerCase().includes(query) ||
              String(s.content ?? '').toLowerCase().includes(query)
          );
        if (!titleHit && !contentHit && !descHit && !catHit && !tagHit && !stepHit) return false;
      }

      return true;
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (pinFirst && Boolean(a.isPinned) !== Boolean(b.isPinned)) {
        return a.isPinned ? -1 : 1;
      }
      if (sortBy === 'title') {
        const cmp = String(a.title ?? '').localeCompare(String(b.title ?? ''), undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp * mult : a.id.localeCompare(b.id);
      }
      if (sortBy === 'createdAt') {
        const diff = (a.createdAt ?? a.updatedAt ?? 0) - (b.createdAt ?? b.updatedAt ?? 0);
        return diff !== 0 ? diff * mult : a.id.localeCompare(b.id);
      }
      const diff = (a.updatedAt ?? 0) - (b.updatedAt ?? 0);
      return diff !== 0 ? diff * mult : a.id.localeCompare(b.id);
    });

    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;

    return {
      items: filtered.slice(startIdx, startIdx + pageSize),
      pagination: {
        page: safePage,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
      },
      filtersApplied: {
        query,
        category: options.category ?? null,
        tag: tagSlugFilter,
        sortBy,
        sortDir,
      },
    };
  }

  async listCategories() {
    const all = await this.db.getAll('prompts');
    const counts = new Map();
    for (const p of all) {
      const cat = String(p.category ?? 'General');
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listTags() {
    const all = await this.db.getAll('prompts');
    const bySlug = new Map();
    for (const p of all) {
      const tags = Array.isArray(p.tags) ? p.tags : [];
      for (const label of tags) {
        const slug = normalizeSlug(label);
        if (!slug) continue;
        const entry = bySlug.get(slug);
        if (entry) entry.count += 1;
        else bySlug.set(slug, { label, slug, count: 1 });
      }
    }
    return Array.from(bySlug.values()).sort((a, b) => a.label.localeCompare(b.label));
  }

  // -------------------- Variables Preview & Rendering --------------------

  async previewPrompt(promptId, variableValues = {}, options = {}) {
    const prompt = await this.getPrompt(promptId);
    if (!prompt) {
      throw new DatabaseError('DB_NOT_FOUND', `Prompt "${promptId}" not found.`, { store: 'prompts' });
    }

    if (prompt.isChain && Array.isArray(prompt.steps) && prompt.steps.length > 0) {
      const renderedSteps = prompt.steps.map((s) => ({
        id: s.id,
        title: s.title,
        orderIndex: s.orderIndex,
        ...renderPromptContent(s.content, variableValues, options),
      }));
      const combinedText = renderedSteps.map((s) => s.renderedText).join('\n\n---\n\n');
      return {
        promptId: prompt.id,
        isChain: true,
        renderedText: combinedText,
        previewHtml: escapeHtml(combinedText),
        steps: renderedSteps,
        variables: Array.from(new Set(renderedSteps.flatMap((s) => s.variables))),
        missingVariables: Array.from(new Set(renderedSteps.flatMap((s) => s.missingVariables))),
        invalidVariables: renderedSteps.flatMap((s) => s.invalidVariables),
        hasUnsafeInputPattern: renderedSteps.some((s) => s.hasUnsafeInputPattern),
      };
    }

    return {
      promptId: prompt.id,
      isChain: false,
      ...renderPromptContent(prompt.content ?? '', variableValues, options),
    };
  }

  // -------------------- Prompt History & Restore --------------------

  async getPromptHistory(promptId, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    const limit =
      typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, MAX_PROMPT_HISTORY_CAP)
        : 50;

    const entries = await this.db.getByIndex('promptHistory', 'promptId', id);
    let list = [...entries];
    if (typeof options.action === 'string' && options.action.trim()) {
      list = list.filter((e) => e.action === options.action.trim());
    }
    list.sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0) || b.id.localeCompare(a.id));
    return list.slice(0, limit);
  }

  async recordPromptUsage(promptId, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    assertNoSensitiveData(options, 'promptHistory');
    const variableValues = options.variableValues ?? {};
    const rendered = await this.previewPrompt(id, variableValues, {
      strictVariables: options.strictVariables === true,
      requireAllVariables: options.requireAllVariables === true,
    });

    const maxHistory = await this._resolveHistoryLimit(options.maxHistory);

    return this.db.withTransaction(['prompts', 'promptHistory'], 'readwrite', async (tx) => {
      const promptStore = tx.objectStore('prompts');
      const histStore = tx.objectStore('promptHistory');

      const prompt = await runReq(promptStore.get(id));
      if (!prompt) {
        throw new DatabaseError('DB_NOT_FOUND', `Prompt "${id}" not found.`, { store: 'prompts' });
      }

      const entry = validateRecord(
        'promptHistory',
        buildHistoryEntry(prompt, 'used', {
          variableValues,
          targetConversationId: options.targetConversationId ?? null,
        })
      );
      await runReq(histStore.add(entry));
      await this._pruneHistoryInTx(histStore, maxHistory);
      return { historyEntry: entry, rendered };
    }, 'recordPromptUsage');
  }

  /**
   * Restores a prompt safely to a prior promptHistory snapshot inside one atomic transaction.
   * Logs a new 'restored' history entry while keeping previous versions intact.
   */
  async restorePromptVersion(promptId, historyId, options = {}) {
    const id = assertNonEmptyId(promptId, 'promptId');
    const targetHistoryId = assertNonEmptyId(historyId, 'historyId');
    const maxHistory = await this._resolveHistoryLimit(options.maxHistory);

    return this.db.withTransaction(['prompts', 'promptHistory'], 'readwrite', async (tx) => {
      const promptStore = tx.objectStore('prompts');
      const histStore = tx.objectStore('promptHistory');

      const existing = await runReq(promptStore.get(id));
      if (!existing) {
        throw new DatabaseError('DB_NOT_FOUND', `Prompt "${id}" not found.`, { store: 'prompts' });
      }

      const snapshot = await runReq(histStore.get(targetHistoryId));
      if (!snapshot || snapshot.promptId !== id) {
        throw new DatabaseError('DB_NOT_FOUND', `History entry "${targetHistoryId}" not found for prompt "${id}".`, {
          store: 'promptHistory',
        });
      }

      const now = Math.max(Date.now(), (existing.updatedAt ?? 0) + 1);
      const restoredSteps = snapshot.isChain && Array.isArray(snapshot.steps) ? snapshot.steps.map((s) => ({ ...s })) : [];
      const { variables } = extractVariablesFromPromptLike(
        { content: snapshot.content ?? '', isChain: Boolean(snapshot.isChain), steps: restoredSteps },
        false
      );

      const restoredPrompt = validateRecord('prompts', {
        ...existing,
        id: existing.id,
        title: snapshot.title ?? existing.title,
        content: snapshot.content ?? '',
        category: snapshot.category ?? existing.category ?? 'General',
        tags: Array.isArray(snapshot.tags) ? [...snapshot.tags] : [],
        isChain: Boolean(snapshot.isChain),
        steps: restoredSteps,
        variables,
        version: (typeof existing.version === 'number' ? existing.version : 1) + 1,
        createdAt: existing.createdAt ?? existing.updatedAt ?? now,
        updatedAt: now,
      });

      promptStore.put(restoredPrompt);

      const entry = validateRecord(
        'promptHistory',
        buildHistoryEntry(restoredPrompt, 'restored', {
          usedAt: now,
          restoredFromHistoryId: targetHistoryId,
        })
      );
      histStore.add(entry);
      await this._pruneHistoryInTx(histStore, maxHistory);

      return { prompt: restoredPrompt, historyEntry: entry };
    }, 'restorePromptVersion');
  }

  // -------------------- Explicit ChatGPT Composer Insertion Prep --------------------

  /**
   * Prepares a validated composer insertion payload.
   * NEVER sets autoSend and strictly requires explicit userInitiated: true.
   */
  async prepareComposerInsert(promptId, options = {}) {
    assertNoSensitiveData(options, 'prompts');
    if (options.userInitiated !== true) {
      throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Prompt insertion requires explicit user action.');
    }
    if (typeof options.tabId !== 'number' || !Number.isInteger(options.tabId) || options.tabId < 0) {
      throw new DatabaseError('INVALID_TAB_ID', 'Valid non-negative integer tabId is required.');
    }

    const preview = await this.previewPrompt(promptId, options.variableValues ?? {}, {
      strictVariables: options.strictVariables === true,
      requireAllVariables: options.requireAllVariables === true,
    });

    if (!preview.renderedText.trim()) {
      throw new DatabaseError('INVALID_PROMPT_TEXT', 'Rendered prompt text cannot be empty.');
    }
    if (preview.renderedText.length > MAX_COMPOSER_TEXT_LENGTH) {
      throw new DatabaseError(
        'INVALID_PROMPT_TEXT',
        `Rendered prompt text exceeds maximum composer insert size (${MAX_COMPOSER_TEXT_LENGTH} characters).`
      );
    }

    let historyEntry = null;
    if (options.recordUsage !== false) {
      const recorded = await this.recordPromptUsage(promptId, {
        variableValues: options.variableValues ?? {},
        targetConversationId: options.targetConversationId ?? null,
        maxHistory: options.maxHistory,
      });
      historyEntry = recorded.historyEntry;
    }

    return {
      tabId: options.tabId,
      promptId,
      renderedText: preview.renderedText,
      userInitiated: true,
      autoSend: false,
      historyEntry,
    };
  }
}

export function createPromptManager(database = defaultDatabase, settingsManager = defaultSettings) {
  return new PromptManager(database, settingsManager);
}

export default new PromptManager(defaultDatabase, defaultSettings);
