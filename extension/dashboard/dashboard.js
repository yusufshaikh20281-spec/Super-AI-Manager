/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Dashboard UI Controller & Date-Wise Chat Reader
 *
 * Security & Architecture invariants:
 * - Zero direct IndexedDB access; all persistence routes through validated
 *   `saim.v1` service-worker messages.
 * - Zero `innerHTML` with dynamic content; every node uses `createElement` + `textContent`.
 * - Zero fake conversation data in production UI.
 * - Exports pure date/calendar/message helpers so Node.js tests run directly.
 */

export const SAIM_PROTOCOL = 'saim.v1';

const VIEW_TITLES = Object.freeze({
  calendar: 'Calendar',
  conversations: 'All Conversations',
  archive: 'Archive',
  folders: 'Folders',
  tags: 'Tags',
  prompts: 'Prompt Studio',
  exports: 'Export Center',
  sync: 'Sync',
  diagnostics: 'Diagnostics',
  settings: 'Settings',
});

const WEEKDAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_CALENDAR_FETCH_SIZE = 500;
const DEFAULT_MAX_CALENDAR_PAGES = 20;

let requestSeq = 0;

// ==================== Pure Testable Helpers ====================

/**
 * Normalizes any value to a safe string for `textContent` rendering.
 */
export function escapeText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Builds a validated `saim.v1` envelope for `chrome.runtime.sendMessage`.
 */
export function createSaimEnvelope(type, payload = {}) {
  requestSeq += 1;
  const action = typeof type === 'string' && type.trim() ? type.trim() : '';
  if (!action) {
    throw new Error('SAIM envelope requires a non-empty message type.');
  }
  return {
    protocol: SAIM_PROTOCOL,
    requestId: `dash_${Date.now()}_${requestSeq}`,
    type: action,
    payload: payload && typeof payload === 'object' ? payload : {},
    timestamp: Date.now(),
  };
}

/**
 * Resolves the authoritative numeric timestamp (ms) from a conversation record,
 * or returns `null` when missing or invalid.
 * Accepts millisecond epochs, ISO strings, or Date objects.
 * Note: Unix seconds (< 1e11) are treated as invalid only if negative; positive numbers
 * are used directly as milliseconds because SuperAIManagerDB stores ms epochs.
 */
export function getConversationDateTs(conversation) {
  if (!conversation || typeof conversation !== 'object') return null;
  const candidates = [conversation.createdAt, conversation.updatedAt];
  for (const raw of candidates) {
    const ms = parseTimestampMs(raw);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * Parses a timestamp into finite non-negative epoch milliseconds, or `null`.
 */
export function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) || raw.getTime() < 0 ? null : raw.getTime();
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) || parsed < 0 ? null : parsed;
  }
  return null;
}

/**
 * Converts a timestamp into a local-timezone `YYYY-MM-DD` key, or `null` if invalid.
 */
export function toLocalDateKey(raw) {
  const ms = parseTimestampMs(raw);
  if (ms === null) return null;
  const d = new Date(ms);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Parses a `YYYY-MM-DD` local date key into `{ year, monthIndex, day }`, or `null`.
 */
export function parseLocalDateKey(dateKey) {
  if (typeof dateKey !== 'string') return null;
  const match = DATE_KEY_RE.exec(dateKey.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const check = new Date(year, monthIndex, day);
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== monthIndex ||
    check.getDate() !== day
  ) {
    return null;
  }
  return { year, monthIndex, day };
}

/**
 * Returns local-timezone inclusive day boundaries `{ startMs, endMs }` for a `YYYY-MM-DD` key.
 */
export function getLocalDayBounds(dateKey) {
  const parts = parseLocalDateKey(dateKey);
  if (!parts) return null;
  const start = new Date(parts.year, parts.monthIndex, parts.day, 0, 0, 0, 0);
  const end = new Date(parts.year, parts.monthIndex, parts.day, 23, 59, 59, 999);
  return { startMs: start.getTime(), endMs: end.getTime() };
}

/**
 * Shifts a calendar `(year, monthIndex)` by `delta` months safely across year boundaries.
 */
export function shiftCalendarMonth(year, monthIndex, delta) {
  const d = new Date(year, monthIndex + delta, 1);
  return { year: d.getFullYear(), monthIndex: d.getMonth() };
}

/**
 * Handles keyboard navigation inside the 7-column calendar grid using local calendar math.
 */
export function handleCalendarKeyNav(currentDateKey, key) {
  const parts = parseLocalDateKey(currentDateKey);
  if (!parts) return null;
  const d = new Date(parts.year, parts.monthIndex, parts.day);
  switch (key) {
    case 'ArrowLeft':
      d.setDate(d.getDate() - 1);
      break;
    case 'ArrowRight':
      d.setDate(d.getDate() + 1);
      break;
    case 'ArrowUp':
      d.setDate(d.getDate() - 7);
      break;
    case 'ArrowDown':
      d.setDate(d.getDate() + 7);
      break;
    case 'Home':
      d.setDate(d.getDate() - d.getDay());
      break;
    case 'End':
      d.setDate(d.getDate() + (6 - d.getDay()));
      break;
    default:
      return null;
  }
  return toLocalDateKey(d);
}

/**
 * Formats a timestamp for display in the local timezone without throwing on bad input.
 */
export function formatLocalDateTime(raw) {
  const ms = parseTimestampMs(raw);
  if (ms === null) return 'Unknown date';
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

/**
 * Returns the browser's detected IANA timezone name (or a safe fallback string).
 */
export function getLocalTimeZoneLabel() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local timezone';
  } catch {
    return 'Local timezone';
  }
}

/**
 * Builds a complete monthly calendar model from real conversation records.
 * Cells are always an exact multiple of 7 covering full Sunday-Saturday weeks.
 */
export function buildCalendarMonthModel({
  year,
  monthIndex,
  conversations = [],
  todayKey = toLocalDateKey(Date.now()),
  selectedDateKey = null,
  archivedOnly = false,
} = {}) {
  const safeYear = Number.isInteger(year) ? year : new Date().getFullYear();
  const safeMonth = Number.isInteger(monthIndex) ? monthIndex : new Date().getMonth();
  const firstOfMonth = new Date(safeYear, safeMonth, 1);
  const normYear = firstOfMonth.getFullYear();
  const normMonth = firstOfMonth.getMonth();

  let label;
  try {
    label = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(firstOfMonth);
  } catch {
    label = `${normYear}-${String(normMonth + 1).padStart(2, '0')}`;
  }

  const countsByDate = Object.create(null);
  const archivedCountsByDate = Object.create(null);
  const incompleteCountsByDate = Object.create(null);
  const conversationsByDate = Object.create(null);
  const invalidTimestamps = [];

  for (const conv of Array.isArray(conversations) ? conversations : []) {
    if (archivedOnly && !conv?.isArchived) continue;
    const ts = getConversationDateTs(conv);
    const key = toLocalDateKey(ts);
    if (!key) {
      invalidTimestamps.push(conv);
      continue;
    }
    countsByDate[key] = (countsByDate[key] ?? 0) + 1;
    if (conv?.isArchived) {
      archivedCountsByDate[key] = (archivedCountsByDate[key] ?? 0) + 1;
    }
    if (conv?.syncStatus && conv.syncStatus !== 'complete') {
      incompleteCountsByDate[key] = (incompleteCountsByDate[key] ?? 0) + 1;
    }
    if (!conversationsByDate[key]) conversationsByDate[key] = [];
    conversationsByDate[key].push(conv);
  }

  for (const key of Object.keys(conversationsByDate)) {
    conversationsByDate[key].sort((a, b) => {
      const tb = getConversationDateTs(b) ?? 0;
      const ta = getConversationDateTs(a) ?? 0;
      return tb - ta || escapeText(a?.id).localeCompare(escapeText(b?.id));
    });
  }

  const startOffset = firstOfMonth.getDay();
  const daysInMonth = new Date(normYear, normMonth + 1, 0).getDate();
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;

  const cells = [];
  let totalInMonth = 0;
  let archivedInMonth = 0;

  for (let i = 0; i < totalCells; i += 1) {
    const cellDate = new Date(normYear, normMonth, 1 - startOffset + i);
    const dateKey = toLocalDateKey(cellDate);
    const isCurrentMonth = cellDate.getMonth() === normMonth && cellDate.getFullYear() === normYear;
    const count = countsByDate[dateKey] ?? 0;
    const archivedCount = archivedCountsByDate[dateKey] ?? 0;
    const incompleteCount = incompleteCountsByDate[dateKey] ?? 0;
    if (isCurrentMonth) {
      totalInMonth += count;
      archivedInMonth += archivedCount;
    }
    cells.push({
      dateKey,
      day: cellDate.getDate(),
      isCurrentMonth,
      isToday: dateKey === todayKey,
      isSelected: dateKey === selectedDateKey,
      count,
      archivedCount,
      incompleteCount,
    });
  }

  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7));
  }

  return {
    year: normYear,
    monthIndex: normMonth,
    label,
    cells,
    weeks,
    totalInMonth,
    archivedInMonth,
    invalidTimestamps,
    countsByDate,
    archivedCountsByDate,
    incompleteCountsByDate,
    conversationsByDate,
  };
}

/**
 * Normalizes and orders conversation messages chronologically while preserving
 * branch, regeneration, edit, and tool-message metadata.
 */
