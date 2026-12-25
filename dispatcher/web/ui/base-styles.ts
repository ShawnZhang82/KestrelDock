/**
 * Modular Dashboard Base Styles — theme tokens, shell layout, and core component CSS.
 */

export function renderBaseStyles(): string {
  return `
    :root {
      color-scheme: light dark;
      --rail-bg: light-dark(#f3f4f6, #0c0e12);
      --bg: light-dark(#fafafa, #111318);
      --panel: light-dark(#ffffff, #161920);
      --panel-alt: light-dark(#f4f5f7, #1c2029);
      --hover-bg: light-dark(#eceef2, #232834);
      --active-bg: light-dark(rgba(37, 99, 235, 0.09), rgba(96, 165, 250, 0.14));
      --border: light-dark(rgba(15, 23, 42, 0.10), rgba(255, 255, 255, 0.09));
      --border-strong: light-dark(rgba(15, 23, 42, 0.18), rgba(255, 255, 255, 0.17));
      --text: light-dark(#0f172a, #f1f5f9);
      --text-2: light-dark(#334155, #cbd5e1);
      --muted: light-dark(#64748b, #8b95a5);
      --accent: light-dark(#2563eb, #60a5fa);
      --accent-fg: light-dark(#ffffff, #0b1120);
      --ok: light-dark(#15803d, #4ade80);
      --ok-bg: light-dark(#f0fdf4, rgba(34, 197, 94, 0.12));
      --ok-border: light-dark(#bbf7d0, rgba(74, 222, 128, 0.30));
      --warn: light-dark(#a16207, #fbbf24);
      --warn-bg: light-dark(#fefce8, rgba(245, 158, 11, 0.12));
      --warn-border: light-dark(#fde68a, rgba(251, 191, 36, 0.30));
      --err: light-dark(#be123c, #fb7185);
      --err-bg: light-dark(#fff1f2, rgba(244, 63, 94, 0.12));
      --err-border: light-dark(#fecdd3, rgba(251, 113, 133, 0.32));
      --purple: light-dark(#7c3aed, #c084fc);
      --purple-bg: light-dark(#f5f3ff, rgba(168, 85, 247, 0.13));
      --purple-border: light-dark(#ddd6fe, rgba(192, 132, 252, 0.32));
      --code-bg: light-dark(#f4f5f7, #0e1016);
      --shadow-xs: light-dark(0 1px 2px rgba(15, 23, 42, 0.05), 0 1px 2px rgba(0, 0, 0, 0.35));
      --shadow-md: light-dark(0 16px 40px rgba(15, 23, 42, 0.14), 0 18px 44px rgba(0, 0, 0, 0.6));
      --mono: "JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Segoe UI", Roboto, system-ui, sans-serif;
      --radius-sm: 6px;
      --radius-md: 8px;
      --radius-lg: 12px;
      --rail-w: 232px;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      /* Semantic aliases for modular views and legacy tokens */
      --fg: var(--text);
      --soft: var(--panel-alt);
      --panel-bg: var(--panel-alt);
      --surface: var(--panel);
      --surface-2: var(--panel-alt);
      --surface2: var(--panel-alt);
      --success: var(--ok);
      --warning: var(--warn);
      --danger: var(--err);
    }
    :root:has(> head > meta[name="color-scheme"][content="dark"]) { color-scheme: dark; }
    :root:has(> head > meta[name="color-scheme"][content="light"]) { color-scheme: light; }

    @media (forced-colors: active) {
      :root {
        --rail-bg: Canvas; --bg: Canvas; --panel: Canvas; --panel-alt: Canvas;
        --border: CanvasText; --border-strong: CanvasText;
        --text: CanvasText; --muted: GrayText; --accent: Highlight; --accent-fg: HighlightText;
      }
    }

    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.48;
      block-size: 100vh;
      block-size: 100dvh;
      overflow: hidden;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }
    .sr-only {
      position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }

    /* App Shell: Left Rail + Main Workspace */
    .app-shell {
      display: grid;
      grid-template-columns: var(--rail-w) minmax(0, 1fr);
      block-size: 100%;
    }

    /* Left Navigation Rail */
    .rail {
      background: var(--rail-bg);
      border-inline-end: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      padding: 14px 10px 12px;
      gap: 12px;
      min-block-size: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      user-select: none;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 4px 6px 12px;
      border-bottom: 1px solid var(--border);
    }
    .brand-mark {
      inline-size: 28px;
      block-size: 28px;
      border-radius: 8px;
      background: linear-gradient(45deg, #0f172a 0%, #1d4ed8 55%, #2563eb 100%);
      color: #ffffff;
      display: grid;
      place-items: center;
      flex-shrink: 0;
      box-shadow: var(--shadow-xs);
    }
    .brand-meta { min-inline-size: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
    .brand-head-line { display: flex; align-items: baseline; gap: 6px; }
    .brand-name { font-size: 14px; font-weight: 700; letter-spacing: -0.02em; color: var(--text); }
    .brand-ver { font-size: 11px; color: var(--muted); font-family: var(--mono); }
    .brand-status {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 11px; color: var(--muted); font-family: var(--mono);
    }
    .status-dot {
      inline-size: 7px; block-size: 7px; border-radius: 999px;
      background: var(--muted); flex-shrink: 0;
    }
    .status-dot.ok { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-bg); }
    .status-dot.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-bg); }
    .status-dot.err { background: var(--err); box-shadow: 0 0 0 3px var(--err-bg); }

    .nav-tabs {
      display: flex;
      flex-direction: column;
      gap: 3px;
      flex: 1;
    }
    .storage-view {
      grid-template-columns: minmax(0, 1fr) !important;
      gap: 14px;
      padding: 14px;
      overflow: auto;
    }
    .storage-dashboard-panel { min-width: 0; width: 100%; }
    .storage-dashboard-panel .detail-body { display: flex; flex-direction: column; gap: 16px; }
    .metrics-dashboard-panel { min-width: 0; width: 100%; }
    .metrics-dashboard-panel .detail-body { display: flex; flex-direction: column; gap: 16px; }
    .metrics-stat-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .metrics-stat-card, .metrics-chart-card, .metrics-table-card { min-width: 0; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); padding: 14px; }
    .metrics-stat-label { color: var(--muted); font-size: 12px; margin-bottom: 7px; }
    .metrics-stat-value { font-size: 21px; font-weight: 700; overflow-wrap: anywhere; }
    .metrics-stat-note, .metrics-muted { color: var(--muted); font-size: 11px; margin-top: 5px; }
    .metrics-controls { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
    .metrics-controls .field { min-width: 220px; max-width: 440px; margin: 0; }
    .metrics-chart { width: 100%; height: 200px; display: block; overflow: visible; }
    .metrics-table-wrap { width: 100%; overflow-x: auto; }
    .metrics-table { width: 100%; border-collapse: collapse; min-width: 760px; font-size: 12px; }
    .metrics-table th, .metrics-table td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    .metrics-table th { color: var(--muted); font-weight: 600; white-space: nowrap; }
    .metrics-table td { overflow-wrap: anywhere; }
    .metrics-pill { display: inline-flex; border-radius: 999px; padding: 3px 8px; font-size: 10px; font-weight: 650; background: var(--soft); color: var(--muted); }
    .metrics-pill.fresh { color: var(--success, #16a34a); }
    .metrics-pill.stale { color: var(--danger, #dc2626); }
    .metrics-scope { font-size: 11px; letter-spacing: .04em; white-space: nowrap; }
    @media (max-width: 900px) { .metrics-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 560px) { .metrics-stat-grid { gap: 8px; } .metrics-stat-card { padding: 10px; } .metrics-stat-value { font-size: 17px; } }
    .incidents-dashboard-panel { min-width: 0; width: 100%; }
    .incidents-controls { display: flex; gap: 10px; align-items: end; flex-wrap: wrap; margin-bottom: 14px; }
    .incidents-controls .field { min-width: 145px; max-width: 240px; margin: 0; }
    .incidents-layout { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(280px, .9fr); gap: 12px; align-items: start; }
    .incidents-list-card, .incidents-detail-card { min-width: 0; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); padding: 14px; }
    .incidents-table-wrap { width: 100%; overflow-x: auto; }
    .incidents-table { width: 100%; border-collapse: collapse; min-width: 640px; font-size: 12px; }
    .incidents-table th, .incidents-table td { padding: 9px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    .incidents-table th { color: var(--muted); white-space: nowrap; font-weight: 600; }
    .incident-select { border: 0; padding: 0; background: transparent; color: var(--accent); text-align: left; cursor: pointer; font: inherit; font-weight: 650; }
    .incident-select.selected { text-decoration: underline; }
    .incident-pill { display: inline-flex; border-radius: 999px; padding: 3px 8px; font-size: 10px; font-weight: 650; background: var(--soft); color: var(--muted); white-space: nowrap; }
    .incident-pill.critical, .incident-pill.error { color: var(--danger, #dc2626); }
    .incident-pill.warning, .incident-pill.acknowledged { color: var(--warning, #b45309); }
    .incident-pill.resolved, .incident-pill.info { color: var(--success, #16a34a); }
    .incident-meta-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 12px 0; }
    .incident-meta-item { min-width: 0; padding: 9px; border-radius: 8px; background: var(--soft); }
    .incident-meta-label { color: var(--muted); font-size: 10px; margin-bottom: 4px; }
    .incident-meta-value { font-size: 12px; overflow-wrap: anywhere; }
    .incident-evidence { border-top: 1px solid var(--border); padding: 10px 0; }
    .incident-evidence-title { font-size: 12px; font-weight: 650; overflow-wrap: anywhere; }
    .incident-evidence-details { color: var(--muted); font-size: 11px; overflow-wrap: anywhere; margin-top: 5px; }
    .incidents-readonly-note { color: var(--muted); font-size: 11px; margin-top: 12px; }
    .agents-subtabs { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .agents-cap-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 8px; }
    .agents-cap-box { border: 1px solid var(--border); border-radius: 8px; padding: 10px; background: var(--soft); min-width: 0; }
    .agents-cap-box h4 { margin: 0 0 6px 0; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    .agents-section { border-top: 1px solid var(--border); padding-top: 10px; margin-top: 10px; }
    .agents-section h4 { margin: 0 0 8px 0; font-size: 12px; font-weight: 700; }
    .agents-links-row { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0; }
    .agents-link-pill { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--soft); color: var(--accent); font-size: 11px; font-weight: 600; text-decoration: none; cursor: pointer; }
    .agents-link-pill:hover { border-color: var(--accent); }
    .agents-inline-preview { margin-top: 8px; padding: 10px; border-radius: 8px; background: var(--soft); border: 1px solid var(--border); font-family: var(--mono); font-size: 11px; max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
    .agents-table-region { width: 100%; overflow-x: auto; }
    .agents-table-region thead th { position: sticky; top: 0; background: var(--panel); z-index: 1; }
    .hub-node-switcher { min-inline-size: 165px; max-inline-size: 240px; padding: 4px 8px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel); color: var(--text); font-size: 12px; font-weight: 600; }
    .hub-node-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--border); background: var(--soft); font-size: 12px; }
    .hub-node-banner[hidden] { display: none; }
    .hub-node-banner-meta { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .hub-node-banner-note { color: var(--muted); font-size: 11px; }
    @media (max-width: 900px) { .incidents-layout, .agents-cap-grid { grid-template-columns: minmax(0, 1fr); } }
    .storage-stat-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
      gap: 10px;
    }
    .storage-stat-card {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      background: var(--panel-bg);
      min-width: 0;
    }
    .storage-stat-label { color: var(--muted); font-size: 12px; }
    .storage-stat-value { font-size: 20px; font-weight: 700; margin-top: 6px; overflow-wrap: anywhere; }
    .storage-section { display: flex; flex-direction: column; gap: 10px; }
    .storage-section-title { font-size: 13px; font-weight: 700; color: var(--text); }
    .storage-node-row {
      display: grid;
      grid-template-columns: minmax(130px, 1.3fr) minmax(100px, .8fr) minmax(100px, .8fr) minmax(110px, .7fr);
      gap: 10px;
      align-items: center;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 12px;
    }
    .storage-node-row.header { color: var(--muted); background: var(--panel-bg); font-weight: 700; }
    .storage-fleet-table { width:100%; overflow-x:auto; }
    .storage-fleet-row { display:grid; grid-template-columns:minmax(120px,1.15fr) repeat(3,minmax(105px,.85fr)) minmax(100px,.8fr) minmax(190px,1.45fr); gap:10px; align-items:start; min-width:900px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; font-size:12px; }
    .storage-fleet-row + .storage-fleet-row { margin-top:6px; }
    .storage-fleet-row.header { color:var(--muted); background:var(--panel-bg); font-weight:700; }
    .storage-fleet-cell { min-width:0; overflow-wrap:anywhere; }
    .storage-fleet-primary { font-weight:700; }
    .storage-fleet-secondary { color:var(--muted); font-size:11px; margin-top:4px; line-height:1.35; }
    .storage-fleet-state { font-weight:700; }
    .storage-fleet-state.limited { color:var(--warning, #c58b28); }
    .storage-fleet-state.blocked { color:var(--danger, #c45b5b); }
    .storage-fleet-state.unknown { color:var(--muted); }
    .storage-forecast-card { margin-top:14px; padding:14px; border:1px solid var(--border); border-radius:10px; background:var(--panel-bg); }
    .storage-forecast-card .storage-stat-grid { margin-top:10px; }
    .storage-forecast-card .storage-fleet-secondary { margin-top:8px; }
    .storage-alert-panel { margin:12px 0; padding:12px 14px; border:1px solid var(--border); border-radius:10px; background:var(--panel-bg); }
    .storage-alert-item { padding:9px 0; border-top:1px solid var(--border); display:flex; flex-wrap:wrap; gap:8px 14px; justify-content:space-between; }
    .storage-alert-item:first-child { border-top:0; }
    .storage-alert-severity { font-weight:800; }
    .storage-alert-severity.warning { color:var(--warning, #b78224); }
    .storage-alert-severity.critical { color:var(--danger, #c45b5b); }
    .storage-alert-meta { color:var(--muted); font-size:11px; }
    .storage-node-name { font-weight: 700; overflow-wrap: anywhere; }
    .storage-muted { color: var(--muted); }
    .storage-warning { color: var(--warning, #c58b28); font-size: 12px; }
    .storage-candidate { display:flex; justify-content:space-between; gap:12px; padding:8px 10px; border-bottom:1px solid var(--border); font-size:12px; }
    .storage-candidate:last-child { border-bottom:0; }
    .storage-growth-section { display:flex; flex-direction:column; gap:10px; }
    .storage-growth-history { display:flex; flex-direction:column; gap:2px; }
    .storage-growth-date-row { display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px 16px; padding:7px 0; border-bottom:1px solid var(--border); color:var(--muted); font-size:12px; }
    .storage-growth-date-row:last-child { border-bottom:0; }
    @media (max-width: 760px) {
      .storage-node-row { grid-template-columns: minmax(100px, 1fr) 1fr; }
      .storage-node-row.header { display:none; }
      .storage-node-row > :nth-child(3), .storage-node-row > :nth-child(4) { color:var(--muted); }
    }

    .nav-btn {
      inline-size: 100%;
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 8px 10px;
      border: 1px solid transparent;
      border-radius: var(--radius-md);
      background: transparent;
      color: var(--text-2);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: start;
      transition: background-color 140ms var(--ease), color 140ms var(--ease), border-color 140ms var(--ease);
    }
    .nav-btn svg { inline-size: 15px; block-size: 15px; flex-shrink: 0; opacity: 0.72; }
    .nav-btn:hover { background: var(--hover-bg); color: var(--text); border-color: transparent; }
    .nav-btn.active {
      background: var(--active-bg);
      color: var(--accent);
      border-color: transparent;
      font-weight: 600;
    }
    .nav-btn.active svg { opacity: 1; }
    .nav-label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .nav-count {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      color: var(--muted);
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--panel-alt);
      border: 1px solid var(--border);
    }
    .nav-btn.active .nav-count { color: var(--accent); border-color: transparent; }

    .rail-foot {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .seg-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .seg-label { font-size: 11px; color: var(--muted); }
    .lang-switch, .theme-switch {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
      background: var(--panel);
    }
    .lang-btn, .theme-btn {
      border: none;
      border-radius: 0;
      padding: 4px 8px;
      font-size: 11px;
      color: var(--muted);
      background: transparent;
      cursor: pointer;
    }
    .lang-btn:hover, .theme-btn:hover { color: var(--text); background: var(--hover-bg); border: none; }
    .lang-btn.active, .theme-btn.active {
      color: var(--accent);
      background: var(--active-bg);
      font-weight: 600;
    }

    /* Right Main Column */
    .workspace-col {
      display: flex;
      flex-direction: column;
      min-inline-size: 0;
      min-block-size: 0;
      overflow: hidden;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .topbar-left, .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .metrics-bar {
      display: flex;
      gap: 14px;
      padding: 7px 16px;
      background: var(--panel-alt);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--muted);
    }
    .metric { display: inline-flex; align-items: center; gap: 5px; }
    .metric strong { color: var(--text); font-family: var(--mono); font-variant-numeric: tabular-nums; font-weight: 600; }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel-alt);
      color: var(--text-2);
      white-space: nowrap;
    }
    .badge.ok { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-border); }
    .badge.warn { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-border); }
    .badge.err { color: var(--err); background: var(--err-bg); border-color: var(--err-border); }
    .badge.accent { color: var(--accent); background: var(--active-bg); border-color: transparent; }
    .badge.purple { color: var(--purple); background: var(--purple-bg); border-color: var(--purple-border); }

    main {
      flex: 1;
      display: grid;
      grid-template-columns: 370px minmax(0, 1fr);
      min-block-size: 0;
      overflow: hidden;
    }
    .sidebar {
      border-inline-end: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-block-size: 0;
      background: var(--panel);
    }
    .filters {
      display: flex;
      gap: 6px;
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      align-items: center;
    }
    .filters select, .filters input[type="search"] {
      flex: 1 1 115px;
      min-width: 0;
      min-block-size: 30px;
      padding: 4px 8px;
      font-size: 12px;
    }
    .filters button {
      flex: 0 0 auto;
      min-block-size: 30px;
      padding: 4px 10px;
      white-space: nowrap;
    }
    select, button {
      background: var(--panel-alt);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 6px 11px;
      min-block-size: 30px;
      font-size: 12px;
      font-family: inherit;
      cursor: pointer;
      transition: border-color 120ms var(--ease), background-color 120ms var(--ease);
    }
    button:hover { border-color: var(--border-strong); background: var(--hover-bg); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button:focus-visible, select:focus-visible, input:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    button.danger { color: var(--err); background: var(--err-bg); border-color: var(--err-border); }
    button.danger:hover { filter: brightness(0.96); }
    button.primary { color: var(--accent-fg); background: var(--accent); border-color: transparent; font-weight: 600; }
    button.primary:hover { filter: brightness(1.07); }
    button.ok-btn { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-border); font-weight: 600; }
    button.ok-btn:hover { filter: brightness(0.96); }

    .queue-fairness-panel,
    .scaling-recommendations-panel {
      border-bottom: 1px solid var(--border);
      background: var(--panel-alt);
      font-size: 11px;
    }
    .sidebar-disclosure {
      margin: 0;
    }
    .sidebar-disclosure > summary {
      list-style: none;
      cursor: pointer;
      padding: 7px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      user-select: none;
    }
    .sidebar-disclosure > summary::-webkit-details-marker { display: none; }
    .sidebar-disclosure > summary:hover { background: var(--hover-bg); }
    .sidebar-disclosure-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 650;
      color: var(--text);
      min-width: 0;
    }
    .sidebar-disclosure-title::before {
      content: "▸";
      font-size: 10px;
      color: var(--muted);
      transition: transform 120ms var(--ease);
    }
    .sidebar-disclosure[open] > summary .sidebar-disclosure-title::before {
      transform: rotate(90deg);
    }
    .sidebar-disclosure-body {
      padding: 2px 12px 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 220px;
      overflow-y: auto;
    }
    .queue-fairness-title { font-size: 12px; font-weight: 700; color: var(--text); }
    .queue-fairness-meta { color: var(--muted); line-height: 1.35; }
    .queue-fairness-list { display: flex; flex-direction: column; gap: 5px; max-height: 125px; overflow-y: auto; }
    .queue-fairness-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .queue-fairness-role { min-width: 0; overflow-wrap: anywhere; font-weight: 600; }
    .queue-fairness-counts { white-space: nowrap; color: var(--muted); font-variant-numeric: tabular-nums; }

    .scaling-recommendations-title { font-size: 12px; font-weight: 700; color: var(--text); }
    .scaling-recommendations-meta { color: var(--muted); line-height: 1.4; }
    .scaling-recommendation { border-top: 1px solid var(--border); padding-top: 7px; display: flex; flex-direction: column; gap: 4px; }
    .scaling-recommendation-head { display: flex; justify-content: space-between; gap: 8px; font-weight: 700; }
    .scaling-recommendation-detail { color: var(--muted); line-height: 1.4; overflow-wrap: anywhere; }

    .task-list {
      flex: 1;
      overflow-y: auto;
      scrollbar-gutter: stable;
      overscroll-behavior: contain;
      padding: 8px;
    }
    .task-item {
      padding: 10px 11px;
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      margin-bottom: 7px;
      background: var(--panel);
      cursor: pointer;
      transition: border-color 120ms var(--ease), background-color 120ms var(--ease), box-shadow 120ms var(--ease);
      box-shadow: var(--shadow-xs);
    }
    .task-item:hover { border-color: var(--border-strong); background: var(--panel-alt); }
    .task-item.active { border-color: var(--accent); background: var(--active-bg); }
    .task-head, .task-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px;
    }
    .task-head strong, .task-row strong {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px;
    }
    .run-id, .task-meta {
      font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 11px; color: var(--muted);
    }
    .task-meta {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px;
    }
    .task-summary {
      font-size: 12px; color: var(--text-2);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px;
    }

    .detail {
      display: flex;
      flex-direction: column;
      min-inline-size: 0;
      min-block-size: 0;
      overflow: hidden;
      background: var(--bg);
    }
    .detail-header {
      padding: 12px 18px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px 16px;
      flex-wrap: wrap;
    }
    .detail-header > div:first-child {
      min-width: 0;
      flex: 1 1 260px;
    }
    .detail-header strong {
      display: block;
      font-size: 14px;
      font-weight: 650;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }
    .detail-header .run-id {
      margin-top: 2px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .nodes-detail-scroll {
      flex: 1;
      min-block-size: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;
      overscroll-behavior: contain;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .nodes-detail-scroll #nodesDetailBody {
      flex: none;
      overflow: visible;
      padding: 0;
    }
    .tabs {
      display: flex;
      gap: 4px;
      padding: 8px 18px 0;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      overflow-x: auto;
    }
    .tab {
      border-radius: 6px 6px 0 0;
      border-bottom: none;
      padding: 6px 12px;
      color: var(--muted);
      background: transparent;
      border-color: transparent;
    }
    .tab:hover { color: var(--text); background: var(--hover-bg); }
    .tab.active {
      color: var(--text);
      background: var(--bg);
      border-color: var(--border);
      font-weight: 600;
    }
    .detail-body {
      flex: 1;
      overflow-y: auto;
      scrollbar-gutter: stable;
      overscroll-behavior: contain;
      padding: 16px 18px;
    }

    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 14px 16px;
      margin-bottom: 14px;
      box-shadow: var(--shadow-xs);
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .card-title { font-size: 14px; font-weight: 650; color: var(--text); }

    .pairing-box {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 12px 14px;
      border-radius: var(--radius-md);
      background: var(--active-bg);
      border: 1px dashed var(--accent);
      margin-top: 10px;
    }
    .pairing-code {
      font-family: var(--mono);
      font-size: 22px;
      font-weight: 700;
      letter-spacing: 0.14em;
      color: var(--accent);
    }

    .diff-view {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 10px 0;
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      margin-top: 10px;
    }
    .diff-line { padding: 1px 12px; white-space: pre; }
    .diff-add { background: var(--ok-bg); color: var(--ok); }
    .diff-del { background: var(--err-bg); color: var(--err); }
    .diff-hunk { background: var(--active-bg); color: var(--accent); }
    .diff-meta { color: var(--muted); font-weight: 600; }
    .approval-box {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 12px 14px; background: var(--panel); border: 1px solid var(--border);
      border-radius: var(--radius-md); margin-bottom: 12px;
    }

    .group-card {
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      margin-bottom: 10px;
      background: var(--panel);
      overflow: hidden;
      box-shadow: var(--shadow-xs);
    }
    .group-head {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 10px; background: var(--panel-alt);
      border-bottom: 1px solid var(--border); gap: 8px;
    }
    .role-row {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
    }
    .role-row:last-child { border-bottom: none; }
    .role-row:hover { background: var(--hover-bg); }
    .role-row.active { background: var(--active-bg); }

    .form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px 14px;
      max-width: 920px;
      margin-bottom: 14px;
    }
    @media (max-width: 720px) {
      .form-grid { grid-template-columns: 1fr; }
    }
    .form-section {
      max-width: 920px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 14px 16px;
      margin-bottom: 14px;
      box-shadow: var(--shadow-xs);
    }
    .form-section .form-grid {
      max-width: none;
      margin-bottom: 0;
    }
    .form-section-title {
      font-size: 12.5px;
      font-weight: 650;
      color: var(--text);
      margin: 0 0 12px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .form-check-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 14px;
      align-items: center;
      margin: 6px 0 14px;
      max-width: 920px;
    }
    .cap-binding-row {
      display: grid;
      grid-template-columns: minmax(125px, 150px) minmax(140px, 0.85fr) minmax(220px, 1.5fr) minmax(92px, 0.52fr);
      gap: 10px;
      align-items: start;
      padding: 8px 0;
      border-bottom: 1px solid var(--border);
    }
    .cap-binding-row:last-child { border-bottom: none; }
    @media (max-width: 860px) {
      .cap-binding-row { grid-template-columns: 1fr; }
    }
    .field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .field-full { grid-column: 1 / -1; }
    .field label { font-size: 11.5px; color: var(--text-2); font-weight: 500; line-height: 1.3; }
    input[type="text"], input[type="number"], input[type="password"], input[type="search"], input[type="url"], input:not([type]), .field select, .form-grid select, textarea {
      width: 100%;
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 6px 10px;
      min-block-size: 34px;
      font-size: 12px;
      font-family: var(--sans);
    }
    input[type="file"] {
      width: 100%;
      padding: 6px 9px;
      background: var(--panel);
      color: var(--text-2);
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-sm);
      font-size: 12px;
      cursor: pointer;
    }
    input[type="checkbox"], input[type="radio"] {
      width: auto;
      min-block-size: auto;
      accent-color: var(--accent);
      margin: 0;
      cursor: pointer;
    }
    input:disabled, input[readonly], select:disabled, textarea:disabled {
      opacity: 0.72;
      background: var(--panel-alt);
      cursor: not-allowed;
    }
    textarea { min-block-size: 72px; resize: vertical; line-height: 1.48; }
    textarea.soul-editor {
      inline-size: 100%;
      max-width: 920px;
      min-block-size: 240px;
      font-family: var(--mono);
      line-height: 1.5;
      resize: vertical;
    }
    .banner {
      padding: 9px 12px;
      border-radius: var(--radius-sm);
      margin-bottom: 12px;
      font-size: 12px;
      border: 1px solid var(--border);
      background: var(--panel);
      max-width: 920px;
    }
    .banner.ok { border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok); }
    .banner.err { border-color: var(--err-border); background: var(--err-bg); color: var(--err); }

    pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 12px;
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      margin: 8px 0 16px;
      color: var(--text);
    }
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 10px;
      margin-bottom: 16px;
      max-width: 980px;
    }
    .kv {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 10px 12px;
      min-width: 0;
      box-shadow: var(--shadow-xs);
    }
    .kv-label { font-size: 11px; color: var(--muted); }
    .kv-val { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; word-break: normal; font-weight: 500; }

    .artifact-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .artifact-pill {
      display: inline-flex; align-items: center; gap: 6px;
      background: var(--panel); border: 1px solid var(--border);
      border-radius: var(--radius-sm); padding: 4px 8px;
    }
    .artifact-pill a {
      color: var(--accent); text-decoration: none; font-size: 11px; font-weight: 600;
      padding: 2px 6px; border-radius: 4px; background: var(--active-bg);
    }
    .artifact-img {
      max-inline-size: 100%; max-block-size: 460px; border-radius: var(--radius-md);
      border: 1px solid var(--border); display: block; margin: 10px 0;
    }

    .empty { color: var(--muted); text-align: center; padding: 36px 16px; }
    .preset-bar {
      display: flex; gap: 6px; flex-wrap: wrap; padding: 8px 10px;
      border-bottom: 1px solid var(--border); background: var(--panel-alt);
    }
    .preset-chip {
      font-size: 11px; padding: 3px 9px; border-radius: 999px;
      background: var(--panel); border: 1px solid var(--border-strong); color: var(--accent); cursor: pointer;
    }
    .preset-chip:hover { border-color: var(--accent); background: var(--active-bg); }
    .mcp-bind-box { max-width: 920px; background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 14px 16px; margin: 14px 0; box-shadow: var(--shadow-xs); }
    .mcp-bind-card { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 10px 12px; margin-top: 10px; background: var(--panel-alt); }
    .mcp-bind-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .tool-checks { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
    .tool-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-family: var(--mono); background: var(--panel); border: 1px solid var(--border); border-radius: 6px; padding: 3px 8px; cursor: pointer; }
    .tool-check input { width: auto; margin: 0; }
    .mcp-tool-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; margin-top: 8px; }
    .mcp-tool-item { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 8px 10px; }
    .mcp-tool-name { font-family: var(--mono); font-size: 12px; color: var(--accent); font-weight: 600; }
    .mcp-tool-desc { font-size: 11px; color: var(--muted); margin-top: 3px; }

    /* Native Modal Dialog for Quick Dispatch */
    dialog.kdk-dialog {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-lg);
      padding: 0;
      inline-size: min(560px, 92vw);
      box-shadow: var(--shadow-md);
    }
    dialog.kdk-dialog::backdrop {
      background: rgba(15, 23, 42, 0.55);
      backdrop-filter: blur(3px);
    }
    .dialog-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 18px; border-bottom: 1px solid var(--border);
    }
    .dialog-body { padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
    .dialog-foot {
      display: flex; justify-content: flex-end; gap: 8px;
      padding: 12px 18px; border-top: 1px solid var(--border); background: var(--panel-alt);
    }

    /* Accessible Toast Region */
    .toast-region {
      position: fixed;
      inset-block-end: 16px;
      inset-inline-end: 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-inline-size: min(360px, 90vw);
      z-index: 9999;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-radius: var(--radius-md);
      background: var(--panel);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow-md);
      font-size: 12px;
      color: var(--text);
    }
    .toast.ok { border-color: var(--ok-border); color: var(--ok); }
    .toast.err { border-color: var(--err-border); color: var(--err); }
    .toast-close { padding: 2px 6px; font-size: 11px; }

    .auth-gate {
      display: none;
      position: fixed;
      inset: 0;
      z-index: 10000;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--bg);
    }
    body.auth-checking .app-shell,
    body.auth-required .app-shell { visibility: hidden; }
    body.auth-checking .auth-gate,
    body.auth-required .auth-gate { display: flex; }
    .auth-card {
      width: min(440px, 100%);
      padding: 28px;
      border: 1px solid var(--border-strong);
      border-radius: 18px;
      background: var(--panel);
      box-shadow: var(--shadow-md);
    }
    .auth-card h1 { margin: 0 0 8px; font-size: 22px; }
    .auth-card p { color: var(--muted); line-height: 1.55; font-size: 13px; }
    .auth-card label { display: block; margin: 18px 0 7px; font-size: 12px; font-weight: 650; }
    .auth-card input {
      width: 100%;
      box-sizing: border-box;
      padding: 12px;
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      background: var(--panel-alt);
      color: var(--text);
      font: inherit;
    }
    .auth-card button { width: 100%; margin-top: 14px; }
    #dashboardAuthError { min-height: 18px; color: var(--err); }
    .session-badge { color: var(--muted); font-size: 11px; }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; animation: none !important; }
    }

    @media (max-width: 920px) {
      .app-shell { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
      .rail {
        flex-direction: row; align-items: center; border-inline-end: none;
        border-bottom: 1px solid var(--border); padding: 8px 12px; overflow-x: auto;
      }
      .brand { border-bottom: none; padding: 0; }
      .nav-tabs { flex-direction: row; flex: 1; }
      .nav-btn { inline-size: auto; padding: 6px 10px; }
      .rail-foot { border-top: none; padding-top: 0; flex-direction: row; }
      main { grid-template-columns: 1fr; }
      .sidebar { max-block-size: 38vh; border-inline-end: none; border-bottom: 1px solid var(--border); }
    }`;
}
