import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  FileCode2,
  FolderTree,
  Layers,
  ListChecks,
  Menu,
  Moon,
  Network,
  Search,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import {
  ARCHITECTURE_FILES,
  DB_STORES,
  DIRECTORY_TREE_TEXT,
  ROADMAP_STEPS,
  SECURITY_CONTROLS,
  type ArchitectureFile,
  type DbStoreSpec,
} from './data/architectureData';
import { MessageFlowDiagram } from './components/MessageFlowDiagram';

type SectionId = 'overview' | 'structure' | 'database' | 'flow' | 'security' | 'roadmap';

const NAV_ITEMS: Array<{ id: SectionId; label: string; icon: typeof Layers }> = [
  { id: 'overview', label: 'Overview', icon: Layers },
  { id: 'structure', label: 'Directory Tree', icon: FolderTree },
  { id: 'database', label: 'IndexedDB Schema', icon: Database },
  { id: 'flow', label: 'Message Flow', icon: Network },
  { id: 'security', label: 'Security Model', icon: ShieldCheck },
  { id: 'roadmap', label: 'Build Roadmap', icon: ListChecks },
];

const LAYER_FILTERS: Array<'All' | ArchitectureFile['layer']> = [
  'All',
  'Extension Host',
  'Page Integration',
  'Data Core',
  'Domain Engine',
  'Presentation',
  'Testing',
  'Documentation',
];

const ENVELOPE_SAMPLE = `{
  "protocol": "saim.v1",
  "requestId": "c8b2c2d9-89f0-4a13-b12b-09f8341d7e2a",
  "type": "COMPOSER_INSERT_PROMPT",
  "payload": {
    "tabId": 14,
    "promptId": "prm_code_review",
    "renderedText": "Review this diff for edge cases...",
    "userInitiated": true
  },
  "timestamp": 1735148539000
}`;

