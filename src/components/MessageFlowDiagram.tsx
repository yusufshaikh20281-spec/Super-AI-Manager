export function MessageFlowDiagram() {
  return (
    <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900 p-6">
      <svg
        viewBox="0 0 920 340"
        className="w-full min-w-[700px] h-auto"
        role="img"
        aria-label="Architecture message flow diagram between ChatGPT page, Service Worker, Domain Engines, IndexedDB, and Extension Views"
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" className="fill-slate-500 dark:fill-slate-400" />
          </marker>
          <marker
            id="arrow-accent"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" className="fill-teal-600 dark:fill-teal-400" />
          </marker>
        </defs>

        {/* Left Column: Origin Page */}
        <rect
          x="20"
          y="36"
          width="196"
          height="112"
          rx="8"
          className="fill-slate-50 dark:fill-slate-800/70 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="36" y="64" className="fill-slate-500 dark:fill-slate-400 text-[11px] font-medium">
          Origin Scope
        </text>
        <text x="36" y="88" className="fill-slate-900 dark:fill-slate-100 text-[14px] font-semibold">
          ChatGPT Tab
        </text>
        <text x="36" y="109" className="fill-slate-600 dark:fill-slate-300 text-[11px]">
          chatgpt.com / chat.openai.com
        </text>
        <text x="36" y="128" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          No external token access
        </text>

        <rect
          x="20"
          y="188"
          width="196"
          height="116"
          rx="8"
          className="fill-white dark:fill-slate-900 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="36" y="216" className="fill-slate-500 dark:fill-slate-400 text-[11px] font-medium">
          Page Integration
        </text>
        <text x="36" y="240" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          content-script.js
        </text>
        <text x="36" y="260" className="fill-slate-600 dark:fill-slate-300 text-[12px]">
          chatgpt-adapter.js
        </text>
        <text x="36" y="282" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          Explicit composer insert only
        </text>

        {/* Arrow: Tab <-> Content */}
        <line
          x1="118"
          y1="148"
          x2="118"
          y2="188"
          className="stroke-slate-500 dark:stroke-slate-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow)"
          markerStart="url(#arrow)"
        />

        {/* Center Top: Service Worker */}
        <rect
          x="332"
          y="58"
          width="244"
          height="110"
          rx="8"
          className="fill-teal-50/70 dark:fill-teal-950/35 stroke-teal-600/50 dark:stroke-teal-500/50"
          strokeWidth="1.25"
        />
        <text x="348" y="84" className="fill-teal-700 dark:fill-teal-400 text-[11px] font-medium">
          Message Router (saim.v1)
        </text>
        <text x="348" y="108" className="fill-slate-900 dark:fill-slate-100 text-[14px] font-semibold">
          service-worker.js
        </text>
        <text x="348" y="129" className="fill-slate-600 dark:fill-slate-300 text-[11px]">
          Sender ID check · Schema validation
        </text>
        <text x="348" y="148" className="fill-slate-600 dark:fill-slate-300 text-[11px]">
          Throttled queue &amp; resume alarms
        </text>

        {/* Center Bottom: Domain Engines + IndexedDB */}
        <rect
          x="332"
          y="196"
          width="244"
          height="54"
          rx="8"
          className="fill-white dark:fill-slate-900 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="348" y="219" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          Pure Domain Engines (lib/*)
        </text>
        <text x="348" y="237" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          parser · archive · manager · prompts · export · sync
        </text>

        <rect
          x="332"
          y="268"
          width="244"
          height="50"
          rx="8"
          className="fill-slate-100 dark:fill-slate-800 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="348" y="290" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          IndexedDB (SuperAIManagerDB)
        </text>
        <text x="348" y="307" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          10 object stores · v1 migrations · Atomic tx
        </text>

        {/* Right Column: Extension Views */}
        <rect
          x="692"
          y="36"
          width="208"
          height="82"
          rx="8"
          className="fill-white dark:fill-slate-900 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="708" y="62" className="fill-slate-500 dark:fill-slate-400 text-[11px] font-medium">
          Full Workspace
        </text>
        <text x="708" y="84" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          dashboard.html
        </text>
        <text x="708" y="102" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          Folders · Exports · Diagnostics
        </text>

        <rect
          x="692"
          y="136"
          width="208"
          height="78"
          rx="8"
          className="fill-white dark:fill-slate-900 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="708" y="162" className="fill-slate-500 dark:fill-slate-400 text-[11px] font-medium">
          Companion Panel
        </text>
        <text x="708" y="184" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          sidepanel.html
        </text>
        <text x="708" y="201" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          Prompts · Tab fallback on Kiwi
        </text>

        <rect
          x="692"
          y="232"
          width="208"
          height="72"
          rx="8"
          className="fill-white dark:fill-slate-900 stroke-slate-300 dark:stroke-slate-700"
          strokeWidth="1"
        />
        <text x="708" y="256" className="fill-slate-500 dark:fill-slate-400 text-[11px] font-medium">
          Toolbar Launcher
        </text>
        <text x="708" y="278" className="fill-slate-900 dark:fill-slate-100 text-[13px] font-semibold">
          popup.html
        </text>
        <text x="708" y="294" className="fill-slate-500 dark:fill-slate-400 text-[11px]">
          Quick search &amp; sync actions
        </text>

        {/* Arrows Content <-> Service Worker */}
        <path
          d="M 216 246 L 274 246 L 274 113 L 332 113"
          fill="none"
          className="stroke-teal-600 dark:stroke-teal-400"
          strokeWidth="1.4"
          markerEnd="url(#arrow-accent)"
          markerStart="url(#arrow-accent)"
        />
        <text x="234" y="102" className="fill-teal-700 dark:fill-teal-400 text-[10px] font-mono">
          validated
        </text>

        {/* Arrow SW <-> Lib */}
        <line
          x1="454"
          y1="168"
          x2="454"
          y2="196"
          className="stroke-slate-500 dark:stroke-slate-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow)"
          markerStart="url(#arrow)"
        />

        {/* Arrow Lib <-> IndexedDB */}
        <line
          x1="454"
          y1="250"
          x2="454"
          y2="268"
          className="stroke-slate-500 dark:stroke-slate-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow)"
          markerStart="url(#arrow)"
        />

        {/* Arrows SW <-> Views */}
        <path
          d="M 576 113 L 634 113 L 634 77 L 692 77"
          fill="none"
          className="stroke-teal-600 dark:stroke-teal-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow-accent)"
          markerStart="url(#arrow-accent)"
        />
        <path
          d="M 634 113 L 634 175 L 692 175"
          fill="none"
          className="stroke-teal-600 dark:stroke-teal-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow-accent)"
          markerStart="url(#arrow-accent)"
        />
        <path
          d="M 634 175 L 634 268 L 692 268"
          fill="none"
          className="stroke-teal-600 dark:stroke-teal-400"
          strokeWidth="1.25"
          markerEnd="url(#arrow-accent)"
          markerStart="url(#arrow-accent)"
        />
      </svg>
    </div>
  );
}
