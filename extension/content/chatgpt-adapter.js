/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Module: content/chatgpt-adapter.js
 *
 * Resilient, read-only ChatGPT DOM and navigation adapter.
 * Classic MV3 content script (no ESM export syntax) supporting
 * chatgpt.com and chat.openai.com without private/undocumented APIs.
 */
(function initChatGPTAdapterModule(globalScope) {
  'use strict';

  const SUPPORTED_HOSTS = Object.freeze(['chatgpt.com', 'chat.openai.com']);
  const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

  const MESSAGE_CONTAINER_SELECTORS = Object.freeze([
    'main [data-testid="conversation-turns"]',
    'main [role="presentation"]',
    '[data-testid="conversation-turn-list"]',
    'main',
  ]);

  const MESSAGE_ITEM_SELECTORS = Object.freeze([
    'article[data-testid^="conversation-turn-"]',
    '[data-message-author-role]',
  ]);

  const COMPOSER_SELECTORS = Object.freeze([
    '#prompt-textarea',
    'div[contenteditable="true"][id="prompt-textarea"]',
    'textarea[data-id="root"]',
    'form div[contenteditable="true"][role="textbox"]',
    'form textarea',
    'div[contenteditable="true"][data-placeholder]',
  ]);

  const TITLE_SELECTORS = Object.freeze([
    'nav a[aria-current="page"]',
    'nav [data-active="true"]',
    'main h1',
  ]);

  function normalizeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
      return new URL(rawUrl);
    } catch {
      return null;
    }
  }

  function isSupportedHost(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    return SUPPORTED_HOSTS.includes(hostname.trim().toLowerCase());
  }

  function isSupportedUrl(rawUrl) {
    const parsed = normalizeUrl(rawUrl);
    if (!parsed) return false;
    if (parsed.protocol !== 'https:') return false;
    return isSupportedHost(parsed.hostname);
  }

  function parseConversationRoute(rawUrl) {
    const parsed = normalizeUrl(rawUrl);
    if (!parsed || parsed.protocol !== 'https:' || !isSupportedHost(parsed.hostname)) {
      return {
        isSupported: false,
        hostname: parsed ? parsed.hostname.toLowerCase() : '',
        pathname: '',
        conversationId: null,
        gptId: null,
        isConversationPage: false,
        isSharedView: false,
        isArchivedHint: false,
        safeUrl: null,
      };
    }

    const pathname = parsed.pathname || '/';
    let conversationId = null;
    let gptId = null;
    let isSharedView = false;

    const gptChatMatch = pathname.match(/^\/g\/([^/]+)\/c\/([^/?#]+)\/?$/);
    const directChatMatch = pathname.match(/^\/c\/([^/?#]+)\/?$/);
    const shareMatch = pathname.match(/^\/share\/([^/?#]+)\/?$/);

    if (gptChatMatch) {
      if (CONVERSATION_ID_RE.test(gptChatMatch[1])) gptId = gptChatMatch[1];
      if (CONVERSATION_ID_RE.test(gptChatMatch[2])) conversationId = gptChatMatch[2];
    } else if (directChatMatch) {
      if (CONVERSATION_ID_RE.test(directChatMatch[1])) conversationId = directChatMatch[1];
    } else if (shareMatch) {
      if (CONVERSATION_ID_RE.test(shareMatch[1])) conversationId = shareMatch[1];
      isSharedView = true;
    }

    const isArchivedHint = pathname.includes('/archived') || parsed.searchParams.get('archived') === 'true';

    return {
      isSupported: true,
      hostname: parsed.hostname.toLowerCase(),
      pathname,
      conversationId,
      gptId,
      isConversationPage: Boolean(conversationId),
      isSharedView,
      isArchivedHint,
      safeUrl: `${parsed.origin}${pathname}`,
    };
  }

  function cleanDocumentTitle(rawTitle) {
    if (typeof rawTitle !== 'string') return '';
    return rawTitle
      .replace(/\s*[-|–—]\s*ChatGPT\s*$/i, '')
      .replace(/^ChatGPT\s*[-|–—]\s*/i, '')
      .trim()
      .slice(0, 200);
  }

  function safeQuerySelector(root, selector) {
    if (!root || typeof root.querySelector !== 'function') return null;
    try {
      return root.querySelector(selector);
    } catch {
      return null;
    }
  }

  function safeQuerySelectorAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try {
      const list = root.querySelectorAll(selector);
      return list ? Array.from(list) : [];
    } catch {
      return [];
    }
  }

  function createChatGPTAdapter(options = {}) {
    const win = options.window ?? (typeof window !== 'undefined' ? window : null);
    const doc = options.document ?? (win ? win.document : null);
    const MutationObserverCtor =
      options.MutationObserver ?? (win && win.MutationObserver ? win.MutationObserver : globalScope.MutationObserver);
    const debounceMs = typeof options.debounceMs === 'number' && options.debounceMs >= 0 ? options.debounceMs : 200;

    let _observing = false;
    let _lastHref = '';
    let _observer = null;
    let _debounceTimer = null;
    let _onPopState = null;
    let _onHashChange = null;
    let _origPushState = null;
    let _origReplaceState = null;
    let _destroyed = false;

    function getCurrentUrl() {
      if (win && win.location && typeof win.location.href === 'string') {
        return win.location.href;
      }
      return '';
    }

    function isSupportedSite() {
      return isSupportedUrl(getCurrentUrl());
    }

    function getRouteInfo() {
      return parseConversationRoute(getCurrentUrl());
    }

    function getConversationId() {
      return getRouteInfo().conversationId;
    }

    function findMessageContainer() {
      if (!doc) return null;
      for (const selector of MESSAGE_CONTAINER_SELECTORS) {
        const el = safeQuerySelector(doc, selector);
        if (el) return el;
      }
      return null;
    }

    function findMessageElements() {
      if (!doc) return [];
      const container = findMessageContainer();
      const roots = container && container !== doc && typeof container.querySelectorAll === 'function'
        ? [container, doc]
        : [doc];

      for (const root of roots) {
        for (const selector of MESSAGE_ITEM_SELECTORS) {
          const items = safeQuerySelectorAll(root, selector);
          if (items.length > 0) return items;
        }
      }
      return [];
    }

    function getVisibleTurnSummaries() {
      const elements = findMessageElements();
      return elements.map((el, index) => {
        let role = 'unknown';
        if (typeof el.getAttribute === 'function') {
          role = el.getAttribute('data-message-author-role') || '';
          if (!role) {
            const inner = safeQuerySelector(el, '[data-message-author-role]');
            role = inner && typeof inner.getAttribute === 'function'
              ? inner.getAttribute('data-message-author-role') || 'unknown'
              : 'unknown';
          }
        }
        const allowedRole = ['user', 'assistant', 'system', 'tool', 'developer'].includes(role) ? role : 'unknown';
        const text = typeof el.textContent === 'string' ? el.textContent.trim() : '';
        const hasAttachments = Boolean(
          safeQuerySelector(el, 'img, [data-testid*="attachment"], [data-testid*="file"]')
        );
        return {
          turnIndex: index,
          role: allowedRole,
          textLength: text.length,
          hasAttachments,
        };
      });
    }

    function findComposer() {
      if (!doc) return null;
      for (const selector of COMPOSER_SELECTORS) {
        const el = safeQuerySelector(doc, selector);
        if (el) return el;
      }
      return null;
    }

    function detectTitle(route) {
      if (!doc) return '';
      for (const selector of TITLE_SELECTORS) {
        const el = safeQuerySelector(doc, selector);
        const text = el && typeof el.textContent === 'string' ? el.textContent.trim() : '';
        if (text && text.length > 0 && text.toLowerCase() !== 'chatgpt') {
          return text.slice(0, 200);
        }
      }
      const docTitle = cleanDocumentTitle(doc.title || '');
      if (docTitle) return docTitle;
      return route.isConversationPage ? 'Untitled conversation' : '';
    }

    function getConversationMetadata() {
      const route = getRouteInfo();
      const container = route.isSupported ? findMessageContainer() : null;
      const messages = route.isSupported ? findMessageElements() : [];
      const composer = route.isSupported ? findComposer() : null;

      return {
        ...route,
        title: route.isSupported ? detectTitle(route) : '',
        hasMessageContainer: Boolean(container),
        hasComposer: Boolean(composer),
        messageCount: messages.length,
        detectedAt: Date.now(),
      };
    }

    /**
     * Inserts text into the active ChatGPT composer strictly after explicit user action.
     * Never uses innerHTML and never auto-submits the message.
     */
    function insertPromptText(text, insertOptions = {}) {
      if (!isSupportedSite()) {
        return { ok: false, code: 'UNSUPPORTED_ORIGIN', message: 'Prompt insertion is restricted to supported ChatGPT pages.' };
      }
      if (!insertOptions || insertOptions.userInitiated !== true) {
        return { ok: false, code: 'EXPLICIT_ACTION_REQUIRED', message: 'Prompt insertion requires an explicit user action.' };
      }
      if (typeof text !== 'string' || text.length === 0) {
        return { ok: false, code: 'INVALID_PROMPT_TEXT', message: 'Prompt text must be a non-empty string.' };
      }

      const composer = findComposer();
      if (!composer) {
        return { ok: false, code: 'COMPOSER_NOT_FOUND', message: 'ChatGPT message composer was not found on this page.' };
      }

      try {
        const tag = (composer.tagName || '').toLowerCase();
        if (tag === 'textarea' || tag === 'input') {
          const proto = win && win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : null;
          const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
          if (nativeSetter && tag === 'textarea') {
            nativeSetter.call(composer, text);
          } else {
            composer.value = text;
          }
        } else if (composer.isContentEditable || (typeof composer.getAttribute === 'function' && composer.getAttribute('contenteditable') === 'true')) {
          composer.textContent = text;
        } else {
          return { ok: false, code: 'COMPOSER_UNSUPPORTED', message: 'Detected composer element cannot receive text safely.' };
        }

        if (typeof composer.dispatchEvent === 'function' && win && typeof win.Event === 'function') {
          composer.dispatchEvent(new win.Event('input', { bubbles: true }));
        }
        if (typeof composer.focus === 'function') {
          composer.focus();
        }
        return { ok: true, insertedLength: text.length };
      } catch (err) {
        return { ok: false, code: 'INSERT_FAILED', message: err?.message || 'Failed to insert prompt text.' };
      }
    }

    function startObservers(callbacks = {}) {
      if (_observing || _destroyed || !isSupportedSite()) {
        return false;
      }

      const onNavigate = typeof callbacks.onNavigate === 'function' ? callbacks.onNavigate : null;
      const onDomChange = typeof callbacks.onDomChange === 'function' ? callbacks.onDomChange : null;

      _lastHref = getCurrentUrl();
      _observing = true;

      const emitNavigationIfChanged = () => {
        if (_destroyed) return;
        const currentHref = getCurrentUrl();
        if (currentHref === _lastHref) return;
        const previousRoute = parseConversationRoute(_lastHref);
        _lastHref = currentHref;
        if (onNavigate) {
          onNavigate(getConversationMetadata(), previousRoute);
        }
      };

      const scheduleDomUpdate = () => {
        if (_destroyed || !onDomChange) return;
        if (_debounceTimer !== null) {
          clearTimeout(_debounceTimer);
        }
        _debounceTimer = setTimeout(() => {
          _debounceTimer = null;
          if (!_destroyed) {
            onDomChange(getConversationMetadata());
          }
        }, debounceMs);
      };

      if (win && typeof win.addEventListener === 'function') {
        _onPopState = () => {
          emitNavigationIfChanged();
          scheduleDomUpdate();
        };
        _onHashChange = () => {
          emitNavigationIfChanged();
        };
        win.addEventListener('popstate', _onPopState);
        win.addEventListener('hashchange', _onHashChange);
      }

      if (win && win.history) {
        if (typeof win.history.pushState === 'function') {
          _origPushState = win.history.pushState;
          win.history.pushState = function patchedPushState(...args) {
            const res = _origPushState.apply(this, args);
            emitNavigationIfChanged();
            scheduleDomUpdate();
            return res;
          };
        }
        if (typeof win.history.replaceState === 'function') {
          _origReplaceState = win.history.replaceState;
          win.history.replaceState = function patchedReplaceState(...args) {
            const res = _origReplaceState.apply(this, args);
            emitNavigationIfChanged();
            return res;
          };
        }
      }

      if (MutationObserverCtor && doc && doc.body) {
        _observer = new MutationObserverCtor(() => {
          emitNavigationIfChanged();
          scheduleDomUpdate();
        });
        _observer.observe(doc.body, { childList: true, subtree: true });
      }

      return true;
    }

    function destroy() {
      if (_destroyed) return;
      _destroyed = true;
      _observing = false;

      if (_debounceTimer !== null) {
        clearTimeout(_debounceTimer);
        _debounceTimer = null;
      }

      if (_observer) {
        try {
          _observer.disconnect();
        } catch {
          // Ignore disconnect errors during unload
        }
        _observer = null;
      }

      if (win && typeof win.removeEventListener === 'function') {
        if (_onPopState) {
          win.removeEventListener('popstate', _onPopState);
          _onPopState = null;
        }
        if (_onHashChange) {
          win.removeEventListener('hashchange', _onHashChange);
          _onHashChange = null;
        }
      }

      if (win && win.history) {
        if (_origPushState) {
          win.history.pushState = _origPushState;
          _origPushState = null;
        }
        if (_origReplaceState) {
          win.history.replaceState = _origReplaceState;
          _origReplaceState = null;
        }
      }
    }

    return {
      SUPPORTED_HOSTS,
      isSupportedSite,
      getRouteInfo,
      getConversationId,
      getConversationMetadata,
      findMessageContainer,
      findMessageElements,
      getVisibleTurnSummaries,
      findComposer,
      insertPromptText,
      startObservers,
      destroy,
      isObserving: () => _observing,
      isDestroyed: () => _destroyed,
    };
  }

  const exportedApi = {
    SUPPORTED_HOSTS,
    isSupportedHost,
    isSupportedUrl,
    parseConversationRoute,
    cleanDocumentTitle,
    createChatGPTAdapter,
  };

  globalScope.SuperAIManagerAdapter = exportedApi;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportedApi;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
