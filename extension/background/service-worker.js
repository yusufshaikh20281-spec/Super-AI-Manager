/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: background/service-worker.js
 *
 * Manifest V3 ES module background service worker.
 * Routes and validates all saim.v1 extension messages, enforces sender
 * authorization, integrates with SuperAIManagerDB & SettingsManager,
 * handles lifecycle recovery, and guarantees zero external transmission.
 */

import defaultDatabase, { DatabaseError, assertNoSensitiveData } from '../lib/database.js';
import defaultSettings from '../lib/settings.js';
import { createConversationManager } from '../lib/conversation-manager.js';
import { createPromptManager } from '../lib/prompt-manager.js';
import { createMediaManager } from '../lib/media-manager.js';
import { createExportManager } from '../lib/export-manager.js';
import { createSyncEngine } from '../lib/sync-engine.js';
import { createDiagnosticsManager } from '../lib/diagnostics.js';

export const PROTOCOL_VERSION = 'saim.v1';
export const EXTENSION_VERSION = '1.0.0';
export const SUPPORTED_CONTENT_HOSTS = Object.freeze(['chatgpt.com', 'chat.openai.com']);
export const SYNC_RESUME_ALARM = 'saim.sync.resume';

/**
 * Explicit action allowlist mapped to authorized caller contexts.
 * - 'extension_page': popup, sidepanel, dashboard (privileged local operations)
 * - 'content_script': validated ChatGPT tab only (minimal non-destructive scope)
 */
