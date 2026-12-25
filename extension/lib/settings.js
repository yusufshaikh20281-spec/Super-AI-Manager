/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: lib/settings.js
 *
 * Local-first validated settings manager backed by the `settings` object store
 * in SuperAIManagerDB. Enforces strict allowlists, numeric bounds, security
 * invariants, and zero credential storage.
 */

import defaultDatabase, { DatabaseError, assertNoSensitiveData } from './database.js';

export const SETTINGS_SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS = Object.freeze({
  theme: Object.freeze({
    mode: 'system', // 'system' | 'light' | 'dark'
    accent: 'teal', // 'teal' | 'blue' | 'slate' | 'emerald'
    compactDensity: false,
    reducedMotion: false,
  }),
  export: Object.freeze({
    defaultFormat: 'markdown', // 'json' | 'csv' | 'html' | 'markdown' | 'txt' | 'pdf' | 'zip'
    branchScope: 'current', // 'current' | 'all'
    includeTimestamps: true,
    includeBranchMetadata: true,
    includeMediaManifest: true,
    escapeHtml: true, // Security invariant: always true in v1.0.0
  }),
  sync: Object.freeze({
    mode: 'incremental', // 'incremental' | 'manual'
    concurrency: 1,
    requestDelayMs: 750,
    maxRetries: 3,
    backoffBaseMs: 1500,
    maxBackoffMs: 30000,
    pauseOnRateLimit: true,
    autoResumeInterrupted: false,
    syncArchived: true,
  }),
  privacy: Object.freeze({
    localOnly: true, // Security invariant: always true in v1.0.0
    redactDiagnostics: true,
    confirmDestructiveActions: true,
    requireExplicitPromptInsert: true, // Security invariant: always true in v1.0.0
    maxPromptHistory: 250,
    maxDiagnosticEntries: 1000,
  }),
  ui: Object.freeze({
    defaultDashboardView: 'conversations', // 'conversations' | 'prompts' | 'exports' | 'sync' | 'diagnostics' | 'settings'
    pageSize: 50,
    rememberLastFolder: true,
    showArchivedByDefault: false,
  }),
});

export const SETTINGS_GROUPS = Object.freeze(Object.keys(DEFAULT_SETTINGS));

const ENUM_RULES = {
  'theme.mode': ['system', 'light', 'dark'],
  'theme.accent': ['teal', 'blue', 'slate', 'emerald'],
  'export.defaultFormat': ['json', 'csv', 'html', 'markdown', 'txt', 'pdf', 'zip'],
  'export.branchScope': ['current', 'all'],
  'sync.mode': ['incremental', 'manual'],
  'ui.defaultDashboardView': ['conversations', 'prompts', 'exports', 'sync', 'diagnostics', 'settings'],
};

const INT_BOUNDS = {
  'sync.concurrency': [1, 3],
  'sync.requestDelayMs': [250, 10000],
  'sync.maxRetries': [0, 10],
  'sync.backoffBaseMs': [500, 10000],
  'sync.maxBackoffMs': [2000, 120000],
  'privacy.maxPromptHistory': [10, 5000],
  'privacy.maxDiagnosticEntries': [50, 10000],
  'ui.pageSize': [10, 500],
};

// Security invariants cannot be weakened via settings imports or updates.
const SECURITY_LOCKED_TRUE = new Set([
  'privacy.localOnly',
  'privacy.requireExplicitPromptInsert',
  'export.escapeHtml',
]);

function cloneDefaults() {
  const out = {};
  for (const group of SETTINGS_GROUPS) {
    out[group] = { ...DEFAULT_SETTINGS[group] };
  }
  return out;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates a single setting value by group and key.
 */
export function validateSettingValue(group, key, value) {
  if (!DEFAULT_SETTINGS[group] || !(key in DEFAULT_SETTINGS[group])) {
    throw new DatabaseError(
      'SETTINGS_INVALID_KEY',
      `Unknown setting "${group}.${key}".`,
      { store: 'settings', operation: 'validate' }
    );
  }

  const path = `${group}.${key}`;
  const defaultValue = DEFAULT_SETTINGS[group][key];

  if (SECURITY_LOCKED_TRUE.has(path)) {
    if (value !== true) {
      throw new DatabaseError(
        'SETTINGS_SECURITY_LOCKED',
        `Setting "${path}" must remain enabled (true) to preserve extension security guarantees.`,
        { store: 'settings', operation: 'validate' }
      );
    }
    return true;
  }

  if (ENUM_RULES[path]) {
    if (typeof value !== 'string' || !ENUM_RULES[path].includes(value)) {
      throw new DatabaseError(
        'SETTINGS_INVALID_VALUE',
        `Setting "${path}" must be one of: ${ENUM_RULES[path].join(', ')}.`,
        { store: 'settings', operation: 'validate' }
      );
    }
    return value;
  }

  if (INT_BOUNDS[path]) {
    const [min, max] = INT_BOUNDS[path];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new DatabaseError(
        'SETTINGS_INVALID_VALUE',
        `Setting "${path}" must be an integer between ${min} and ${max}.`,
        { store: 'settings', operation: 'validate' }
      );
    }
    return value;
  }

  if (typeof defaultValue === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new DatabaseError(
        'SETTINGS_INVALID_VALUE',
        `Setting "${path}" must be a boolean.`,
        { store: 'settings', operation: 'validate' }
      );
    }
    return value;
  }

  return value;
}

/**
 * Validates a partial or full settings object and rejects unknown or sensitive fields.
 */
