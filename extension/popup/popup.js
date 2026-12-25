/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Extension Popup Controller
 *
 * Security & Architecture invariants:
 * - Zero direct IndexedDB access; routes strictly via validated `saim.v1` messages.
 * - Zero `innerHTML` sinks; renders solely via `createElement` + `textContent`.
 * - Zero fake conversation data.
 * - Feature-detects `chrome.sidePanel` and falls back to opening a tab (Kiwi Browser).
 */

import {
  sendSaimMessage,
  formatLocalDateTime,
  escapeText,
  getConversationDateTs,
  parseLocalDateKey,
} from '../dashboard/dashboard.js';

const ALLOWED_VIEWS = Object.freeze([
  'calendar',
  'conversations',
  'archive',
  'folders',
  'tags',
  'prompts',
  'exports',
  'sync',
  'settings',
]);

// ==================== Pure Testable Helpers ====================

/**
 * Builds a safe relative extension URL targeting the full Dashboard view, date, or conversation.
 */
export function buildDashboardUrl({ view = 'calendar', dateKey = null, conversationId = null } = {}) {
  const safeView = ALLOWED_VIEWS.includes(view) ? view : 'calendar';
  const params = new URLSearchParams();
  params.set('view', safeView);
  if (dateKey && parseLocalDateKey(dateKey)) {
    params.set('date', dateKey.trim());
  }
  if (typeof conversationId === 'string' && conversationId.trim()) {
    params.set('conversation', conversationId.trim());
  }
  return `dashboard/dashboard.html?${params.toString()}`;
}

/**
 * Feature-detects Chromium `sidePanel.open` support safely.
 */
export function detectSidePanelSupport(chromeApi = globalThis.chrome) {
  return Boolean(chromeApi?.sidePanel && typeof chromeApi.sidePanel.open === 'function');
}

/**
 * Opens a Dashboard deep link in a new browser tab without leaking opener references.
 */
export async function openDashboardTarget(target = {}, chromeApi = globalThis.chrome) {
  const relPath = buildDashboardUrl(target);
  const url = typeof chromeApi?.runtime?.getURL === 'function'
    ? chromeApi.runtime.getURL(relPath)
    : `../${relPath}`;

  if (typeof chromeApi?.tabs?.create === 'function') {
    await chromeApi.tabs.create({ url });
    return { opened: 'tabs', url };
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
    return { opened: 'window', url };
  }
  return { opened: 'none', url };
}

/**
 * Opens the Side Panel natively when supported, otherwise opens sidepanel.html in a tab.
 */
export async function openSidePanelWithFallback(chromeApi = globalThis.chrome) {
  if (detectSidePanelSupport(chromeApi) && typeof chromeApi?.windows?.getCurrent === 'function') {
    try {
      const win = await chromeApi.windows.getCurrent();
      if (win && typeof win.id === 'number') {
        await chromeApi.sidePanel.open({ windowId: win.id });
        return { mode: 'sidepanel', fallback: false };
      }
    } catch {
      // Fall through cleanly to tab fallback when browser refuses sidePanel.open
    }
  }
  const relPath = 'sidepanel/sidepanel.html';
  const url = typeof chromeApi?.runtime?.getURL === 'function'
    ? chromeApi.runtime.getURL(relPath)
    : `../${relPath}`;
  if (typeof chromeApi?.tabs?.create === 'function') {
    await chromeApi.tabs.create({ url });
    return { mode: 'tab', fallback: true, url };
  }
  return { mode: 'none', fallback: true, url };
}

/**
 * Normalizes conversation items for compact popup/sidepanel lists without fabricating fields.
 */
export function normalizeConversationSummary(conv) {
  if (!conv || typeof conv !== 'object') return null;
  const ts = getConversationDateTs(conv);
  return {
    id: escapeText(conv.id),
    title: escapeText(conv.title) || 'Untitled conversation',
    dateLabel: formatLocalDateTime(ts),
    timestamp: ts,
    statusLabel: conv.isArchived ? 'Archived' : 'Active',
    isIncomplete: Boolean(conv.syncStatus && conv.syncStatus !== 'complete'),
    syncStatus: escapeText(conv.syncStatus || ''),
    messageCount: typeof conv.messageCount === 'number' ? conv.messageCount : null,
  };
}

