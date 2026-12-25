/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: content/content-script.js
 *
 * Thin MV3 content script bridge loaded right after chatgpt-adapter.js.
 * Handles safe initialization, validated saim.v1 message passing,
 * SPA navigation notifications, duplicate-listener prevention, and cleanup.
 * Never interferes with ChatGPT or accesses passwords, cookies, or tokens.
 */
(function initContentScriptModule(globalScope) {
  'use strict';

  const PROTOCOL_VERSION = 'saim.v1';
  const SUPPORTED_INCOMING_ACTIONS = Object.freeze(new Set([
    'PAGE_PING',
    'PAGE_GET_CONTEXT',
    'PAGE_GET_VISIBLE_TURNS',
    'COMPOSER_INSERT_PROMPT',
  ]));

  function generateRequestId() {
    if (globalScope.crypto && typeof globalScope.crypto.randomUUID === 'function') {
      return globalScope.crypto.randomUUID();
    }
    return `saim_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function createEnvelope(type, payload = {}) {
    return {
      protocol: PROTOCOL_VERSION,
      requestId: generateRequestId(),
      type,
      payload,
      timestamp: Date.now(),
    };
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function validateIncomingMessage(message, sender, expectedExtensionId) {
    if (!isPlainObject(message)) {
      return { ok: false, code: 'INVALID_MESSAGE', message: 'Message must be a plain object.' };
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      return { ok: false, code: 'INVALID_PROTOCOL', message: `Expected protocol "${PROTOCOL_VERSION}".` };
    }
    if (typeof message.requestId !== 'string' || message.requestId.trim().length === 0) {
      return { ok: false, code: 'INVALID_REQUEST_ID', message: 'Missing or invalid requestId.' };
    }
    if (typeof message.type !== 'string' || !SUPPORTED_INCOMING_ACTIONS.has(message.type)) {
      return { ok: false, code: 'UNSUPPORTED_ACTION', message: `Action "${String(message.type)}" is not permitted in content script.` };
    }
    if (message.payload !== undefined && !isPlainObject(message.payload)) {
      return { ok: false, code: 'INVALID_PAYLOAD', message: 'Message payload must be an object.' };
    }
    if (expectedExtensionId && (!sender || sender.id !== expectedExtensionId)) {
      return { ok: false, code: 'UNAUTHORIZED_SENDER', message: 'Rejected message from unauthorized sender.' };
    }
    return { ok: true };
  }

  function createContentScriptController(options = {}) {
    const adapterApi = options.adapterApi ?? globalScope.SuperAIManagerAdapter;
    const runtime = options.runtime ?? (typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime : null);
    const win = options.window ?? (typeof window !== 'undefined' ? window : null);

    if (!adapterApi || typeof adapterApi.createChatGPTAdapter !== 'function') {
      return {
        initialized: false,
        reason: 'ADAPTER_MISSING',
        init: () => false,
        destroy: () => {},
        handleMessage: () => ({ ok: false, error: { code: 'ADAPTER_MISSING', message: 'Adapter not loaded.' } }),
      };
    }

    const adapter = options.adapter ?? adapterApi.createChatGPTAdapter({ window: win });
    let _initialized = false;
    let _destroyed = false;
    let _messageListener = null;
    let _pageHideListener = null;

    function sendToBackground(type, payload = {}) {
      if (!runtime || typeof runtime.sendMessage !== 'function' || _destroyed) {
        return Promise.resolve({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'Extension runtime unavailable.' } });
      }
      const envelope = createEnvelope(type, payload);
      try {
        const result = runtime.sendMessage(envelope);
        if (result && typeof result.then === 'function') {
          return result.catch((err) => ({
            ok: false,
            error: {
              code: 'CONTEXT_INVALIDATED',
              message: err?.message || 'Background connection unavailable.',
              retryable: true,
            },
          }));
        }
        return Promise.resolve(result ?? { ok: true });
      } catch (err) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'SEND_FAILED',
            message: err?.message || 'Failed to send runtime message.',
            retryable: true,
          },
        });
      }
    }

    function handleMessage(message, sender, sendResponse) {
      const expectedId = runtime ? runtime.id : null;
      const validation = validateIncomingMessage(message, sender, expectedId);
      if (!validation.ok) {
        const errResp = {
          ok: false,
          requestId: isPlainObject(message) ? message.requestId ?? null : null,
          error: { code: validation.code, message: validation.message, retryable: false },
        };
        if (typeof sendResponse === 'function') sendResponse(errResp);
        return errResp;
      }

      let response;
      const payload = message.payload ?? {};

      switch (message.type) {
        case 'PAGE_PING':
          response = {
            ok: true,
            requestId: message.requestId,
            data: {
              active: !_destroyed,
              isSupported: adapter.isSupportedSite(),
              observing: adapter.isObserving(),
              conversationId: adapter.getConversationId(),
            },
          };
          break;

        case 'PAGE_GET_CONTEXT':
          response = {
            ok: true,
            requestId: message.requestId,
            data: adapter.getConversationMetadata(),
          };
          break;

        case 'PAGE_GET_VISIBLE_TURNS':
          response = {
            ok: true,
            requestId: message.requestId,
            data: {
              conversationId: adapter.getConversationId(),
              turns: adapter.getVisibleTurnSummaries(),
            },
          };
          break;

        case 'COMPOSER_INSERT_PROMPT': {
          const insertResult = adapter.insertPromptText(payload.renderedText, {
            userInitiated: payload.userInitiated === true,
          });
          if (insertResult.ok) {
            response = { ok: true, requestId: message.requestId, data: insertResult };
          } else {
            response = {
              ok: false,
              requestId: message.requestId,
              error: { code: insertResult.code, message: insertResult.message, retryable: false },
            };
          }
          break;
        }

        default:
          response = {
            ok: false,
            requestId: message.requestId,
            error: { code: 'UNSUPPORTED_ACTION', message: 'Action not supported.', retryable: false },
          };
      }

      if (typeof sendResponse === 'function') sendResponse(response);
      return response;
    }

    function init() {
      if (_initialized || _destroyed) return false;
      if (!adapter.isSupportedSite()) {
        return false;
      }

      _initialized = true;

      if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === 'function') {
        _messageListener = (msg, sender, sendResponse) => {
          handleMessage(msg, sender, sendResponse);
          return false;
        };
        runtime.onMessage.addListener(_messageListener);
      }

      adapter.startObservers({
        onNavigate: (metadata, previousRoute) => {
          sendToBackground('PAGE_NAVIGATED', {
            metadata,
            previousConversationId: previousRoute ? previousRoute.conversationId : null,
          });
        },
        onDomChange: (metadata) => {
          if (metadata.conversationId) {
            sendToBackground('CONVERSATION_UPSERT_METADATA', {
              id: metadata.conversationId,
              title: metadata.title || 'Untitled conversation',
              messageCount: metadata.messageCount,
              isArchived: metadata.isArchivedHint,
              updatedAt: metadata.detectedAt,
              safeUrl: metadata.safeUrl,
            });
          }
        },
      });

      if (win && typeof win.addEventListener === 'function') {
        _pageHideListener = () => destroy();
        win.addEventListener('pagehide', _pageHideListener);
      }

      // Send initial context snapshot quietly (safe if background worker is asleep).
      sendToBackground('PAGE_NAVIGATED', {
        metadata: adapter.getConversationMetadata(),
        previousConversationId: null,
      });

      return true;
    }

    function destroy() {
      if (_destroyed) return;
      _destroyed = true;
      _initialized = false;

      adapter.destroy();

      if (_messageListener && runtime && runtime.onMessage && typeof runtime.onMessage.removeListener === 'function') {
        try {
          runtime.onMessage.removeListener(_messageListener);
        } catch {
          // Ignore teardown errors
        }
        _messageListener = null;
      }

      if (_pageHideListener && win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('pagehide', _pageHideListener);
        _pageHideListener = null;
      }
    }

    return {
      PROTOCOL_VERSION,
      adapter,
      init,
      destroy,
      handleMessage,
      sendToBackground,
      isInitialized: () => _initialized,
      isDestroyed: () => _destroyed,
    };
  }

  const exportedApi = {
    PROTOCOL_VERSION,
    SUPPORTED_INCOMING_ACTIONS,
    createEnvelope,
    validateIncomingMessage,
    createContentScriptController,
  };

  globalScope.SuperAIManagerContentScript = exportedApi;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportedApi;
  }

  // Auto-boot only inside a real browser extension content-script environment,
  // guarded against duplicate injection on SPA refreshes.
  const isBrowserExtension =
    typeof window !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime && chrome.runtime.id) &&
    !globalScope.__SAIM_CONTENT_SCRIPT_BOOTED__;

  if (isBrowserExtension) {
    const controller = createContentScriptController();
    if (controller.init()) {
      globalScope.__SAIM_CONTENT_SCRIPT_BOOTED__ = true;
      globalScope.__SAIM_CONTENT_SCRIPT_INSTANCE__ = controller;
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
