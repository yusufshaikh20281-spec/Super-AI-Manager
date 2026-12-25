/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Browser Side Panel Controller
 *
 * Security & Architecture invariants:
 * - Zero direct IndexedDB access; routes strictly via validated `saim.v1` messages.
 * - Zero `innerHTML` sinks; renders solely via `createElement` + `textContent`.
 * - Zero fake conversation data.
 * - Reuses shared pure helpers from dashboard.js and popup.js.
 */

import {
  sendSaimMessage,
  toLocalDateKey,
  parseLocalDateKey,
  getLocalDayBounds,
  getLocalTimeZoneLabel,
  getConversationDateTs,
  formatLocalDateTime,
  escapeText,
} from '../dashboard/dashboard.js';

import {
  openDashboardTarget,
  normalizeConversationSummary,
} from '../popup/popup.js';

const MAX_RECENT_FETCH = 250;

// ==================== Pure Testable Helpers ====================

/**
 * Shifts a `YYYY-MM-DD` local date key by `deltaDays` safely across month/year boundaries.
 */
export function shiftLocalDateKey(dateKey, deltaDays) {
  const parts = parseLocalDateKey(dateKey);
  if (!parts || !Number.isFinite(deltaDays)) return null;
  const d = new Date(parts.year, parts.monthIndex, parts.day);
  d.setDate(d.getDate() + Math.trunc(deltaDays));
  return toLocalDateKey(d);
}

/**
 * Groups conversations by local-timezone `YYYY-MM-DD` date key and isolates invalid timestamps.
 */
export function groupConversationsByLocalDate(conversations = []) {
  const byDate = Object.create(null);
  const invalid = [];

  for (const conv of Array.isArray(conversations) ? conversations : []) {
    const ts = getConversationDateTs(conv);
    const key = toLocalDateKey(ts);
    if (!key) {
      invalid.push(conv);
      continue;
    }
    if (!byDate[key]) byDate[key] = [];
    byDate[key].push(conv);
  }

  for (const key of Object.keys(byDate)) {
    byDate[key].sort((a, b) => {
      const tb = getConversationDateTs(b) ?? 0;
      const ta = getConversationDateTs(a) ?? 0;
      return tb - ta || escapeText(a?.id).localeCompare(escapeText(b?.id));
    });
  }

  return { byDate, invalid };
}

/**
 * Produces a newest-first summary of dates containing conversations (bounded to `limit`).
 */