export const ACTION_PERMISSIONS = Object.freeze({
  HEALTH_PING: Object.freeze(['extension_page', 'content_script']),
  PAGE_NAVIGATED: Object.freeze(['content_script']),
  CONVERSATION_UPSERT_METADATA: Object.freeze(['content_script', 'extension_page']),
  CONVERSATION_GET: Object.freeze(['extension_page']),
  CONVERSATION_LIST: Object.freeze(['extension_page']),
  CONVERSATION_DELETE_CASCADE: Object.freeze(['extension_page']),
  CONVERSATION_SEARCH: Object.freeze(['extension_page']),
  CONVERSATION_GET_DETAILS: Object.freeze(['extension_page']),
  CONVERSATION_SET_PIN: Object.freeze(['extension_page']),
  CONVERSATION_SET_FAVORITE: Object.freeze(['extension_page']),
  CONVERSATION_SET_ARCHIVED: Object.freeze(['extension_page']),
  CONVERSATION_MOVE_FOLDER: Object.freeze(['extension_page']),
  CONVERSATION_BULK_ARCHIVE: Object.freeze(['extension_page']),
  CONVERSATION_BULK_MOVE_FOLDER: Object.freeze(['extension_page']),
  CONVERSATION_BULK_TAG: Object.freeze(['extension_page']),
  CONVERSATION_BULK_UNTAG: Object.freeze(['extension_page']),
  CONVERSATION_BULK_DELETE: Object.freeze(['extension_page']),
  FOLDER_LIST: Object.freeze(['extension_page']),
  FOLDER_CREATE: Object.freeze(['extension_page']),
  FOLDER_RENAME: Object.freeze(['extension_page']),
  FOLDER_UPDATE: Object.freeze(['extension_page']),
  FOLDER_REORDER: Object.freeze(['extension_page']),
  FOLDER_DELETE: Object.freeze(['extension_page']),
  TAG_LIST: Object.freeze(['extension_page']),
  TAG_CREATE: Object.freeze(['extension_page']),
  TAG_RENAME: Object.freeze(['extension_page']),
  TAG_DELETE: Object.freeze(['extension_page']),
  TAG_ADD: Object.freeze(['extension_page']),
  TAG_REMOVE: Object.freeze(['extension_page']),
  PROMPT_LIST: Object.freeze(['extension_page']),
  PROMPT_GET: Object.freeze(['extension_page']),
  PROMPT_CREATE: Object.freeze(['extension_page']),
  PROMPT_UPDATE: Object.freeze(['extension_page']),
  PROMPT_DUPLICATE: Object.freeze(['extension_page']),
  PROMPT_DELETE: Object.freeze(['extension_page']),
  PROMPT_SET_FAVORITE: Object.freeze(['extension_page']),
  PROMPT_SET_PIN: Object.freeze(['extension_page']),
  PROMPT_PREVIEW: Object.freeze(['extension_page']),
  PROMPT_HISTORY_LIST: Object.freeze(['extension_page']),
  PROMPT_HISTORY_RESTORE: Object.freeze(['extension_page']),
  PROMPT_RECORD_USAGE: Object.freeze(['extension_page']),
  PROMPT_INSERT_TO_COMPOSER: Object.freeze(['extension_page']),
  EXPORT_RUN: Object.freeze(['extension_page']),
  EXPORT_JOB_LIST: Object.freeze(['extension_page']),
  EXPORT_JOB_PAUSE: Object.freeze(['extension_page']),
  EXPORT_JOB_CANCEL: Object.freeze(['extension_page']),
  EXPORT_DIAGNOSTICS: Object.freeze(['extension_page']),
  IMPORT_PREVIEW: Object.freeze(['extension_page']),
  IMPORT_CONFIRM: Object.freeze(['extension_page']),
  SYNC_JOB_LIST: Object.freeze(['extension_page']),
  SYNC_RECOVER_INTERRUPTED: Object.freeze(['extension_page']),
  SYNC_PREVIEW_CONFLICTS: Object.freeze(['extension_page']),
  SYNC_RESOLVE_CONFLICTS: Object.freeze(['extension_page']),
  SYNC_PAUSE: Object.freeze(['extension_page']),
  SYNC_CANCEL: Object.freeze(['extension_page']),
  DB_CHECK_INTEGRITY: Object.freeze(['extension_page']),
  DB_RECOVER_INTERRUPTED: Object.freeze(['extension_page']),
  DB_GET_COUNTS: Object.freeze(['extension_page']),
  DB_BACKUP_EXPORT: Object.freeze(['extension_page']),
  DB_BACKUP_IMPORT: Object.freeze(['extension_page']),
  SETTINGS_GET: Object.freeze(['extension_page']),
  SETTINGS_UPDATE: Object.freeze(['extension_page']),
  SETTINGS_RESET: Object.freeze(['extension_page']),
  COMPOSER_INSERT_PROMPT: Object.freeze(['extension_page']),
  DIAGNOSTIC_LOG: Object.freeze(['extension_page', 'content_script']),
  DIAGNOSTIC_LIST: Object.freeze(['extension_page']),
  DIAGNOSTIC_SUMMARY: Object.freeze(['extension_page']),
  DIAGNOSTIC_CLEAR: Object.freeze(['extension_page']),
  DIAGNOSTIC_RECOVER: Object.freeze(['extension_page']),
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeErrorResponse(requestId, code, message, retryable = false) {
  return {
    ok: false,
    requestId: requestId ?? null,
    error: { code, message, retryable: Boolean(retryable) },
  };
}

function isSupportedPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && SUPPORTED_CONTENT_HOSTS.includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validates sender ownership and determines sender context privilege level.
 */
export function validateSender(sender, expectedExtensionId) {
  if (!expectedExtensionId || typeof expectedExtensionId !== 'string') {
    return { ok: false, code: 'RUNTIME_ID_MISSING', message: 'Extension runtime ID is unavailable.' };
  }
  if (!sender || typeof sender !== 'object') {
    return { ok: false, code: 'UNAUTHORIZED_SENDER', message: 'Missing sender metadata.' };
  }
  if (sender.id !== expectedExtensionId) {
    return { ok: false, code: 'UNAUTHORIZED_SENDER', message: 'Sender extension ID does not match this extension.' };
  }

  const extPrefix = `chrome-extension://${expectedExtensionId}/`;
  if (!sender.tab && typeof sender.url === 'string' && sender.url.startsWith(extPrefix)) {
    return { ok: true, context: 'extension_page' };
  }

  if (sender.tab) {
    const candidateUrl = sender.url || sender.tab.url || '';
    if (isSupportedPageUrl(candidateUrl)) {
      return { ok: true, context: 'content_script', tabId: sender.tab.id ?? null };
    }
    return {
      ok: false,
      code: 'UNSUPPORTED_ORIGIN',
      message: 'Content script sender origin is not an allowed ChatGPT host.',
    };
  }

  // Fallback for internal extension calls (e.g. popup/sidepanel where url may be omitted in mocks)
  if (!sender.url || sender.url.startsWith(extPrefix)) {
    return { ok: true, context: 'extension_page' };
  }

  return { ok: false, code: 'UNAUTHORIZED_SENDER', message: 'Sender context could not be authorized.' };
}

/**
 * Validates incoming saim.v1 message envelope and blocks credential payloads.
 */
export function validateEnvelope(message) {
  if (!isPlainObject(message)) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'Message must be a plain object.' };
  }
  if (message.protocol !== PROTOCOL_VERSION) {
    return { ok: false, code: 'INVALID_PROTOCOL', message: `Expected protocol "${PROTOCOL_VERSION}".` };
  }
  if (typeof message.requestId !== 'string' || message.requestId.trim().length === 0) {
    return { ok: false, code: 'INVALID_REQUEST_ID', message: 'Missing or invalid requestId.' };
  }
  if (typeof message.type !== 'string' || !ACTION_PERMISSIONS[message.type]) {
    return { ok: false, code: 'UNKNOWN_ACTION', message: `Unknown or unsupported action "${String(message.type)}".` };
  }
  if (message.payload !== undefined && !isPlainObject(message.payload)) {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Message payload must be a plain object.' };
  }
  if (typeof message.timestamp !== 'number' || !Number.isFinite(message.timestamp) || message.timestamp < 0) {
    return { ok: false, code: 'INVALID_TIMESTAMP', message: 'Message timestamp must be a finite non-negative number.' };
  }

  try {
    assertNoSensitiveData(message.payload ?? {}, 'message_router');
  } catch (err) {
    return {
      ok: false,
      code: err instanceof DatabaseError ? err.code : 'SECURITY_VIOLATION',
      message: err.message,
    };
  }

  return { ok: true };
}