export function validateSettingsPatch(patch) {
  if (!isPlainObject(patch)) {
    throw new DatabaseError('SETTINGS_INVALID_INPUT', 'Settings patch must be a plain object.', {
      store: 'settings',
      operation: 'validate',
    });
  }

  assertNoSensitiveData(patch, 'settings');
  const validated = {};

  for (const group of Object.keys(patch)) {
    if (!DEFAULT_SETTINGS[group]) {
      throw new DatabaseError('SETTINGS_INVALID_KEY', `Unknown settings group "${group}".`, {
        store: 'settings',
        operation: 'validate',
      });
    }
    const groupVal = patch[group];
    if (!isPlainObject(groupVal)) {
      throw new DatabaseError('SETTINGS_INVALID_INPUT', `Settings group "${group}" must be a plain object.`, {
        store: 'settings',
        operation: 'validate',
      });
    }
    validated[group] = {};
    for (const key of Object.keys(groupVal)) {
      validated[group][key] = validateSettingValue(group, key, groupVal[key]);
    }
  }

  return validated;
}

export class SettingsManager {
  constructor(database = defaultDatabase) {
    this.db = database;
  }

  getDefaults() {
    return cloneDefaults();
  }

  /**
   * Loads persisted settings from IndexedDB merged non-destructively over defaults.
   */
  async getSettings() {
    const merged = cloneDefaults();
    const records = await this.db.getAll('settings');

    for (const rec of records) {
      if (!rec || typeof rec.key !== 'string') continue;
      if (!rec.key.startsWith('group:')) continue;
      const group = rec.key.slice('group:'.length);
      if (!DEFAULT_SETTINGS[group] || !isPlainObject(rec.value)) continue;

      for (const key of Object.keys(DEFAULT_SETTINGS[group])) {
        if (!(key in rec.value)) continue;
        try {
          merged[group][key] = validateSettingValue(group, key, rec.value[key]);
        } catch {
          // Keep safe default if stored value became invalid after an upgrade
        }
      }
    }

    return merged;
  }

  async getGroup(group) {
    if (!DEFAULT_SETTINGS[group]) {
      throw new DatabaseError('SETTINGS_INVALID_KEY', `Unknown settings group "${group}".`, {
        store: 'settings',
        operation: 'getGroup',
      });
    }
    const all = await this.getSettings();
    return all[group];
  }

  async getSetting(group, key) {
    if (!DEFAULT_SETTINGS[group] || !(key in DEFAULT_SETTINGS[group])) {
      throw new DatabaseError('SETTINGS_INVALID_KEY', `Unknown setting "${group}.${key}".`, {
        store: 'settings',
        operation: 'getSetting',
      });
    }
    const all = await this.getSettings();
    return all[group][key];
  }

  /**
   * Validates and persists partial settings updates atomically inside one transaction.
   */
  async updateSettings(patch) {
    const validatedPatch = validateSettingsPatch(patch);
    const current = await this.getSettings();
    const next = cloneDefaults();

    for (const group of SETTINGS_GROUPS) {
      next[group] = {
        ...current[group],
        ...(validatedPatch[group] ?? {}),
      };
    }

    // Cross-field invariant: maxBackoffMs must be >= backoffBaseMs
    if (next.sync.maxBackoffMs < next.sync.backoffBaseMs) {
      throw new DatabaseError(
        'SETTINGS_INVALID_VALUE',
        'sync.maxBackoffMs must be greater than or equal to sync.backoffBaseMs.',
        { store: 'settings', operation: 'updateSettings' }
      );
    }

    const now = Date.now();
    const entries = Object.keys(validatedPatch).map((group) => ({
      key: `group:${group}`,
      value: next[group],
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      updatedAt: now,
    }));

    if (entries.length > 0) {
      await this.db.bulkPut('settings', entries);
    }

    return next;
  }

  async updateGroup(group, values) {
    return this.updateSettings({ [group]: values });
  }

  /**
   * Resets all settings or a single group back to defaults.
   * Never modifies conversations, messages, folders, tags, prompts, or history.
   */
  async resetSettings(group = null) {
    const defaults = cloneDefaults();
    const now = Date.now();

    if (group !== null) {
      if (!DEFAULT_SETTINGS[group]) {
        throw new DatabaseError('SETTINGS_INVALID_KEY', `Unknown settings group "${group}".`, {
          store: 'settings',
          operation: 'resetSettings',
        });
      }
      await this.db.put('settings', {
        key: `group:${group}`,
        value: defaults[group],
        schemaVersion: SETTINGS_SCHEMA_VERSION,
        updatedAt: now,
      });
      return this.getSettings();
    }

    const entries = SETTINGS_GROUPS.map((g) => ({
      key: `group:${g}`,
      value: defaults[g],
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      updatedAt: now,
    }));
    await this.db.bulkPut('settings', entries);
    return defaults;
  }

  async exportSettings() {
    const settings = await this.getSettings();
    return {
      format: 'saim.settings.v1',
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      exportedAt: Date.now(),
      settings,
    };
  }

  async importSettings(payload) {
    if (!isPlainObject(payload) || payload.format !== 'saim.settings.v1' || !isPlainObject(payload.settings)) {
      throw new DatabaseError(
        'SETTINGS_INVALID_IMPORT',
        'Invalid settings export file. Expected format "saim.settings.v1".',
        { store: 'settings', operation: 'importSettings' }
      );
    }
    return this.updateSettings(payload.settings);
  }
}

export function createSettingsManager(database = defaultDatabase) {
  return new SettingsManager(database);
}

const defaultSettings = new SettingsManager(defaultDatabase);
export default defaultSettings;