export function buildSidePanelDateSummary(conversations = [], limit = 12) {
  const { byDate, invalid } = groupConversationsByLocalDate(conversations);
  const keys = Object.keys(byDate).sort((a, b) => b.localeCompare(a)).slice(0, Math.max(1, limit));
  const dates = keys.map((dateKey) => {
    const items = byDate[dateKey];
    let archivedCount = 0;
    let incompleteCount = 0;
    for (const c of items) {
      if (c?.isArchived) archivedCount += 1;
      if (c?.syncStatus && c.syncStatus !== 'complete') incompleteCount += 1;
    }
    return { dateKey, count: items.length, archivedCount, incompleteCount };
  });
  return { dates, byDate, invalidCount: invalid.length };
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

// ==================== Side Panel Controller ====================

export function initSidePanel(options = {}) {
  const main = options.main ?? document.getElementById('sp-main');
  if (!main) return null;

  const chromeApi = options.chrome ?? globalThis.chrome;
  const send = (type, payload) => sendSaimMessage(type, payload, chromeApi?.runtime);

  const refs = {
    btnTheme: document.getElementById('sp-btn-theme'),
    btnDashboard: document.getElementById('sp-btn-dashboard'),
    tabs: Array.from(document.querySelectorAll('.sp-tab[data-tab]')),
    statusBar: document.getElementById('sp-status'),
    panelDates: document.getElementById('sp-panel-dates'),
    panelRecent: document.getElementById('sp-panel-recent'),
    panelSearch: document.getElementById('sp-panel-search'),
    prevDay: document.getElementById('sp-prev-day'),
    nextDay: document.getElementById('sp-next-day'),
    btnToday: document.getElementById('sp-btn-today'),
    dateInput: document.getElementById('sp-date-input'),
    tzLabel: document.getElementById('sp-tz-label'),
    openDateDash: document.getElementById('sp-open-date-in-dash'),
    dateSummary: document.getElementById('sp-date-summary'),
    dateList: document.getElementById('sp-date-list'),
    refreshRecent: document.getElementById('sp-refresh-recent'),
    recentList: document.getElementById('sp-recent-list'),
    searchForm: document.getElementById('sp-search-form'),
    searchInput: document.getElementById('sp-search-input'),
    searchMessages: document.getElementById('sp-search-messages'),
    truncationNote: document.getElementById('sp-truncation-note'),
    searchList: document.getElementById('sp-search-list'),
    linkCalendar: document.getElementById('sp-link-calendar'),
    linkArchive: document.getElementById('sp-link-archive'),
    linkSettings: document.getElementById('sp-link-settings'),
  };

  const state = {
    activeTab: 'dates',
    selectedDateKey: toLocalDateKey(Date.now()),
    lastSearchQuery: '',
  };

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

  function renderStateMessage(container, text) {
    clearNode(container);
    container.appendChild(el('div', { className: 'state-msg', text }));
  }

  function renderConversationCards(container, items, emptyText, openView = 'calendar', dateKey = null) {
    clearNode(container);
    const normalized = (Array.isArray(items) ? items : [])
      .map(normalizeConversationSummary)
      .filter((item) => item && item.id);

    if (normalized.length === 0) {
      renderStateMessage(container, emptyText);
      return;
    }

    for (const item of normalized) {
      const meta = [
        item.dateLabel,
        item.messageCount !== null ? `${item.messageCount} msgs` : null,
        item.statusLabel,
        item.isIncomplete ? `Incomplete (${item.syncStatus})` : null,
      ].filter(Boolean).join(' · ');

      container.appendChild(el('button', {
        type: 'button',
        className: 'conv-card',
        onClick: () => openDashboardTarget({ view: openView, dateKey, conversationId: item.id }, chromeApi),
      }, [
        el('span', { className: 'conv-title', text: item.title }),
        el('span', { className: 'conv-meta', text: meta }),
        el('span', { className: 'conv-open-hint', text: 'Open in Dashboard reader →' }),
      ]));
    }
  }

  function switchTab(tab) {
    state.activeTab = ['dates', 'recent', 'search'].includes(tab) ? tab : 'dates';
    for (const btn of refs.tabs) {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    if (refs.panelDates) refs.panelDates.hidden = state.activeTab !== 'dates';
    if (refs.panelRecent) refs.panelRecent.hidden = state.activeTab !== 'recent';
    if (refs.panelSearch) refs.panelSearch.hidden = state.activeTab !== 'search';

    if (state.activeTab === 'dates') loadDateView();
    else if (state.activeTab === 'recent') loadRecentView();
    else if (state.activeTab === 'search' && !state.lastSearchQuery) {
      renderStateMessage(refs.searchList, 'Enter a title or message keyword to search your local archive.');
    }
  }

  async function loadDateView() {
    if (refs.dateInput && state.selectedDateKey) refs.dateInput.value = state.selectedDateKey;
    if (refs.tzLabel) refs.tzLabel.textContent = `Timezone: ${getLocalTimeZoneLabel()}`;
    renderStateMessage(refs.dateList, 'Loading date-wise conversations…');

    const [summaryRes, dayRes] = await Promise.all([
      send('CONVERSATION_SEARCH', { status: 'all', sortBy: 'updatedAt', sortDir: 'desc', page: 1, pageSize: MAX_RECENT_FETCH }),
      state.selectedDateKey && getLocalDayBounds(state.selectedDateKey)
        ? send('CONVERSATION_SEARCH', {
            status: 'all',
            dateFrom: getLocalDayBounds(state.selectedDateKey).startMs,
            dateTo: getLocalDayBounds(state.selectedDateKey).endMs,
            sortBy: 'updatedAt',
            sortDir: 'desc',
            page: 1,
            pageSize: 50,
          })
        : Promise.resolve({ ok: true, data: { items: [] } }),
    ]);

    if (!summaryRes.ok || !dayRes.ok) {
      setStatus((summaryRes.error || dayRes.error)?.message || 'Unable to load conversations.', true);
      renderStateMessage(refs.dateList, 'Error loading local archive. Try switching tabs or reopening.');
      return;
    }

    const summary = buildSidePanelDateSummary(summaryRes.data?.items ?? [], 10);
    if (summary.invalidCount > 0) {
      setStatus(`${summary.invalidCount} conversation(s) have missing/invalid timestamps. View them in the full Dashboard.`);
    } else {
      setStatus('');
    }

    if (refs.dateSummary) {
      clearNode(refs.dateSummary);
      for (const entry of summary.dates) {
        const isSel = entry.dateKey === state.selectedDateKey;
        const label = entry.archivedCount > 0
          ? `${entry.dateKey} (${entry.count}, ${entry.archivedCount} arch)`
          : `${entry.dateKey} (${entry.count})`;
        refs.dateSummary.appendChild(el('button', {
          type: 'button',
          className: isSel ? 'date-chip is-selected' : 'date-chip',
          'aria-pressed': String(isSel),
          text: label,
          onClick: () => {
            state.selectedDateKey = entry.dateKey;
            loadDateView();
          },
        }));
      }
    }

    // Filter precisely by selected local date key (guards against createdAt/updatedAt mismatch)
    const exactDayItems = (dayRes.data?.items ?? []).filter((conv) => {
      const key = toLocalDateKey(getConversationDateTs(conv));
      return key === state.selectedDateKey;
    });
    const listToShow = exactDayItems.length > 0 ? exactDayItems : (summary.byDate[state.selectedDateKey] ?? []);

    renderConversationCards(
      refs.dateList,
      listToShow,
      (summaryRes.data?.items?.length ?? 0) === 0
        ? 'No conversations archived locally yet.'
        : `No conversations recorded on ${state.selectedDateKey}.`,
      'calendar',
      state.selectedDateKey
    );
  }

  async function loadRecentView() {
    renderStateMessage(refs.recentList, 'Loading recent conversations…');
    const res = await send('CONVERSATION_SEARCH', {
      status: 'all',
      sortBy: 'updatedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 20,
    });
    if (!res.ok) {
      setStatus(res.error?.message || 'Unable to load recent conversations.', true);
      renderStateMessage(refs.recentList, 'Could not load recent conversations.');
      return;
    }
    setStatus('');
    renderConversationCards(
      refs.recentList,
      res.data?.items ?? [],
      'No conversations archived locally yet.',
      'calendar'
    );
  }

  async function runSearch() {
    const query = refs.searchInput?.value.trim() ?? '';
    state.lastSearchQuery = query;
    if (refs.truncationNote) refs.truncationNote.hidden = true;

    if (!query) {
      renderStateMessage(refs.searchList, 'Enter a title or message keyword to search your local archive.');
      return;
    }

    renderStateMessage(refs.searchList, 'Searching local archive…');
    const res = await send('CONVERSATION_SEARCH', {
      query,
      searchMessages: Boolean(refs.searchMessages?.checked),
      status: 'all',
      sortBy: 'updatedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 25,
    });

    if (!res.ok) {
      setStatus(res.error?.message || 'Search failed.', true);
      renderStateMessage(refs.searchList, 'Search failed. Please try again.');
      return;
    }
    setStatus('');
    if (refs.truncationNote) refs.truncationNote.hidden = !res.data?.messageSearchTruncated;
    renderConversationCards(
      refs.searchList,
      res.data?.items ?? [],
      `No conversations matched "${query}".`,
      'calendar'
    );
  }

  // Bind UI events
  for (const btn of refs.tabs) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }

  refs.prevDay?.addEventListener('click', () => {
    const prev = shiftLocalDateKey(state.selectedDateKey, -1);
    if (prev) {
      state.selectedDateKey = prev;
      loadDateView();
    }
  });
  refs.nextDay?.addEventListener('click', () => {
    const next = shiftLocalDateKey(state.selectedDateKey, 1);
    if (next) {
      state.selectedDateKey = next;
      loadDateView();
    }
  });
  refs.btnToday?.addEventListener('click', () => {
    state.selectedDateKey = toLocalDateKey(Date.now());
    loadDateView();
  });
  refs.dateInput?.addEventListener('change', () => {
    if (parseLocalDateKey(refs.dateInput.value)) {
      state.selectedDateKey = refs.dateInput.value;
      loadDateView();
    }
  });
  refs.openDateDash?.addEventListener('click', () => {
    openDashboardTarget({ view: 'calendar', dateKey: state.selectedDateKey }, chromeApi);
  });

  refs.refreshRecent?.addEventListener('click', () => loadRecentView());
  refs.searchForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    runSearch();
  });

  refs.btnDashboard?.addEventListener('click', () => openDashboardTarget({ view: 'calendar' }, chromeApi));
  refs.linkCalendar?.addEventListener('click', () => openDashboardTarget({ view: 'calendar', dateKey: state.selectedDateKey }, chromeApi));
  refs.linkArchive?.addEventListener('click', () => openDashboardTarget({ view: 'archive' }, chromeApi));
  refs.linkSettings?.addEventListener('click', () => openDashboardTarget({ view: 'settings' }, chromeApi));

  refs.btnTheme?.addEventListener('click', async () => {
    const isDark = document.documentElement.classList.contains('theme-dark');
    const nextMode = isDark ? 'light' : 'dark';
    applyTheme(nextMode);
    await send('SETTINGS_UPDATE', { patch: { theme: { mode: nextMode } } });
  });

  // Boot
  (async () => {
    const cfgRes = await send('SETTINGS_GET');
    if (cfgRes.ok && cfgRes.data?.settings?.theme?.mode) {
      applyTheme(cfgRes.data.settings.theme.mode);
    } else {
      applyTheme('system');
    }
    await loadDateView();
  })();

  return { switchTab, loadDateView, loadRecentView, runSearch, state };
}

// Unused import sanity check marker kept clear: formatLocalDateTime is exported indirectly if needed
void formatLocalDateTime;

if (typeof document !== 'undefined' && document.getElementById('sp-main')) {
  initSidePanel();
}