export function createServiceWorkerController(options = {}) {
  const db = options.database ?? defaultDatabase;
  const settings = options.settings ?? defaultSettings;
  const manager = options.conversationManager ?? createConversationManager(db);
  const promptManager = options.promptManager ?? createPromptManager(db, settings);
  const mediaManager = options.mediaManager ?? createMediaManager(db);
  const exportManager = options.exportManager ?? createExportManager(db, mediaManager, settings);
  const syncEngine = options.syncEngine ?? createSyncEngine({ database: db, settings });
  const diagnostics = options.diagnostics ?? createDiagnosticsManager(db, settings);
  const runtime = options.runtime ?? (typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime : null);
  const tabs = options.tabs ?? (typeof chrome !== 'undefined' && chrome.tabs ? chrome.tabs : null);
  const alarms = options.alarms ?? (typeof chrome !== 'undefined' && chrome.alarms ? chrome.alarms : null);

  let _latestTabContext = new Map();
  let _listenersAttached = false;

  async function handleAction(type, payload, senderInfo) {
    switch (type) {
      case 'HEALTH_PING':
        return {
          status: 'ok',
          version: EXTENSION_VERSION,
          protocol: PROTOCOL_VERSION,
          dbOpen: db.isOpen(),
          context: senderInfo.context,
        };

      case 'PAGE_NAVIGATED': {
        const meta = payload.metadata;
        if (!isPlainObject(meta)) {
          throw new DatabaseError('INVALID_PAYLOAD', 'PAGE_NAVIGATED requires metadata object.');
        }
        if (senderInfo.tabId !== null && senderInfo.tabId !== undefined) {
          _latestTabContext.set(senderInfo.tabId, {
            conversationId: meta.conversationId ?? null,
            title: typeof meta.title === 'string' ? meta.title.slice(0, 200) : '',
            messageCount: typeof meta.messageCount === 'number' ? meta.messageCount : 0,
            isSupported: Boolean(meta.isSupported),
            isSharedView: Boolean(meta.isSharedView),
            isArchivedHint: Boolean(meta.isArchivedHint),
            safeUrl: typeof meta.safeUrl === 'string' ? meta.safeUrl : null,
            updatedAt: Date.now(),
          });
        }
        return { recorded: true, conversationId: meta.conversationId ?? null };
      }

      case 'CONVERSATION_UPSERT_METADATA': {
        if (typeof payload.id !== 'string' || !payload.id.trim()) {
          throw new DatabaseError('DB_VALIDATION_FAILED', 'Conversation id is required.');
        }
        const existing = await db.get('conversations', payload.id);
        const now = Date.now();
        const nextRecord = existing
          ? {
              ...existing,
              title: typeof payload.title === 'string' && payload.title.trim() ? payload.title.slice(0, 200) : existing.title,
              isArchived: Boolean(payload.isArchived ?? existing.isArchived),
              messageCount: typeof payload.messageCount === 'number' && payload.messageCount >= 0 ? payload.messageCount : existing.messageCount,
              updatedAt: now,
              // Never downgrade a complete conversation when receiving lightweight page metadata
              syncStatus: existing.syncStatus === 'complete' ? 'complete' : existing.syncStatus ?? 'pending',
            }
          : {
              id: payload.id,
              title: typeof payload.title === 'string' && payload.title.trim() ? payload.title.slice(0, 200) : 'Untitled conversation',
              folderId: null,
              isArchived: Boolean(payload.isArchived),
              isFavorite: false,
              isPinned: false,
              messageCount: typeof payload.messageCount === 'number' && payload.messageCount >= 0 ? payload.messageCount : 0,
              syncStatus: 'pending',
              createdAt: now,
              updatedAt: now,
            };

        const saved = await db.put('conversations', nextRecord);
        return { conversation: saved, created: !existing };
      }

      case 'CONVERSATION_GET': {
        const record = await db.get('conversations', payload.id);
        return { conversation: record };
      }

      case 'CONVERSATION_LIST': {
        const limit = typeof payload.limit === 'number' && payload.limit > 0 ? Math.min(payload.limit, 500) : 100;
        const conversations = await db.getAll('conversations', { limit });
        return { conversations };
      }

      case 'CONVERSATION_DELETE_CASCADE': {
        if (payload.confirmed !== true) {
          throw new DatabaseError('CONFIRMATION_REQUIRED', 'Deleting a conversation requires explicit confirmed: true.');
        }
        return db.deleteConversationCascade(payload.id);
      }

      case 'CONVERSATION_SEARCH':
        return manager.listConversations(payload.options ?? payload);

      case 'CONVERSATION_GET_DETAILS':
        return { details: await manager.getConversationDetails(payload.id, payload.options ?? {}) };

      case 'CONVERSATION_SET_PIN':
        return { conversation: await manager.setPinned(payload.id, payload.isPinned) };

      case 'CONVERSATION_SET_FAVORITE':
        return { conversation: await manager.setFavorite(payload.id, payload.isFavorite) };

      case 'CONVERSATION_SET_ARCHIVED':
        return { conversation: await manager.setArchived(payload.id, payload.isArchived) };

      case 'CONVERSATION_MOVE_FOLDER':
        return { conversation: await manager.moveConversationToFolder(payload.id, payload.folderId ?? null) };

      case 'CONVERSATION_BULK_ARCHIVE':
        return manager.bulkArchive(payload.conversationIds, payload.isArchived);

      case 'CONVERSATION_BULK_MOVE_FOLDER':
        return manager.bulkMoveToFolder(payload.conversationIds, payload.folderId ?? null);

      case 'CONVERSATION_BULK_TAG':
        return manager.bulkTag(payload.conversationIds, payload.tagIds);

      case 'CONVERSATION_BULK_UNTAG':
        return manager.bulkUntag(payload.conversationIds, payload.tagIds);

      case 'CONVERSATION_BULK_DELETE':
        return manager.bulkDeleteConversations(payload.conversationIds, { confirmed: payload.confirmed === true });

      case 'FOLDER_LIST':
        return { folders: await manager.listFolders() };

      case 'FOLDER_CREATE':
        return { folder: await manager.createFolder(payload) };

      case 'FOLDER_RENAME':
        return { folder: await manager.renameFolder(payload.id, payload.name) };

      case 'FOLDER_UPDATE':
        return { folder: await manager.updateFolder(payload.id, payload.patch ?? {}) };

      case 'FOLDER_REORDER':
        return { folders: await manager.reorderFolders(payload.orderedIds) };

      case 'FOLDER_DELETE':
        return manager.deleteFolder(payload.id, { confirmed: payload.confirmed === true });

      case 'TAG_LIST':
        return { tags: await manager.listTags() };

      case 'TAG_CREATE':
        return { tag: await manager.createTag(payload) };

      case 'TAG_RENAME':
        return { tag: await manager.renameTag(payload.id, payload.label) };

      case 'TAG_DELETE':
        return manager.deleteTag(payload.id, { confirmed: payload.confirmed === true });

      case 'TAG_ADD':
        return manager.addTagToConversation(payload.conversationId, payload.tagId);

      case 'TAG_REMOVE':
        return manager.removeTagFromConversation(payload.conversationId, payload.tagId);

      case 'PROMPT_LIST':
        return promptManager.listPrompts(payload.options ?? payload);

      case 'PROMPT_GET':
        return { prompt: await promptManager.getPrompt(payload.id) };

      case 'PROMPT_CREATE':
        return { prompt: await promptManager.createPrompt(payload.prompt ?? payload, payload.options ?? {}) };

      case 'PROMPT_UPDATE':
        return { prompt: await promptManager.updatePrompt(payload.id, payload.patch ?? {}, payload.options ?? {}) };

      case 'PROMPT_DUPLICATE':
        return { prompt: await promptManager.duplicatePrompt(payload.id, payload.overrides ?? {}, payload.options ?? {}) };

      case 'PROMPT_DELETE':
        return promptManager.deletePrompt(payload.id, {
          confirmed: payload.confirmed === true,
          deleteHistory: payload.deleteHistory !== false,
        });

      case 'PROMPT_SET_FAVORITE':
        return { prompt: await promptManager.setFavorite(payload.id, payload.isFavorite) };

      case 'PROMPT_SET_PIN':
        return { prompt: await promptManager.setPinned(payload.id, payload.isPinned) };

      case 'PROMPT_PREVIEW':
        return promptManager.previewPrompt(payload.id, payload.variableValues ?? {}, payload.options ?? {});

      case 'PROMPT_HISTORY_LIST':
        return { history: await promptManager.getPromptHistory(payload.promptId, payload.options ?? {}) };

      case 'PROMPT_HISTORY_RESTORE':
        return promptManager.restorePromptVersion(payload.promptId, payload.historyId, payload.options ?? {});

      case 'PROMPT_RECORD_USAGE':
        return promptManager.recordPromptUsage(payload.promptId, payload.options ?? payload);

      case 'PROMPT_INSERT_TO_COMPOSER': {
        const prepared = await promptManager.prepareComposerInsert(payload.promptId, {
          tabId: payload.tabId,
          variableValues: payload.variableValues ?? {},
          targetConversationId: payload.targetConversationId ?? null,
          userInitiated: payload.userInitiated === true,
          recordUsage: payload.recordUsage !== false,
          strictVariables: payload.strictVariables === true,
          requireAllVariables: payload.requireAllVariables === true,
        });
        if (!tabs || typeof tabs.sendMessage !== 'function') {
          throw new DatabaseError('TABS_UNAVAILABLE', 'Browser tabs API unavailable.');
        }
        const forwardResult = await tabs.sendMessage(prepared.tabId, {
          protocol: PROTOCOL_VERSION,
          requestId: `fwd_${Date.now()}`,
          type: 'COMPOSER_INSERT_PROMPT',
          payload: {
            renderedText: prepared.renderedText,
            userInitiated: true,
          },
          timestamp: Date.now(),
        });
        return {
          forwarded: true,
          autoSend: false,
          promptId: prepared.promptId,
          renderedText: prepared.renderedText,
          historyEntry: prepared.historyEntry,
          tabResponse: forwardResult,
        };
      }

      case 'EXPORT_RUN': {
        const res = await exportManager.exportData({
          ...(payload.options ?? payload),
          userInitiated: payload.userInitiated === true || payload.options?.userInitiated === true,
        });
        return {
          jobId: res.jobId,
          status: res.status,
          format: res.format,
          fileName: res.fileName ?? null,
          mimeType: res.mimeType ?? null,
          byteSize: res.bytes ? res.bytes.length : 0,
          summary: res.summary ?? null,
          mediaReport: res.mediaReport ?? null,
        };
      }

      case 'EXPORT_JOB_LIST':
        return { jobs: await exportManager.listExportJobs() };

      case 'EXPORT_JOB_PAUSE':
        return { paused: exportManager.pauseJob(payload.jobId) };

      case 'EXPORT_JOB_CANCEL':
        return { cancelled: exportManager.cancelJob(payload.jobId) };

      case 'EXPORT_DIAGNOSTICS':
        return exportManager.exportDiagnosticsReport({ userInitiated: payload.userInitiated === true });

      case 'IMPORT_PREVIEW':
        return exportManager.previewImport(payload.data);

      case 'IMPORT_CONFIRM':
        return exportManager.importBackup(payload.data, {
          userInitiated: payload.userInitiated === true,
          confirmed: payload.confirmed === true,
          conflictPolicy: payload.conflictPolicy ?? 'skip',
        });

      case 'SYNC_JOB_LIST':
        return { jobs: await syncEngine.listSyncJobs() };

      case 'SYNC_RECOVER_INTERRUPTED':
        return syncEngine.recoverInterruptedJobs();

      case 'SYNC_PREVIEW_CONFLICTS':
        return syncEngine.previewConflicts(payload.snapshot, payload.options ?? {});

      case 'SYNC_RESOLVE_CONFLICTS':
        return syncEngine.resolveConflicts(payload.plan, payload.resolutions ?? {}, {
          userInitiated: payload.userInitiated === true,
          confirmed: payload.confirmed === true,
          defaultResolution: payload.defaultResolution ?? 'keep_local',
        });

      case 'SYNC_PAUSE':
        return { paused: syncEngine.pauseSync(payload.jobId) };

      case 'SYNC_CANCEL':
        return { cancelled: syncEngine.cancelSync(payload.jobId) };

      case 'DB_CHECK_INTEGRITY':
        return db.checkIntegrity();

      case 'DB_RECOVER_INTERRUPTED':
        return db.recoverInterruptedOperations();

      case 'DB_GET_COUNTS': {
        const integrity = await db.checkIntegrity();
        const counts = {};
        for (const [name, info] of Object.entries(integrity.stores)) {
          counts[name] = info.count;
        }
        return { counts, healthy: integrity.healthy };
      }

      case 'DB_BACKUP_EXPORT':
        return db.exportBackup();

      case 'DB_BACKUP_IMPORT':
        return db.importBackup(payload.backup, { allowIncompleteDowngrade: false });

      case 'SETTINGS_GET':
        return { settings: await settings.getSettings() };

      case 'SETTINGS_UPDATE':
        return { settings: await settings.updateSettings(payload.patch) };

      case 'SETTINGS_RESET':
        return { settings: await settings.resetSettings(payload.group ?? null) };

      case 'COMPOSER_INSERT_PROMPT': {
        if (payload.userInitiated !== true) {
          throw new DatabaseError('EXPLICIT_ACTION_REQUIRED', 'Prompt insertion requires explicit user action.');
        }
        if (typeof payload.tabId !== 'number' || !Number.isInteger(payload.tabId)) {
          throw new DatabaseError('INVALID_TAB_ID', 'Valid integer tabId is required.');
        }
        if (typeof payload.renderedText !== 'string' || !payload.renderedText.length) {
          throw new DatabaseError('INVALID_PROMPT_TEXT', 'Non-empty renderedText is required.');
        }
        if (!tabs || typeof tabs.sendMessage !== 'function') {
          throw new DatabaseError('TABS_UNAVAILABLE', 'Browser tabs API unavailable.');
        }
        return tabs.sendMessage(payload.tabId, {
          protocol: PROTOCOL_VERSION,
          requestId: `fwd_${Date.now()}`,
          type: 'COMPOSER_INSERT_PROMPT',
          payload: {
            renderedText: payload.renderedText,
            userInitiated: true,
          },
          timestamp: Date.now(),
        });
      }

      case 'DIAGNOSTIC_LOG': {
        const entry = await diagnostics.recordEvent({
          level: payload.level,
          category: payload.category,
          module: payload.module || (senderInfo.context === 'content_script' ? 'content_script' : 'extension'),
          code: payload.code,
          message: payload.message,
          details: payload.details,
        });
        return { logged: true, id: entry.id, category: entry.category, level: entry.level };
      }

      case 'DIAGNOSTIC_LIST':
        return diagnostics.listEvents(payload.options ?? payload);

      case 'DIAGNOSTIC_SUMMARY':
        return diagnostics.getSummary();

      case 'DIAGNOSTIC_CLEAR':
        return diagnostics.clearDiagnostics({ confirmed: payload.confirmed === true });

      case 'DIAGNOSTIC_RECOVER':
        return diagnostics.recoverInterrupted();

      default:
        throw new DatabaseError('UNKNOWN_ACTION', `Action "${type}" is not implemented.`);
    }
  }

  async function dispatchMessage(message, sender) {
    const requestId = isPlainObject(message) && typeof message.requestId === 'string' ? message.requestId : null;
    const expectedId = runtime ? runtime.id : null;

    const senderCheck = validateSender(sender, expectedId);
    if (!senderCheck.ok) {
      return makeErrorResponse(requestId, senderCheck.code, senderCheck.message, false);
    }

    const envCheck = validateEnvelope(message);
    if (!envCheck.ok) {
      return makeErrorResponse(requestId, envCheck.code, envCheck.message, false);
    }

    const allowedContexts = ACTION_PERMISSIONS[message.type];
    if (!allowedContexts.includes(senderCheck.context)) {
      return makeErrorResponse(
        requestId,
        'FORBIDDEN_CONTEXT',
        `Action "${message.type}" is not permitted from context "${senderCheck.context}".`,
        false
      );
    }

    try {
      const data = await handleAction(message.type, message.payload ?? {}, senderCheck);
      return { ok: true, requestId: message.requestId, data };
    } catch (err) {
      const code = err instanceof DatabaseError ? err.code : 'INTERNAL_ERROR';
      const retryable = err instanceof DatabaseError ? err.retryable : false;
      // Record classified, redacted error without ever exposing secrets or blocking response.
      if (db.isOpen() && message.type !== 'DIAGNOSTIC_LOG') {
        await diagnostics.recordError(err, { module: 'service_worker', action: message.type }).catch(() => {});
      }
      return makeErrorResponse(requestId, code, err?.message || 'Unexpected service worker error.', retryable);
    }
  }

  async function handleInstalled() {
    await db.open();
    await db.recoverInterruptedOperations();
    // Touch defaults non-destructively so initial settings exist without clearing data.
    await settings.getSettings();
    return { initialized: true };
  }

  async function handleStartup() {
    await db.open();
    return db.recoverInterruptedOperations();
  }

  async function handleSuspend() {
    await db.close();
    return { closed: true };
  }

  async function handleAlarm(alarm) {
    if (alarm && alarm.name === SYNC_RESUME_ALARM) {
      await db.open();
      return db.recoverInterruptedOperations();
    }
    return null;
  }

  function registerListeners() {
    if (_listenersAttached || !runtime) return false;
    _listenersAttached = true;

    if (runtime.onMessage && typeof runtime.onMessage.addListener === 'function') {
      runtime.onMessage.addListener((message, sender, sendResponse) => {
        dispatchMessage(message, sender).then(sendResponse);
        return true; // Async response channel
      });
    }

    if (runtime.onInstalled && typeof runtime.onInstalled.addListener === 'function') {
      runtime.onInstalled.addListener(() => {
        handleInstalled().catch(() => {});
      });
    }

    if (runtime.onStartup && typeof runtime.onStartup.addListener === 'function') {
      runtime.onStartup.addListener(() => {
        handleStartup().catch(() => {});
      });
    }

    if (runtime.onSuspend && typeof runtime.onSuspend.addListener === 'function') {
      runtime.onSuspend.addListener(() => {
        handleSuspend().catch(() => {});
      });
    }

    if (alarms && alarms.onAlarm && typeof alarms.onAlarm.addListener === 'function') {
      alarms.onAlarm.addListener((alarm) => {
        handleAlarm(alarm).catch(() => {});
      });
    }

    return true;
  }

  return {
    PROTOCOL_VERSION,
    dispatchMessage,
    handleInstalled,
    handleStartup,
    handleSuspend,
    handleAlarm,
    registerListeners,
    getLatestTabContext: (tabId) => _latestTabContext.get(tabId) ?? null,
    areListenersAttached: () => _listenersAttached,
  };
}

// Auto-register when running inside a real Chromium MV3 service worker context.
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
  const controller = createServiceWorkerController();
  controller.registerListeners();
}