// ==================== DOM Utilities ====================

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = escapeText(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// ==================== Popup Controller ====================

export function initPopup(options = {}) {
  const listRoot = options.listRoot ?? document.getElementById('popup-list-root');
  if (!listRoot) return null;

  const chromeApi = options.chrome ?? globalThis.chrome;
  const send = (type, payload) => sendSaimMessage(type, payload, chromeApi?.runtime);

  const refs = {
    statusBar: document.getElementById('popup-status'),
    contextLabel: document.getElementById('popup-context'),
    statChats: document.getElementById('stat-conversations'),
    statMsgs: document.getElementById('stat-messages'),
    statPrompts: document.getElementById('stat-prompts'),
    btnTheme: document.getElementById('btn-popup-theme'),
    btnCalendar: document.getElementById('btn-open-calendar'),
    btnDashboard: document.getElementById('btn-open-dashboard'),
    btnSidePanel: document.getElementById('btn-open-sidepanel'),
    btnArchive: document.getElementById('btn-open-archive'),
    btnSettings: document.getElementById('btn-open-settings'),
    btnRefresh: document.getElementById('btn-popup-refresh'),
    searchForm: document.getElementById('popup-search-form'),
    searchInput: document.getElementById('popup-search-input'),
    btnClearSearch: document.getElementById('btn-popup-clear-search'),
    truncationNote: document.getElementById('popup-truncation-note'),
    listHeading: document.getElementById('popup-list-heading'),
    listRoot,
    fallbackNote: document.getElementById('popup-fallback-note'),
  };

  let currentQuery = '';

  function setStatus(message, isError = false) {
    if (!refs.statusBar) return;
    if (!message) {
      refs.statusBar.hidden = true;
      refs.statusBar.textContent = '';
      refs.statusBar.className = 'status-bar';
      return;
    }
    refs.statusBar.textContent = escapeText(message);
    refs.statusBar.className = isError ? 'status-bar is-error' : 'status-bar';
    refs.statusBar.hidden = false;
  }

  function applyTheme(mode) {
    const prefersDark = typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = mode === 'dark' || (mode === 'system' && prefersDark);
    document.documentElement.classList.toggle('theme-dark', isDark);
  }

  function renderMessage(text) {
    clearNode(refs.listRoot);
    refs.listRoot.appendChild(el('div', { className: 'state-msg', text }));
  }

  function renderConversationList(items, emptyText) {
    clearNode(refs.listRoot);
    const normalized = (Array.isArray(items) ? items : [])
      .map(normalizeConversationSummary)
      .filter((item) => item && item.id);

    if (normalized.length === 0) {
      renderMessage(emptyText);
      return;
    }

    for (const item of normalized) {
      const metaParts = [
        item.dateLabel,
        item.messageCount !== null ? `${item.messageCount} msgs` : null,
        item.statusLabel,
        item.isIncomplete ? item.syncStatus : null,
      ].filter(Boolean);

      refs.listRoot.appendChild(el('button', {
        type: 'button',
        className: 'conv-item',
        onClick: async () => {
          await openDashboardTarget({ view: 'calendar', conversationId: item.id }, chromeApi);
        },
      }, [
        el('span', { className: 'conv-title', text: item.title }),
        el('span', { className: 'conv-meta', text: metaParts.join(' · ') }),
      ]));
    }
  }

  async function loadStats() {
    const res = await send('DB_GET_COUNTS');
    if (!res.ok) {
      if (refs.statChats) refs.statChats.textContent = '–';
      if (refs.statMsgs) refs.statMsgs.textContent = '–';
      if (refs.statPrompts) refs.statPrompts.textContent = '–';
      return;
    }
    const c = res.data?.counts ?? {};
    if (refs.statChats) refs.statChats.textContent = String(c.conversations ?? 0);
    if (refs.statMsgs) refs.statMsgs.textContent = String(c.messages ?? 0);
    if (refs.statPrompts) refs.statPrompts.textContent = String(c.prompts ?? 0);
  }

  async function loadConversations(query = '') {
    currentQuery = query.trim();
    if (refs.btnClearSearch) refs.btnClearSearch.hidden = !currentQuery;
    if (refs.listHeading) {
      refs.listHeading.textContent = currentQuery ? `Results for "${currentQuery}"` : 'Recent conversations';
    }
    if (refs.truncationNote) refs.truncationNote.hidden = true;
    renderMessage(currentQuery ? 'Searching local archive…' : 'Loading recent conversations…');

    const res = await send('CONVERSATION_SEARCH', {
      query: currentQuery || undefined,
      searchMessages: Boolean(currentQuery),
      status: 'all',
      sortBy: 'updatedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 8,
    });

    if (!res.ok) {
      setStatus(res.error?.message || 'Unable to load conversations.', true);
      renderMessage('Could not read local conversations. Try refreshing.');
      return;
    }
    setStatus('');
    if (refs.truncationNote) {
      refs.truncationNote.hidden = !res.data?.messageSearchTruncated;
    }
    const emptyText = currentQuery
      ? 'No matching conversations found.'
      : 'No local conversations stored yet.';
    renderConversationList(res.data?.items ?? [], emptyText);
  }

  // Bind navigation actions
  refs.btnCalendar?.addEventListener('click', () => openDashboardTarget({ view: 'calendar' }, chromeApi));
  refs.btnDashboard?.addEventListener('click', () => openDashboardTarget({ view: 'conversations' }, chromeApi));
  refs.btnArchive?.addEventListener('click', () => openDashboardTarget({ view: 'archive' }, chromeApi));
  refs.btnSettings?.addEventListener('click', () => openDashboardTarget({ view: 'settings' }, chromeApi));

  refs.btnSidePanel?.addEventListener('click', async () => {
    const out = await openSidePanelWithFallback(chromeApi);
    if (out.fallback && refs.fallbackNote) refs.fallbackNote.hidden = false;
  });

  refs.btnRefresh?.addEventListener('click', () => {
    loadStats();
    loadConversations(currentQuery);
  });

  refs.searchForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    loadConversations(refs.searchInput?.value ?? '');
  });

  refs.btnClearSearch?.addEventListener('click', () => {
    if (refs.searchInput) refs.searchInput.value = '';
    loadConversations('');
    refs.searchInput?.focus();
  });

  refs.btnTheme?.addEventListener('click', async () => {
    const isDark = document.documentElement.classList.contains('theme-dark');
    const nextMode = isDark ? 'light' : 'dark';
    applyTheme(nextMode);
    await send('SETTINGS_UPDATE', { patch: { theme: { mode: nextMode } } });
  });

  // Boot
  (async () => {
    if (!detectSidePanelSupport(chromeApi) && refs.fallbackNote) {
      refs.fallbackNote.hidden = false;
    }
    const cfgRes = await send('SETTINGS_GET');
    if (cfgRes.ok && cfgRes.data?.settings?.theme?.mode) {
      applyTheme(cfgRes.data.settings.theme.mode);
    } else {
      applyTheme('system');
    }
    await Promise.all([loadStats(), loadConversations('')]);
  })();

  return { loadConversations, loadStats };
}

if (typeof document !== 'undefined' && document.getElementById('popup-list-root')) {
  initPopup();
}
