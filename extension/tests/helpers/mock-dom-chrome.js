/**
 * Minimal DOM + Chrome extension runtime mock helpers for Node.js tests.
 * Zero external dependencies.
 */

export function createMockEventEmitter() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListener(fn) {
      return listeners.has(fn);
    },
    count() {
      return listeners.size;
    },
    emit(...args) {
      return Array.from(listeners).map((fn) => fn(...args));
    },
  };
}

export function createMockMutationObserver() {
  const instances = [];

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.connected = false;
      this.target = null;
      this.options = null;
      instances.push(this);
    }
    observe(target, options) {
      this.connected = true;
      this.target = target;
      this.options = options;
    }
    disconnect() {
      this.connected = false;
    }
    trigger(records = []) {
      if (this.connected) {
        this.callback(records, this);
      }
    }
  }

  return { MockMutationObserver, instances };
}

export function createMockWindow(initialUrl = 'https://chatgpt.com/c/conv_abc12345') {
  let href = initialUrl;
  const listeners = new Map();
  const { MockMutationObserver, instances } = createMockMutationObserver();

  const selectors = new Map();
  const selectorAll = new Map();

  const doc = {
    title: 'Sample Architecture Chat - ChatGPT',
    body: { nodeName: 'BODY' },
    querySelector(sel) {
      return selectors.get(sel) ?? null;
    },
    querySelectorAll(sel) {
      return selectorAll.get(sel) ?? [];
    },
  };

  class MockEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = Boolean(opts.bubbles);
    }
  }

  const origPushState = function pushState(_state, _title, nextUrl) {
    if (nextUrl) {
      href = new URL(nextUrl, href).href;
    }
  };
  const origReplaceState = function replaceState(_state, _title, nextUrl) {
    if (nextUrl) {
      href = new URL(nextUrl, href).href;
    }
  };

  const win = {
    location: {
      get href() {
        return href;
      },
      set href(val) {
        href = val;
      },
    },
    document: doc,
    Event: MockEvent,
    MutationObserver: MockMutationObserver,
    history: {
      pushState: origPushState,
      replaceState: origReplaceState,
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = listeners.get(evt.type);
      if (set) {
        for (const fn of set) fn(evt);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };

  return {
    win,
    doc,
    observers: instances,
    origPushState,
    origReplaceState,
    setQuerySelector(sel, el) {
      selectors.set(sel, el);
    },
    setQuerySelectorAll(sel, list) {
      selectorAll.set(sel, list);
    },
    setUrl(next) {
      href = next;
    },
  };
}

export function createMockRuntime(extensionId = 'test_ext_id_12345', sendImpl = null) {
  const sentMessages = [];
  const onMessage = createMockEventEmitter();
  const onInstalled = createMockEventEmitter();
  const onStartup = createMockEventEmitter();
  const onSuspend = createMockEventEmitter();

  const runtime = {
    id: extensionId,
    onMessage,
    onInstalled,
    onStartup,
    onSuspend,
    sendMessage(msg) {
      sentMessages.push(msg);
      if (typeof sendImpl === 'function') return sendImpl(msg);
      return Promise.resolve({ ok: true });
    },
  };

  return { runtime, sentMessages, onMessage, onInstalled, onStartup, onSuspend };
}