export default function App() {
  const [activeSection, setActiveSection] = useState<SectionId>('overview');
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const saved = window.localStorage.getItem('saim-blueprint-theme');
    if (saved) return saved === 'dark';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [copiedTree, setCopiedTree] = useState(false);

  // Structure explorer state
  const [layerFilter, setLayerFilter] = useState<'All' | ArchitectureFile['layer']>('All');
  const [fileQuery, setFileQuery] = useState('');
  const [selectedFile, setSelectedFile] = useState<ArchitectureFile>(ARCHITECTURE_FILES[0]);

  // Schema explorer state
  const [selectedStore, setSelectedStore] = useState<DbStoreSpec>(DB_STORES[0]);

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    window.localStorage.setItem('saim-blueprint-theme', isDark ? 'dark' : 'light');
  }, [isDark]);

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    return ARCHITECTURE_FILES.filter((file) => {
      const matchesLayer = layerFilter === 'All' || file.layer === layerFilter;
      const matchesQuery =
        !q ||
        file.path.toLowerCase().includes(q) ||
        file.purpose.toLowerCase().includes(q) ||
        file.layer.toLowerCase().includes(q);
      return matchesLayer && matchesQuery;
    });
  }, [layerFilter, fileQuery]);

  const activeNav = NAV_ITEMS.find((n) => n.id === activeSection) ?? NAV_ITEMS[0];

  const handleCopyTree = async () => {
    try {
      await navigator.clipboard.writeText(DIRECTORY_TREE_TEXT);
      setCopiedTree(true);
      window.setTimeout(() => setCopiedTree(false), 1800);
    } catch {
      setCopiedTree(false);
    }
  };

  const navigateTo = (id: SectionId) => {
    setActiveSection(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-950/50 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Sidebar Navigation */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-[256px] shrink-0 flex flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
          <div className="min-w-0">
            <div className="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-slate-50 truncate">
              Super AI Manager
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Ultimate Edition · v1.0.0
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto" aria-label="Architecture sections">
          {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = activeSection === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => navigateTo(id)}
                className={`w-full flex items-center gap-3 px-3 py-2 rounded-md text-sm font-medium transition-colors whitespace-nowrap shrink-0 text-left ${
                  active
                    ? 'bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            <span className="font-medium text-slate-700 dark:text-slate-200">Step 14 of 15</span>
            <span aria-hidden="true"> · </span>
            <span>Awaiting approval for Step 15</span>
          </div>
          <button
            type="button"
            onClick={() => setIsDark((prev) => !prev)}
            className="w-full flex items-center justify-between px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <span>{isDark ? 'Switch to light mode' : 'Switch to dark mode'}</span>
            {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Clean Single-Row Top Header */}
        <header className="h-16 px-4 sm:px-8 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 -ml-1.5 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0 truncate">
              <span className="text-slate-500 dark:text-slate-400 whitespace-nowrap">
                Step 14: Automated Testing
              </span>
              <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                {activeNav.label}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCopyTree}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-medium bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
          >
            {copiedTree ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedTree ? 'Copied Tree' : 'Copy Tree'}</span>
          </button>
        </header>

        {/* Scrollable Workspace Viewport */}
        <main className="flex-1 p-4 sm:p-8 max-w-[1200px] w-full mx-auto space-y-8">
          {activeSection === 'overview' && (
            <>
              <section className="space-y-2">
                <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  Extension Architecture Blueprint
                </h1>
                <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300 max-w-3xl leading-relaxed">
                  Independent, local-first Manifest V3 architecture for organizing, archiving,
                  exporting, and syncing ChatGPT conversations across Chrome, Microsoft Edge, Brave,
                  and Android Kiwi Browser. Generated artifacts live in{' '}
                  <code className="font-mono text-[13px] text-teal-700 dark:text-teal-400">
                    /extension/ARCHITECTURE.md
                  </code>{' '}
                  and{' '}
                  <code className="font-mono text-[13px] text-teal-700 dark:text-teal-400">
                    /extension/README.md
                  </code>
                  .
                </p>
              </section>

              {/* 4-column summary strip */}
              <section className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
                <div className="p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">Planned Modules</div>
                  <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                    {ARCHITECTURE_FILES.length}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {ARCHITECTURE_FILES.filter((f) => f.status === 'completed').length} created ·{' '}
                    {ARCHITECTURE_FILES.filter((f) => f.status === 'planned').length} queued
                  </div>
                </div>
                <div className="p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">IndexedDB Stores</div>
                  <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                    {DB_STORES.length}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Schema version 1 · Atomic writes
                  </div>
                </div>
                <div className="p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">Build Sequence</div>
                  <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                    15 Steps
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Step 14 complete · Step 15 next
                  </div>
                </div>
                <div className="p-5">
                  <div className="text-xs text-slate-500 dark:text-slate-400">Target Browsers</div>
                  <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                    4 Platforms
                  </div>
                  <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Chrome · Edge · Brave · Kiwi
                  </div>
                </div>
              </section>

              {/* Layered architecture table */}
              <section className="space-y-3">
                <div className="flex items-baseline justify-between gap-4">
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    Layered Module Separation
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveSection('structure')}
                    className="text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap shrink-0"
                  >
                    Explore full directory tree
                  </button>
                </div>
                <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                        <th className="py-3 px-4">Layer</th>
                        <th className="py-3 px-4">Modules</th>
                        <th className="py-3 px-4">Primary Responsibility</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          Extension Host
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          manifest.json, service-worker.js
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          Declares minimum permissions, validates saim.v1 messages, and coordinates alarm-based sync resumes.
                        </td>
                      </tr>
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          Page Integration
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          content-script.js, chatgpt-adapter.js
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          Read-only ChatGPT origin hooks for active/archived chats plus explicit user-confirmed composer insertion.
                        </td>
                      </tr>
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          Local Data Core
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          database.js, settings.js, diagnostics.js
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          IndexedDB v1 schema, safe migrations, duplicate protection, backup/restore, and redacted local logs.
                        </td>
                      </tr>
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          Domain Engines
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          parser, archive, media, manager, prompt, export, sync
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          Zero-DOM pure JavaScript modules so branching, throttling, templating, and ZIP export are directly unit-testable.
                        </td>
                      </tr>
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          Presentation
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          dashboard/*, popup/*, sidepanel/*
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          Responsive dark/light interfaces with escaped rendering and graceful tab fallback when sidePanel is missing.
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Cross-browser matrix */}
              <section className="space-y-3">
                <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                  Cross-Browser Compatibility Strategy
                </h2>
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {[
                    {
                      browser: 'Google Chrome',
                      detail: 'Full MV3 service worker, sidePanel API, IndexedDB, and downloads support.',
                    },
                    {
                      browser: 'Microsoft Edge',
                      detail: 'Full Chromium MV3 parity including persistent side panel companion view.',
                    },
                    {
                      browser: 'Brave Browser',
                      detail: 'Standard MV3 extension support with zero remote requests or trackers.',
                    },
                    {
                      browser: 'Android Kiwi Browser',
                      detail: 'Feature-detects chrome.sidePanel and falls back cleanly to opening sidepanel.html in a tab.',
                    },
                  ].map((item) => (
                    <div
                      key={item.browser}
                      className="p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
                    >
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {item.browser}
                      </div>
                      <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                        {item.detail}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}

          {activeSection === 'structure' && (
            <section className="space-y-6">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  Directory Tree &amp; Module Specs
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Select any module to inspect its target folder, step number, dependencies, and install instructions.
                </p>
              </div>

              {/* Filter Toolbar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-200/70 dark:bg-slate-800/80">
                  {LAYER_FILTERS.map((layer) => (
                    <button
                      key={layer}
                      type="button"
                      onClick={() => setLayerFilter(layer)}
                      className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        layerFilter === layer
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {layer}
                    </button>
                  ))}
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                    placeholder="Filter modules..."
                    className="w-full pl-9 pr-3 py-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>
              </div>

              <div className="grid lg:grid-cols-12 gap-6 items-start">
                {/* Module List */}
                <div className="lg:col-span-7 overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                        <th className="py-2.5 px-4">File Path</th>
                        <th className="py-2.5 px-3">Layer</th>
                        <th className="py-2.5 px-3 text-right">Step</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                      {filteredFiles.length === 0 ? (
                        <tr>
                          <td colSpan={3} className="py-8 px-4 text-center text-slate-500 dark:text-slate-400">
                            No modules match your current search or layer filter.
                          </td>
                        </tr>
                      ) : (
                        filteredFiles.map((file) => {
                          const isSelected = selectedFile.path === file.path;
                          return (
                            <tr
                              key={file.path}
                              onClick={() => setSelectedFile(file)}
                              className={`cursor-pointer transition-colors ${
                                isSelected
                                  ? 'bg-teal-50/70 dark:bg-teal-950/35'
                                  : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                              }`}
                            >
                              <td className="py-2.5 px-4 font-mono text-slate-900 dark:text-slate-100">
                                <span className="inline-flex items-center gap-2">
                                  <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                  <span>{file.path}</span>
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                {file.layer}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                {file.step}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Selected Module Inspector */}
                <div className="lg:col-span-5 p-5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4">
                  <div className="space-y-1">
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Step {selectedFile.step} · {selectedFile.layer} ·{' '}
                      {selectedFile.status === 'completed' ? `Created in Step ${selectedFile.step}` : 'Scheduled'}
                    </div>
                    <h2 className="text-base font-semibold font-mono text-slate-900 dark:text-slate-100 break-all">
                      {selectedFile.filename}
                    </h2>
                  </div>

                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                    {selectedFile.purpose}
                  </p>

                  <dl className="space-y-3 pt-3 border-t border-slate-200 dark:border-slate-800 text-xs">
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Folder Location</dt>
                      <dd className="mt-0.5 font-mono text-slate-900 dark:text-slate-100">
                        /{selectedFile.folder}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Dependencies</dt>
                      <dd className="mt-0.5 font-mono text-slate-900 dark:text-slate-100">
                        {selectedFile.dependencies.length > 0
                          ? selectedFile.dependencies.join(', ')
                          : 'None (standalone)'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Installation Note</dt>
                      <dd className="mt-0.5 text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedFile.installNote}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              {/* Raw tree snapshot */}
              <div className="space-y-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Full File Tree Snapshot
                </h2>
                <pre className="overflow-x-auto p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-900 text-slate-100 text-xs font-mono leading-relaxed">
                  {DIRECTORY_TREE_TEXT}
                </pre>
              </div>
            </section>
          )}

          {activeSection === 'database' && (
            <section className="space-y-6">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  IndexedDB Schema Design
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Database name:{' '}
                  <code className="font-mono text-teal-700 dark:text-teal-400">
                    SuperAIManagerDB
                  </code>{' '}
                  · Initial version: <span className="tabular-nums font-medium">1</span> · All
                  upgrades execute non-destructively without clearing existing user stores.
                </p>
              </div>

              <div className="grid lg:grid-cols-12 gap-6 items-start">
                <div className="lg:col-span-7 overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                        <th className="py-2.5 px-4">Object Store</th>
                        <th className="py-2.5 px-3">Key Path</th>
                        <th className="py-2.5 px-4 text-right">Indexes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                      {DB_STORES.map((store) => {
                        const isSelected = selectedStore.name === store.name;
                        return (
                          <tr
                            key={store.name}
                            onClick={() => setSelectedStore(store)}
                            className={`cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-teal-50/70 dark:bg-teal-950/35'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                            }`}
                          >
                            <td className="py-3 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">
                              {store.name}
                            </td>
                            <td className="py-3 px-3 font-mono text-slate-600 dark:text-slate-300">
                              {store.keyPath}
                            </td>
                            <td className="py-3 px-4 text-right tabular-nums text-slate-600 dark:text-slate-300">
                              {store.indexes.length}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="lg:col-span-5 p-5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4">
                  <div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Object Store · Primary Key: {selectedStore.keyPath}
                    </div>
                    <h2 className="mt-0.5 text-lg font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {selectedStore.name}
                    </h2>
                  </div>

                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                    {selectedStore.purpose}
                  </p>

                  <dl className="space-y-3 pt-3 border-t border-slate-200 dark:border-slate-800 text-xs">
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Indexes</dt>
                      <dd className="mt-1 font-mono text-slate-800 dark:text-slate-200 leading-relaxed">
                        {selectedStore.indexes.join(' · ')}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Integrity Rule</dt>
                      <dd className="mt-0.5 text-slate-700 dark:text-slate-300 leading-relaxed">
                        {selectedStore.integrityRule}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Retention</dt>
                      <dd className="mt-0.5 text-slate-700 dark:text-slate-300">
                        {selectedStore.retention}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>
            </section>
          )}

          {activeSection === 'flow' && (
            <section className="space-y-6">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  Message Passing &amp; Data Flow
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Every cross-context message is validated inside{' '}
                  <code className="font-mono text-teal-700 dark:text-teal-400">
                    service-worker.js
                  </code>{' '}
                  against extension ID ownership and the{' '}
                  <code className="font-mono text-teal-700 dark:text-teal-400">saim.v1</code>{' '}
                  envelope contract.
                </p>
              </div>

              <MessageFlowDiagram />

              <div className="grid lg:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Standard Request Envelope
                  </h2>
                  <pre className="overflow-x-auto p-4 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-900 text-slate-100 text-xs font-mono leading-relaxed">
                    {ENVELOPE_SAMPLE}
                  </pre>
                </div>

                <div className="p-5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Guardrails Enforced at Router Boundary
                  </h2>
                  <ul className="space-y-2.5 text-sm text-slate-600 dark:text-slate-300 leading-relaxed list-disc pl-5">
                    <li>Rejects any message where sender ID does not match runtime extension ID.</li>
                    <li>Validates action type allowlist and required payload field types.</li>
                    <li>Returns normalized success or structured retryable error objects.</li>
                    <li>Blocks automatic composer insertion; requires explicit userInitiated flag from UI click.</li>
                  </ul>
                </div>
              </div>
            </section>
          )}

          {activeSection === 'security' && (
            <section className="space-y-6">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  Security &amp; Privacy Model
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Local-first design ensuring minimum permissions, zero external data transmission,
                  and strict input validation across imports and rendered views.
                </p>
              </div>

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-4">Category</th>
                      <th className="py-3 px-4">Control</th>
                      <th className="py-3 px-4">Implementation</th>
                      <th className="py-3 px-4">Scope</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                    {SECURITY_CONTROLS.map((row) => (
                      <tr key={row.control} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                          {row.category}
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {row.control}
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          {row.implementation}
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {row.scope}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {activeSection === 'roadmap' && (
            <section className="space-y-6">
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
                  15-Step Implementation Roadmap
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Step 14 (Automated Testing) is complete with 113/113 tests passing across 16 suites.
                  Approve Step 14 in chat to begin Step 15: Final ZIP and installation guide.
                </p>
              </div>

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-4 w-16">Step</th>
                      <th className="py-3 px-4">Milestone</th>
                      <th className="py-3 px-4">Deliverables</th>
                      <th className="py-3 px-4">Verification Gate</th>
                      <th className="py-3 px-4 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                    {ROADMAP_STEPS.map((item) => (
                      <tr
                        key={item.step}
                        className={
                          item.status === 'current'
                            ? 'bg-teal-50/60 dark:bg-teal-950/30'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }
                      >
                        <td className="py-3 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          {String(item.step).padStart(2, '0')}
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {item.title}
                        </td>
                        <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                          {item.deliverables.join(', ')}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300">
                          {item.verification}
                        </td>
                        <td className="py-3 px-4 text-right text-xs whitespace-nowrap font-medium">
                          {item.status === 'current' ? (
                            <span className="text-teal-700 dark:text-teal-400">Awaiting review</span>
                          ) : item.status === 'completed' ? (
                            <span className="text-emerald-700 dark:text-emerald-400">Complete</span>
                          ) : (
                            <span className="text-slate-500 dark:text-slate-400">Queued</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