export function orderConversationMessages(messages = [], branchScope = 'all') {
  const list = Array.isArray(messages) ? [...messages] : [];
  list.sort((a, b) => {
    const oa = typeof a?.orderIndex === 'number' && Number.isFinite(a.orderIndex) ? a.orderIndex : Number.MAX_SAFE_INTEGER;
    const ob = typeof b?.orderIndex === 'number' && Number.isFinite(b.orderIndex) ? b.orderIndex : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    const ta = parseTimestampMs(a?.createTime) ?? 0;
    const tb = parseTimestampMs(b?.createTime) ?? 0;
    if (ta !== tb) return ta - tb;
    return escapeText(a?.id).localeCompare(escapeText(b?.id));
  });

  const filtered = branchScope === 'current'
    ? list.filter((m) => m?.isActiveBranch !== false)
    : list;

  return filtered.map((m) => ({
    ...m,
    role: escapeText(m?.role || 'unknown').toLowerCase(),
    text: extractMessageDisplayText(m),
    isAltBranch: m?.isActiveBranch === false,
    isRegenerated: Boolean(m?.isRegenerated || m?.metadata?.isRegenerated),
    isEdited: Boolean(m?.isEdited || m?.metadata?.isEdited),
    isTool: escapeText(m?.role).toLowerCase() === 'tool' || Boolean(m?.toolName || m?.metadata?.toolName),
  }));
}

/**
 * Extracts safe display text from a message record without dropping multimodal/unknown hints.
 */
function extractMessageDisplayText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.text === 'string' && msg.text.length > 0) return msg.text;
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content?.parts)) {
    return msg.content.parts
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (part.content_type) return `[${escapeText(part.content_type)}]`;
        }
        return '[Unsupported content]';
      })
      .join('\n');
  }
  if (msg.content === null || msg.content === undefined) {
    return '[No text content recorded]';
  }
  try {
    return JSON.stringify(msg.content, null, 2);
  } catch {
    return '[Unserializable content]';
  }
}

/**
 * Extracts unique `{{variable}}` placeholder names from a prompt template.
 */
export function extractTemplateVariables(content) {
  if (typeof content !== 'string') return [];
  const seen = new Set();
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let match;
  while ((match = re.exec(content)) !== null) {
    seen.add(match[1]);
  }
  return Array.from(seen);
}

/**
 * Performs single-pass safe substitution for `{{variable}}` placeholders without `eval`.
 */
export function renderTemplatePreview(content, values = {}) {
  if (typeof content !== 'string') return '';
  return content.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, name) => {
    if (values && Object.prototype.hasOwnProperty.call(values, name)) {
      const v = values[name];
      return v === null || v === undefined ? full : escapeText(v);
    }
    return full;
  });
}

// ==================== DOM Helper Utilities ====================

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') {
      node.className = v;
    } else if (k === 'text') {
      node.textContent = escapeText(v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// ==================== Service-Worker Bridge ====================

/**
 * Sends a validated `saim.v1` request to the extension service worker.
 */
export async function sendSaimMessage(type, payload = {}, runtime = globalThis.chrome?.runtime) {
  const envelope = createSaimEnvelope(type, payload);
  if (!runtime || typeof runtime.sendMessage !== 'function') {
    return {
      ok: false,
      data: null,
      error: {
        code: 'RUNTIME_UNAVAILABLE',
        message: 'Extension messaging bridge is unavailable. Open this dashboard from the installed extension.',
      },
    };
  }
  try {
    const response = await runtime.sendMessage(envelope);
    if (!response || typeof response !== 'object') {
      return {
        ok: false,
        data: null,
        error: { code: 'INVALID_RESPONSE', message: 'Service worker returned an empty response.' },
      };
    }
    if (response.ok === false) {
      return {
        ok: false,
        data: null,
        error: response.error ?? { code: 'REQUEST_FAILED', message: 'Request failed.' },
      };
    }
    return { ok: true, data: response.data ?? response, error: null };
  } catch (err) {
    return {
      ok: false,
      data: null,
      error: { code: 'SEND_FAILED', message: err?.message || 'Unable to reach service worker.' },
    };
  }
}

// ==================== Dashboard UI Controller ====================

export function initDashboard(options = {}) {
  const root = options.root ?? document.getElementById('view-root');
  if (!root) return null;

  const runtime = options.runtime ?? globalThis.chrome?.runtime;
  const send = (type, payload) => sendSaimMessage(type, payload, runtime);

  const refs = {
    sidebar: document.getElementById('sidebar'),
    backdrop: document.getElementById('sidebar-backdrop'),
    btnCloseNav: document.getElementById('btn-close-nav'),
    btnOpenNav: document.getElementById('btn-open-nav'),
    sidebarStats: document.getElementById('sidebar-stats'),
    btnTheme: document.getElementById('btn-theme-toggle'),
    viewTitle: document.getElementById('view-title'),
    btnRefresh: document.getElementById('btn-refresh'),
    statusBanner: document.getElementById('status-banner'),
    viewRoot: root,
    confirmModal: document.getElementById('confirm-modal'),
    confirmTitle: document.getElementById('confirm-title'),
    confirmMessage: document.getElementById('confirm-message'),
    confirmCancel: document.getElementById('confirm-cancel'),
    confirmOk: document.getElementById('confirm-ok'),
    navItems: Array.from(document.querySelectorAll('.nav-item[data-view]')),
  };

  const today = new Date();
  const state = {
    view: 'calendar',
    returnView: 'calendar',
    selectedConversationId: null,
    branchScope: 'all',
    calendarYear: today.getFullYear(),
    calendarMonth: today.getMonth(),
    selectedDateKey: toLocalDateKey(today),
    calendarArchivedOnly: false,
    calendarDateFrom: '',
    calendarDateTo: '',
    search: {
      query: '',
      searchMessages: false,
      folderId: '',
      tagId: '',
      dateFrom: '',
      dateTo: '',
      sortBy: 'updatedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 25,
    },
    folders: [],
    tags: [],
    settings: null,
    promptSearch: '',
    editingPromptId: null,
    previewPromptId: null,
    previewValues: {},
    importPayloadText: '',
    importPreview: null,
    diagnostics: {
      level: 'all',
      category: 'all',
      module: '',
      query: '',
      sortBy: 'timestamp',
      sortDir: 'desc',
      page: 1,
      pageSize: 25,
    },
  };

  let confirmResolver = null;
  let lastFocusBeforeModal = null;

  // ---------- Banner & Theme ----------

  function showBanner(message, level = 'info') {
    if (!refs.statusBanner) return;
    if (!message) {
      refs.statusBanner.hidden = true;
      refs.statusBanner.textContent = '';
      refs.statusBanner.className = 'status-banner';
      return;
    }
    refs.statusBanner.textContent = escapeText(message);
    refs.statusBanner.className = level === 'error'
      ? 'status-banner is-error'
      : level === 'warn'
        ? 'status-banner is-warn'
        : 'status-banner';
    refs.statusBanner.hidden = false;
  }

  function applyTheme(mode) {
    const prefersDark = typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = mode === 'dark' || (mode === 'system' && prefersDark);
    document.documentElement.classList.toggle('theme-dark', isDark);
    if (refs.btnTheme) {
      refs.btnTheme.textContent = isDark ? 'Switch to light theme' : 'Switch to dark theme';
    }
  }

  function applyCompactDensity(enabled) {
    document.body.classList.toggle('compact-density', Boolean(enabled));
  }

  // ---------- Mobile Drawer ----------

  function setDrawerOpen(open) {
    if (!refs.sidebar || !refs.backdrop) return;
    refs.sidebar.classList.toggle('is-open', open);
    refs.backdrop.hidden = !open;
    if (refs.btnOpenNav) refs.btnOpenNav.setAttribute('aria-expanded', String(open));
    if (open) refs.btnCloseNav?.focus();
    else refs.btnOpenNav?.focus();
  }

  // ---------- Confirmation Modal ----------

  function confirmAction(title, message, confirmLabel = 'Confirm') {
    if (!refs.confirmModal) return Promise.resolve(false);
    lastFocusBeforeModal = document.activeElement;
    refs.confirmTitle.textContent = escapeText(title);
    refs.confirmMessage.textContent = escapeText(message);
    refs.confirmOk.textContent = escapeText(confirmLabel);
    refs.confirmModal.hidden = false;
    refs.confirmCancel.focus();
    return new Promise((resolve) => {
      confirmResolver = resolve;
    });
  }

  function closeConfirm(result) {
    if (!refs.confirmModal) return;
    refs.confirmModal.hidden = true;
    const resolve = confirmResolver;
    confirmResolver = null;
    if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function') {
      lastFocusBeforeModal.focus();
    }
    if (resolve) resolve(result);
  }

  // ---------- Shared Data Helpers ----------

  async function refreshSidebarStats() {
    if (!refs.sidebarStats) return;
    const res = await send('DB_GET_COUNTS');
    if (!res.ok) {
      refs.sidebarStats.textContent = 'Local archive unavailable';
      return;
    }
    const counts = res.data?.counts ?? {};
    const convs = counts.conversations ?? 0;
    const msgs = counts.messages ?? 0;
    const prompts = counts.prompts ?? 0;
    refs.sidebarStats.textContent = `${convs} chats · ${msgs} msgs · ${prompts} prompts`;
  }

  async function loadTaxonomy() {
    const [fRes, tRes] = await Promise.all([send('FOLDER_LIST'), send('TAG_LIST')]);
    if (fRes.ok) state.folders = fRes.data?.folders ?? [];
    if (tRes.ok) state.tags = tRes.data?.tags ?? [];
  }

  async function fetchAllConversationsForCalendar(options = {}) {
    const all = [];
    const boundsFrom = options.dateFrom ? getLocalDayBounds(options.dateFrom)?.startMs ?? null : null;
    const boundsTo = options.dateTo ? getLocalDayBounds(options.dateTo)?.endMs ?? null : null;

    for (let page = 1; page <= DEFAULT_MAX_CALENDAR_PAGES; page += 1) {
      const res = await send('CONVERSATION_SEARCH', {
        status: options.archivedOnly ? 'archived' : 'all',
        dateFrom: boundsFrom,
        dateTo: boundsTo,
        sortBy: 'updatedAt',
        sortDir: 'desc',
        page,
        pageSize: MAX_CALENDAR_FETCH_SIZE,
      });
      if (!res.ok) return { ok: false, error: res.error, items: [] };
      const items = res.data?.items ?? [];
      all.push(...items);
      if (!res.data?.pagination?.hasNextPage) break;
    }
    return { ok: true, items: all, error: null };
  }

  // ---------- Navigation ----------

  function updateNavHighlight(activeView) {
    for (const btn of refs.navItems) {
      const isActive = btn.dataset.view === activeView;
      btn.classList.toggle('is-active', isActive);
      if (isActive) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    if (refs.viewTitle) {
      refs.viewTitle.textContent = state.selectedConversationId
        ? 'Conversation Reader'
        : (VIEW_TITLES[activeView] ?? 'Calendar');
    }
  }

  function navigateTo(view) {
    state.view = VIEW_TITLES[view] ? view : 'calendar';
    state.selectedConversationId = null;
    state.search.page = 1;
    updateNavHighlight(state.view);
    if (refs.sidebar?.classList.contains('is-open')) setDrawerOpen(false);
    renderCurrentView();
  }

  function openConversationReader(conversationId, fromView = state.view) {
    state.returnView = fromView;
    state.selectedConversationId = conversationId;
    state.branchScope = state.settings?.export?.branchScope === 'current' ? 'current' : 'all';
    updateNavHighlight(state.returnView);
    renderCurrentView();
  }

  function renderLoading(label = 'Loading…') {
    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(el('div', { className: 'empty-state', role: 'status' }, [
      el('p', { text: label }),
    ]));
  }

  function renderErrorState(error, onRetry) {
    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(el('div', { className: 'empty-state', role: 'alert' }, [
      el('h2', { text: 'Unable to load view' }),
      el('p', { text: error?.message || 'An unexpected error occurred.' }),
      onRetry ? el('button', { type: 'button', className: 'btn btn-secondary', text: 'Retry', onClick: onRetry }) : null,
    ]));
  }

  function buildConversationRow(conv, fromView) {
    const ts = getConversationDateTs(conv);
    const statusLabel = conv.isArchived ? 'Archived' : 'Active';
    const syncLabel = conv.syncStatus && conv.syncStatus !== 'complete' ? ` · ${conv.syncStatus}` : '';
    const msgCount = typeof conv.messageCount === 'number' ? `${conv.messageCount} msgs` : 'Messages stored';
    const pinPrefix = conv.isPinned ? 'Pinned · ' : '';
    const favPrefix = conv.isFavorite ? 'Favorite · ' : '';
    const folder = state.folders.find((f) => f.id === conv.folderId);
    const folderLabel = folder ? ` · Folder: ${folder.name}` : '';

    return el('div', { className: 'list-row' }, [
      el('div', { className: 'row-main' }, [
        el('button', {
          type: 'button',
          className: 'row-title',
          text: conv.title || 'Untitled conversation',
          onClick: () => openConversationReader(conv.id, fromView),
        }),
        el('div', {
          className: 'row-meta',
          text: `${pinPrefix}${favPrefix}${formatLocalDateTime(ts)} · ${msgCount} · ${statusLabel}${syncLabel}${folderLabel}`,
        }),
      ]),
      el('div', { className: 'row-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Read',
          onClick: () => openConversationReader(conv.id, fromView),
        }),
      ]),
    ]);
  }

  // ---------- View: Calendar Dashboard (Primary) ----------

  async function renderCalendarView() {
    renderLoading('Loading calendar archive…');
    if (state.calendarDateFrom && state.calendarDateTo && state.calendarDateFrom > state.calendarDateTo) {
      showBanner('Date range start cannot be after end date.', 'warn');
    } else {
      showBanner('');
    }

    const res = await fetchAllConversationsForCalendar({
      archivedOnly: state.calendarArchivedOnly,
      dateFrom: state.calendarDateFrom,
      dateTo: state.calendarDateTo,
    });
    if (!res.ok) {
      renderErrorState(res.error, renderCalendarView);
      return;
    }

    const model = buildCalendarMonthModel({
      year: state.calendarYear,
      monthIndex: state.calendarMonth,
      conversations: res.items,
      todayKey: toLocalDateKey(Date.now()),
      selectedDateKey: state.selectedDateKey,
      archivedOnly: state.calendarArchivedOnly,
    });

    const container = el('div');

    // Date-range & archive filter toolbar
    const fromInput = el('input', {
      type: 'date',
      id: 'cal-date-from',
      className: 'input',
      value: state.calendarDateFrom,
      'aria-label': 'Filter start date',
    });
    const toInput = el('input', {
      type: 'date',
      id: 'cal-date-to',
      className: 'input',
      value: state.calendarDateTo,
      'aria-label': 'Filter end date',
    });
    const archivedCheck = el('input', {
      type: 'checkbox',
      id: 'cal-archived-only',
      checked: state.calendarArchivedOnly,
    });

    container.appendChild(el('div', { className: 'toolbar' }, [
      el('div', { className: 'field-group' }, [
        el('label', { className: 'field-label', for: 'cal-date-from', text: 'From date' }),
        fromInput,
      ]),
      el('div', { className: 'field-group' }, [
        el('label', { className: 'field-label', for: 'cal-date-to', text: 'To date' }),
        toInput,
      ]),
      el('label', { className: 'field-label', style: 'display:flex;align-items:center;gap:0.4rem;padding-bottom:0.45rem;' }, [
        archivedCheck,
        'Archived only',
      ]),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        text: 'Apply filter',
        onClick: () => {
          state.calendarDateFrom = fromInput.value;
          state.calendarDateTo = toInput.value;
          state.calendarArchivedOnly = archivedCheck.checked;
          renderCalendarView();
        },
      }),
      (state.calendarDateFrom || state.calendarDateTo || state.calendarArchivedOnly)
        ? el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: 'Clear',
            onClick: () => {
              state.calendarDateFrom = '';
              state.calendarDateTo = '';
              state.calendarArchivedOnly = false;
              renderCalendarView();
            },
          })
        : null,
      el('div', {
        className: 'row-meta',
        style: 'margin-left:auto;padding-bottom:0.45rem;',
        text: `Timezone: ${getLocalTimeZoneLabel()}`,
      }),
    ]));

    if (model.invalidTimestamps.length > 0) {
      container.appendChild(el('div', { className: 'notice', role: 'status' }, [
        `${model.invalidTimestamps.length} conversation(s) had missing or invalid timestamps and could not be placed on a calendar date. Open All Conversations to review them.`,
      ]));
    }

    const layout = el('div', { className: 'calendar-layout' });

    // Left panel: Monthly Calendar Grid
    const calCard = el('section', { className: 'card', 'aria-label': 'Monthly conversation calendar' });
    calCard.appendChild(el('div', { className: 'calendar-header' }, [
      el('div', {}, [
        el('h2', { className: 'calendar-month-label', text: model.label }),
        el('div', {
          className: 'row-meta',
          text: `${model.totalInMonth} conversation(s) this month · ${model.archivedInMonth} archived`,
        }),
      ]),
      el('div', { className: 'calendar-nav' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Prev',
          'aria-label': 'Previous month',
          onClick: () => {
            const next = shiftCalendarMonth(state.calendarYear, state.calendarMonth, -1);
            state.calendarYear = next.year;
            state.calendarMonth = next.monthIndex;
            renderCalendarView();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Today',
          onClick: () => {
            const now = new Date();
            state.calendarYear = now.getFullYear();
            state.calendarMonth = now.getMonth();
            state.selectedDateKey = toLocalDateKey(now);
            renderCalendarView();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Next',
          'aria-label': 'Next month',
          onClick: () => {
            const next = shiftCalendarMonth(state.calendarYear, state.calendarMonth, 1);
            state.calendarYear = next.year;
            state.calendarMonth = next.monthIndex;
            renderCalendarView();
          },
        }),
      ]),
    ]));

    calCard.appendChild(el('div', { className: 'calendar-weekdays', role: 'row' },
      WEEKDAYS.map((d) => el('div', { className: 'calendar-weekday', role: 'columnheader', text: d }))
    ));

    const grid = el('div', { className: 'calendar-grid', role: 'grid', 'aria-label': model.label });
    for (const cell of model.cells) {
      const classes = ['cal-day'];
      if (!cell.isCurrentMonth) classes.push('is-outside');
      if (cell.isToday) classes.push('is-today');
      if (cell.isSelected) classes.push('is-selected');
      if (cell.count > 0) classes.push('has-chats');

      const ariaDesc = `${cell.dateKey}: ${cell.count} conversation(s)${cell.archivedCount ? `, ${cell.archivedCount} archived` : ''}`;
      const btn = el('button', {
        type: 'button',
        className: classes.join(' '),
        'data-date-key': cell.dateKey,
        'aria-label': ariaDesc,
        'aria-pressed': String(cell.isSelected),
        onClick: () => {
          state.selectedDateKey = cell.dateKey;
          const parts = parseLocalDateKey(cell.dateKey);
          if (parts && (parts.year !== state.calendarYear || parts.monthIndex !== state.calendarMonth)) {
            state.calendarYear = parts.year;
            state.calendarMonth = parts.monthIndex;
          }
          renderCalendarView();
        },
        onKeydown: (ev) => {
          const targetKey = handleCalendarKeyNav(cell.dateKey, ev.key);
          if (!targetKey) return;
          ev.preventDefault();
          const targetParts = parseLocalDateKey(targetKey);
          state.selectedDateKey = targetKey;
          if (targetParts && (targetParts.year !== state.calendarYear || targetParts.monthIndex !== state.calendarMonth)) {
            state.calendarYear = targetParts.year;
            state.calendarMonth = targetParts.monthIndex;
            renderCalendarView().then(() => {
              const nextBtn = refs.viewRoot.querySelector(`[data-date-key="${targetKey}"]`);
              nextBtn?.focus();
            });
          } else {
            const nextBtn = refs.viewRoot.querySelector(`[data-date-key="${targetKey}"]`);
            if (nextBtn) {
              nextBtn.focus();
              renderCalendarView().then(() => {
                refs.viewRoot.querySelector(`[data-date-key="${targetKey}"]`)?.focus();
              });
            }
          }
        },
      }, [
        el('span', { className: 'cal-day-num', text: String(cell.day) }),
        cell.count > 0
          ? el('span', {
              className: 'cal-day-count',
              text: cell.archivedCount > 0 ? `${cell.count} (${cell.archivedCount} arch)` : String(cell.count),
            })
          : null,
        cell.incompleteCount > 0
          ? el('span', { className: 'cal-day-incomplete', text: 'Incomplete' })
          : null,
      ]);
      grid.appendChild(btn);
    }
    calCard.appendChild(grid);
    layout.appendChild(calCard);

    // Right panel: Conversations for selected date
    const dayPanel = el('section', { className: 'card', 'aria-label': 'Conversations on selected date' });
    const dayConvs = state.selectedDateKey ? (model.conversationsByDate[state.selectedDateKey] ?? []) : [];
    dayPanel.appendChild(el('h2', {
      className: 'calendar-month-label',
      text: state.selectedDateKey ? `Conversations on ${state.selectedDateKey}` : 'Select a date',
    }));
    dayPanel.appendChild(el('p', {
      className: 'row-meta',
      style: 'margin-bottom:0.85rem;',
      text: `${dayConvs.length} matching conversation(s) in local timezone`,
    }));

    if (res.items.length === 0) {
      dayPanel.appendChild(el('div', { className: 'empty-state' }, [
        el('h3', { text: 'No archived conversations yet' }),
        el('p', { text: 'Conversations synced from ChatGPT or imported from a backup will appear here by date.' }),
      ]));
    } else if (dayConvs.length === 0) {
      dayPanel.appendChild(el('div', { className: 'empty-state' }, [
        el('p', { text: 'No conversations recorded on this date.' }),
      ]));
    } else {
      const list = el('div', { className: 'list' });
      for (const conv of dayConvs) {
        list.appendChild(buildConversationRow(conv, 'calendar'));
      }
      dayPanel.appendChild(list);
    }

    layout.appendChild(dayPanel);
    container.appendChild(layout);

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Conversation Reader ----------

  async function renderConversationReader() {
    renderLoading('Loading conversation messages…');
    const res = await send('CONVERSATION_GET_DETAILS', {
      id: state.selectedConversationId,
      options: { includeMessages: true, includeMedia: true, branchScope: state.branchScope },
    });

    if (!res.ok) {
      renderErrorState(res.error, renderConversationReader);
      return;
    }

    const details = res.data?.details;
    if (!details || !details.conversation) {
      clearNode(refs.viewRoot);
      refs.viewRoot.appendChild(el('div', { className: 'empty-state' }, [
        el('h2', { text: 'Conversation not found' }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Back to Calendar',
          onClick: () => navigateTo('calendar'),
        }),
      ]));
      return;
    }

    const { conversation, folder, tags, messages, mediaAssets } = details;
    const ordered = orderConversationMessages(messages, state.branchScope);
    const backLabel = state.returnView === 'calendar' ? 'Back to Calendar' : `Back to ${VIEW_TITLES[state.returnView] ?? 'list'}`;

    const container = el('article', { 'aria-label': 'Conversation Reader' });

    const headerLeft = el('div', {}, [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: `← ${backLabel}`,
        onClick: () => {
          state.selectedConversationId = null;
          updateNavHighlight(state.returnView);
          state.view = state.returnView;
          renderCurrentView();
        },
      }),
      el('h2', { className: 'reader-title', text: conversation.title || 'Untitled conversation' }),
      el('div', {
        className: 'row-meta',
        text: [
          formatLocalDateTime(getConversationDateTs(conversation)),
          `${ordered.length} message(s) shown`,
          conversation.isArchived ? 'Archived' : 'Active',
          conversation.syncStatus ? `Status: ${conversation.syncStatus}` : null,
          folder ? `Folder: ${folder.name}` : null,
          tags?.length ? `Tags: ${tags.map((t) => t.label).join(', ')}` : null,
        ].filter(Boolean).join(' · '),
      }),
    ]);

    const headerActions = el('div', { className: 'row-actions', style: 'flex-wrap:wrap;' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: state.branchScope === 'all' ? 'Show active branch only' : 'Show all branches',
        onClick: () => {
          state.branchScope = state.branchScope === 'all' ? 'current' : 'all';
          renderConversationReader();
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: conversation.isPinned ? 'Unpin' : 'Pin',
        onClick: async () => {
          const r = await send('CONVERSATION_SET_PIN', { id: conversation.id, isPinned: !conversation.isPinned });
          if (!r.ok) showBanner(r.error?.message, 'error');
          renderConversationReader();
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: conversation.isFavorite ? 'Unfavorite' : 'Favorite',
        onClick: async () => {
          const r = await send('CONVERSATION_SET_FAVORITE', { id: conversation.id, isFavorite: !conversation.isFavorite });
          if (!r.ok) showBanner(r.error?.message, 'error');
          renderConversationReader();
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: conversation.isArchived ? 'Restore to active' : 'Archive',
        onClick: async () => {
          const r = await send('CONVERSATION_SET_ARCHIVED', { id: conversation.id, isArchived: !conversation.isArchived });
          if (!r.ok) showBanner(r.error?.message, 'error');
          renderConversationReader();
        },
      }),
    ]);

    container.appendChild(el('div', { className: 'reader-header' }, [headerLeft, headerActions]));

    if (conversation.syncStatus && conversation.syncStatus !== 'complete') {
      container.appendChild(el('div', { className: 'notice', role: 'status' }, [
        `This conversation is marked "${conversation.syncStatus}". Some messages or attachments may not have been captured yet.`,
      ]));
    }

    if (ordered.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, [
        el('p', { text: 'No messages are stored for this conversation under the current branch view.' }),
      ]));
    } else {
      const stream = el('div', { className: 'message-stream' });
      for (const msg of ordered) {
        const flags = [
          msg.role.toUpperCase(),
          msg.createTime ? formatLocalDateTime(msg.createTime) : 'Timestamp unavailable',
          msg.isAltBranch ? 'Alternate branch' : null,
          msg.isRegenerated ? 'Regenerated' : null,
          msg.isEdited ? 'Edited' : null,
          msg.isTool ? 'Tool output' : null,
        ].filter(Boolean);

        const cardClass = [
          'message-card',
          msg.role === 'user' ? 'role-user' : '',
          msg.isAltBranch ? 'is-alt-branch' : '',
        ].filter(Boolean).join(' ');

        stream.appendChild(el('section', { className: cardClass }, [
          el('div', { className: 'message-head', text: flags.join(' · ') }),
          el('pre', { className: 'message-body', text: msg.text }),
        ]));
      }
      container.appendChild(stream);
    }

    if (Array.isArray(mediaAssets) && mediaAssets.length > 0) {
      container.appendChild(el('div', { className: 'media-block' }, [
        el('h3', { text: `Media & Attachments (${mediaAssets.length})` }),
        el('ul', {}, mediaAssets.map((a) =>
          el('li', {
            className: 'mono',
            text: `${a.fileName || a.id} (${a.mimeType || 'unknown'}, status: ${a.status || 'referenced'})`,
          })
        )),
      ]));
    }

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: All Conversations / Archive (Search + Filters) ----------

  async function renderConversationListView(forcedStatus = 'all') {
    renderLoading('Loading conversations…');
    await loadTaxonomy();

    const s = state.search;
    const dateFrom = s.dateFrom ? getLocalDayBounds(s.dateFrom)?.startMs ?? null : null;
    const dateTo = s.dateTo ? getLocalDayBounds(s.dateTo)?.endMs ?? null : null;

    const res = await send('CONVERSATION_SEARCH', {
      query: s.query || undefined,
      searchMessages: Boolean(s.query && s.searchMessages),
      status: forcedStatus,
      folderId: s.folderId || undefined,
      tagId: s.tagId || undefined,
      dateFrom,
      dateTo,
      sortBy: s.sortBy,
      sortDir: s.sortDir,
      page: s.page,
      pageSize: s.pageSize,
    });

    if (!res.ok) {
      renderErrorState(res.error, () => renderConversationListView(forcedStatus));
      return;
    }

    const items = res.data?.items ?? [];
    const pg = res.data?.pagination ?? { page: 1, totalPages: 1, totalItems: 0, hasPrevPage: false, hasNextPage: false };
    const truncated = Boolean(res.data?.messageSearchTruncated);

    const container = el('div');

    const queryInput = el('input', {
      type: 'search',
      id: 'conv-search',
      className: 'input',
      value: s.query,
      placeholder: 'Search titles…',
      style: 'min-width:210px;',
    });
    const msgCheck = el('input', { type: 'checkbox', id: 'conv-search-msgs', checked: s.searchMessages });
    const folderSelect = el('select', { id: 'conv-folder', className: 'select' }, [
      el('option', { value: '', text: 'All folders', selected: !s.folderId }),
      ...state.folders.map((f) => el('option', { value: f.id, text: f.name, selected: s.folderId === f.id })),
    ]);
    const tagSelect = el('select', { id: 'conv-tag', className: 'select' }, [
      el('option', { value: '', text: 'All tags', selected: !s.tagId }),
      ...state.tags.map((t) => el('option', { value: t.id, text: t.label, selected: s.tagId === t.id })),
    ]);
    const fromInput = el('input', { type: 'date', id: 'conv-from', className: 'input', value: s.dateFrom });
    const toInput = el('input', { type: 'date', id: 'conv-to', className: 'input', value: s.dateTo });
    const sortSelect = el('select', { id: 'conv-sort', className: 'select' }, [
      el('option', { value: 'updatedAt:desc', text: 'Updated (newest)', selected: s.sortBy === 'updatedAt' && s.sortDir === 'desc' }),
      el('option', { value: 'createdAt:desc', text: 'Created (newest)', selected: s.sortBy === 'createdAt' && s.sortDir === 'desc' }),
      el('option', { value: 'createdAt:asc', text: 'Created (oldest)', selected: s.sortBy === 'createdAt' && s.sortDir === 'asc' }),
      el('option', { value: 'title:asc', text: 'Title (A–Z)', selected: s.sortBy === 'title' && s.sortDir === 'asc' }),
    ]);

    const applySearch = () => {
      const [sortBy, sortDir] = sortSelect.value.split(':');
      s.query = queryInput.value.trim();
      s.searchMessages = msgCheck.checked;
      s.folderId = folderSelect.value;
      s.tagId = tagSelect.value;
      s.dateFrom = fromInput.value;
      s.dateTo = toInput.value;
      s.sortBy = sortBy;
      s.sortDir = sortDir;
      s.page = 1;
      renderConversationListView(forcedStatus);
    };

    container.appendChild(el('form', {
      className: 'toolbar card',
      onSubmit: (ev) => {
        ev.preventDefault();
        applySearch();
      },
    }, [
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-search', text: 'Search' }), queryInput]),
      el('label', { className: 'field-label', style: 'display:flex;align-items:center;gap:0.35rem;padding-bottom:0.45rem;' }, [msgCheck, 'Include messages']),
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-folder', text: 'Folder' }), folderSelect]),
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-tag', text: 'Tag' }), tagSelect]),
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-from', text: 'From' }), fromInput]),
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-to', text: 'To' }), toInput]),
      el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'conv-sort', text: 'Sort' }), sortSelect]),
      el('button', { type: 'submit', className: 'btn btn-primary', text: 'Search' }),
    ]));

    if (truncated) {
      container.appendChild(el('div', { className: 'notice', role: 'status' }, [
        'Message text search reached its scan limit and results may be incomplete. Narrow your date range, folder, or tag filter for complete matches.',
      ]));
    }

    if (items.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, [
        el('h2', { text: 'No conversations matched' }),
        el('p', { text: 'Adjust your search filters or archive conversations locally from ChatGPT.' }),
      ]));
    } else {
      const list = el('div', { className: 'list' });
      for (const conv of items) {
        list.appendChild(buildConversationRow(conv, state.view));
      }
      container.appendChild(list);
    }

    container.appendChild(el('div', { className: 'pagination' }, [
      el('span', { text: `Page ${pg.page} of ${pg.totalPages} · ${pg.totalItems} total` }),
      el('div', { className: 'row-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Previous',
          disabled: !pg.hasPrevPage,
          onClick: () => {
            state.search.page = Math.max(1, pg.page - 1);
            renderConversationListView(forcedStatus);
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Next',
          disabled: !pg.hasNextPage,
          onClick: () => {
            state.search.page = pg.page + 1;
            renderConversationListView(forcedStatus);
          },
        }),
      ]),
    ]));

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Folders ----------

  async function renderFoldersView() {
    renderLoading('Loading folders…');
    const res = await send('FOLDER_LIST');
    if (!res.ok) {
      renderErrorState(res.error, renderFoldersView);
      return;
    }
    const folders = res.data?.folders ?? [];
    state.folders = folders;

    const nameInput = el('input', { type: 'text', className: 'input', placeholder: 'New folder name', 'aria-label': 'New folder name' });
    const container = el('div', {}, [
      el('form', {
        className: 'toolbar card',
        onSubmit: async (ev) => {
          ev.preventDefault();
          const name = nameInput.value.trim();
          if (!name) return;
          const r = await send('FOLDER_CREATE', { name });
          if (!r.ok) showBanner(r.error?.message, 'error');
          else showBanner(`Created folder "${name}".`);
          renderFoldersView();
        },
      }, [nameInput, el('button', { type: 'submit', className: 'btn btn-primary', text: 'Create folder' })]),
    ]);

    if (folders.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, [el('p', { text: 'No folders created yet.' })]));
    } else {
      const list = el('div', { className: 'list' });
      for (const f of folders) {
        const renameInput = el('input', { type: 'text', className: 'input', value: f.name, 'aria-label': `Rename ${f.name}` });
        list.appendChild(el('div', { className: 'list-row' }, [
          el('div', { className: 'row-main' }, [
            renameInput,
            el('div', { className: 'row-meta', text: `${f.conversationCount ?? 0} conversation(s)` }),
          ]),
          el('div', { className: 'row-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Rename',
              onClick: async () => {
                const r = await send('FOLDER_RENAME', { id: f.id, name: renameInput.value.trim() });
                if (!r.ok) showBanner(r.error?.message, 'error');
                renderFoldersView();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: 'Delete',
              onClick: async () => {
                const ok = await confirmAction(
                  'Delete folder',
                  `Delete "${f.name}"? Conversations inside will be kept and moved to Unfiled.`,
                  'Delete folder'
                );
                if (!ok) return;
                const r = await send('FOLDER_DELETE', { id: f.id, confirmed: true });
                if (!r.ok) showBanner(r.error?.message, 'error');
                renderFoldersView();
              },
            }),
          ]),
        ]));
      }
      container.appendChild(list);
    }

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Tags ----------

  async function renderTagsView() {
    renderLoading('Loading tags…');
    const res = await send('TAG_LIST');
    if (!res.ok) {
      renderErrorState(res.error, renderTagsView);
      return;
    }
    const tags = res.data?.tags ?? [];
    state.tags = tags;

    const labelInput = el('input', { type: 'text', className: 'input', placeholder: 'New tag label', 'aria-label': 'New tag label' });
    const container = el('div', {}, [
      el('form', {
        className: 'toolbar card',
        onSubmit: async (ev) => {
          ev.preventDefault();
          const label = labelInput.value.trim();
          if (!label) return;
          const r = await send('TAG_CREATE', { label });
          if (!r.ok) showBanner(r.error?.message, 'error');
          else showBanner(`Created tag "${label}".`);
          renderTagsView();
        },
      }, [labelInput, el('button', { type: 'submit', className: 'btn btn-primary', text: 'Create tag' })]),
    ]);

    if (tags.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, [el('p', { text: 'No tags created yet.' })]));
    } else {
      const list = el('div', { className: 'list' });
      for (const t of tags) {
        const renameInput = el('input', { type: 'text', className: 'input', value: t.label, 'aria-label': `Rename ${t.label}` });
        list.appendChild(el('div', { className: 'list-row' }, [
          el('div', { className: 'row-main' }, [
            renameInput,
            el('div', { className: 'row-meta', text: `Slug: ${t.slug} · ${t.conversationCount ?? 0} conversation(s)` }),
          ]),
          el('div', { className: 'row-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Rename',
              onClick: async () => {
                const r = await send('TAG_RENAME', { id: t.id, label: renameInput.value.trim() });
                if (!r.ok) showBanner(r.error?.message, 'error');
                renderTagsView();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: 'Delete',
              onClick: async () => {
                const ok = await confirmAction('Delete tag', `Delete tag "${t.label}" from all conversations?`, 'Delete tag');
                if (!ok) return;
                const r = await send('TAG_DELETE', { id: t.id, confirmed: true });
                if (!r.ok) showBanner(r.error?.message, 'error');
                renderTagsView();
              },
            }),
          ]),
        ]));
      }
      container.appendChild(list);
    }

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Prompt Studio ----------

  async function renderPromptsView() {
    renderLoading('Loading prompts…');
    const res = await send('PROMPT_LIST', { query: state.promptSearch || undefined, page: 1, pageSize: 100 });
    if (!res.ok) {
      renderErrorState(res.error, renderPromptsView);
      return;
    }
    const prompts = res.data?.items ?? [];

    const titleInput = el('input', { type: 'text', className: 'input', placeholder: 'Prompt title', 'aria-label': 'Prompt title' });
    const catInput = el('input', { type: 'text', className: 'input', placeholder: 'Category (e.g. writing)', 'aria-label': 'Category' });
    const contentInput = el('textarea', { className: 'textarea', placeholder: 'Write template using {{topic}}, {{audience}}…', 'aria-label': 'Prompt content' });
    const editingPrompt = state.editingPromptId ? prompts.find((p) => p.id === state.editingPromptId) : null;
    if (editingPrompt) {
      titleInput.value = editingPrompt.title || '';
      catInput.value = editingPrompt.category || '';
      contentInput.value = editingPrompt.content || '';
    }

    const searchInput = el('input', {
      type: 'search',
      className: 'input',
      value: state.promptSearch,
      placeholder: 'Search prompts…',
      'aria-label': 'Search prompts',
    });

    const layout = el('div', { className: 'grid-2' });

    // Left: Editor form
    const editorCard = el('section', { className: 'card' }, [
      el('h2', { className: 'calendar-month-label', style: 'margin-bottom:0.75rem;', text: editingPrompt ? 'Edit prompt' : 'Create prompt' }),
      el('form', {
        style: 'display:flex;flex-direction:column;gap:0.65rem;',
        onSubmit: async (ev) => {
          ev.preventDefault();
          const title = titleInput.value.trim();
          const content = contentInput.value;
          const category = catInput.value.trim() || 'general';
          if (!title || !content.trim()) {
            showBanner('Prompt title and content are required.', 'warn');
            return;
          }
          const r = editingPrompt
            ? await send('PROMPT_UPDATE', { id: editingPrompt.id, patch: { title, content, category } })
            : await send('PROMPT_CREATE', { title, content, category });
          if (!r.ok) showBanner(r.error?.message, 'error');
          else {
            state.editingPromptId = null;
            showBanner(editingPrompt ? 'Prompt updated.' : 'Prompt saved.');
          }
          renderPromptsView();
        },
      }, [
        titleInput,
        catInput,
        contentInput,
        el('div', { className: 'row-actions' }, [
          el('button', { type: 'submit', className: 'btn btn-primary', text: editingPrompt ? 'Save changes' : 'Save prompt' }),
          editingPrompt ? el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: 'Cancel',
            onClick: () => {
              state.editingPromptId = null;
              renderPromptsView();
            },
          }) : null,
        ]),
      ]),
    ]);
    layout.appendChild(editorCard);

    // Right: Prompt list + safe variable preview
    const listCol = el('div', { style: 'display:flex;flex-direction:column;gap:1rem;' });
    listCol.appendChild(el('form', {
      className: 'toolbar',
      style: 'margin-bottom:0;',
      onSubmit: (ev) => {
        ev.preventDefault();
        state.promptSearch = searchInput.value.trim();
        renderPromptsView();
      },
    }, [searchInput, el('button', { type: 'submit', className: 'btn btn-secondary', text: 'Filter' })]));

    if (prompts.length === 0) {
      listCol.appendChild(el('div', { className: 'empty-state' }, [el('p', { text: 'No saved prompts yet.' })]));
    } else {
      const list = el('div', { className: 'list' });
      for (const p of prompts) {
        list.appendChild(el('div', { className: 'list-row' }, [
          el('div', { className: 'row-main' }, [
            el('div', { className: 'row-title', text: p.title }),
            el('div', { className: 'row-meta', text: `${p.category || 'general'} · ${extractTemplateVariables(p.content).length} variable(s)` }),
          ]),
          el('div', { className: 'row-actions', style: 'flex-wrap:wrap;' }, [
            el('button', { type: 'button', className: 'btn btn-secondary', text: 'Preview', onClick: () => { state.previewPromptId = p.id; state.previewValues = {}; renderPromptsView(); } }),
            el('button', { type: 'button', className: 'btn btn-secondary', text: 'Edit', onClick: () => { state.editingPromptId = p.id; renderPromptsView(); } }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Duplicate',
              onClick: async () => {
                const r = await send('PROMPT_DUPLICATE', { id: p.id });
                if (!r.ok) showBanner(r.error?.message, 'error');
                renderPromptsView();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: 'Delete',
              onClick: async () => {
                const ok = await confirmAction('Delete prompt', `Delete "${p.title}" and its version history?`, 'Delete prompt');
                if (!ok) return;
                const r = await send('PROMPT_DELETE', { id: p.id, confirmed: true });
                if (!r.ok) showBanner(r.error?.message, 'error');
                if (state.previewPromptId === p.id) state.previewPromptId = null;
                renderPromptsView();
              },
            }),
          ]),
        ]));
      }
      listCol.appendChild(list);
    }

    const previewPrompt = state.previewPromptId ? prompts.find((p) => p.id === state.previewPromptId) : null;
    if (previewPrompt) {
      const vars = extractTemplateVariables(previewPrompt.content);
      const outputPre = el('pre', { className: 'message-body mono', text: renderTemplatePreview(previewPrompt.content, state.previewValues) });
      const varInputs = vars.map((name) => {
        const inp = el('input', {
          type: 'text',
          className: 'input',
          value: state.previewValues[name] ?? '',
          placeholder: `Value for {{${name}}}`,
          onInput: () => {
            state.previewValues[name] = inp.value;
            outputPre.textContent = renderTemplatePreview(previewPrompt.content, state.previewValues);
          },
        });
        return el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: name }), inp]);
      });
      listCol.appendChild(el('section', { className: 'card' }, [
        el('h3', { style: 'margin:0 0 0.5rem;', text: `Preview: ${previewPrompt.title}` }),
        ...varInputs,
        el('div', { style: 'margin-top:0.65rem;padding:0.65rem;background:var(--surface-alt);border-radius:var(--radius-sm);' }, [outputPre]),
      ]));
    }

    layout.appendChild(listCol);
    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(layout);
  }

  // ---------- View: Export Center ----------

  async function renderExportsView() {
    renderLoading('Loading export jobs…');
    const jobsRes = await send('EXPORT_JOB_LIST');
    const jobs = jobsRes.ok ? (jobsRes.data?.jobs ?? []) : [];

    const formatSelect = el('select', { className: 'select', 'aria-label': 'Export format' }, [
      'json', 'html', 'csv', 'txt', 'zip',
    ].map((fmt) => el('option', { value: fmt, text: fmt.toUpperCase() })));

    const scopeSelect = el('select', { className: 'select', 'aria-label': 'Export scope' }, [
      el('option', { value: 'all', text: 'All conversations' }),
      el('option', { value: 'archived', text: 'Archived only' }),
      el('option', { value: 'active', text: 'Active only' }),
    ]);

    const fromInput = el('input', { type: 'date', className: 'input', 'aria-label': 'Export start date' });
    const toInput = el('input', { type: 'date', className: 'input', 'aria-label': 'Export end date' });
    const includePrompts = el('input', { type: 'checkbox', checked: true });

    const importArea = el('textarea', {
      className: 'textarea',
      placeholder: 'Paste backup JSON here to preview before importing…',
      value: state.importPayloadText,
    });

    const container = el('div', { style: 'display:flex;flex-direction:column;gap:1rem;' }, [
      el('section', { className: 'card' }, [
        el('h2', { className: 'calendar-month-label', style: 'margin-bottom:0.65rem;', text: 'Run local export' }),
        el('div', { className: 'toolbar', style: 'margin-bottom:0;' }, [
          el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Format' }), formatSelect]),
          el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Scope' }), scopeSelect]),
          el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'From' }), fromInput]),
          el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'To' }), toInput]),
          el('label', { className: 'field-label', style: 'display:flex;align-items:center;gap:0.35rem;padding-bottom:0.45rem;' }, [includePrompts, 'Include prompts']),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: 'Export now',
            onClick: async () => {
              const r = await send('EXPORT_RUN', {
                userInitiated: true,
                format: formatSelect.value,
                scope: scopeSelect.value,
                dateFrom: fromInput.value ? getLocalDayBounds(fromInput.value)?.startMs : undefined,
                dateTo: toInput.value ? getLocalDayBounds(toInput.value)?.endMs : undefined,
                includePrompts: includePrompts.checked,
              });
              if (!r.ok) showBanner(r.error?.message, 'error');
              else showBanner(`Export finished (${r.data?.format?.toUpperCase() ?? formatSelect.value}, ${r.data?.byteSize ?? 0} bytes).`);
              renderExportsView();
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: 'Export diagnostics',
            onClick: async () => {
              const r = await send('EXPORT_DIAGNOSTICS', { userInitiated: true });
              if (!r.ok) showBanner(r.error?.message, 'error');
              else showBanner('Redacted diagnostics report generated.');
            },
          }),
        ]),
      ]),

      el('section', { className: 'card' }, [
        el('h2', { className: 'calendar-month-label', style: 'margin-bottom:0.5rem;', text: 'Recent export jobs' }),
        jobs.length === 0
          ? el('p', { className: 'row-meta', text: 'No export jobs recorded yet.' })
          : el('div', { className: 'list' }, jobs.map((j) =>
              el('div', { className: 'list-row' }, [
                el('div', { className: 'row-main' }, [
                  el('div', { className: 'row-title', text: `${j.fileName || j.id}` }),
                  el('div', { className: 'row-meta', text: `${escapeText(j.status)} · ${formatLocalDateTime(j.startedAt || j.createdAt)}` }),
                ]),
              ])
            )),
      ]),

      el('section', { className: 'card' }, [
        el('h2', { className: 'calendar-month-label', style: 'margin-bottom:0.5rem;', text: 'Preview & restore backup' }),
        importArea,
        el('div', { className: 'row-actions', style: 'margin-top:0.65rem;' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: 'Preview import',
            onClick: async () => {
              state.importPayloadText = importArea.value;
              try {
                const parsed = JSON.parse(importArea.value);
                const r = await send('IMPORT_PREVIEW', { data: parsed });
                if (!r.ok) showBanner(r.error?.message, 'error');
                else {
                  state.importPreview = r.data;
                  showBanner(`Preview ready: ${r.data?.counts?.conversations ?? 0} conversation(s) found.`);
                }
              } catch {
                showBanner('Invalid JSON backup payload.', 'error');
              }
              renderExportsView();
            },
          }),
          state.importPreview ? el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: 'Confirm restore',
            onClick: async () => {
              const ok = await confirmAction('Restore backup', 'Merge validated backup records into local storage? Complete records will never be overwritten.', 'Restore');
              if (!ok) return;
              try {
                const parsed = JSON.parse(state.importPayloadText);
                const r = await send('IMPORT_CONFIRM', { data: parsed, userInitiated: true, confirmed: true, conflictPolicy: 'skip' });
                if (!r.ok) showBanner(r.error?.message, 'error');
                else {
                  state.importPreview = null;
                  showBanner('Backup import completed.');
                }
              } catch {
                showBanner('Invalid JSON backup payload.', 'error');
              }
              renderExportsView();
            },
          }) : null,
        ]),
      ]),
    ]);

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Sync ----------

  async function renderSyncView() {
    renderLoading('Loading sync jobs…');
    const res = await send('SYNC_JOB_LIST');
    if (!res.ok) {
      renderErrorState(res.error, renderSyncView);
      return;
    }
    const jobs = res.data?.jobs ?? [];

    const container = el('div', { style: 'display:flex;flex-direction:column;gap:1rem;' }, [
      el('div', { className: 'notice', role: 'status' }, [
        'Local-first privacy: automatic cloud uploads are disabled. Sync only runs against explicitly configured destinations with user confirmation.',
      ]),
      el('div', { className: 'toolbar', style: 'margin-bottom:0;' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: 'Recover interrupted jobs',
          onClick: async () => {
            const r = await send('SYNC_RECOVER_INTERRUPTED');
            if (!r.ok) showBanner(r.error?.message, 'error');
            else showBanner(`Recovered ${r.data?.recovered ?? 0} interrupted sync job(s).`);
            renderSyncView();
          },
        }),
      ]),
      jobs.length === 0
        ? el('div', { className: 'empty-state' }, [el('p', { text: 'No sync jobs recorded yet.' })])
        : el('div', { className: 'list' }, jobs.map((job) =>
            el('div', { className: 'list-row' }, [
              el('div', { className: 'row-main' }, [
                el('div', { className: 'row-title', text: `${job.id} (${escapeText(job.mode || 'manual')})` }),
                el('div', { className: 'row-meta', text: `Status: ${escapeText(job.status)} · Started: ${formatLocalDateTime(job.startedAt)}` }),
              ]),
              el('div', { className: 'row-actions' }, [
                job.status === 'running'
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      text: 'Pause',
                      onClick: async () => {
                        await send('SYNC_PAUSE', { jobId: job.id });
                        renderSyncView();
                      },
                    })
                  : null,
                (job.status === 'running' || job.status === 'paused')
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-danger',
                      text: 'Cancel',
                      onClick: async () => {
                        await send('SYNC_CANCEL', { jobId: job.id });
                        renderSyncView();
                      },
                    })
                  : null,
              ]),
            ])
          )),
    ]);

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Settings ----------

  async function renderSettingsView() {
    renderLoading('Loading settings…');
    const res = await send('SETTINGS_GET');
    if (!res.ok) {
      renderErrorState(res.error, renderSettingsView);
      return;
    }
    const cfg = res.data?.settings ?? {};
    state.settings = cfg;

    const themeSelect = el('select', { className: 'select' }, [
      'system', 'light', 'dark',
    ].map((m) => el('option', { value: m, text: m, selected: cfg.theme?.mode === m })));
    const compactCheck = el('input', { type: 'checkbox', checked: Boolean(cfg.theme?.compactDensity) });
    const pageSizeInput = el('input', { type: 'number', className: 'input', min: 10, max: 500, value: cfg.ui?.pageSize ?? 50 });
    const exportFmtSelect = el('select', { className: 'select' }, [
      'json', 'csv', 'html', 'markdown', 'txt', 'zip',
    ].map((f) => el('option', { value: f, text: f.toUpperCase(), selected: cfg.export?.defaultFormat === f })));
    const maxRetriesInput = el('input', { type: 'number', className: 'input', min: 0, max: 10, value: cfg.sync?.maxRetries ?? 3 });
    const maxHistoryInput = el('input', { type: 'number', className: 'input', min: 10, max: 5000, value: cfg.privacy?.maxPromptHistory ?? 250 });

    const container = el('section', { className: 'card', style: 'max-width:640px;' }, [
      el('h2', { className: 'calendar-month-label', style: 'margin-bottom:0.85rem;', text: 'Workspace preferences' }),
      el('form', {
        style: 'display:flex;flex-direction:column;gap:0.85rem;',
        onSubmit: async (ev) => {
          ev.preventDefault();
          const patch = {
            theme: { mode: themeSelect.value, compactDensity: compactCheck.checked },
            ui: { pageSize: Number(pageSizeInput.value) || 50 },
            export: { defaultFormat: exportFmtSelect.value },
            sync: { maxRetries: Number(maxRetriesInput.value) || 0 },
            privacy: { maxPromptHistory: Number(maxHistoryInput.value) || 250 },
          };
          const r = await send('SETTINGS_UPDATE', { patch });
          if (!r.ok) showBanner(r.error?.message, 'error');
          else {
            state.settings = r.data?.settings ?? state.settings;
            applyTheme(state.settings?.theme?.mode ?? 'system');
            applyCompactDensity(state.settings?.theme?.compactDensity);
            showBanner('Settings saved.');
          }
        },
      }, [
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Theme mode' }), themeSelect]),
        el('label', { className: 'field-label', style: 'display:flex;align-items:center;gap:0.4rem;' }, [compactCheck, 'Compact layout density']),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Conversations per page (10–500)' }), pageSizeInput]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Default export format' }), exportFmtSelect]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Sync max retries' }), maxRetriesInput]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', text: 'Prompt history retention cap' }), maxHistoryInput]),
        el('div', { className: 'row-actions', style: 'margin-top:0.25rem;' }, [
          el('button', { type: 'submit', className: 'btn btn-primary', text: 'Save settings' }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: 'Reset defaults',
            onClick: async () => {
              const ok = await confirmAction('Reset settings', 'Restore all preferences back to their default values?', 'Reset');
              if (!ok) return;
              const r = await send('SETTINGS_RESET');
              if (!r.ok) showBanner(r.error?.message, 'error');
              else {
                state.settings = r.data?.settings ?? null;
                applyTheme(state.settings?.theme?.mode ?? 'system');
                applyCompactDensity(state.settings?.theme?.compactDensity);
                showBanner('Settings reset to defaults.');
              }
              renderSettingsView();
            },
          }),
        ]),
      ]),
    ]);

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View: Diagnostics ----------

  async function renderDiagnosticsView() {
    renderLoading('Loading diagnostics…');
    const d = state.diagnostics;

    const [listRes, summaryRes] = await Promise.all([
      send('DIAGNOSTIC_LIST', {
        level: d.level,
        category: d.category,
        module: d.module || undefined,
        query: d.query || undefined,
        sortBy: d.sortBy,
        sortDir: d.sortDir,
        page: d.page,
        pageSize: d.pageSize,
      }),
      send('DIAGNOSTIC_SUMMARY'),
    ]);

    if (!listRes.ok) {
      renderErrorState(listRes.error, renderDiagnosticsView);
      return;
    }

    const items = listRes.data?.items ?? [];
    const pg = listRes.data?.pagination ?? { page: 1, totalPages: 1, totalItems: 0, hasPrevPage: false, hasNextPage: false };
    const summary = summaryRes.ok ? summaryRes.data : (listRes.data?.summary ?? { totalEntries: 0, byLevel: {} });
    const healthy = summary?.integrity?.healthy;

    const queryInput = el('input', {
      type: 'search',
      id: 'diag-query',
      className: 'input',
      value: d.query,
      placeholder: 'Search code, module, message…',
      'aria-label': 'Search diagnostics',
    });
    const levelSelect = el('select', { id: 'diag-level', className: 'select', 'aria-label': 'Severity filter' }, [
      'all', 'error', 'warn', 'info', 'debug',
    ].map((lvl) => el('option', { value: lvl, text: lvl === 'all' ? 'All severities' : lvl.toUpperCase(), selected: d.level === lvl })));
    const catSelect = el('select', { id: 'diag-category', className: 'select', 'aria-label': 'Category filter' }, [
      'all', 'database', 'storage', 'parsing', 'sync', 'archive', 'export', 'prompt', 'ui', 'security', 'network', 'system',
    ].map((cat) => el('option', { value: cat, text: cat === 'all' ? 'All categories' : cat, selected: d.category === cat })));
    const sortSelect = el('select', { id: 'diag-sort', className: 'select', 'aria-label': 'Sort order' }, [
      el('option', { value: 'timestamp:desc', text: 'Newest first', selected: d.sortBy === 'timestamp' && d.sortDir === 'desc' }),
      el('option', { value: 'timestamp:asc', text: 'Oldest first', selected: d.sortBy === 'timestamp' && d.sortDir === 'asc' }),
      el('option', { value: 'level:desc', text: 'Severity (high–low)', selected: d.sortBy === 'level' && d.sortDir === 'desc' }),
      el('option', { value: 'module:asc', text: 'Module (A–Z)', selected: d.sortBy === 'module' && d.sortDir === 'asc' }),
      el('option', { value: 'code:asc', text: 'Code (A–Z)', selected: d.sortBy === 'code' && d.sortDir === 'asc' }),
    ]);

    const applyFilters = () => {
      const [sortBy, sortDir] = sortSelect.value.split(':');
      d.query = queryInput.value.trim();
      d.level = levelSelect.value;
      d.category = catSelect.value;
      d.sortBy = sortBy;
      d.sortDir = sortDir;
      d.page = 1;
      renderDiagnosticsView();
    };

    const container = el('div', { style: 'display:flex;flex-direction:column;gap:1rem;' }, [
      el('div', { className: 'notice', role: 'status' }, [
        'Privacy guarantee: diagnostic events automatically redact passwords, tokens, cookies, auth headers, and never store private conversation content.',
      ]),

      el('section', { className: 'card' }, [
        el('div', { className: 'toolbar', style: 'margin-bottom:0;justify-content:space-between;' }, [
          el('div', { className: 'row-meta', text: `Total: ${summary.totalEntries ?? 0} · Errors: ${summary.byLevel?.error ?? 0} · Warnings: ${summary.byLevel?.warn ?? 0} · DB Health: ${healthy === true ? 'Healthy' : healthy === false ? 'Issues found' : 'Unknown'}` }),
          el('div', { className: 'row-actions', style: 'flex-wrap:wrap;' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Check integrity',
              onClick: async () => {
                const r = await send('DB_CHECK_INTEGRITY');
                if (!r.ok) showBanner(r.error?.message || 'Integrity check failed.', 'error');
                else showBanner(r.data?.healthy ? 'Database integrity check passed.' : 'Integrity check found issues. Review diagnostics.', r.data?.healthy ? 'info' : 'warn');
                renderDiagnosticsView();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Recover interrupted',
              onClick: async () => {
                const r = await send('DIAGNOSTIC_RECOVER');
                if (!r.ok) showBanner(r.error?.message || 'Recovery failed.', 'error');
                else showBanner('Interrupted-operation recovery completed.');
                renderDiagnosticsView();
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: 'Export diagnostics',
              onClick: async () => {
                const r = await send('EXPORT_DIAGNOSTICS', { userInitiated: true });
                if (!r.ok) {
                  showBanner(r.error?.message || 'Diagnostics export failed.', 'error');
                  return;
                }
                if (typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function' && r.data?.text) {
                  const blob = new Blob([r.data.text], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = r.data.fileName || 'super-ai-manager-diagnostics.json';
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  URL.revokeObjectURL(url);
                }
                showBanner(`Exported ${r.data?.report?.entryCount ?? 0} sanitized diagnostic event(s).`);
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: 'Clear diagnostics',
              disabled: (summary.totalEntries ?? 0) === 0,
              onClick: async () => {
                const ok = await confirmAction(
                  'Clear diagnostics',
                  `Permanently remove all ${summary.totalEntries ?? 0} local diagnostic log entries? Conversations and prompts will not be affected.`,
                  'Clear logs'
                );
                if (!ok) return;
                const r = await send('DIAGNOSTIC_CLEAR', { confirmed: true });
                if (!r.ok) showBanner(r.error?.message || 'Failed to clear diagnostics.', 'error');
                else showBanner(`Cleared ${r.data?.deletedCount ?? 0} diagnostic log entries.`);
                d.page = 1;
                renderDiagnosticsView();
              },
            }),
          ]),
        ]),
      ]),

      el('form', {
        className: 'toolbar card',
        style: 'margin-bottom:0;',
        onSubmit: (ev) => {
          ev.preventDefault();
          applyFilters();
        },
      }, [
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'diag-query', text: 'Search' }), queryInput]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'diag-level', text: 'Severity' }), levelSelect]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'diag-category', text: 'Category' }), catSelect]),
        el('div', { className: 'field-group' }, [el('label', { className: 'field-label', for: 'diag-sort', text: 'Sort' }), sortSelect]),
        el('button', { type: 'submit', className: 'btn btn-primary', text: 'Apply' }),
      ]),
    ]);

    if (items.length === 0) {
      container.appendChild(el('div', { className: 'empty-state' }, [
        el('h2', { text: 'No diagnostic events' }),
        el('p', { text: 'No local events match the current filters.' }),
      ]));
    } else {
      const list = el('div', { className: 'list' });
      for (const entry of items) {
        list.appendChild(el('div', { className: 'list-row' }, [
          el('div', { className: 'row-main' }, [
            el('div', {
              className: 'row-title mono',
              text: `[${String(entry.level || 'info').toUpperCase()}] ${entry.code || 'EVENT'} · ${entry.category || 'system'}`,
            }),
            el('div', { className: 'message-body', text: entry.message || '(no message)' }),
            el('div', {
              className: 'row-meta',
              text: `${formatLocalDateTime(entry.timestamp)} · Module: ${entry.module || 'system'}${entry.retryable ? ' · Retryable' : ''}`,
            }),
          ]),
        ]));
      }
      container.appendChild(list);
    }

    container.appendChild(el('div', { className: 'pagination' }, [
      el('span', { text: `Page ${pg.page} of ${pg.totalPages} · ${pg.totalItems} matching` }),
      el('div', { className: 'row-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Previous',
          disabled: !pg.hasPrevPage,
          onClick: () => {
            d.page = Math.max(1, pg.page - 1);
            renderDiagnosticsView();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: 'Next',
          disabled: !pg.hasNextPage,
          onClick: () => {
            d.page = pg.page + 1;
            renderDiagnosticsView();
          },
        }),
      ]),
    ]));

    clearNode(refs.viewRoot);
    refs.viewRoot.appendChild(container);
  }

  // ---------- View Dispatcher ----------

  function renderCurrentView() {
    if (state.selectedConversationId) {
      return renderConversationReader();
    }
    switch (state.view) {
      case 'calendar': return renderCalendarView();
      case 'conversations': return renderConversationListView('all');
      case 'archive': return renderConversationListView('archived');
      case 'folders': return renderFoldersView();
      case 'tags': return renderTagsView();
      case 'prompts': return renderPromptsView();
      case 'exports': return renderExportsView();
      case 'sync': return renderSyncView();
      case 'diagnostics': return renderDiagnosticsView();
      case 'settings': return renderSettingsView();
      default: return renderCalendarView();
    }
  }

  // ---------- Event Binding ----------

  for (const btn of refs.navItems) {
    btn.addEventListener('click', () => navigateTo(btn.dataset.view));
  }
  refs.btnOpenNav?.addEventListener('click', () => setDrawerOpen(true));
  refs.btnCloseNav?.addEventListener('click', () => setDrawerOpen(false));
  refs.backdrop?.addEventListener('click', () => setDrawerOpen(false));
  refs.confirmCancel?.addEventListener('click', () => closeConfirm(false));
  refs.confirmOk?.addEventListener('click', () => closeConfirm(true));

  refs.btnRefresh?.addEventListener('click', () => {
    refreshSidebarStats();
    renderCurrentView();
  });

  refs.btnTheme?.addEventListener('click', async () => {
    const currentlyDark = document.documentElement.classList.contains('theme-dark');
    const nextMode = currentlyDark ? 'light' : 'dark';
    applyTheme(nextMode);
    await send('SETTINGS_UPDATE', { patch: { theme: { mode: nextMode } } });
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (refs.confirmModal && !refs.confirmModal.hidden) closeConfirm(false);
      else if (refs.sidebar?.classList.contains('is-open')) setDrawerOpen(false);
    }
  });

  // Boot
  (async () => {
    const cfgRes = await send('SETTINGS_GET');
    if (cfgRes.ok && cfgRes.data?.settings) {
      state.settings = cfgRes.data.settings;
      applyTheme(state.settings.theme?.mode ?? 'system');
      applyCompactDensity(state.settings.theme?.compactDensity);
      if (typeof state.settings.ui?.pageSize === 'number') {
        state.search.pageSize = Math.min(100, Math.max(10, state.settings.ui.pageSize));
      }
    } else {
      applyTheme('system');
    }

    const launch = parseDashboardLaunchParams(
      options.search ?? (typeof window !== 'undefined' ? window.location?.search : '')
    );
    if (launch.dateKey) {
      const parts = parseLocalDateKey(launch.dateKey);
      if (parts) {
        state.selectedDateKey = launch.dateKey;
        state.calendarYear = parts.year;
        state.calendarMonth = parts.monthIndex;
      }
    }
    if (launch.view) {
      state.view = launch.view;
      state.returnView = launch.view;
    }
    if (launch.conversationId) {
      state.selectedConversationId = launch.conversationId;
      state.returnView = launch.view || 'calendar';
    }
    updateNavHighlight(state.view);

    refreshSidebarStats();
    await loadTaxonomy();
    await renderCurrentView();
  })();

  return { navigateTo, openConversationReader, renderCurrentView, state };
}

/**
 * Safely parses optional deep-link query parameters passed by Popup / Side Panel.
 * Whitelists known view IDs and rejects malformed dates or oversized IDs.
 */
export function parseDashboardLaunchParams(search = '') {
  const result = { view: null, dateKey: null, conversationId: null };
  if (typeof search !== 'string' || !search.trim()) return result;
  let params;
  try {
    params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  } catch {
    return result;
  }
  const view = params.get('view');
  if (view && Object.prototype.hasOwnProperty.call(VIEW_TITLES, view)) {
    result.view = view;
  }
  const dateParam = params.get('date');
  if (dateParam && parseLocalDateKey(dateParam)) {
    result.dateKey = dateParam.trim();
  }
  const convId = params.get('conversation');
  if (convId && convId.trim() && convId.trim().length <= 160) {
    result.conversationId = convId.trim();
  }
  return result;
}

// Auto-boot only inside a real extension dashboard document
if (typeof document !== 'undefined' && document.getElementById('view-root')) {
  initDashboard();
}
