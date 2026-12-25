import { KESTRELDOCK_VERSION } from '../core/version.js';

export const KESTRELDOCK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="kdk-bg" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#0F172A" />
      <stop offset="55%" stop-color="#1D4ED8" />
      <stop offset="100%" stop-color="#2563EB" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="15" fill="url(#kdk-bg)" />
  <path
    fill="#FFFFFF"
    d="M32 22 L35.5 24 L37.5 29.5 L43 25 L56 15 L53.5 23 L45 29 L53 25.5 L49.5 34 L37 41 L42 47.5 L38.5 50.5 L35.5 45.5 L36.5 52 L32 55.5 L27.5 52 L28.5 45.5 L25.5 50.5 L22 47.5 L27 41 L14.5 34 L11 25.5 L19 29 L10.5 23 L8 15 L21 25 L26.5 29.5 L28.5 24 Z"
  />
  <circle cx="32" cy="35" r="4.2" fill="#38BDF8" />
</svg>
`;

import { renderControlPlaneStyles } from './ui/styles.js';
import { renderSharedClientHelpers } from './ui/shared-client.js';
import { renderAgentStudioClientScript } from './ui/views/agent-studio.js';
import { renderNodeControlPlaneClientScript } from './ui/views/node-ops.js';
import { renderSessionsClientScript, renderSessionsViewMarkup } from './ui/views/sessions.js';
import { renderWorkflowsClientScript, renderWorkflowsViewMarkup } from './ui/views/workflows.js';

export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <script data-theme-init>
    try {
      const s = localStorage.getItem('kestreldock_theme');
      if (s === 'light' || s === 'dark') {
        document.querySelector('meta[name="color-scheme"]').content = s;
      }
    } catch {}
  </script>
  <title>KestrelDock — Multi-Agent Control Plane</title>
  <style>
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
    }
    ${renderControlPlaneStyles()}
  </style>
</head>
<body class="auth-checking">
  <div id="dashboardAuthGate" class="auth-gate" role="dialog" aria-modal="true" aria-labelledby="dashboardAuthTitle">
    <section class="auth-card">
      <h1 id="dashboardAuthTitle">Sign in to KestrelDock</h1>
      <p id="dashboardAuthLead">This Dashboard is configured for remote access. Enter a Gateway-issued Bearer token to create a short-lived browser session.</p>
      <form id="dashboardAuthForm">
        <label id="dashboardAuthTokenLabel" for="dashboardGatewayToken">Gateway Bearer Token</label>
        <input id="dashboardGatewayToken" name="token" type="password" autocomplete="current-password" maxlength="4096" required />
        <p id="dashboardAuthNote">The token is sent to the Gateway for verification and is not stored in browser storage. The session expires after 8 hours or immediately when its Gateway token is revoked.</p>
        <button id="dashboardAuthSubmit" class="primary" type="submit">Connect</button>
        <p id="dashboardAuthError" role="alert" aria-live="polite"></p>
      </form>
    </section>
  </div>
  <div class="app-shell" id="appShell">
    <aside class="rail" aria-label="Primary Navigation">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="22" height="22" fill="none">
            <path fill="currentColor" d="M32 22 L35.5 24 L37.5 29.5 L43 25 L56 15 L53.5 23 L45 29 L53 25.5 L49.5 34 L37 41 L42 47.5 L38.5 50.5 L35.5 45.5 L36.5 52 L32 55.5 L27.5 52 L28.5 45.5 L25.5 50.5 L22 47.5 L27 41 L14.5 34 L11 25.5 L19 29 L10.5 23 L8 15 L21 25 L26.5 29.5 L28.5 24 Z" />
            <circle cx="32" cy="35" r="4.2" fill="#38BDF8" />
          </svg>
        </div>
        <div class="brand-meta">
          <div class="brand-head-line">
            <span class="brand-name">KestrelDock</span>
            <span class="brand-ver">v${KESTRELDOCK_VERSION}</span>
          </div>
          <div class="brand-status">
            <span id="sseDot" class="status-dot"></span>
            <span id="mSse">connecting</span>
          </div>
        </div>
        <button id="railCollapseBtn" class="rail-collapse-btn" type="button" title="Toggle sidebar" aria-label="Toggle sidebar">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>
        </button>
      </div>

      <nav class="nav-tabs" aria-label="Primary Domains">
        <div class="rail-section-label" id="railSecWork">Work</div>
        <button id="navDomainWorkspace" class="nav-btn active" aria-current="page" title="Workspace">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          <span class="nav-label" id="navDomainWorkspaceLabel">Workspace</span>
          <span class="nav-count" id="cntDomainWorkspace">0</span>
        </button>

        <div class="rail-section-label" id="railSecBuild">Orchestrate &amp; Compute</div>
        <button id="navDomainStudio" class="nav-btn" title="Studio">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="9" y="15" width="6" height="6" rx="1"/><path d="M9 6h6M12 9v6"/></svg>
          <span class="nav-label" id="navDomainStudioLabel">Studio</span>
          <span class="nav-count" id="cntDomainStudio">0</span>
        </button>
        <button id="navNodes" class="nav-btn" title="Nodes &amp; Gateway">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="5" r="3"/><circle cx="5" cy="19" r="3"/><circle cx="19" cy="19" r="3"/><path d="M10.5 7.5L6.5 16.5M13.5 7.5l4 9"/></svg>
          <span class="nav-label" id="navNodesLabel">Nodes &amp; Gateway</span>
          <span class="nav-count" id="cntNodes">1</span>
        </button>
        <button id="navDomainProviders" class="nav-btn" title="Models &amp; Tools">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
          <span class="nav-label" id="navDomainProvidersLabel">Models &amp; Tools</span>
          <span class="nav-count" id="cntDomainProviders">0</span>
        </button>

        <div class="rail-section-label" id="railSecOperate">Observe</div>
        <button id="navDomainObservability" class="nav-btn" title="Observability">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 6-7"/><path d="M17 6h3v3"/></svg>
          <span class="nav-label" id="navDomainObservabilityLabel">Observability</span>
          <span class="nav-count" id="cntDomainObservability">RO</span>
        </button>
      </nav>

      <div class="rail-foot">
        <div class="seg-row">
          <span class="seg-label" id="lblTheme">Theme</span>
          <div class="theme-switch" id="themeSwitch" role="group" aria-label="Color Theme">
            <button id="themeAuto" class="theme-btn" data-theme="system">Auto</button>
            <button id="themeLight" class="theme-btn" data-theme="light">Light</button>
            <button id="themeDark" class="theme-btn" data-theme="dark">Dark</button>
          </div>
        </div>
        <div class="seg-row">
          <span class="seg-label" id="lblLang">Lang</span>
          <div class="lang-switch" id="langSwitch" role="group" aria-label="Language">
            <button id="langZh" class="lang-btn" data-lang="zh">中文</button>
            <button id="langEn" class="lang-btn" data-lang="en">EN</button>
          </div>
        </div>
      </div>
    </aside>

    <div class="workspace-col">
      <header class="topbar">
        <div class="topbar-left">
          <select id="hubNodeSwitcher" class="hub-node-switcher" aria-label="Hub Node Switcher">
            <option value="all">All Fleet Nodes</option>
          </select>
          <span id="profileBadge" class="badge accent">loading...</span>
          <span id="pressureBadge" class="badge">pressure: -</span>
          <div id="backendBadges" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
        </div>
        <div class="topbar-right">
          <button id="releaseUpdateBadge" type="button" class="badge accent" hidden title="Open Release & Upgrade panel" style="cursor:pointer;"></button>
          <span id="dashboardSessionBadge" class="session-badge" hidden></span>
          <button id="dashboardSignOutBtn" type="button" hidden>Sign out</button>
          <button id="openDispatchBtn" class="primary">+ Dispatch Task</button>
        </div>
      </header>

      <div id="hubNodeContextBanner" class="hub-node-banner" hidden></div>

      <div class="metrics-bar" id="metricsBar">
        <span class="metric"><span id="lblModel">Model Workers</span>: <strong id="mModel">-</strong></span>
        <span class="metric"><span id="lblTool">Tool Workers</span>: <strong id="mTool">-</strong></span>
        <span class="metric"><span id="lblQueued">Queued</span>: <strong id="mQueued">-</strong></span>
        <span class="metric"><span id="lblSandbox">Sandbox</span>: <strong id="mSandbox">-</strong></span>
        <span class="metric"><span id="lblWorkerCli">Worker CLI</span>: <strong id="mWorkerCli">-</strong></span>
        <span class="metric"><span id="lblSse">SSE</span>: <strong id="mSseBar">connecting</strong></span>
      </div>

      <div id="domainSubTabs" class="domain-subtabs" role="tablist" aria-label="Section Views">
        <!-- Workspace domain -->
        <button id="navTasks" type="button" class="domain-subtab-btn" data-domain="workspace" role="tab" aria-selected="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
          <span id="navTasksLabel">Tasks Monitor</span>
          <span class="nav-count" id="cntTasks">0</span>
        </button>
        <button id="navSessions" type="button" class="domain-subtab-btn" data-domain="workspace" role="tab" aria-selected="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          <span id="navSessionsLabel">Sessions</span>
          <span class="nav-count" id="cntSessions">0</span>
        </button>
        <button id="navProjects" type="button" class="domain-subtab-btn" data-domain="workspace" role="tab" aria-selected="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
          <span id="navProjectsLabel">Projects</span>
          <span class="nav-count" id="cntProjects">0</span>
        </button>

        <!-- Studio domain -->
        <button id="navWorkflows" type="button" class="domain-subtab-btn" data-domain="studio" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="9" y="15" width="6" height="6" rx="1"/><path d="M9 6h6M12 9v6"/></svg>
          <span id="navWorkflowsLabel">Workflows</span>
          <span class="nav-count" id="cntWorkflows">0</span>
        </button>
        <button id="navAgents" type="button" class="domain-subtab-btn" data-domain="studio" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/></svg>
          <span id="navAgentsLabel">Agents</span>
          <span class="nav-count" id="cntAgents">0</span>
        </button>
        <button id="navRoles" type="button" class="domain-subtab-btn" data-domain="studio" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          <span id="navRolesLabel">Roles &amp; Groups</span>
          <span class="nav-count" id="cntRoles">0</span>
        </button>

        <!-- Models & Tools domain -->
        <button id="navBackends" type="button" class="domain-subtab-btn" data-domain="providers" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
          <span id="navBackendsLabel">Models &amp; API Keys</span>
          <span class="nav-count" id="cntBackends">0</span>
        </button>
        <button id="navWorkers" type="button" class="domain-subtab-btn" data-domain="providers" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3m6-3v3M9 20v3m6-3v3M20 9h3m-3 5h3M1 9h3m-3 5h3"/></svg>
          <span id="navWorkersLabel">Workers</span>
          <span class="nav-count" id="cntWorkers">1</span>
        </button>
        <button id="navMcp" type="button" class="domain-subtab-btn" data-domain="providers" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v6m0 8v6M4.93 4.93l4.24 4.24m5.66 5.66l4.24 4.24M2 12h6m8 0h6M4.93 19.07l4.24-4.24m5.66-5.66l4.24-4.24"/></svg>
          <span id="navMcpLabel">MCP Servers</span>
          <span class="nav-count" id="cntMcp">0</span>
        </button>

        <!-- Observability domain -->
        <button id="navIncidents" type="button" class="domain-subtab-btn" data-domain="observability" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3 2.8 20h18.4L12 3Z"/><path d="M12 9v5m0 3h.01"/></svg>
          <span id="navIncidentsLabel">Incidents</span>
          <span class="nav-count">RO</span>
        </button>
        <button id="navMetrics" type="button" class="domain-subtab-btn" data-domain="observability" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 6-7"/><path d="M17 6h3v3"/></svg>
          <span id="navMetricsLabel">Metrics</span>
          <span class="nav-count">RO</span>
        </button>
        <button id="navStorage" type="button" class="domain-subtab-btn" data-domain="observability" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>
          <span id="navStorageLabel">Storage</span>
          <span class="nav-count" id="cntStorage">RO</span>
        </button>
      </div>

      <main id="tasksView">
        <section class="sidebar">
          <div id="queueFairnessPanel" class="queue-fairness-panel" data-policy="priority_then_role_round_robin"></div>
          <div id="scalingRecommendationsPanel" class="scaling-recommendations-panel"></div>
          <div class="filters">
            <select id="filterRole">
              <option value="">All Roles</option>
            </select>
            <select id="filterStatus">
              <option value="">All Status</option>
              <option value="running">running</option>
              <option value="queued">queued</option>
              <option value="retry_wait">retry_wait</option>
              <option value="succeeded">succeeded</option>
              <option value="failed">failed</option>
              <option value="cancelled">cancelled</option>
              <option value="timed_out">timed_out</option>
            </select>
            <button id="refreshBtn" title="Refresh now">Refresh</button>
          </div>
          <div class="task-list" id="taskList"><div class="empty">Waiting for tasks...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header" id="detailHeader">
            <div>
              <strong id="detailTitle">Select a task</strong>
              <div class="run-id" id="detailSub">Click any task on the left to inspect result, audit, events, logs, and artifacts.</div>
            </div>
            <div id="detailActions"></div>
          </div>
          <div class="tabs" id="tabBar" style="display:none;">
            <button id="tabOverview" class="tab active" data-tab="overview">Overview &amp; Result</button>
            <button id="tabDiff" class="tab" data-tab="diff">Diff &amp; Approval</button>
            <button id="tabEvents" class="tab" data-tab="events">Events</button>
            <button id="tabLogs" class="tab" data-tab="logs">Worker Log</button>
            <button id="tabArtifacts" class="tab" data-tab="artifacts">Artifacts</button>
          </div>
          <div class="detail-body" id="detailBody">
            <div class="empty">No task selected.</div>
          </div>
        </section>
      </main>

      <main id="projectsView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newProjectBtn" class="primary">+ Project</button>
            <button id="attachProjectBtn">+ Attach Dir</button>
            <button id="toggleArchivedProjectsBtn">Archived</button>
            <button id="refreshProjectsBtn">Refresh</button>
          </div>
          <div class="task-list" id="projectsList"><div class="empty">Loading projects...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="projectEditorTitle">Project Directories</strong>
              <div class="run-id" id="projectEditorSub">Create managed projects in ~/.kestreldock/projects/ or attach existing directories, browse outputs, and delete/archive projects.</div>
            </div>
            <div id="projectEditorActions" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
          </div>
          <div class="detail-body" id="projectEditorBody">
            <div class="empty">Select a project on the left, or click "+ Project" / "+ Attach Dir".</div>
          </div>
        </section>
      </main>

      <main id="nodesView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="openGatewayBtn" class="ok-btn">Gateway &amp; Pair</button>
            <button id="newNodeBtn" class="primary">+ Node</button>
            <button id="refreshNodesBtn">Refresh</button>
          </div>
          <div class="task-list" id="nodesList"><div class="empty">Loading compute nodes...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="nodesDetailTitle">Remote MCP Gateway &amp; Compute Federation</strong>
              <div class="run-id" id="nodesDetailSub">Manage OAuth 2.1 pairing codes, Bearer tokens, and multi-node compute peers.</div>
            </div>
            <div id="nodesDetailActions" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
          </div>
          <div class="nodes-detail-scroll">
            <div id="nodesFleetOpsPanel"></div>
            <div class="detail-body" id="nodesDetailBody">
              <div class="empty">Select Gateway or any compute node on the left.</div>
            </div>
          </div>
        </section>
      </main>

      <main id="rolesView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newGroupBtn" class="primary">+ Group</button>
            <button id="newRoleBtn" class="primary">+ Role</button>
            <button id="refreshGroupsBtn">Refresh</button>
          </div>
          <div class="task-list" id="groupList"><div class="empty">Loading role groups...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="roleEditorTitle">Roles &amp; Groups Manager</strong>
              <div class="run-id" id="roleEditorSub">Select a role to edit its SOUL.md &amp; policy, or create a custom group/role stored under ~/.kestreldock/roles/.</div>
            </div>
            <div id="roleEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="roleEditorBody">
            <div class="empty">Select any role on the left or click "+ Group" / "+ Role".</div>
          </div>
        </section>
      </main>

      <main id="mcpView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newMcpBtn" class="primary">+ MCP Server</button>
            <button id="refreshMcpBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="mcpPresetBar"></div>
          <div class="task-list" id="mcpList"><div class="empty">Loading MCP servers...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="mcpEditorTitle">Global MCP Servers Pool</strong>
              <div class="run-id" id="mcpEditorSub">Configure external MCP servers once (Google Workspace, Office, Blender, Remotion, etc.) and bind tool allowlists per role.</div>
            </div>
            <div id="mcpEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="mcpEditorBody">
            <div class="empty">Select an MCP server on the left, click a preset, or click "+ MCP Server".</div>
          </div>
        </section>
      </main>

      <main id="workersView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newWorkerBtn" class="primary">+ Worker</button>
            <button id="refreshWorkersBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="workerPresetBar"></div>
          <div class="task-list" id="workerList"><div class="empty">Loading workers...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="workerEditorTitle">External CLI Agent Workers</strong>
              <div class="run-id" id="workerEditorSub">Register CLI agent workers (Claude Code, Codex, Kimi Code, Hermes Agent, etc.) with automatic fallback to built-in generic_agent.</div>
            </div>
            <div id="workerEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="workerEditorBody">
            <div class="empty">Select a worker on the left, click a quick preset, or click "+ Worker".</div>
          </div>
        </section>
      </main>
      <main id="backendsView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newBackendBtn" class="primary">+ Backend</button>
            <button id="openBindingsBtn">Bindings &amp; Cloud</button>
            <button id="refreshBackendsBtn">Refresh</button>
          </div>
          <div class="preset-bar" id="backendPresetBar"></div>
          <div class="task-list" id="backendList"><div class="empty">Loading model backends...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="backendEditorTitle">Model Backends &amp; Cloud API Keys</strong>
              <div class="run-id" id="backendEditorSub">Configure local or cloud OpenAI-compatible model endpoints in ~/.kestreldock/backends.yaml without restarting.</div>
            </div>
            <div id="backendEditorActions" style="display:flex;gap:8px;"></div>
          </div>
          <div class="detail-body" id="backendEditorBody">
            <div class="empty">Select a backend on the left, pick a preset, or configure Capability Bindings &amp; Cloud Role Policy.</div>
          </div>
        </section>
      </main>
      <main id="storageView" class="storage-view" style="display:none;">
        <section class="detail storage-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="storageTitle">Storage &amp; Retention</strong>
              <div class="run-id" id="storageSubtitle">Local storage, federated node usage, and read-only retention previews.</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <span class="badge" id="storageRecoveryBadge">Recovery window: 7 days</span>
              <button id="refreshStorageBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="storageBody">
            <div class="empty">Loading storage status...</div>
          </div>
        </section>
      </main>
      <main id="metricsView" class="storage-view metrics-view" style="display:none;">
        <section class="detail metrics-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="metricsTitle">Metrics &amp; Telemetry</strong>
              <div class="run-id" id="metricsSubtitle">Recent samples from this node only.</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <span class="badge metrics-scope" id="metricsScopeBadge">LOCAL NODE ONLY</span>
              <button id="refreshMetricsBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="metricsBody"><div class="empty">Open Metrics to load recent samples.</div></div>
        </section>
      </main>
      <main id="incidentsView" class="storage-view incidents-view" style="display:none;">
        <section class="detail incidents-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="incidentsTitle">Operations Incidents</strong>
              <div class="run-id" id="incidentsSubtitle">Inspect active and historical incidents with sanitized evidence.</div>
            </div>
            <button id="refreshIncidentsBtn" type="button">Refresh</button>
          </div>
          <div class="detail-body" id="incidentsBody"><div class="empty">Open Incidents to load the bounded incident history.</div></div>
        </section>
      </main>
      <main id="agentsView" class="storage-view agents-view" style="display:none;">
        <section class="detail incidents-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="agentsTitle">Agent Operations &amp; Observability</strong>
              <div class="run-id" id="agentsSubtitle">Inspect Agent catalog readiness (declared vs verified), run plans, tool calls, child runs, verification evidence, and trace links.</div>
            </div>
            <div class="agents-subtabs">
              <button id="agentsTabCatalog" type="button" class="tab active">Agent Catalog</button>
              <button id="agentsTabStudio" type="button" class="tab">Agent Studio</button>
              <button id="agentsTabRoute" type="button" class="tab">Route Simulator</button>
              <button id="agentsTabRuns" type="button" class="tab">Agent Runs</button>
              <label style="display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--muted);">
                <input id="agentsVerifyToggle" type="checkbox" />
                <span id="agentsVerifyLabel">Live verify</span>
              </label>
              <button id="refreshAgentsBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="agentsBody"><div class="empty">Open Agents to load the Agent catalog and recent runs.</div></div>
        </section>
      </main>
      ${renderWorkflowsViewMarkup()}
      ${renderSessionsViewMarkup()}
    </div>
  </div>

  <dialog id="dispatchDialog" class="kdk-dialog" aria-labelledby="dispatchDialogTitle">
    <div class="dialog-head">
      <strong id="dispatchDialogTitle">Dispatch New Task</strong>
      <button id="closeDispatchBtn" type="button">✕</button>
    </div>
    <div class="dialog-body">
      <div class="form-grid" style="margin-bottom:0;">
        <div class="field">
          <label for="dispRole" id="lblDispRole">Role</label>
          <select id="dispRole"></select>
        </div>
        <div class="field">
          <label for="dispNode" id="lblDispNode">Target Compute Node</label>
          <select id="dispNode">
            <option value="local">local</option>
            <option value="auto">auto (load-aware)</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="dispTask" id="lblDispTask">Task Objective</label>
        <textarea id="dispTask" rows="4" placeholder="Describe the task for the local or federated sub-agent..."></textarea>
      </div>
      <div class="form-grid" style="margin-bottom:0;">
        <div class="field">
          <label for="dispProject" id="lblDispProject">Project (optional)</label>
          <select id="dispProject">
            <option value="">(Daily Session — no project)</option>
          </select>
        </div>
        <div class="field">
          <label for="dispWorkspace" id="lblDispWorkspace">Workspace Path (optional)</label>
          <input id="dispWorkspace" type="text" placeholder="Defaults to active repo / node default" />
        </div>
        <div class="field">
          <label for="dispPaths" id="lblDispPaths">Focus Paths (comma-separated, optional)</label>
          <input id="dispPaths" type="text" placeholder="e.g. docs/brief.docx, sales.xlsx" />
        </div>
      </div>
    </div>
    <div class="dialog-foot">
      <button id="cancelDispatchBtn" type="button">Cancel</button>
      <button id="submitDispatchBtn" type="button" class="primary">Run Task</button>
    </div>
  </dialog>

  <div id="toastRegion" class="toast-region" role="region" aria-label="Notifications" aria-live="polite"></div>

  <script>
    (() => {
      const form = document.getElementById('dashboardAuthForm');
      const tokenInput = document.getElementById('dashboardGatewayToken');
      const authError = document.getElementById('dashboardAuthError');
      const signOutButton = document.getElementById('dashboardSignOutBtn');
      const sessionBadge = document.getElementById('dashboardSessionBadge');
      const nativeFetch = window.fetch.bind(window);

      function requireSignIn(message) {
        document.body.classList.remove('auth-checking');
        document.body.classList.add('auth-required');
        if (message && authError) authError.textContent = message;
      }

      async function checkDashboardSession() {
        try {
          const response = await nativeFetch('/auth/session', {
            cache: 'no-store',
            credentials: 'same-origin',
          });
          if (!response.ok) throw new Error('Dashboard session status is unavailable.');
          const session = await response.json();
          if (!session.authenticated) {
            requireSignIn('');
            return;
          }
          document.body.classList.remove('auth-checking', 'auth-required');
          if (session.mode === 'remote') {
            if (signOutButton) signOutButton.hidden = false;
            if (sessionBadge) {
              const scope = session.tenantId ? ' · ' + session.tenantId : '';
              sessionBadge.textContent = (session.clientId || 'Gateway client') + scope;
              sessionBadge.hidden = false;
            }
          } else {
            if (signOutButton) signOutButton.hidden = true;
            if (sessionBadge) sessionBadge.hidden = true;
          }
        } catch {
          requireSignIn('Unable to verify the Gateway session. Refresh the page or check the server connection.');
        }
      }

      window.fetch = async (input, init) => {
        const response = await nativeFetch(input, init);
        const requestUrl = typeof input === 'string'
          ? input
          : (input instanceof Request ? input.url : '');
        if (requestUrl.startsWith('/api/') && response.status === 401) {
          requireSignIn('Your Gateway session is invalid or expired. Sign in again.');
        }
        return response;
      };

      form?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!tokenInput || !authError) return;
        const token = tokenInput.value.trim();
        if (!token) {
          authError.textContent = 'Enter a Gateway Bearer token.';
          return;
        }
        const submit = document.getElementById('dashboardAuthSubmit');
        if (submit) submit.disabled = true;
        authError.textContent = '';
        try {
          const response = await nativeFetch('/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          });
          const payload = await response.json();
          tokenInput.value = '';
          if (!response.ok) {
            authError.textContent = payload?.error?.message || 'Gateway authentication failed.';
            return;
          }
          await checkDashboardSession();
          window.location.reload();
        } catch {
          authError.textContent = 'Unable to contact the Gateway. Check the connection and try again.';
        } finally {
          if (submit) submit.disabled = false;
        }
      });

      signOutButton?.addEventListener('click', async () => {
        signOutButton.disabled = true;
        try {
          const response = await nativeFetch('/auth/session/end', {
            method: 'POST',
            credentials: 'same-origin',
          });
          if (response.ok) {
            window.location.reload();
            return;
          }
        } catch {
          // Keep the current session UI visible when the request cannot reach the server.
        }
        signOutButton.disabled = false;
      });

      void checkDashboardSession();
    })();

    const I18N = {
      en: {
        pageTitle: 'KestrelDock — Multi-Agent Control Plane',
        railSecWork: 'Work',
        railSecBuild: 'Orchestrate & Compute',
        railSecOperate: 'Observe',
        navDomainWorkspace: 'Workspace',
        navDomainStudio: 'Studio',
        navDomainProviders: 'Models & Tools',
        navDomainObservability: 'Observability',
        navTasks: 'Tasks Monitor',
        navSessions: 'Sessions',
        navAgents: 'Agents',
        navWorkflows: 'Workflows',
        agentsTitleText: 'Agent Operations & Observability',
        agentsSubtitleText: 'Inspect Agent catalog (declared capabilities vs verified runtime readiness), run plans, tool calls, child runs, budgets, verification evidence, and P13 trace/quality links.',
        agentsTabCatalogText: 'Agent Catalog',
        agentsTabStudioText: 'Agent Studio',
        agentsTabRouteText: 'Route Simulator',
        agentsTabRunsText: 'Agent Runs',
        agentsVerifyLabelText: 'Live verify',
        agentsLoading: 'Loading Agent operations data...',
        agentsLoadError: 'Unable to load Agent operations data.',
        agentsCatalogEmpty: 'No registered Agents found.',
        agentsDeclaredTitle: 'Declared Capability (Static Role/Config)',
        agentsVerifiedTitle: 'Verified Runtime Readiness (Probe)',
        agentsColAgent: 'Agent & Version',
        agentsColRole: 'Role',
        agentsColEnablement: 'Enablement',
        agentsColDeclared: 'Declared Capability',
        agentsColReadiness: 'Verified Readiness',
        agentsColActions: 'Actions',
        agentsViewRunsBtn: 'View Runs',
        agentsQualityLink: 'Quality Report',
        agentsTraceLink: 'P13 Trace Timeline',
        agentsEventsLink: 'Task Audit Events',
        agentsFilterAgent: 'Agent ID',
        agentsFilterVersion: 'Version',
        agentsFilterStatus: 'Status',
        agentsFilterNode: 'Node',
        agentsFilterSince: 'Time Window',
        agentsSinceAll: 'All time',
        agentsSince1h: 'Last 1 hour',
        agentsSince24h: 'Last 24 hours',
        agentsSince7d: 'Last 7 days',
        agentsRunsListTitle: 'Agent Runs',
        agentsRunDetailTitle: 'Agent Run Details',
        agentsNoRuns: 'No Agent runs match these filters.',
        agentsSelectRunPrompt: 'Select an Agent run to inspect its plan, turns, tool calls, child runs, artifacts, budgets, verification evidence, and stop reason.',
        agentsSectionPlan: 'Local Plan Summary',
        agentsSectionBudgets: 'Execution Budgets & Checkpoint',
        agentsSectionTools: 'Tool Calls',
        agentsSectionChildren: 'Child Runs',
        agentsSectionArtifacts: 'Artifacts',
        agentsSectionVerification: 'Per-Run Verification Evidence (Isolated from Quality Metrics)',
        agentsSectionRecovery: 'Recovery Plan',
        agentsStopReason: 'Stop Reason',
        agentsPreviewTrace: 'Preview Trace',
        agentsPreviewQuality: 'Preview Quality',
        hubNodeAll: 'All Fleet Nodes',
        hubNodeContextPrefix: 'Node Context',
        hubNodeAuthDisclaimer: 'Observability context only — node selection does not change authorization.',
        navProjects: 'Projects',
        navNodes: 'Nodes & Remote',
        navRoles: 'Roles & Groups',
        navMcp: 'MCP Servers',
        navWorkers: 'Workers',
        navBackends: 'Models & API Keys',
        navStorage: 'Storage & Retention',
        navMetrics: 'Metrics',
        navIncidents: 'Incidents',
        incidentsTitleText: 'Operations Incidents',
        incidentsSubtitleText: 'Inspect active and historical incidents with sanitized evidence. Use authenticated MCP tools for state changes.',
        incidentsRefreshText: 'Refresh', incidentsStatusFilter: 'Status', incidentsCategoryFilter: 'Category',
        incidentsSeverityFilter: 'Severity', incidentsResourceFilter: 'Resource ID', incidentsAll: 'All',
        incidentsOpen: 'Open', incidentsAcknowledged: 'Acknowledged', incidentsResolved: 'Resolved',
        incidentsLoading: 'Loading incidents...', incidentsLoadError: 'Unable to load incidents.',
        incidentsNoItems: 'No incidents match these filters.', incidentsSelectPrompt: 'Select an incident to inspect its evidence.',
        incidentsListTitle: 'Incident history', incidentsDetailTitle: 'Incident details', incidentsEvidenceTitle: 'Evidence',
        incidentsColIncident: 'Incident', incidentsColStatus: 'Status', incidentsColSeverity: 'Severity',
        incidentsColResource: 'Resource', incidentsColOccurrences: 'Occurrences', incidentsColLastSeen: 'Last seen',
        incidentsFirstSeen: 'First seen', incidentsLastSeen: 'Last seen', incidentsRunId: 'Run ID',
        incidentsTraceId: 'Trace ID', incidentsCorrelationId: 'Correlation ID', incidentsResolution: 'Resolution',
        incidentsLoadMore: 'Load more', incidentsReadonlyNote: 'This dashboard is read-only. Acknowledge or resolve incidents with the authenticated MCP tools.',
        metricsTitleText: 'Metrics & Telemetry',
        metricsSubtitleText: 'Recent samples from this node only. Fleet aggregation is not included.',
        metricsRefreshText: 'Refresh',
        metricsScopeLocal: 'LOCAL NODE ONLY',
        metricsSamplesLabel: 'Samples', metricsSeriesLabel: 'Series', metricsFreshLabel: 'Fresh', metricsStaleLabel: 'Stale',
        metricsUnknownFreshnessLabel: 'TTL not set', metricsFilterLabel: 'Metric', metricsAllMetrics: 'All metrics',
        metricsTrendTitle: 'Recent trend', metricsTrendEmpty: 'Select a metric with at least two samples to see a trend.',
        metricsRecentTitle: 'Recent samples', metricsNoSamples: 'No metric samples are available yet.',
        metricsLoading: 'Loading local metric samples...', metricsLoadError: 'Unable to load metric samples.',
        metricsColMetric: 'Metric', metricsColSubject: 'Subject', metricsColValue: 'Value', metricsColTime: 'Sampled at',
        metricsColSource: 'Source', metricsColConfidence: 'Confidence', metricsColFreshness: 'Freshness', metricsLastUpdated: 'Updated',
        storageTitleText: 'Storage & Retention',
        storageSubtitleText: 'Local storage, federated node usage, and read-only retention previews.',
        storageRecoveryText: 'Recovery window',
        lblTheme: 'Theme',
        lblLang: 'Lang',
        themeAuto: 'Auto',
        themeLight: 'Light',
        themeDark: 'Dark',
        openDispatchBtn: '+ Dispatch Task',
        dispatchDialogTitle: 'Dispatch New Task',
        lblDispRole: 'Role',
        lblDispNode: 'Target Compute Node',
        lblDispTask: 'Task Objective',
        lblDispWorkspace: 'Workspace Path (optional)',
        lblDispPaths: 'Focus Paths (comma-separated, optional)',
        btnCancel: 'Cancel',
        btnRunTask: 'Run Task',
        dispRunning: 'Dispatching...',
        dispSuccess: 'Dispatched {role} ({id})',
        downloadArtifact: 'Download',
        openGatewayBtn: 'Gateway & Pair',
        newNodeBtn: '+ Node',
        nodesManagerTitle: 'Remote MCP Gateway & Compute Federation',
        nodesManagerSub: 'Manage OAuth 2.1 pairing codes, Bearer tokens, and multi-node compute peers.',
        gwCardTitle: 'Remote Streamable HTTP MCP Gateway',
        gwStartCmd: 'Start Remote Gateway Command',
        gwCopyCmd: 'Copy Command',
        gwPairFull: 'Generate 2-Min Pairing Code',
        gwPairRo: 'Generate Read-Only Pairing Code',
        gwRotateToken: 'Rotate Master Token',
        gwConfirmRotate: 'Rotate gateway master Bearer token? All existing OAuth/paired sessions will be revoked.',
        gwCopied: 'Copied to clipboard!',
        gwPairingHint: 'One-time 2-minute code for OAuth 2.1 / remote node login (expires {at})',
        gwNewTokenHint: 'New master Bearer token (shown once — store safely):',
        gwNodeId: 'Node ID',
        gwWorkspaces: 'Allowed Workspaces',
        gwSessions: 'Active Sessions',
        gwConfigFile: 'Gateway Auth File',
        localNodeCard: 'Local Compute Node',
        remoteNodesEmpty: 'No remote compute nodes registered yet. Click "+ Node" to federate Mac / Linux GPU peers.',
        nodeCreateTitle: 'Register Remote Compute Node',
        nodeEditTitle: 'Compute Node: {id}',
        lblNodeId: 'Node ID (slug, e.g. gpu-vllm)',
        lblNodeTitle: 'Display Name',
        lblNodeUrl: 'Remote Gateway URL (https://... or Tailscale)',
        lblNodeToken: 'Bearer Token (supports \${ENV_VAR}, blank keeps existing)',
        lblNodeTrustZone: 'Trust Zone (data_policy guard)',
        lblNodePriority: 'Scheduling Priority (-100 to 100)',
        lblNodeWorkspace: 'Remote Default Workspace (optional)',
        lblNodeTags: 'Tags (comma-separated, e.g. nvidia,vllm)',
        lblNodeReadOnly: 'Read-only peer (routes to /mcp/ro and blocks writers)',
        lblNodePrivateHttp: 'Allow plaintext LAN HTTP (only for trusted home/office LAN)',
        btnSaveNode: 'Save Node',
        btnTestNode: 'Probe Health',
        btnDeleteNode: 'Delete Node',
        nodeSaved: 'Saved compute node {id}!',
        nodeDeleted: 'Removed compute node {id}',
        nodeTestOk: 'Online ({ms}ms) · profile={profile} · pressure={pressure} · slots={slots}',
        nodeTestFail: 'Offline: {err}',
        confirmDeleteNode: 'Remove remote compute node {id} from nodes.yaml?',
        nodeOnline: 'ONLINE',
        nodeOffline: 'OFFLINE',
        loading: 'loading...',
        pressure: 'pressure',
        lblModel: 'Model Workers',
        lblTool: 'Tool Workers',
        lblQueued: 'Queued',
        lblSandbox: 'Sandbox',
        lblWorkerCli: 'Worker CLI',
        workerCliFallback: 'auto-fallback (built-in)',
        lblSse: 'SSE',
        sseConnecting: 'connecting',
        sseConnected: 'connected',
        sseReconnecting: 'reconnecting...',
        allRoles: 'All Roles',
        allStatus: 'All Status',
        refresh: 'Refresh',
        waitingTasks: 'Waiting for tasks...',
        noMatchingTasks: 'No matching tasks.',
        selectTaskTitle: 'Select a task',
        selectTaskSub: 'Click any task on the left to inspect result, audit, events, logs, and artifacts.',
        noTaskSelected: 'No task selected.',
        inProgress: '(in progress)',
        cancelTask: 'Cancel Task',
        tabOverview: 'Overview & Result',
        tabDiff: 'Diff & Approval',
        tabEvents: 'Events',
        tabLogs: 'Worker Log',
        tabArtifacts: 'Artifacts',
        kvStatus: 'Status',
        kvRole: 'Role',
        kvDuration: 'Duration',
        kvModelCalls: 'Model Calls',
        kvCacheHit: 'Cache Hit',
        kvSandbox: 'Sandbox',
        kvModel: 'Model',
        kvFulfillment: 'Fulfillment',
        kvExecutionMode: 'Execution Mode',
        kvSelectedWorker: 'Selected Worker',
        kvFallbackPlan: 'Fallback Plan',
        kvDegradationReason: 'Degradation Reason',
        kvL1Hash: 'L1 Prefix Hash',
        noneDeterministic: 'none (deterministic)',
        secError: 'Error',
        secRouteCandidates: 'Route Candidates (first 5)',
        routeEligible: 'eligible',
        routeRejected: 'rejected',
        routeReasons: 'Reasons',
        routeEvidence: 'Evidence',
        secResult: 'Structured Result',
        secAudit: 'Audit Metadata',
        loadingDiff: 'Loading diff preview...',
        approvalStatus: 'Approval Status',
        changedFilesCount: 'Changed Files',
        openReviewerRun: 'Open Reviewer Run',
        runReviewerCheck: 'Run Reviewer Cross-Check',
        approveAndApply: 'Approve & Apply Patch',
        rejectAndDiscard: 'Reject & Discard',
        changedFilesLabel: 'Changed Files',
        noPatchDiff: 'No patch.diff generated for this task.',
        noEvents: '(no events yet)',
        noWorkerLog: '(no worker.log output)',
        noArtifacts: 'No artifacts recorded.',
        selectArtifactHint: 'Select an artifact above to preview.',
        emptyContent: '(empty)',
        noWorkerLogForTask: '(no worker.log for this task)',
        newGroupBtn: '+ Group',
        newRoleBtn: '+ Role',
        loadingGroups: 'Loading role groups...',
        noGroupsFound: 'No role groups found.',
        rolesManagerTitle: 'Roles & Groups Manager',
        rolesManagerSub: 'Select a role to edit its SOUL.md & policy, or create a custom group/role stored under ~/.kestreldock/roles/.',
        rolesManagerDir: 'User custom roles directory',
        rolesManagerEmpty: 'Select any role on the left to inspect/edit, or click "+ Group" / "+ Role".',
        roleNotFound: 'Role not found.',
        on: 'ON',
        off: 'OFF',
        del: 'Del',
        createGroupTitle: 'Create Custom Role Group',
        savedIn: 'Saved in',
        lblGroupId: 'Group ID (slug, e.g. marketing)',
        lblDisplayTitle: 'Display Title',
        lblDescription: 'Description',
        btnCreateGroup: 'Create Group',
        createRoleTitle: 'Create Custom Role',
        newRoleSub: 'Saved to {dir} (auto-uses generic-report schema)',
        editRoleSub: 'Edits save as user overlay in {dir} without modifying repo files.',
        lblGroup: 'Group',
        lblRoleName: 'Role Name (slug)',
        lblAdapter: 'Adapter',
        lblCapability: 'Logical Capability',
        capNone: '(none — deterministic)',
        lblDataPolicy: 'Data Policy',
        lblSandboxProfile: 'Sandbox Profile',
        lblWriteAccess: 'Write Access',
        lblPermissionTier: 'Tool Permission Tier (read/write/execute/deploy/admin)',
        lblTools: 'Allowed Tools (comma-separated)',
        lblTimeout: 'Timeout (seconds)',
        lblMaxTurns: 'Max Turns',
        lblQueuePriority: 'Trusted Queue Priority (-10 to 10; higher runs sooner)',
        lblMaxConcurrentTasks: 'Per-node Concurrent Tasks (1 to 64; blank = no role cap)',
        lblSoul: 'SOUL.md (Role Instructions & Output Expectations)',
        btnCreateRole: 'Create Role',
        btnSaveChanges: 'Save Changes',
        btnEnable: 'Enable',
        btnDisable: 'Disable',
        btnRevertOverride: 'Revert Override',
        btnDeleteRole: 'Delete Role',
        msgCreatedGroup: 'Created group ',
        msgSavedRole: 'Saved {id} and hot-reloaded registry!',
        msgEnabled: 'Enabled ',
        msgDisabled: 'Disabled ',
        msgEnabledGroup: 'Enabled group ',
        msgDisabledGroup: 'Disabled group ',
        msgDeletedGroup: 'Deleted custom group ',
        msgSaveFailed: 'Save failed',
        msgFailed: 'Operation failed',
        confirmApprove: 'Apply patch.diff from {id} to the main workspace and clean up the isolated worktree?',
        confirmReject: 'Reject patch from {id} and delete the isolated worktree?',
        confirmDeleteGroup: 'Delete custom user group {id} and all its roles?',
        confirmRevertRole: 'Revert user override for {id}?',
        confirmDeleteRole: 'Delete custom role {id}?',
        newMcpBtn: '+ MCP Server',
        mcpManagerTitle: 'Global MCP Servers Pool',
        mcpManagerSub: 'Configure external MCP servers once (Blender, Remotion, Google Flow, etc.) and bind tool allowlists per role.',
        mcpConfigFile: 'Config file',
        mcpEmptyList: 'No MCP servers configured yet. Click a preset above (Blender / Remotion / Google Flow) or "+ MCP Server".',
        mcpEmptyEditor: 'Select an MCP server on the left, pick a quick preset, or click "+ MCP Server".',
        mcpCreateTitle: 'Add Global MCP Server',
        mcpEditTitle: 'MCP Server: {id}',
        mcpPresetHint: 'Quick presets:',
        lblMcpId: 'Server ID (slug, e.g. blender)',
        lblMcpTransport: 'Transport',
        lblMcpCommand: 'Command (stdio, e.g. uvx / npx)',
        lblMcpArgs: 'Arguments (comma-separated)',
        lblMcpCwd: 'Working Directory (optional)',
        lblMcpEnv: 'Env Vars (KEY=VALUE per line, supports \${ENV_VAR})',
        lblMcpUrl: 'Endpoint URL (streamable_http)',
        lblMcpHeaders: 'HTTP Headers (Key: Value per line, supports \${ENV_VAR})',
        lblMcpNetwork: 'Network Policy',
        lblMcpConcurrency: 'Max Concurrency (e.g. 1 for Blender)',
        lblMcpTimeout: 'Tool Timeout (seconds)',
        lblMcpIdleTtl: 'Idle Recycle TTL (seconds)',
        btnSaveMcp: 'Save MCP Server',
        btnTestMcp: 'Test & Discover Tools',
        btnDeleteMcp: 'Delete Server',
        mcpTesting: 'Testing connection & discovering tools...',
        mcpTestOk: 'Connected in {ms}ms — discovered {count} tool(s)!',
        mcpTestFail: 'Connection test failed: {err}',
        mcpSaved: 'Saved MCP server {id}!',
        mcpDeleted: 'Removed MCP server {id}',
        confirmDeleteMcp: 'Delete MCP server {id} from mcp_servers.yaml?',
        mcpDiscoveredTools: 'Discovered Tools ({count})',
        mcpNoDiscoveredTools: 'No cached tools yet. Click "Test & Discover Tools" to fetch and cache this server\\'s tool schemas.',
        roleMcpSectionTitle: 'External MCP Tool Allowlist (from Global MCP Pool)',
        roleMcpSectionHint: 'Configure MCP servers once in the "MCP Servers" tab, then check only the tools this role may call (keeps Prefix Cache optimal).',
        roleMcpNoneConfigured: 'No MCP servers configured yet. Switch to "MCP Servers" tab to add Blender, Remotion, Google Flow, etc.',
        roleMcpRequiresCloud: 'Requires data_policy = cloud_allowed',
        roleMcpManualPlaceholder: 'Extra tool names (comma-separated, e.g. get_scene_info, or *)',
        roleMcpNotTestedHint: 'Not tested yet — run "Test & Discover" in MCP Servers tab to see checkboxes, or type tool names below.',
        mcpToolCount: '{count} tools',
        newWorkerBtn: '+ Worker',
        workersManagerTitle: 'External CLI Agent Workers',
        workersEmptyList: 'No custom CLI workers added yet. Built-in "pi" is active by default; click a preset above (Claude Code / Codex / Kimi Code / Hermes) or "+ Worker".',
        workersEmptyEditor: 'Select a worker on the left, pick a quick preset, or click "+ Worker".',
        workerCreateTitle: 'Add CLI Agent Worker',
        workerEditTitle: 'CLI Worker: {id}',
        lblWorkerId: 'Worker ID (slug, e.g. claude_code)',
        lblWorkerTitle: 'Display Name',
        lblWorkerCmd: 'Executable Command (e.g. claude, codex, kimi, hermes)',
        lblWorkerArgs: 'Args (comma-separated; supports {prompt}, {system_prompt}, {output_file})',
        lblWorkerPromptMode: 'Prompt Passing Mode',
        lblWorkerOutputMode: 'Output Parser Mode',
        lblWorkerSandbox: 'Wrap in OS Sandbox (for local_only CLIs)',
        lblWorkerFallback: 'Auto-fallback to built-in generic_agent if CLI missing',
        lblWorkerFallbackOnError: 'Fallback on runtime error (opt-in, idempotent read-only roles)',
        lblRoleWorkerId: 'External CLI Worker (when adapter = cli_worker)',
        workerNoneConfigured: '(none — add workers in Workers tab)',
        btnSaveWorker: 'Save Worker',
        btnTestWorker: 'Test Binary',
        btnDeleteWorker: 'Delete Worker',
        workerTesting: 'Probing executable & version...',
        workerTestOk: 'Ready: {path} ({ver})',
        workerTestFail: 'Not ready: {err}',
        workerSaved: 'Saved CLI worker {id}!',
        workerBindTitle: 'Apply to Roles / Groups',
        workerBindHint: 'Bind this worker into group or role allowlists (writes to ~/.kestreldock/roles/ without modifying built-in files).',
        workerBindGroups: 'Role Groups (group.yaml)',
        workerBindRoles: 'Individual Roles (role.yaml)',
        workerBindSetDefault: 'Set as default worker',
        btnBindWorker: 'Bind Selected',
        btnUnbindWorker: 'Unbind Selected',
        workerBoundOk: 'Bound {id} to {count} target(s).',
        workerUnboundOk: 'Unbound {id} from {count} target(s).',
        workerBindSelectTarget: 'Select at least one group or role first.',
        workerBindFailed: 'Bind failed: {err}',
        workerDeleted: 'Removed CLI worker {id}',
        confirmDeleteWorker: 'Delete external CLI worker {id} from workers.yaml?',
        workerBuiltinPiTitle: 'Built-in Default: pi (pi_worker)',
        workerStatusReady: 'Installed',
        workerStatusFallback: 'Not Found (Auto-Fallback)',
        newProjectBtn: '+ New Project',
        attachProjectBtn: '+ Attach Dir',
        showArchivedBtn: 'Show Archived',
        hideArchivedBtn: 'Hide Archived',
        projectsManagerTitle: 'Project Directories',
        projectsManagerSub: 'Manage projects under {dir} or attach existing workspace directories.',
        projectsEmptyList: 'No projects registered yet. Click "+ New Project" or "+ Attach Dir" above.',
        projectsEmptyEditor: 'Select a project on the left to inspect/edit/delete, or click "+ New Project" / "+ Attach Dir".',
        projectCreateTitle: 'Create New Project Directory',
        projectAttachTitle: 'Attach Existing Directory as Project',
        lblProjId: 'Project ID (optional slug, e.g. spring-campaign)',
        lblProjTitle: 'Project Title',
        lblProjPath: 'Directory Path (leave blank for managed ~/.kestreldock/projects/<id>)',
        lblProjAttachPath: 'Existing Local or Remote Directory Path',
        lblProjNode: 'Target Compute Node',
        lblProjGitInit: 'Initialize Git Repository (git init)',
        lblDispProject: 'Project (optional)',
        dispProjectNone: '(Daily Session — no project)',
        btnCreateProject: 'Create Project',
        btnAttachProject: 'Attach Directory',
        btnSaveProject: 'Save Changes',
        btnArchiveProject: 'Archive',
        btnUnarchiveProject: 'Restore',
        btnRemoveProject: 'Unregister',
        btnDetachProject: 'Detach',
        btnDeleteProjectFiles: 'Delete + Files',
        btnDispatchInProject: 'Dispatch Task Here',
        projModeManaged: 'managed',
        projModeAttached: 'attached',
        projArchived: 'archived',
        projDirMissing: 'Directory Missing',
        projDirOk: 'Local Directory OK',
        projDirRemote: 'Remote Node',
        projKvMode: 'Mode',
        projKvNode: 'Node',
        projKvDir: 'Directory Path',
        projKvStatus: 'Directory Status',
        projKvCreated: 'Created At',
        projKvActive: 'Last Active',
        projOutputsTitle: 'Project Outputs ({count})',
        projNoOutputs: 'No files in outputs/ yet.',
        projContextTitle: 'Project Context (.kdk/PROJECT.md)',
        projNoContext: '(No .kdk/PROJECT.md found yet)',
        projCreatedMsg: 'Created project {id}!',
        projAttachedMsg: 'Attached directory as project {id}!',
        projUpdatedMsg: 'Saved changes to project {id}!',
        projArchivedMsg: 'Archived project {id}',
        projRestoredMsg: 'Restored project {id}',
        projRemovedMsg: 'Removed project {id}',
        projRemovedFilesMsg: 'Deleted project {id} and its managed directory files',
        confirmUnregisterProj: 'Unregister project "{id}" from KestrelDock? (Local disk files will NOT be deleted.)',
        confirmDeleteProjFiles: 'PERMANENTLY delete project "{id}" AND remove its managed directory ({path}) from disk?',
        authTitle: 'Sign in to KestrelDock',
        authLead: 'This Dashboard is configured for remote access. Enter a Gateway-issued Bearer token to create a short-lived browser session.',
        authTokenLabel: 'Gateway Bearer Token',
        authNote: 'The token is sent to the Gateway for verification and is not stored in browser storage. The session expires after 8 hours or immediately when its Gateway token is revoked.',
        authSubmit: 'Connect',
        signOut: 'Sign out',
        railToggleTitle: 'Toggle sidebar',
        boolYes: 'Yes (true)',
        boolNo: 'No (false)',
        statusOnline: 'online',
        statusOffline: 'offline',
        statusEnabled: 'enabled',
        statusDisabled: 'disabled',
        secBasicInfo: 'Basic Information',
        secExecutionRuntime: 'Execution & Runtime',
        secSecurityPolicy: 'Security & Permissions',
        secSchedulingLimits: 'Limits & Queue Scheduling',
        secStdioTransport: 'Local Command (stdio)',
        secHttpTransport: 'Remote Endpoint (Streamable HTTP)',
        secConnectionAuth: 'Connection & Authentication',
        secNetworkPolicies: 'Scheduling & Network Policies',
        dispLocalNode: 'local (this node)',
        dispAutoNode: 'auto (load-aware federation)',
        dispTaskPlaceholder: 'Describe the task for the local or federated sub-agent...',
        dispWsPlaceholder: 'Defaults to active repo / node default',
        dispPathsPlaceholder: 'e.g. docs/brief.docx, sales.xlsx',
        dispRequiredErr: 'Role and task description are required.',
        gwPublicUrl: 'Public URL',
        gwLocalProxyHint: '(local / behind Tailscale Serve or reverse proxy)',
        gwDevice: 'Device',
        gwHardwareProfile: 'Hardware & Profile',
        gwAuthCardTitle: 'OAuth 2.1 & Bearer Authentication',
        gwOAuthCardTitle: 'OAuth Clients (Client ID & Secret · Gemini Web)',
        gwCreateClientFull: '+ Create Client (Full)',
        gwCreateClientRo: '+ Create Client (RO)',
        gwClientSecretHint: 'Save Client Secret now — only its SHA-256 hash is stored on disk:',
        gwNoOAuthClients: 'No OAuth clients yet. Create one above or run "kdk client create --name gemini-web".',
        gwCopy: 'Copy',
        gwCopyId: 'Copy ID',
        gwCopySecret: 'Copy Secret',
        gwRevoke: 'Revoke',
        gwConfirmRevoke: 'Revoke OAuth client {id}?',
        gwRevokedToast: 'Revoked {id}',
        gwMasterRotated: 'Master token rotated!',
        gwClientNamePrompt: 'OAuth Client Name (e.g. gemini-web):',
        gwClientCreated: 'OAuth Client created: {id}',
        gwClientRoCreated: 'Read-Only OAuth Client created',
        nodeIdUrlRequired: 'Node ID and URL are required.',
        nodeLiveTelemetry: 'Live Telemetry',
        nodeProfile: 'Profile',
        nodePressure: 'Pressure',
        nodeModelSlots: 'Model Slots',
        nodeQueued: 'Queued',
        nodeCapabilities: 'Capabilities',
        nodeEnabledRoles: 'Enabled Roles',
        nodeTzPrivate: 'private_lan (local_only allowed)',
        nodeTzPublic: 'public_cloud (cloud_allowed only)',
        newBackendBtn: '+ Backend',
        openBindingsBtn: 'Bindings & Cloud',
        backendsManagerTitle: 'Model Backends & Cloud API Keys',
        backendsManagerSub: 'Configure local or cloud OpenAI-compatible model endpoints in ~/.kestreldock/backends.yaml without restarting.',
        backendsEmptyList: 'No model backends configured yet.',
        backendsEmptyEditor: 'Select a backend on the left, pick a preset, or configure Capability Bindings & Cloud Role Policy.',
        backendLoadFailed: 'Failed to load backends: ',
        backendAddTitle: 'Add Model Backend',
        backendEditTitle: 'Backend: {name}',
        backendSavedSub: 'Saved to {path} (0600, hot-reloaded).',
        btnResetProfile: 'Reset to Profile',
        btnDelete: 'Delete',
        lblBackendName: 'Backend Name',
        lblBackendDriver: 'Driver',
        lblBackendUrl: 'Base URL',
        lblBackendApiKey: 'API Key (blank keeps existing: {masked})',
        lblBackendClearKey: 'Clear stored literal API key on save',
        lblBackendApiKeyEnv: 'API Key Env Var (optional, preferred over literal key)',
        lblBackendHealthPath: 'Health Check Path',
        lblBackendIsLocal: 'Local / Private LAN backend (is_local)',
        btnTestConn: 'Test Connection',
        btnSaveBackend: 'Save Backend',
        bindingsTitle: 'Capability Bindings & Cloud Role Policy',
        bindingsSub: 'Map capability slots to local or cloud backends, and control whether built-in roles may use cloud APIs.',
        bindingsAllowCloudTitle: 'Allow built-in roles to use cloud backends (cloud_allowed)',
        bindingsAllowCloudDesc: 'Upgrades built-in coding, research, copywriting, office, and data-analysis roles to cloud_allowed so nodes without local GPUs can run agents. Screenshot inspection roles (vision_inspect) remain local_only unless explicitly overridden.',
        bindingsSlotsTitle: 'Capability Slot Bindings',
        btnSaveBindings: 'Save Bindings & Policy',
        btnProbeAll: 'Probe All Backends',
        backendLocal: 'LOCAL',
        backendCloud: 'CLOUD',
        backendNoKey: 'no key',
        backendEnvSet: 'set',
        backendEnvUnset: 'unset',
        backendTesting: 'Testing...',
        backendSaving: 'Saving...',
        backendSavedOk: 'Saved & hot-reloaded!',
        backendNameRequired: 'Backend name is required.',
        backendModelsCount: '{count} models',
        backendFailedPrefix: 'Failed: ',
        btnFetchModels: 'Fetch Models',
        fetchingModels: 'Fetching...',
        modelsDiscoveredTitle: 'Discovered Models ({count})',
        modelsFilterPlaceholder: 'Filter models by name...',
        modelsQuickBind: 'Bind',
        modelsBindOk: 'Bound {cap} -> {backend} / {model}',
        modelsCustomOption: 'Custom model ID...',
        modelsSelectPlaceholder: '-- Select model --',
        modelsEmptyHint: 'No models fetched yet. Click "Test Connection" to load available models from this API key.',
        lblReasoningMode: 'Reasoning',
        roleOpenBindingsBtn: 'Configure Model Bindings ↗',
        projLocalTag: 'local',
        projTitlePlaceholderNew: 'Spring Product Launch',
        projTitlePlaceholderAttach: '(optional, defaults to folder name)',
        projDescPlaceholder: 'Notes, goals, or scope for this project',
        statusLabels: {
          queued: 'queued',
          preparing: 'preparing',
          running: 'running',
          validating: 'validating',
          retry_wait: 'retry_wait',
          succeeded: 'succeeded',
          failed: 'failed',
          cancelled: 'cancelled',
          timed_out: 'timed_out',
        },
        approvalLabels: {
          pending_approval: 'pending_approval',
          approved: 'approved',
          rejected: 'rejected',
        },
        fulfillmentLabels: {
          complete: 'complete',
          partial: 'partial',
          context_only: 'context_only',
        },
        sourceLabels: {
          builtin: 'builtin',
          user: 'user',
          user_override: 'user_override',
        },
        pressureLabels: {
          normal: 'normal',
          warn: 'warn',
          critical: 'critical',
        },
      },
      zh: {
        pageTitle: 'KestrelDock — 多 Agent 控制平面与算力联邦看板',
        railSecWork: '日常工作',
        railSecBuild: '编排与算力',
        railSecOperate: '运维观测',
        navDomainWorkspace: '工作台',
        navDomainStudio: '编排台',
        navDomainProviders: '模型与工具',
        navDomainObservability: '运维观测',
        navTasks: '任务监控',
        navSessions: '会话中心',
        navAgents: 'Agent 运维',
        navWorkflows: '工作流中心',
        agentsTitleText: 'Agent 运维与可观测性',
        agentsSubtitleText: '查看 Agent 目录（声明能力与实时验证就绪状态严格分离）、运行计划、工具调用、子运行、预算消耗、验收证据及 P13 Trace/质量报告链接。',
        agentsTabCatalogText: 'Agent 目录',
        agentsTabStudioText: 'Agent 配置台',
        agentsTabRouteText: '路由演练',
        agentsTabRunsText: 'Agent 运行',
        agentsVerifyLabelText: '实时探测就绪',
        agentsLoading: '正在加载 Agent 运维数据...',
        agentsLoadError: '加载 Agent 运维数据失败。',
        agentsCatalogEmpty: '当前未注册任何 Agent。',
        agentsDeclaredTitle: '声明能力（静态角色/配置）',
        agentsVerifiedTitle: '已验证运行时就绪状态（探测）',
        agentsColAgent: 'Agent 与版本',
        agentsColRole: '角色',
        agentsColEnablement: '启用状态',
        agentsColDeclared: '声明能力',
        agentsColReadiness: '验证就绪度',
        agentsColActions: '操作',
        agentsViewRunsBtn: '查看运行',
        agentsQualityLink: '质量报告',
        agentsTraceLink: 'P13 Trace 时间线',
        agentsEventsLink: '任务审计事件',
        agentsFilterAgent: 'Agent ID',
        agentsFilterVersion: '版本',
        agentsFilterStatus: '状态',
        agentsFilterNode: '节点',
        agentsFilterSince: '时间范围',
        agentsSinceAll: '全部时间',
        agentsSince1h: '最近 1 小时',
        agentsSince24h: '最近 24 小时',
        agentsSince7d: '最近 7 天',
        agentsRunsListTitle: 'Agent 运行列表',
        agentsRunDetailTitle: 'Agent 运行详情',
        agentsNoRuns: '没有符合筛选条件的 Agent 运行。',
        agentsSelectRunPrompt: '选择一个 Agent 运行以查看其本地计划、轮次、工具调用、子运行、产物、预算、验收证据及停止原因。',
        agentsSectionPlan: '本地计划摘要',
        agentsSectionBudgets: '执行预算与检查点',
        agentsSectionTools: '工具调用记录',
        agentsSectionChildren: '子运行（Delegated Runs）',
        agentsSectionArtifacts: '产物列表',
        agentsSectionVerification: '单次运行验收证据（与历史质量指标隔离）',
        agentsSectionRecovery: '恢复决策计划',
        agentsStopReason: '停止原因',
        agentsPreviewTrace: '预览 Trace',
        agentsPreviewQuality: '预览质量报告',
        hubNodeAll: '全集群节点',
        hubNodeContextPrefix: '当前节点上下文',
        hubNodeAuthDisclaimer: '仅用于观测视角切换，不改变授权或权限边界。',
        navProjects: '项目目录',
        navNodes: '跨网与节点',
        navRoles: '角色与分组',
        navMcp: 'MCP 服务',
        navWorkers: 'Worker 引擎',
        navBackends: '模型与 API Key',
        navStorage: '存储与保留策略',
        navMetrics: '指标看板',
        navIncidents: '事件中心',
        incidentsTitleText: '运营事件中心',
        incidentsSubtitleText: '查看当前及历史事件单与经过脱敏的证据；状态变更请使用经过认证的 MCP 工具。',
        incidentsRefreshText: '刷新', incidentsStatusFilter: '状态', incidentsCategoryFilter: '类别',
        incidentsSeverityFilter: '严重级别', incidentsResourceFilter: '资源 ID', incidentsAll: '全部',
        incidentsOpen: '待处理', incidentsAcknowledged: '已确认', incidentsResolved: '已解决',
        incidentsLoading: '正在加载事件单...', incidentsLoadError: '事件单加载失败。',
        incidentsNoItems: '没有符合筛选条件的事件单。', incidentsSelectPrompt: '选择一个事件单查看证据。',
        incidentsListTitle: '事件单列表', incidentsDetailTitle: '事件单详情', incidentsEvidenceTitle: '证据记录',
        incidentsColIncident: '事件单', incidentsColStatus: '状态', incidentsColSeverity: '严重级别',
        incidentsColResource: '关联资源', incidentsColOccurrences: '发生次数', incidentsColLastSeen: '最近发生',
        incidentsFirstSeen: '首次发生', incidentsLastSeen: '最近发生', incidentsRunId: '运行 ID',
        incidentsTraceId: 'Trace ID', incidentsCorrelationId: '关联 ID', incidentsResolution: '解决方式',
        incidentsLoadMore: '加载更多', incidentsReadonlyNote: '此页面为只读视图。请使用经过认证的 MCP 工具确认或解决事件单。',
        metricsTitleText: '指标与遥测', metricsSubtitleText: '仅显示当前节点最新样本，不代表全 Fleet 汇总。',
        metricsRefreshText: '刷新', metricsScopeLocal: '仅本节点', metricsSamplesLabel: '样本数', metricsSeriesLabel: '指标序列',
        metricsFreshLabel: '新鲜', metricsStaleLabel: '已过期', metricsUnknownFreshnessLabel: '未设置 TTL',
        metricsFilterLabel: '指标', metricsAllMetrics: '全部指标', metricsTrendTitle: '近期趋势',
        metricsTrendEmpty: '选择至少有两个样本的指标查看趋势。', metricsRecentTitle: '最新样本',
        metricsNoSamples: '暂无指标样本。', metricsLoading: '正在加载本节点指标...', metricsLoadError: '指标样本加载失败。',
        metricsColMetric: '指标', metricsColSubject: '主体', metricsColValue: '数值', metricsColTime: '采样时间',
        metricsColSource: '来源', metricsColConfidence: '置信度', metricsColFreshness: '新鲜度', metricsLastUpdated: '更新时间',
        storageTitleText: '存储与保留策略',
        storageSubtitleText: '查看本机和集群节点的存储使用情况及只读清理预览。',
        storageRecoveryText: '恢复期',
        lblTheme: '主题',
        lblLang: '语言',
        themeAuto: '自动',
        themeLight: '浅色',
        themeDark: '深色',
        openDispatchBtn: '+ 派发任务',
        dispatchDialogTitle: '快速派发任务',
        lblDispRole: '选择角色',
        lblDispNode: '目标算力节点',
        lblDispTask: '任务目标说明',
        lblDispWorkspace: '工作区目录（可选）',
        lblDispPaths: '聚焦文件/目录（逗号分隔，可选）',
        btnCancel: '取消',
        btnRunTask: '立即派发',
        dispRunning: '正在派发...',
        dispSuccess: '已派发 {role}（{id}）',
        downloadArtifact: '下载',
        openGatewayBtn: '网关与配对',
        newNodeBtn: '+ 新增节点',
        nodesManagerTitle: '跨网络远程 MCP 网关与多算力节点联邦',
        nodesManagerSub: '管理 OAuth 2.1 2 分钟一次性配对码、Bearer Token 轮换与多机算力联合调度。',
        gwCardTitle: '远程 Streamable HTTP MCP 网关',
        gwStartCmd: '远程网关启动命令',
        gwCopyCmd: '复制命令',
        gwPairFull: '生成 2 分钟配对码',
        gwPairRo: '生成只读配对码',
        gwRotateToken: '轮换主 Token',
        gwConfirmRotate: '确认原子轮换网关主 Bearer Token？所有已签发的 OAuth / 配对会话将立即失效。',
        gwCopied: '已复制到剪贴板！',
        gwPairingHint: '2 分钟一次性授权码，适用于 OAuth 2.1 / 远程接入（过期时间 {at}）',
        gwNewTokenHint: '新主 Bearer Token（仅显示一次，请妥善保存）：',
        gwNodeId: '本机节点 ID',
        gwWorkspaces: '目录白名单',
        gwSessions: '活跃会话数',
        gwConfigFile: '网关凭据文件',
        localNodeCard: '本机算力节点',
        remoteNodesEmpty: '尚未注册远端算力节点。点击「+ 新增节点」联合 Mac / Linux GPU 等多台主机。',
        nodeCreateTitle: '注册远端算力节点',
        nodeEditTitle: '算力节点：{id}',
        lblNodeId: '节点 ID（小写英文标识，如 gpu-vllm）',
        lblNodeTitle: '显示名称',
        lblNodeUrl: '远端网关地址（https://... 或 Tailscale）',
        lblNodeToken: 'Bearer Token（支持 \${ENV_VAR}，留空保留原值）',
        lblNodeTrustZone: '隐私信任域（data_policy 守卫）',
        lblNodePriority: '调度优先级（-100 至 100）',
        lblNodeWorkspace: '远端默认工作区（可选）',
        lblNodeTags: '标签（逗号分隔，如 nvidia,vllm）',
        lblNodeReadOnly: '只读节点（强制路由至 /mcp/ro 并禁止写角色）',
        lblNodePrivateHttp: '允许局域网明文 HTTP（仅限可信内网）',
        btnSaveNode: '保存节点配置',
        btnTestNode: '探测节点健康',
        btnDeleteNode: '删除节点',
        nodeSaved: '已保存算力节点 {id}！',
        nodeDeleted: '已删除算力节点 {id}',
        nodeTestOk: '在线（{ms}ms）· Profile={profile} · 压力={pressure} · 槽位={slots}',
        nodeTestFail: '离线：{err}',
        confirmDeleteNode: '确认从 nodes.yaml 中删除远端节点 {id}？',
        nodeOnline: '在线',
        nodeOffline: '离线',
        loading: '加载中...',
        pressure: '内存压力',
        lblModel: '模型 Worker',
        lblTool: '工具 Worker',
        lblQueued: '排队中',
        lblSandbox: '沙箱',
        lblWorkerCli: 'Worker CLI',
        workerCliFallback: '自动降级（内置）',
        lblSse: '实时连接',
        sseConnecting: '连接中',
        sseConnected: '已连接',
        sseReconnecting: '重连中...',
        allRoles: '全部角色',
        allStatus: '全部状态',
        refresh: '刷新',
        waitingTasks: '等待任务数据...',
        noMatchingTasks: '暂无匹配任务。',
        selectTaskTitle: '选择一个任务',
        selectTaskSub: '点击左侧任意任务查看结构化结果、审计信息、事件流、日志与产物。',
        noTaskSelected: '尚未选择任务。',
        inProgress: '（执行中）',
        cancelTask: '取消任务',
        tabOverview: '概览与结果',
        tabDiff: 'Diff 与审批',
        tabEvents: '事件流',
        tabLogs: 'Worker 日志',
        tabArtifacts: '产物',
        kvStatus: '状态',
        kvRole: '角色',
        kvDuration: '总耗时',
        kvModelCalls: '模型调用次数',
        kvCacheHit: '缓存命中率',
        kvSandbox: '沙箱类型',
        kvModel: '使用模型',
        kvFulfillment: '履约状态',
        kvExecutionMode: '执行模式',
        kvSelectedWorker: '选中 Worker',
        kvFallbackPlan: '降级方案',
        kvDegradationReason: '降级原因',
        kvL1Hash: 'L1 冻结前缀哈希',
        noneDeterministic: '无（确定性零模型）',
        secError: '错误信息',
        secRouteCandidates: '路由候选（前 5 条）',
        routeEligible: '可执行',
        routeRejected: '已拒绝',
        routeReasons: '原因',
        routeEvidence: '证据',
        secResult: '结构化结果',
        secAudit: '审计元数据',
        loadingDiff: '正在加载 Diff 预览...',
        approvalStatus: '审批状态',
        changedFilesCount: '改动文件数',
        openReviewerRun: '查看 Reviewer 复核任务',
        runReviewerCheck: '发起 Reviewer 交叉复核',
        approveAndApply: '审批并合入补丁',
        rejectAndDiscard: '拒绝并丢弃',
        changedFilesLabel: '改动文件',
        noPatchDiff: '该任务未生成 patch.diff。',
        noEvents: '（暂无事件）',
        noWorkerLog: '（暂无 worker.log 输出）',
        noArtifacts: '暂无记录的产物。',
        selectArtifactHint: '点击上方产物按钮预览内容。',
        emptyContent: '（空文件）',
        noWorkerLogForTask: '（该任务无 worker.log）',
        newGroupBtn: '+ 新建分组',
        newRoleBtn: '+ 新建角色',
        loadingGroups: '正在加载角色分组...',
        noGroupsFound: '未发现角色分组。',
        rolesManagerTitle: '角色与分组管理',
        rolesManagerSub: '点击左侧角色编辑 SOUL.md 与策略，或新建保存在 ~/.kestreldock/roles/ 的自定义分组与角色。',
        rolesManagerDir: '用户自定义角色目录',
        rolesManagerEmpty: '点击左侧任意角色进行查看/编辑，或点击「+ 新建分组」/「+ 新建角色」。',
        roleNotFound: '未找到该角色。',
        on: '开启',
        off: '关闭',
        del: '删除',
        createGroupTitle: '新建自定义角色分组',
        savedIn: '保存位置',
        lblGroupId: '分组 ID（小写英文标识，如 marketing）',
        lblDisplayTitle: '分组显示名称',
        lblDescription: '分组说明',
        btnCreateGroup: '创建分组',
        createRoleTitle: '新建自定义角色',
        newRoleSub: '保存至 {dir}（未指定 Schema 时自动套用 generic-report.json）',
        editRoleSub: '修改将以用户覆盖形式保存在 {dir}，不会改动仓库源码。',
        lblGroup: '所属分组',
        lblRoleName: '角色名称（小写英文标识）',
        lblAdapter: '执行器 (Adapter)',
        lblCapability: '逻辑能力档位',
        capNone: '（无 — 纯确定性工具）',
        lblDataPolicy: '数据隐私策略',
        lblSandboxProfile: '沙箱策略',
        lblWriteAccess: '写入权限',
        lblPermissionTier: '工具权限等级（read/write/execute/deploy/admin）',
        lblTools: '允许工具白名单（逗号分隔）',
        lblTimeout: '超时上限（秒）',
        lblMaxTurns: '最大轮次',
        lblQueuePriority: '可信队列优先级（-10 至 10，数值越大越优先）',
        lblMaxConcurrentTasks: '单节点角色并发上限（1 至 64，留空表示不设角色级上限）',
        lblSoul: 'SOUL.md（角色职责、约束与输出要求）',
        btnCreateRole: '创建角色',
        btnSaveChanges: '保存修改',
        btnEnable: '启用',
        btnDisable: '停用',
        btnRevertOverride: '还原内置默认',
        btnDeleteRole: '删除角色',
        msgCreatedGroup: '已创建分组 ',
        msgSavedRole: '已保存 {id} 并完成热重载！',
        msgEnabled: '已启用 ',
        msgDisabled: '已停用 ',
        msgEnabledGroup: '已启用分组 ',
        msgDisabledGroup: '已停用分组 ',
        msgDeletedGroup: '已删除自定义分组 ',
        msgSaveFailed: '保存失败',
        msgFailed: '操作失败',
        confirmApprove: '确认将 {id} 的 patch.diff 合入主工作区并清理隔离 worktree？',
        confirmReject: '确认拒绝 {id} 的补丁并销毁隔离 worktree？',
        confirmDeleteGroup: '确认删除自定义分组 {id} 及其下全部角色？',
        confirmRevertRole: '确认清除用户覆盖并将 {id} 还原为内置默认？',
        confirmDeleteRole: '确认删除自定义角色 {id}？',
        newMcpBtn: '+ 新增 MCP',
        mcpManagerTitle: '全局 MCP 服务池',
        mcpManagerSub: '一次配置外部 MCP（如 Blender、Remotion、Google Flow），所有角色按需勾选工具白名单复用。',
        mcpConfigFile: '配置文件',
        mcpEmptyList: '尚未配置任何外部 MCP 服务。可点击上方快捷模板（Blender / Remotion / Google Flow）或「+ 新增 MCP」。',
        mcpEmptyEditor: '点击左侧 MCP 服务查看/编辑，或点击快捷模板一键预填。',
        mcpCreateTitle: '新增全局 MCP 服务',
        mcpEditTitle: 'MCP 服务：{id}',
        mcpPresetHint: '快捷模板：',
        lblMcpId: '服务 ID（小写英文标识，如 blender）',
        lblMcpTransport: '传输方式',
        lblMcpCommand: '启动命令（stdio，如 uvx / npx）',
        lblMcpArgs: '命令参数（逗号分隔）',
        lblMcpCwd: '工作目录（可选）',
        lblMcpEnv: '环境变量（每行 KEY=VALUE，支持 \${ENV_VAR} 引用）',
        lblMcpUrl: '远程地址 URL（streamable_http）',
        lblMcpHeaders: 'HTTP 请求头（每行 Key: Value，支持 \${ENV_VAR} 引用）',
        lblMcpNetwork: '网络隐私策略',
        lblMcpConcurrency: '最大并发数（Blender 单场景建议填 1）',
        lblMcpTimeout: '单工具超时（秒）',
        lblMcpIdleTtl: '空闲自动回收（秒）',
        btnSaveMcp: '保存 MCP 配置',
        btnTestMcp: '测试连接并发现工具',
        btnDeleteMcp: '删除服务',
        mcpTesting: '正在连接并拉取工具列表...',
        mcpTestOk: '连接成功（{ms}ms）— 已发现并缓存 {count} 个工具！',
        mcpTestFail: '连接测试失败：{err}',
        mcpSaved: '已保存 MCP 服务 {id}！',
        mcpDeleted: '已删除 MCP 服务 {id}',
        confirmDeleteMcp: '确认从 mcp_servers.yaml 中删除 MCP 服务 {id}？',
        mcpDiscoveredTools: '已发现的工具列表（{count}）',
        mcpNoDiscoveredTools: '尚未缓存工具列表。点击上方「测试连接并发现工具」即可拉取并缓存，供角色界面直接勾选。',
        roleMcpSectionTitle: '外部 MCP 工具白名单（来自全局 MCP 服务池）',
        roleMcpSectionHint: '在「MCP 服务」页配置一次后，在此勾选该角色允许调用的 3–6 个工具即可（避免工具过多破坏前缀缓存）。',
        roleMcpNoneConfigured: '尚未配置全局 MCP 服务。请先前往「MCP 服务」页添加 Blender / Remotion / Google Flow 等服务。',
        roleMcpRequiresCloud: '需将角色隐私策略设为 cloud_allowed',
        roleMcpManualPlaceholder: '手动补充工具名（逗号分隔，如 get_scene_info，或填 *）',
        roleMcpNotTestedHint: '该服务尚未探测工具列表 — 可先在「MCP 服务」页点击测试，或在下方手动输入工具名。',
        mcpToolCount: '{count} 个工具',
        newWorkerBtn: '+ 新增 Worker',
        workersManagerTitle: '外部智能体 Worker 引擎管理',
        workersEmptyList: '尚未添加自定义 CLI Worker。系统默认内置 pi（缺失时自动降级）；点击上方快捷模板（Claude Code / Codex / Kimi Code / Hermes）一键添加。',
        workersEmptyEditor: '点击左侧 Worker 查看/编辑，或点击上方快捷模板一键预填。',
        workerCreateTitle: '新增外部 CLI Worker',
        workerEditTitle: 'CLI Worker：{id}',
        lblWorkerId: 'Worker ID（小写英文标识，如 claude_code）',
        lblWorkerTitle: '显示名称',
        lblWorkerCmd: '可执行命令（如 claude / codex / kimi / hermes）',
        lblWorkerArgs: '启动参数（逗号分隔，支持 {prompt} / {system_prompt} / {output_file}）',
        lblWorkerPromptMode: '提示词传入方式',
        lblWorkerOutputMode: '输出解析模式',
        lblWorkerSandbox: '启用 OS 沙箱包裹（适合纯本地 CLI）',
        lblWorkerFallback: '系统未安装该命令时自动降级为内置 generic_agent',
        lblWorkerFallbackOnError: '运行报错时自动降级兜底（可选，仅对只读幂等角色生效）',
        lblRoleWorkerId: '绑定的外部 Worker（当执行器为 cli_worker 时生效）',
        workerNoneConfigured: '（暂无 — 请先在「Worker 引擎」页添加）',
        btnSaveWorker: '保存 Worker 配置',
        btnTestWorker: '探测可用性',
        btnDeleteWorker: '删除 Worker',
        workerTesting: '正在检测命令路径与版本...',
        workerTestOk: '已就绪：{path}（{ver}）',
        workerTestFail: '未就绪：{err}',
        workerSaved: '已保存 CLI Worker {id}！',
        workerBindTitle: '批量绑定到角色 / 角色组',
        workerBindHint: '将该 Worker 批量加入角色组或角色的 allowed_workers 白名单（仅写入 ~/.kestreldock/roles/，不修改内置角色文件）。',
        workerBindGroups: '角色组（group.yaml）',
        workerBindRoles: '单个角色（role.yaml）',
        workerBindSetDefault: '同时设为默认 Worker',
        btnBindWorker: '绑定所选',
        btnUnbindWorker: '解绑所选',
        workerBoundOk: '已将 {id} 绑定到 {count} 个目标。',
        workerUnboundOk: '已将 {id} 从 {count} 个目标解绑。',
        workerBindSelectTarget: '请至少选择一个角色组或角色。',
        workerBindFailed: '绑定失败：{err}',
        workerDeleted: '已删除 CLI Worker {id}',
        confirmDeleteWorker: '确认从 workers.yaml 中删除外部 Worker {id}？',
        workerBuiltinPiTitle: '系统默认内置：pi (pi_worker)',
        workerStatusReady: '已安装',
        workerStatusFallback: '未安装（自动降级）',
        statusLabels: {
          queued: '排队中',
          preparing: '准备中',
          running: '运行中',
          validating: '校验中',
          retry_wait: '重试等待',
          succeeded: '成功',
          failed: '失败',
          cancelled: '已取消',
          timed_out: '已超时',
        },
        approvalLabels: {
          pending_approval: '待审批',
          approved: '已合入',
          rejected: '已拒绝',
        },
        fulfillmentLabels: {
          complete: '完整履约',
          partial: '部分履约',
          context_only: '仅上下文',
        },
        sourceLabels: {
          builtin: '内置',
          user: '自定义',
          user_override: '用户覆盖',
        },
        pressureLabels: {
          normal: '正常',
          warn: '偏高',
          critical: '危急',
        },
        newProjectBtn: '+ 新建项目',
        attachProjectBtn: '+ 挂载目录',
        showArchivedBtn: '显示归档',
        hideArchivedBtn: '隐藏归档',
        projectsManagerTitle: '项目目录管理',
        projectsManagerSub: '创建托管项目（{dir}）或挂载已有工作区目录，统一管理产物、上下文与删除操作。',
        projectsEmptyList: '尚未登记任何项目目录。点击上方「+ 新建项目」或「+ 挂载目录」添加。',
        projectsEmptyEditor: '点击左侧项目查看详情、产物或删除，或点击上方「+ 新建项目」/「+ 挂载目录」。',
        projectCreateTitle: '新建项目目录',
        projectAttachTitle: '挂载已有目录为项目',
        lblProjId: '项目 ID（可选英文标识，留空自动生成）',
        lblProjTitle: '项目名称',
        lblProjPath: '自定义目录路径（留空则自动创建在 ~/.kestreldock/projects/<id>）',
        lblProjAttachPath: '已有目录绝对路径（支持 ~ 路径或远端节点路径）',
        lblProjNode: '所属算力节点',
        lblProjGitInit: '初始化 Git 仓库 (git init)',
        lblDispProject: '关联项目（可选）',
        dispProjectNone: '（日常会话 — 不绑定项目）',
        btnCreateProject: '创建项目',
        btnAttachProject: '挂载目录',
        btnSaveProject: '保存修改',
        btnArchiveProject: '归档',
        btnUnarchiveProject: '恢复',
        btnRemoveProject: '仅移除记录',
        btnDetachProject: '解除挂载',
        btnDeleteProjectFiles: '删除并清空目录',
        btnDispatchInProject: '在此项目派发任务',
        projModeManaged: '托管目录',
        projModeAttached: '挂载目录',
        projArchived: '已归档',
        projDirMissing: '目录不存在',
        projDirOk: '本机目录正常',
        projDirRemote: '远端节点目录',
        projKvMode: '管理模式',
        projKvNode: '所属节点',
        projKvDir: '项目目录路径',
        projKvStatus: '目录状态',
        projKvCreated: '创建时间',
        projKvActive: '最近活跃',
        projOutputsTitle: '项目产物目录 outputs/（{count}）',
        projNoOutputs: 'outputs/ 目录暂无产物文件。',
        projContextTitle: '项目上下文（.kdk/PROJECT.md）',
        projNoContext: '（尚未生成 .kdk/PROJECT.md）',
        projCreatedMsg: '已创建项目 {id}！',
        projAttachedMsg: '已挂载目录为项目 {id}！',
        projUpdatedMsg: '已保存项目 {id} 的修改！',
        projArchivedMsg: '已归档项目 {id}',
        projRestoredMsg: '已恢复项目 {id}',
        projRemovedMsg: '已移除项目 {id}（保留磁盘文件）',
        projRemovedFilesMsg: '已删除项目 {id} 并清空托管目录文件',
        confirmUnregisterProj: '确认从 KestrelDock 移除项目「{id}」？（不会删除你磁盘上的原始文件）',
        confirmDeleteProjFiles: '确认永久删除托管项目「{id}」并清空其磁盘目录（{path}）？此操作不可撤销！',
        authTitle: '登录 KestrelDock',
        authLead: '当前 Dashboard 已启用远程访问。请输入 Gateway 签发的 Bearer 令牌以建立短期浏览器会话。',
        authTokenLabel: 'Gateway Bearer 令牌',
        authNote: '令牌仅发送到 Gateway 进行校验，不会保存在浏览器本地存储中。会话在 8 小时后过期，或在对应令牌被吊销时立即失效。',
        authSubmit: '连接',
        signOut: '退出登录',
        railToggleTitle: '折叠或展开侧边栏',
        boolYes: '是 (true)',
        boolNo: '否 (false)',
        statusOnline: '在线',
        statusOffline: '离线',
        statusEnabled: '已启用',
        statusDisabled: '已停用',
        secBasicInfo: '基础信息',
        secExecutionRuntime: '执行与运行环境',
        secSecurityPolicy: '安全与权限策略',
        secSchedulingLimits: '限额与队列调度',
        secStdioTransport: '本地命令传输 (stdio)',
        secHttpTransport: '远端接口传输 (Streamable HTTP)',
        secConnectionAuth: '连接与鉴权配置',
        secNetworkPolicies: '调度与网络策略',
        dispLocalNode: 'local（本机节点）',
        dispAutoNode: 'auto（按负载自动调度）',
        dispTaskPlaceholder: '描述需要本地或集群子智能体执行的任务目标...',
        dispWsPlaceholder: '留空则使用当前激活仓库或节点默认工作区',
        dispPathsPlaceholder: '例如 docs/brief.docx, sales.xlsx',
        dispRequiredErr: '请选择执行角色并填写任务目标。',
        gwPublicUrl: '公网 / 访问地址',
        gwLocalProxyHint: '（本机 / 经由 Tailscale Serve 或反向代理）',
        gwDevice: '设备信息',
        gwHardwareProfile: '硬件与配置档位',
        gwAuthCardTitle: 'OAuth 2.1 与 Bearer 鉴权',
        gwOAuthCardTitle: 'OAuth 客户端（Client ID & Secret · 适配 Gemini Web）',
        gwCreateClientFull: '+ 创建完整权限客户端',
        gwCreateClientRo: '+ 创建只读客户端',
        gwClientSecretHint: '请立即保存 Client Secret —— 磁盘仅保存其 SHA-256 哈希：',
        gwNoOAuthClients: '尚无 OAuth 客户端。可点击上方创建，或运行 "kdk client create --name gemini-web"。',
        gwCopy: '复制',
        gwCopyId: '复制 ID',
        gwCopySecret: '复制密钥',
        gwRevoke: '吊销',
        gwConfirmRevoke: '确认吊销 OAuth 客户端 {id}？',
        gwRevokedToast: '已吊销 {id}',
        gwMasterRotated: '主令牌已轮换！',
        gwClientNamePrompt: 'OAuth 客户端名称（如 gemini-web）：',
        gwClientCreated: '已创建 OAuth 客户端：{id}',
        gwClientRoCreated: '已创建只读 OAuth 客户端',
        nodeIdUrlRequired: '节点 ID 与访问地址均为必填项。',
        nodeLiveTelemetry: '实时遥测状态',
        nodeProfile: '运行档位',
        nodePressure: '资源压力',
        nodeModelSlots: '模型槽位',
        nodeQueued: '排队任务',
        nodeCapabilities: '可用能力',
        nodeEnabledRoles: '已启用角色数',
        nodeTzPrivate: 'private_lan（允许 local_only）',
        nodeTzPublic: 'public_cloud（仅限 cloud_allowed）',
        newBackendBtn: '+ 添加后端',
        openBindingsBtn: '能力绑定与云端策略',
        backendsManagerTitle: '模型后端与云端 API Keys',
        backendsManagerSub: '在 ~/.kestreldock/backends.yaml 中热配置本地或云端 OpenAI 兼容模型接口，无需重启服务。',
        backendsEmptyList: '尚未配置任何模型后端。',
        backendsEmptyEditor: '请在左侧选择模型后端、点击快速预设，或进入「能力绑定与云端策略」。',
        backendLoadFailed: '加载模型后端失败：',
        backendAddTitle: '添加模型后端',
        backendEditTitle: '模型后端：{name}',
        backendSavedSub: '已保存至 {path}（权限 0600，自动热重载）。',
        btnResetProfile: '还原默认配置',
        btnDelete: '删除',
        lblBackendName: '后端名称',
        lblBackendDriver: '驱动类型 (Driver)',
        lblBackendUrl: '接口地址 (Base URL)',
        lblBackendApiKey: 'API Key（留空保留现有：{masked}）',
        lblBackendClearKey: '保存时清除已存储的明文 API Key',
        lblBackendApiKeyEnv: 'API Key 环境变量（可选，优先于明文 Key）',
        lblBackendHealthPath: '健康检查路径',
        lblBackendIsLocal: '本地 / 内网私有后端 (is_local)',
        btnTestConn: '测试连通性',
        btnSaveBackend: '保存后端',
        bindingsTitle: '能力槽位绑定与云端角色策略',
        bindingsSub: '将逻辑能力槽位映射到指定本地或云端后端，并控制内置角色是否允许调用云端 API。',
        bindingsAllowCloudTitle: '允许内置角色使用云端模型后端 (cloud_allowed)',
        bindingsAllowCloudDesc: '将内置编程、研究、文案、办公与数据分析角色升级为 cloud_allowed，使无本地 GPU 的节点也能运行智能体。截图审查角色 (vision_inspect) 仍默认保持 local_only。',
        bindingsSlotsTitle: '能力槽位映射',
        btnSaveBindings: '保存绑定与策略',
        btnProbeAll: '探测全部后端',
        backendLocal: '本地',
        backendCloud: '云端',
        backendNoKey: '未配置密钥',
        backendEnvSet: '已设置',
        backendEnvUnset: '未设置',
        backendTesting: '正在测试连接...',
        backendSaving: '正在保存...',
        backendSavedOk: '已保存并热重载！',
        backendNameRequired: '后端名称不能为空。',
        backendModelsCount: '{count} 个模型',
        backendFailedPrefix: '失败：',
        btnFetchModels: '拉取模型',
        fetchingModels: '拉取中...',
        modelsDiscoveredTitle: '已拉取的可用模型（{count}）',
        modelsFilterPlaceholder: '输入关键词筛选模型...',
        modelsQuickBind: '绑定',
        modelsBindOk: '已绑定 {cap} -> {backend} / {model}',
        modelsCustomOption: '自定义模型 ID...',
        modelsSelectPlaceholder: '-- 请选择模型 --',
        modelsEmptyHint: '尚未拉取模型列表，点击「测试连通性」即可通过当前 API Key 自动拉取可选模型。',
        lblReasoningMode: '推理强度',
        roleOpenBindingsBtn: '去模型页配置绑定 ↗',
        projLocalTag: '本机',
        projTitlePlaceholderNew: '春季产品发布',
        projTitlePlaceholderAttach: '（可选，默认使用目录名）',
        projDescPlaceholder: '该项目的备注、目标或工作范围说明',
      },
    };

    function detectInitialLang() {
      try {
        const saved = localStorage.getItem('kestreldock_lang');
        if (saved === 'zh' || saved === 'en') return saved;
      } catch {}
      return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    function detectInitialTheme() {
      try {
        const saved = localStorage.getItem('kestreldock_theme');
        if (saved === 'light' || saved === 'dark') return saved;
      } catch {}
      return 'system';
    }

      ${renderSharedClientHelpers()}

    const state = {
      lang: detectInitialLang(),
      theme: detectInitialTheme(),
      sseStatus: 'connecting',
      status: null,
      scalingRecommendations: null,
      queuePanelOpen: null,
      scalingPanelOpen: null,
      tasks: [],
      selectedRunId: null,
      selectedDetail: null,
      activeTab: 'overview',
      activeArtifact: null,
      artifactText: '',
      workerLogText: '',
      diffPreview: null,
      taskStream: null,
      viewMode: 'tasks',
      nodesData: { config_path: '', local: null, nodes: [] },
      storageStatus: null,
      metricsData: null,
      metricDefinitions: [],
      metricsError: null,
      metricsLoading: false,
      metricsSelectedName: 'all',
      metricsLastFetchedAt: null,
      incidentsData: null,
      incidentsError: null,
      incidentsLoading: false,
      incidentsFilters: { status: 'open', category: 'all', severity: 'all', resourceId: '' },
      selectedIncidentId: null,
      incidentDetail: null,
      incidentDetailError: null,
      incidentLastFetchedAt: null,
      agentsSubView: 'catalog',
      agentsVerifyLive: false,
      agentsCatalog: [],
      agentsCatalogLoading: false,
      agentsCatalogError: null,
      agentsRuns: [],
      agentsRunsLoading: false,
      agentsRunsError: null,
      agentsRunsFilters: { agentId: '', agentVersion: '', status: 'all', nodeId: '', window: 'all' },
      selectedAgentRunId: null,
      selectedAgentRunDetail: null,
      selectedAgentRunError: null,
      agentsInlinePreviewTitle: null,
      agentsInlinePreviewText: null,
      selectedFleetNodeId: 'all',
      fleetContext: null,
      storagePlan: null,
      storageAssets: null,
      storageDuplicateAudit: null,
      storageDuplicateError: null,
      storageDuplicateLoading: false,
      storageError: null,
      storageGrowth7: null,
      storageGrowth30: null,
      storageFleetGrowth: null,
      storageFleetGrowthError: null,
      storageGrowthError: null,
      storageAlerts: null,
      storageAlertsError: null,
      storageSnapshotLoading: false,
      storageSnapshotNotice: null,
      storageSnapshotError: null,
      gatewayData: null,
      nodesPanelMode: 'gateway', // 'gateway' | 'edit' | 'new'
      selectedNodeId: null,
      nodesBanner: null,
      activePairing: null,
      rotatedToken: null,
      groupsData: { user_roles_dir: '', capabilities: [], groups: [] },
      selectedRoleId: null,
      roleFormMode: 'none', // 'none' | 'edit_role' | 'new_role' | 'new_group'
      roleBanner: null,
      mcpData: { config_path: '', servers: [], presets: [] },
      selectedMcpId: null,
      mcpFormMode: 'none', // 'none' | 'edit' | 'new'
      mcpDraftPreset: null,
      mcpBanner: null,
      mcpTestingId: null,
      workersData: { config_path: '', pi: null, workers: [], presets: [] },
      selectedWorkerId: null,
      workerFormMode: 'none', // 'none' | 'edit' | 'new'
      workerDraftPreset: null,
      workerBanner: null,
      projectsData: { config_path: '', projects_dir: '', local_node_id: 'local', allowed_workspaces: [], projects: [] },
      showArchivedProjects: false,
      selectedProjectId: null,
      selectedProjectDetail: null,
      projectFormMode: 'none', // 'none' | 'view' | 'new' | 'attach'
      projectBanner: null,
    };

    function t(key, vars = {}) {
      const dict = I18N[state.lang] || I18N.en;
      let str = dict[key] !== undefined ? dict[key] : (I18N.en[key] || key);
      if (typeof str === 'string') {
        for (const [k, v] of Object.entries(vars)) {
          str = str.replaceAll('{' + k + '}', String(v));
        }
      }
      return str;
    }

    function tMap(mapKey, val) {
      const dict = I18N[state.lang] || I18N.en;
      const m = dict[mapKey] || {};
      return m[val] || val || '-';
    }

    function showToast(message, kind = 'ok') {
      const region = document.getElementById('toastRegion');
      if (!region) return;
      const item = el('div', { class: 'toast ' + kind });
      item.appendChild(el('span', {}, message));
      const closeBtn = el('button', {
        class: 'toast-close',
        type: 'button',
        'aria-label': 'Close',
        onclick: () => item.remove(),
      }, '✕');
      item.appendChild(closeBtn);
      region.appendChild(item);
      setTimeout(() => {
        if (item.parentNode && !item.contains(document.activeElement)) {
          item.remove();
        }
      }, 4200);
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast(t('gwCopied'), 'ok');
      } catch {
        const ta = el('textarea', { style: 'position:fixed;opacity:0;' });
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast(t('gwCopied'), 'ok');
      }
    }

    function applyTheme(theme) {
      state.theme = theme;
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) {
        meta.content = theme === 'light' ? 'light' : theme === 'dark' ? 'dark' : 'light dark';
      }
      try {
        if (theme === 'system') localStorage.removeItem('kestreldock_theme');
        else localStorage.setItem('kestreldock_theme', theme);
      } catch {}
      document.getElementById('themeAuto').classList.toggle('active', theme === 'system');
      document.getElementById('themeLight').classList.toggle('active', theme === 'light');
      document.getElementById('themeDark').classList.toggle('active', theme === 'dark');
    }

    window.addEventListener('storage', (ev) => {
      if (ev.key === 'kestreldock_theme') {
        applyTheme(ev.newValue === 'light' || ev.newValue === 'dark' ? ev.newValue : 'system');
      }
    });

    function updateNavCounts() {
      const setTxt = (id, val) => {
        const n = document.getElementById(id);
        if (n) n.textContent = String(val);
      };
      setTxt('cntTasks', (state.tasks || []).length);
      setTxt('cntAgents', (state.agentsCatalog || []).length);
      setTxt('cntProjects', (state.projectsData.projects || []).filter((p) => !p.archived).length);
      setTxt('cntNodes', 1 + (state.nodesData.nodes || []).length);
      const roleTotal = (state.groupsData.groups || []).reduce(
        (acc, g) => acc + (g.roles ? g.roles.length : 0),
        0
      );
      setTxt('cntRoles', roleTotal);
      setTxt('cntMcp', (state.mcpData.servers || []).length);
      setTxt('cntWorkers', 1 + (state.workersData.workers || []).length);
      const backendCount =
        backendsData && Array.isArray(backendsData.backends)
          ? backendsData.backends.length
          : (state.status && Array.isArray(state.status.backends) ? state.status.backends.length : 0);
      setTxt('cntBackends', backendCount);
      setTxt('cntDomainWorkspace', (state.tasks || []).length);
      setTxt('cntDomainStudio', (state.agentsCatalog || []).length + ((typeof wfState !== 'undefined' && wfState.catalog) ? wfState.catalog.length : 0));
      setTxt('cntDomainProviders', backendCount + (state.mcpData.servers || []).length);
    }

    function applyStaticI18n() {
      document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
      document.title = t('pageTitle');
      const setLbl = (id, key) => { const n = document.getElementById(id); if (n) n.textContent = t(key); };
      setLbl('railSecWork', 'railSecWork');
      setLbl('railSecBuild', 'railSecBuild');
      setLbl('railSecOperate', 'railSecOperate');
      setLbl('navDomainWorkspaceLabel', 'navDomainWorkspace');
      setLbl('navDomainStudioLabel', 'navDomainStudio');
      setLbl('navDomainProvidersLabel', 'navDomainProviders');
      setLbl('navDomainObservabilityLabel', 'navDomainObservability');
      setLbl('dashboardAuthTitle', 'authTitle');
      setLbl('dashboardAuthLead', 'authLead');
      setLbl('dashboardAuthTokenLabel', 'authTokenLabel');
      setLbl('dashboardAuthNote', 'authNote');
      setLbl('dashboardAuthSubmit', 'authSubmit');
      setLbl('dashboardSignOutBtn', 'signOut');
      const railBtn = document.getElementById('railCollapseBtn');
      if (railBtn) {
        railBtn.title = t('railToggleTitle');
        railBtn.setAttribute('aria-label', t('railToggleTitle'));
      }
      document.getElementById('navTasksLabel').textContent = t('navTasks');
      document.getElementById('navSessionsLabel').textContent = t('navSessions');
      document.getElementById('navAgentsLabel').textContent = t('navAgents');
      document.getElementById('navWorkflowsLabel').textContent = t('navWorkflows');
      document.getElementById('agentsTitle').textContent = t('agentsTitleText');
      document.getElementById('agentsSubtitle').textContent = t('agentsSubtitleText');
      document.getElementById('agentsTabCatalog').textContent = t('agentsTabCatalogText');
      document.getElementById('agentsTabStudio').textContent = t('agentsTabStudioText');
      document.getElementById('agentsTabRoute').textContent = t('agentsTabRouteText');
      document.getElementById('agentsTabRuns').textContent = t('agentsTabRunsText');
      document.getElementById('agentsVerifyLabel').textContent = t('agentsVerifyLabelText');
      document.getElementById('refreshAgentsBtn').textContent = t('refresh');
      document.getElementById('navProjectsLabel').textContent = t('navProjects');
      document.getElementById('navNodesLabel').textContent = t('navNodes');
      document.getElementById('navRolesLabel').textContent = t('navRoles');
      document.getElementById('navMcpLabel').textContent = t('navMcp');
      document.getElementById('navWorkersLabel').textContent = t('navWorkers');
      document.getElementById('navBackendsLabel').textContent = t('navBackends');
      document.getElementById('navStorageLabel').textContent = t('navStorage');
      document.getElementById('navMetricsLabel').textContent = t('navMetrics');
      document.getElementById('navIncidentsLabel').textContent = t('navIncidents');
      document.getElementById('incidentsTitle').textContent = t('incidentsTitleText');
      document.getElementById('incidentsSubtitle').textContent = t('incidentsSubtitleText');
      setLbl('refreshIncidentsBtn', 'refresh');
      document.getElementById('metricsTitle').textContent = t('metricsTitleText');
      document.getElementById('metricsSubtitle').textContent = t('metricsSubtitleText');
      document.getElementById('metricsScopeBadge').textContent = t('metricsScopeLocal');
      document.getElementById('refreshMetricsBtn').textContent = t('metricsRefreshText');
      document.getElementById('storageTitle').textContent = t('storageTitleText');
      document.getElementById('storageSubtitle').textContent = t('storageSubtitleText');
      setLbl('refreshStorageBtn', 'refresh');
      setLbl('newBackendBtn', 'newBackendBtn');
      setLbl('openBindingsBtn', 'openBindingsBtn');
      setLbl('refreshBackendsBtn', 'refresh');
      if (!backendsData) {
        setLbl('backendEditorTitle', 'backendsManagerTitle');
        setLbl('backendEditorSub', 'backendsManagerSub');
      }
      document.getElementById('lblTheme').textContent = t('lblTheme');
      document.getElementById('lblLang').textContent = t('lblLang');
      document.getElementById('themeAuto').textContent = t('themeAuto');
      document.getElementById('themeLight').textContent = t('themeLight');
      document.getElementById('themeDark').textContent = t('themeDark');
      document.getElementById('openDispatchBtn').textContent = t('openDispatchBtn');
      document.getElementById('dispatchDialogTitle').textContent = t('dispatchDialogTitle');
      document.getElementById('lblDispRole').textContent = t('lblDispRole');
      document.getElementById('lblDispNode').textContent = t('lblDispNode');
      document.getElementById('lblDispTask').textContent = t('lblDispTask');
      document.getElementById('lblDispProject').textContent = t('lblDispProject');
      document.getElementById('lblDispWorkspace').textContent = t('lblDispWorkspace');
      document.getElementById('lblDispPaths').textContent = t('lblDispPaths');
      const dispTaskEl = document.getElementById('dispTask');
      if (dispTaskEl) dispTaskEl.placeholder = t('dispTaskPlaceholder');
      const dispWsEl = document.getElementById('dispWorkspace');
      if (dispWsEl) dispWsEl.placeholder = t('dispWsPlaceholder');
      const dispPathsEl = document.getElementById('dispPaths');
      if (dispPathsEl) dispPathsEl.placeholder = t('dispPathsPlaceholder');
      document.getElementById('cancelDispatchBtn').textContent = t('btnCancel');
      document.getElementById('submitDispatchBtn').textContent = t('btnRunTask');
      document.getElementById('openGatewayBtn').textContent = t('openGatewayBtn');
      document.getElementById('newNodeBtn').textContent = t('newNodeBtn');
      document.getElementById('refreshNodesBtn').textContent = t('refresh');
      document.getElementById('langZh').classList.toggle('active', state.lang === 'zh');
      document.getElementById('langEn').classList.toggle('active', state.lang === 'en');
      document.getElementById('lblModel').textContent = t('lblModel');
      document.getElementById('lblTool').textContent = t('lblTool');
      document.getElementById('lblQueued').textContent = t('lblQueued');
      document.getElementById('lblSandbox').textContent = t('lblSandbox');
      document.getElementById('lblWorkerCli').textContent = t('lblWorkerCli');
      document.getElementById('lblSse').textContent = t('lblSse');
      const sseText =
        state.sseStatus === 'connected'
          ? t('sseConnected')
          : state.sseStatus === 'reconnecting'
            ? t('sseReconnecting')
            : t('sseConnecting');
      document.getElementById('mSse').textContent = sseText;
      document.getElementById('mSseBar').textContent = sseText;
      const dot = document.getElementById('sseDot');
      if (dot) {
        dot.className = 'status-dot ' + (state.sseStatus === 'connected' ? 'ok' : state.sseStatus === 'reconnecting' ? 'warn' : '');
      }
      document.getElementById('refreshBtn').textContent = t('refresh');
      document.getElementById('newGroupBtn').textContent = t('newGroupBtn');
      document.getElementById('newRoleBtn').textContent = t('newRoleBtn');
      document.getElementById('refreshGroupsBtn').textContent = t('refresh');
      document.getElementById('newMcpBtn').textContent = t('newMcpBtn');
      document.getElementById('refreshMcpBtn').textContent = t('refresh');
      document.getElementById('newWorkerBtn').textContent = t('newWorkerBtn');
      document.getElementById('refreshWorkersBtn').textContent = t('refresh');
      document.getElementById('newProjectBtn').textContent = t('newProjectBtn');
      document.getElementById('attachProjectBtn').textContent = t('attachProjectBtn');
      document.getElementById('toggleArchivedProjectsBtn').textContent = state.showArchivedProjects ? t('hideArchivedBtn') : t('showArchivedBtn');
      document.getElementById('refreshProjectsBtn').textContent = t('refresh');
      document.getElementById('tabOverview').textContent = t('tabOverview');
      document.getElementById('tabDiff').textContent = t('tabDiff');
      document.getElementById('tabEvents').textContent = t('tabEvents');
      document.getElementById('tabLogs').textContent = t('tabLogs');
      document.getElementById('tabArtifacts').textContent = t('tabArtifacts');

      // Update status filter option labels while keeping selection
      const fs = document.getElementById('filterStatus');
      const prevStatus = fs.value;
      const statusOpts = ['', 'running', 'queued', 'retry_wait', 'succeeded', 'failed', 'cancelled', 'timed_out'];
      fs.replaceChildren(
        ...statusOpts.map((v) =>
          el('option', { value: v }, v === '' ? t('allStatus') : tMap('statusLabels', v))
        )
      );
      fs.value = prevStatus;

      if (!state.selectedDetail) {
        document.getElementById('detailTitle').textContent = t('selectTaskTitle');
        document.getElementById('detailSub').textContent = t('selectTaskSub');
      }
      if (typeof applySessionsStaticI18n === 'function') applySessionsStaticI18n();
      if (typeof applyWorkflowsStaticI18n === 'function') applyWorkflowsStaticI18n();
    }

    function setLanguage(lang) {
      state.lang = lang === 'zh' ? 'zh' : 'en';
      try {
        localStorage.setItem('kestreldock_lang', state.lang);
      } catch {}
      applyStaticI18n();
      populateRoleFilter();
      renderStatus();
      renderTaskList();
      renderDetail();
      renderGroupList();
      renderRoleEditor();
      renderMcpPresets();
      renderMcpList();
      renderMcpEditor();
      renderWorkerPresets();
      renderWorkerList();
      renderWorkerEditor();
      renderNodesList();
      renderNodesDetail();
      renderProjectsList();
      renderProjectEditor();
      renderAgentsView();
      renderHubNodeSwitcher();
      if (typeof renderSessionsList === 'function') renderSessionsList();
      if (typeof renderSessionDetail === 'function') renderSessionDetail();
      if (typeof renderWorkflowsView === 'function') renderWorkflowsView();
      if (typeof renderNodeOpsPanel === 'function') renderNodeOpsPanel();
      if (typeof renderBackendsList === 'function' && backendsData) {
        renderBackendsList();
        if (backendsSubMode === 'editor' && selectedBackendName) {
          const found = (backendsData.backends || []).find((b) => b.name === selectedBackendName);
          if (found) renderBackendEditor(found, false);
          else renderBindingsEditor();
        } else {
          renderBindingsEditor();
        }
      }
      if (state.viewMode === 'storage') renderStorage();
      if (state.viewMode === 'metrics') renderMetricsView();
      if (state.viewMode === 'incidents') renderIncidentsView();
    }

    function statusClass(s) {
      if (s === 'succeeded') return 'ok';
      if (s === 'running' || s === 'preparing' || s === 'validating') return 'accent';
      if (s === 'queued' || s === 'retry_wait') return 'warn';
      if (s === 'failed' || s === 'timed_out' || s === 'cancelled') return 'err';
      return '';
    }

    function pressureClass(p) {
      if (p === 'normal') return 'ok';
      if (p === 'warn') return 'warn';
      if (p === 'critical') return 'err';
      return '';
    }

    function el(tag, attrs = {}, text = '') {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, String(v));
      }
      if (text) node.textContent = text;
      return node;
    }

    function renderStatus() {
      const st = state.status;
      if (!st) return;
      document.getElementById('profileBadge').textContent = st.profile;
      const pBadge = document.getElementById('pressureBadge');
      pBadge.textContent = t('pressure') + ': ' + tMap('pressureLabels', st.scheduler.pressureLevel);
      pBadge.className = 'badge ' + pressureClass(st.scheduler.pressureLevel);

      document.getElementById('mModel').textContent =
        st.scheduler.activeModel + '/' + st.scheduler.effectiveModelLimit;
      document.getElementById('mTool').textContent =
        st.scheduler.activeTool + '/' + st.scheduler.activeToolLimit;
      document.getElementById('mQueued').textContent =
        st.scheduler.queuedTotal + '/' + st.scheduler.maxQueueSize;
      const queuePanel = document.getElementById('queueFairnessPanel');
      if (queuePanel) {
        queuePanel.replaceChildren();
        const isZh = state.lang === 'zh';
        const roleQueues = Array.isArray(st.scheduler.roleQueues) ? st.scheduler.roleQueues : [];
        const activeBuckets = roleQueues.length;
        const shouldOpen = state.queuePanelOpen !== null ? state.queuePanelOpen : activeBuckets > 0;
        const det = el('details', { class: 'sidebar-disclosure', ...(shouldOpen ? { open: '' } : {}) });
        det.addEventListener('toggle', () => { state.queuePanelOpen = det.open; });
        const sum = el('summary', {});
        sum.appendChild(el('span', { class: 'sidebar-disclosure-title queue-fairness-title' },
          isZh ? '队列公平调度' : 'Queue fairness'));
        sum.appendChild(el('span', { class: 'badge ' + (activeBuckets > 0 ? 'accent' : '') },
          activeBuckets > 0
            ? (isZh ? (activeBuckets + ' 个活跃队列') : (activeBuckets + ' active'))
            : (isZh ? '空闲' : 'idle')));
        det.appendChild(sum);
        const bodyWrap = el('div', { class: 'sidebar-disclosure-body' });
        bodyWrap.appendChild(el('div', { class: 'queue-fairness-meta' },
          (isZh ? '策略：角色优先级 + 角色轮转 · 饥饿阈值：' : 'Policy: role priority + round-robin · Starvation threshold: ')
          + (Number.isFinite(st.scheduler.maxStarvationMs) ? Math.round(st.scheduler.maxStarvationMs / 1000) + (isZh ? ' 秒' : 's') : '—')));
        if (roleQueues.length === 0) {
          bodyWrap.appendChild(el('div', { class: 'queue-fairness-meta' },
            isZh ? '当前没有角色级排队或执行任务' : 'No active or queued role buckets'));
        } else {
          const roleList = el('div', { class: 'queue-fairness-list' });
          for (const roleQueue of roleQueues) {
            const row = el('div', { class: 'queue-fairness-row' });
            const name = el('div', { class: 'queue-fairness-role' }, roleQueue.roleKey + ' · P' + roleQueue.priority);
            const limitText = roleQueue.concurrencyLimit == null
              ? (isZh ? '全局槽位' : 'global slots')
              : String(roleQueue.concurrencyLimit);
            const counts = el('div', { class: 'queue-fairness-counts' },
              (isZh ? '活跃 ' : 'active ') + roleQueue.active + '/' + limitText
              + (isZh ? ' · 排队 ' : ' · queued ') + roleQueue.queued);
            row.appendChild(name);
            row.appendChild(counts);
            roleList.appendChild(row);
          }
          bodyWrap.appendChild(roleList);
        }
        det.appendChild(bodyWrap);
        queuePanel.appendChild(det);
      }
      const scalingPanel = document.getElementById('scalingRecommendationsPanel');
      if (scalingPanel) {
        scalingPanel.replaceChildren();
        const isZh = state.lang === 'zh';
        const scaling = state.scalingRecommendations;
        const recommendations = scaling && Array.isArray(scaling.recommendations) ? scaling.recommendations : [];
        const shouldOpen = state.scalingPanelOpen !== null ? state.scalingPanelOpen : recommendations.length > 0;
        const det = el('details', { class: 'sidebar-disclosure', ...(shouldOpen ? { open: '' } : {}) });
        det.addEventListener('toggle', () => { state.scalingPanelOpen = det.open; });
        const sum = el('summary', {});
        sum.appendChild(el('span', { class: 'sidebar-disclosure-title scaling-recommendations-title' },
          isZh ? 'Worker 扩容建议' : 'Worker scaling recommendations'));
        sum.appendChild(el('span', { class: 'badge ' + (recommendations.length > 0 ? 'warn' : '') },
          recommendations.length > 0
            ? (isZh ? (recommendations.length + ' 条建议') : (recommendations.length + ' advice'))
            : (isZh ? '仅建议' : 'advisory')));
        det.appendChild(sum);
        const bodyWrap = el('div', { class: 'sidebar-disclosure-body' });
        bodyWrap.appendChild(el('div', { class: 'scaling-recommendations-meta' },
          isZh ? '仅提供建议 · 任何扩缩容或节点变更均需人工审批' : 'Advisory only · all scaling and node changes require manual approval'));
        if (!scaling) {
          bodyWrap.appendChild(el('div', { class: 'scaling-recommendations-meta' },
            isZh ? '等待集群遥测' : 'Waiting for fleet telemetry'));
        } else {
          const policy = scaling.policy || {};
          const coverage = Array.isArray(scaling.coverage?.nodes) ? scaling.coverage.nodes : [];
          const totalSamples = coverage.reduce((sumVal, node) => sumVal + (Number(node.sample_count) || 0), 0);
          const maxWindow = coverage.reduce((max, node) => Math.max(max, Number(node.window_ms) || 0), 0);
          bodyWrap.appendChild(el('div', { class: 'scaling-recommendations-meta' },
            (isZh ? '证据：' : 'Evidence: ') + totalSamples + (isZh ? ' 个样本 · 观察窗口 ' : ' samples · observation window ')
            + Math.round(maxWindow / 1000) + 's · '
            + (isZh ? '至少需要 ' : 'minimum ')
            + policy.minimum_samples + (isZh ? ' 个样本 / ' : ' samples / ')
            + Math.round((policy.minimum_window_ms || 0) / 1000) + 's'));
          if (recommendations.length === 0) {
            const enough = coverage.some((node) => node.quality === 'sufficient' || node.quality === 'partial');
            bodyWrap.appendChild(el('div', { class: 'scaling-recommendations-meta' }, enough
              ? (isZh ? '当前没有达到建议阈值的持续性扩容信号' : 'No sustained scaling signals meet the recommendation threshold')
              : (isZh ? '正在收集持续性证据；样本不足时不会给出扩容建议' : 'Collecting sustained evidence; no scaling advice is issued from insufficient samples')));
          } else {
            for (const recommendation of recommendations) {
              const card = el('div', { class: 'scaling-recommendation', 'data-category': recommendation.category || 'unknown' });
              card.appendChild(el('div', { class: 'scaling-recommendation-head' },
                String(recommendation.title || recommendation.id || 'Recommendation')
                + ' · ' + String(recommendation.severity || 'info').toUpperCase()));
              card.appendChild(el('div', { class: 'scaling-recommendation-detail' }, String(recommendation.summary || '')));
              const evidence = recommendation.evidence && typeof recommendation.evidence === 'object'
                ? Object.entries(recommendation.evidence).map(([key, value]) => key + ': ' + String(value)).join(' · ')
                : '';
              if (recommendation.node_id) {
                card.appendChild(el('div', { class: 'scaling-recommendation-detail' },
                  (isZh ? '节点：' : 'Node: ') + String(recommendation.node_id)));
              }
              if (evidence) {
                card.appendChild(el('div', { class: 'scaling-recommendation-detail' },
                  (isZh ? '证据：' : 'Evidence: ') + evidence));
              }
              card.appendChild(el('div', { class: 'scaling-recommendation-detail' },
                (isZh ? '预期影响：' : 'Expected impact: ') + String(recommendation.expected_impact || '—')));
              card.appendChild(el('div', { class: 'scaling-recommendation-detail' },
                (isZh ? '建议行动：' : 'Suggested action: ') + String(recommendation.recommended_action || '—')));
              bodyWrap.appendChild(card);
            }
          }
        }
        det.appendChild(bodyWrap);
        scalingPanel.appendChild(det);
      }

      document.getElementById('mSandbox').textContent = st.platform.sandbox_provider;
      const piRt = st.workerRuntimes && st.workerRuntimes.pi;
      const piHealthState = st.worker_health && st.worker_health.builtin_adapters && st.worker_health.builtin_adapters.pi_worker
        ? st.worker_health.builtin_adapters.pi_worker.state
        : (piRt ? (piRt.available ? 'ready' : piRt.fallbackEnabled ? 'degraded_fallback' : 'unavailable') : null);
      document.getElementById('mWorkerCli').textContent = piRt
        ? (piHealthState === 'ready'
            ? piRt.binary + ' (ready)'
            : piHealthState === 'degraded_fallback'
              ? piRt.binary + ' -> ' + t('workerCliFallback') + ' (degraded_fallback)'
              : piRt.binary + ' (unavailable)')
        : '-';

      const bb = document.getElementById('backendBadges');
      bb.replaceChildren();
      for (const b of st.backends) {
        bb.appendChild(
          el(
            'span',
            { class: 'badge ' + (b.ok ? 'ok' : 'err') },
            b.backend + ': ' + (b.ok ? 'OK ' + b.latencyMs + 'ms' : 'DOWN')
          )
        );
      }
    }

    function renderTaskList() {
      const container = document.getElementById('taskList');
      const roleFilter = document.getElementById('filterRole').value;
      const statusFilter = document.getElementById('filterStatus').value;

      const filtered = state.tasks.filter((t) => {
        if (roleFilter && t.role !== roleFilter) return false;
        if (statusFilter && t.status !== statusFilter) return false;
        return true;
      });

      container.replaceChildren();
      if (filtered.length === 0) {
        container.appendChild(el('div', { class: 'empty' }, t('noMatchingTasks')));
        return;
      }

      for (const task of filtered) {
        const item = el('div', {
          class: 'task-item' + (task.run_id === state.selectedRunId ? ' active' : ''),
          onclick: () => selectTask(task.run_id),
        });
        const head = el('div', { class: 'task-head' });
        const left = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
        left.appendChild(el('span', { class: 'badge purple' }, task.role));
        left.appendChild(el('span', { class: 'badge ' + statusClass(task.status) }, tMap('statusLabels', task.status)));
        if (task.fulfillment && task.fulfillment !== 'complete') {
          left.appendChild(el('span', { class: 'badge warn' }, tMap('fulfillmentLabels', task.fulfillment)));
        }
        if (task.approval_status) {
          left.appendChild(
            el(
              'span',
              {
                class:
                  'badge ' +
                  (task.approval_status === 'approved'
                    ? 'ok'
                    : task.approval_status === 'rejected'
                      ? 'err'
                      : 'warn'),
              },
              tMap('approvalLabels', task.approval_status)
            )
          );
        }
        const dur = task.metrics && task.metrics.totalMs ? task.metrics.totalMs + 'ms' : '';
        head.appendChild(left);
        head.appendChild(el('span', { class: 'run-id' }, dur));
        item.appendChild(head);
        item.appendChild(el('div', { class: 'run-id' }, task.run_id));
        item.appendChild(
          el(
            'div',
            { class: 'task-summary' },
            task.summary || (task.error ? task.error.code + ': ' + task.error.message : t('inProgress'))
          )
        );
        container.appendChild(item);
      }
    }

    function renderDetail() {
      const detail = state.selectedDetail;
      const tabBar = document.getElementById('tabBar');
      const body = document.getElementById('detailBody');
      const actions = document.getElementById('detailActions');

      if (!detail || !detail.task) {
        tabBar.style.display = 'none';
        actions.replaceChildren();
        document.getElementById('detailTitle').textContent = t('selectTaskTitle');
        document.getElementById('detailSub').textContent = t('selectTaskSub');
        body.replaceChildren(el('div', { class: 'empty' }, t('noTaskSelected')));
        return;
      }

      const task = detail.task;
      tabBar.style.display = 'flex';
      document.getElementById('detailTitle').textContent = task.role + ' — ' + task.run_id;
      document.getElementById('detailSub').textContent =
        t('kvStatus') + '=' + tMap('statusLabels', task.status) + ' · ' + task.created_at;

      actions.replaceChildren();
      const nonTerminal = !['succeeded', 'failed', 'cancelled', 'timed_out'].includes(task.status);
      if (nonTerminal) {
        actions.appendChild(
          el('button', {
            class: 'danger',
            onclick: () => cancelTask(task.run_id),
          }, t('cancelTask'))
        );
      }

      body.replaceChildren();
      if (state.activeTab === 'overview') {
        const routeEvent = [...(detail.events || [])].reverse().find((event) => event.eventType === 'route_worker_selected');
        const routePayload = routeEvent && routeEvent.payload ? routeEvent.payload : {};
        const selectedWorkerRef = routePayload.workerRef
          || (task.worker && task.worker.workerRef)
          || (task.audit && task.audit.resolvedWorkerRef)
          || '-';
        const workerSelectionReason = routePayload.selectionReason
          || (task.worker && task.worker.selectionReason)
          || (task.audit && task.audit.workerSelectionReason)
          || '-';
        const grid = el('div', { class: 'kv-grid' });
        const kvs = [
          [t('kvStatus'), tMap('statusLabels', task.status)],
          [t('kvRole'), task.role],
          [t('kvFulfillment'), tMap('fulfillmentLabels', task.fulfillment || 'complete')],
          [t('kvExecutionMode'), task.execution_mode || 'primary'],
          [t('kvSelectedWorker'), selectedWorkerRef + ' · ' + workerSelectionReason],
          [t('kvFallbackPlan'), task.fallback_plan_id || '-'],
          [t('kvDuration'), task.metrics && task.metrics.totalMs ? task.metrics.totalMs + ' ms' : '-'],
          [t('kvModelCalls'), task.metrics && task.metrics.modelCalls !== undefined ? String(task.metrics.modelCalls) : '-'],
          [t('kvCacheHit'), task.metrics && task.metrics.cacheHitRatio !== undefined ? (task.metrics.cacheHitRatio * 100).toFixed(1) + '%' : '-'],
          [t('kvSandbox'), task.audit ? task.audit.sandboxType : '-'],
          [t('kvModel'), task.audit && task.audit.baseModelId ? task.audit.baseModelId : t('noneDeterministic')],
          [t('kvL1Hash'), task.audit && task.audit.l1PrefixHash ? task.audit.l1PrefixHash.slice(0, 16) : '-'],
        ];
        if (task.degradation_reason) kvs.push([t('kvDegradationReason'), task.degradation_reason]);
        for (const [k, v] of kvs) {
          const box = el('div', { class: 'kv' });
          box.appendChild(el('div', { class: 'kv-label' }, k));
          box.appendChild(el('div', { class: 'kv-val' }, v));
          grid.appendChild(box);
        }
        body.appendChild(grid);

        const routeCandidates = Array.isArray(routePayload.candidates) ? routePayload.candidates.slice(0, 5) : [];
        if (routeCandidates.length > 0) {
          body.appendChild(el('strong', {}, t('secRouteCandidates')));
          for (const candidate of routeCandidates) {
            if (!candidate || typeof candidate !== 'object') continue;
            const candidateWorker = candidate.selectedWorker && candidate.selectedWorker.workerRef
              ? candidate.selectedWorker.workerRef
              : '-';
            const card = el('div', { class: 'route-candidate', style: 'margin:8px 0;padding:8px;border:1px solid var(--border);border-radius:6px;' });
            const title = el('div', { class: 'task-head' });
            title.appendChild(el('span', {}, String(candidate.nodeId || '-')));
            title.appendChild(el('span', { class: 'badge ' + (candidate.eligible ? 'ok' : 'warn') },
              candidate.eligible ? t('routeEligible') : t('routeRejected')));
            card.appendChild(title);
            card.appendChild(el('div', { class: 'task-summary' },
              t('routeReasons') + ': ' + (Array.isArray(candidate.reasonCodes) ? candidate.reasonCodes.join(', ') || '-' : '-')
              + ' · ' + t('routeEvidence') + ': ' + String(candidate.evidenceState || '-')
              + ' · ' + t('kvSelectedWorker') + ': ' + candidateWorker));
            body.appendChild(card);
          }
        }

        if (task.error) {
          body.appendChild(el('strong', {}, t('secError')));
          body.appendChild(el('pre', {}, JSON.stringify(task.error, null, 2)));
        }
        body.appendChild(el('strong', {}, t('secResult')));
        body.appendChild(el('pre', {}, JSON.stringify(task.result, null, 2)));
        body.appendChild(el('strong', {}, t('secAudit')));
        body.appendChild(el('pre', {}, JSON.stringify(task.audit, null, 2)));
      } else if (state.activeTab === 'diff') {
        const dp = state.diffPreview;
        if (!dp) {
          body.appendChild(el('div', { class: 'empty' }, t('loadingDiff')));
          return;
        }
        const box = el('div', { class: 'approval-box' });
        const info = el('div');
        info.appendChild(
          el(
            'div',
            {},
            t('approvalStatus') + ': ' + (dp.approval_status ? tMap('approvalLabels', dp.approval_status) : 'n/a') +
              ' · ' + t('changedFilesCount') + ': ' + dp.changed_files.length
          )
        );
        if (dp.review_run_id) {
          const revBtn = el(
            'button',
            { style: 'margin-top:6px;', onclick: () => selectTask(dp.review_run_id) },
            t('openReviewerRun') + ': ' + dp.review_run_id
          );
          info.appendChild(revBtn);
        }
        box.appendChild(info);

        if (dp.approval_status === 'pending_approval') {
          const btnGroup = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          btnGroup.appendChild(
            el('button', { onclick: () => triggerReview(task.run_id) }, t('runReviewerCheck'))
          );
          btnGroup.appendChild(
            el(
              'button',
              { class: 'primary', onclick: () => approveTask(task.run_id) },
              t('approveAndApply')
            )
          );
          btnGroup.appendChild(
            el(
              'button',
              { class: 'danger', onclick: () => rejectTask(task.run_id) },
              t('rejectAndDiscard')
            )
          );
          box.appendChild(btnGroup);
        }
        body.appendChild(box);

        if (dp.changed_files.length > 0) {
          body.appendChild(el('strong', {}, t('changedFilesLabel') + ': ' + dp.changed_files.join(', ')));
        }

        const diffBox = el('div', { class: 'diff-view' });
        if (!dp.patch_diff) {
          diffBox.appendChild(el('div', { class: 'empty' }, t('noPatchDiff')));
        } else {
          for (const line of dp.patch_diff.split('\\n')) {
            let cls = 'diff-line';
            if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
              cls += ' diff-meta';
            } else if (line.startsWith('@@')) {
              cls += ' diff-hunk';
            } else if (line.startsWith('+')) {
              cls += ' diff-add';
            } else if (line.startsWith('-')) {
              cls += ' diff-del';
            }
            diffBox.appendChild(el('div', { class: cls }, line));
          }
        }
        body.appendChild(diffBox);
      } else if (state.activeTab === 'events') {
        const lines = (detail.events || []).map((e) =>
          e.ts + '  [' + e.eventType + ']  ' + JSON.stringify(e.payload)
        );
        body.appendChild(el('pre', {}, lines.join('\\n') || t('noEvents')));
      } else if (state.activeTab === 'logs') {
        body.appendChild(el('pre', {}, state.workerLogText || t('noWorkerLog')));
      } else if (state.activeTab === 'artifacts') {
        const bar = el('div', { class: 'artifact-bar' });
        const arts = task.artifacts || [];
        if (arts.length === 0) {
          body.appendChild(el('div', { class: 'empty' }, t('noArtifacts')));
          return;
        }
        const isImg = (n) => /\.(png|jpe?g|webp|gif)$/i.test(n);
        for (const a of arts) {
          const pill = el('div', { class: 'artifact-pill' });
          pill.appendChild(
            el('button', {
              onclick: () => {
                if (isImg(a.name)) {
                  state.activeArtifact = a.name;
                  state.artifactText = '';
                  renderDetail();
                } else {
                  loadArtifact(task.run_id, a.name);
                }
              },
            }, a.name + ' (' + a.sizeBytes + 'B)')
          );
          const dlUrl =
            '/api/tasks/' + encodeURIComponent(task.run_id) + '/artifacts/' + encodeURIComponent(a.name) + '/download';
          pill.appendChild(el('a', { href: dlUrl, download: a.name }, t('downloadArtifact')));
          bar.appendChild(pill);
        }
        body.appendChild(bar);
        if (state.activeArtifact && isImg(state.activeArtifact)) {
          const imgUrl =
            '/api/tasks/' + encodeURIComponent(task.run_id) + '/artifacts/' + encodeURIComponent(state.activeArtifact) + '/download?inline=1';
          body.appendChild(el('img', { class: 'artifact-img', src: imgUrl, alt: state.activeArtifact }));
        } else {
          body.appendChild(
            el('pre', {}, state.artifactText || t('selectArtifactHint'))
          );
        }
      }
    }

    async function fetchAll() {
      const [stRes, tasksRes, grpRes, nodesRes, projRes, scalingRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/tasks?limit=100'),
        fetch('/api/groups'),
        fetch('/api/nodes'),
        fetch('/api/projects?all=1'),
        fetch('/api/scaling/recommendations'),
      ]);
      if (stRes.ok) state.status = await stRes.json();
      if (scalingRes && scalingRes.ok) state.scalingRecommendations = await scalingRes.json();
      if (tasksRes.ok) {
        const data = await tasksRes.json();
        state.tasks = data.tasks || [];
      }
      if (grpRes.ok) {
        state.groupsData = await grpRes.json();
        populateRoleFilter();
        renderGroupList();
        if (state.viewMode === 'roles' && state.roleFormMode === 'edit_role') {
          renderRoleEditor();
        }
      }
      if (nodesRes.ok) {
        state.nodesData = await nodesRes.json();
      }
      if (projRes.ok) {
        state.projectsData = await projRes.json();
        if (state.viewMode === 'projects') {
          renderProjectsList();
        }
      }
      renderStatus();
      renderTaskList();
      updateNavCounts();
      if (state.selectedRunId) {
        await refreshSelected(state.selectedRunId);
      }
    }

    function populateRoleFilter() {
      const sel = document.getElementById('filterRole');
      const prev = sel.value;
      sel.replaceChildren(el('option', { value: '' }, t('allRoles')));
      const dispRole = document.getElementById('dispRole');
      const prevDisp = dispRole ? dispRole.value : '';
      if (dispRole) dispRole.replaceChildren();
      for (const g of state.groupsData.groups || []) {
        const og = el('optgroup', { label: g.id + ' — ' + g.title });
        const og2 = dispRole ? el('optgroup', { label: g.id + ' — ' + g.title }) : null;
        for (const r of g.roles || []) {
          og.appendChild(el('option', { value: r.name }, r.id));
          if (og2 && r.effectiveEnabled) {
            og2.appendChild(el('option', { value: r.id }, r.id + ' (' + r.adapter + ')'));
          }
        }
        sel.appendChild(og);
        if (dispRole && og2 && og2.children.length > 0) dispRole.appendChild(og2);
      }
      sel.value = prev;
      if (dispRole && prevDisp) dispRole.value = prevDisp;
    }

    const DOMAIN_BY_VIEW = {
      tasks: 'workspace',
      sessions: 'workspace',
      projects: 'workspace',
      workflows: 'studio',
      agents: 'studio',
      roles: 'studio',
      nodes: 'nodes',
      backends: 'providers',
      workers: 'providers',
      mcp: 'providers',
      incidents: 'observability',
      metrics: 'observability',
      storage: 'observability',
    };
    const DOMAIN_NAV_BTN = {
      workspace: 'navDomainWorkspace',
      studio: 'navDomainStudio',
      nodes: 'navNodes',
      providers: 'navDomainProviders',
      observability: 'navDomainObservability',
    };
    const domainLastView = {
      workspace: 'tasks',
      studio: 'workflows',
      nodes: 'nodes',
      providers: 'backends',
      observability: 'incidents',
    };

    function switchView(mode) {
      if (!DOMAIN_BY_VIEW[mode]) mode = 'tasks';
      state.viewMode = mode;
      const activeDomain = DOMAIN_BY_VIEW[mode];
      domainLastView[activeDomain] = mode;

      const views = [
        ['tasks', 'tasksView', 'navTasks'],
        ['sessions', 'sessionsView', 'navSessions'],
        ['agents', 'agentsView', 'navAgents'],
        ['workflows', 'workflowsView', 'navWorkflows'],
        ['projects', 'projectsView', 'navProjects'],
        ['nodes', 'nodesView', 'navNodes'],
        ['roles', 'rolesView', 'navRoles'],
        ['mcp', 'mcpView', 'navMcp'],
        ['workers', 'workersView', 'navWorkers'],
        ['backends', 'backendsView', 'navBackends'],
        ['storage', 'storageView', 'navStorage'],
        ['metrics', 'metricsView', 'navMetrics'],
        ['incidents', 'incidentsView', 'navIncidents'],
      ];
      for (const [m, vid, nid] of views) {
        const viewEl = document.getElementById(vid);
        if (viewEl) viewEl.style.display = mode === m ? 'grid' : 'none';
        const btn = document.getElementById(nid);
        if (btn && btn.classList.contains('domain-subtab-btn')) {
          const sameDomain = btn.getAttribute('data-domain') === activeDomain;
          btn.hidden = !sameDomain;
          btn.setAttribute('aria-selected', mode === m ? 'true' : 'false');
          btn.classList.toggle('active', mode === m);
        }
      }

      for (const [dom, btnId] of Object.entries(DOMAIN_NAV_BTN)) {
        const btn = document.getElementById(btnId);
        if (!btn) continue;
        const isAct = dom === activeDomain;
        btn.classList.toggle('active', isAct);
        if (isAct) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      }

      const subTabStrip = document.getElementById('domainSubTabs');
      if (subTabStrip) {
        subTabStrip.hidden = activeDomain === 'nodes';
      }

      try {
        if (location.hash !== '#' + mode) {
          history.replaceState(null, '', '#' + mode);
        }
      } catch {}
      if (mode === 'sessions') {
        fetchSessionsList();
      } else if (mode === 'agents') {
        fetchAgentsCatalog();
        fetchAgentRuns();
        if (!backendsData) fetchBackends(false);
      } else if (mode === 'workflows') {
        fetchWorkflowsAll();
      } else if (mode === 'projects') {
        fetchProjects();
      } else if (mode === 'nodes') {
        fetchNodesAndGateway(false);
        refreshNodeOpsPanel(false);
      } else if (mode === 'roles') {
        fetchMcpServers();
        fetchWorkers();
        fetchGroups();
        if (!backendsData) fetchBackends(false);
      } else if (mode === 'mcp') {
        fetchMcpServers();
      } else if (mode === 'workers') {
        fetchWorkers();
        fetchGroups();
      } else if (mode === 'backends') {
        fetchBackends(Object.keys(backendModelsCache).length === 0);
      } else if (mode === 'storage') {
        fetchStorage();
      } else if (mode === 'metrics') {
        fetchMetrics();
      } else if (mode === 'incidents') {
        fetchIncidents(true);
      }
    }

    async function fetchProjects() {
      const res = await fetch('/api/projects?all=1');
      if (res.ok) {
        state.projectsData = await res.json();
        updateNavCounts();
        renderProjectsList();
        if (state.selectedProjectId && state.projectFormMode === 'view') {
          await loadProjectDetail(state.selectedProjectId);
        } else {
          renderProjectEditor();
        }
      }
    }

    async function loadProjectDetail(projectId) {
      const res = await fetch('/api/projects/' + encodeURIComponent(projectId));
      if (res.ok) {
        const data = await res.json();
        state.selectedProjectDetail = data.project;
      } else {
        state.selectedProjectDetail = null;
      }
      renderProjectEditor();
    }

    function renderProjectsList() {
      const list = document.getElementById('projectsList');
      if (!list) return;
      list.replaceChildren();
      const allProjects = state.projectsData.projects || [];
      const visible = state.showArchivedProjects
        ? allProjects
        : allProjects.filter((p) => !p.archived);
      const toggleBtn = document.getElementById('toggleArchivedProjectsBtn');
      if (toggleBtn) {
        toggleBtn.textContent = state.showArchivedProjects ? t('hideArchivedBtn') : t('showArchivedBtn');
        toggleBtn.classList.toggle('active', state.showArchivedProjects);
      }

      if (visible.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('projectsEmptyList')));
        return;
      }

      for (const p of visible) {
        const card = el('div', {
          class: 'task-item' + (p.id === state.selectedProjectId && state.projectFormMode === 'view' ? ' active' : ''),
          onclick: async () => {
            state.selectedProjectId = p.id;
            state.projectFormMode = 'view';
            state.projectBanner = null;
            renderProjectsList();
            await loadProjectDetail(p.id);
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, p.title || p.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;flex-wrap:wrap;' });
        badges.appendChild(
          el('span', { class: 'badge ' + (p.mode === 'managed' ? 'accent' : 'purple') }, p.mode === 'managed' ? t('projModeManaged') : t('projModeAttached'))
        );
        if (p.archived) {
          badges.appendChild(el('span', { class: 'badge warn' }, t('projArchived')));
        }
        head.appendChild(badges);
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, p.id + ' · ' + t('projKvNode') + ': ' + p.node_id));
        card.appendChild(el('div', { class: 'task-summary' }, p.root_path));
        list.appendChild(card);
      }
    }

    function buildProjectNodeOptions(sel, selectedVal) {
      const localId = state.projectsData.local_node_id || 'local';
      sel.appendChild(el('option', { value: localId }, localId + ' (' + t('projLocalTag') + ')'));
      for (const n of state.nodesData.nodes || []) {
        if (n.enabled && n.id !== localId) {
          sel.appendChild(el('option', { value: n.id }, n.id + ' (' + (n.online ? t('statusOnline') : t('statusOffline')) + ')'));
        }
      }
      if (selectedVal) sel.value = selectedVal;
    }

    function renderProjectEditor() {
      const titleEl = document.getElementById('projectEditorTitle');
      const subEl = document.getElementById('projectEditorSub');
      const actionsEl = document.getElementById('projectEditorActions');
      const body = document.getElementById('projectEditorBody');
      if (!body) return;
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.projectBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.projectBanner.ok ? 'ok' : 'err') }, state.projectBanner.text)
        );
      }

      const defaultDir = state.projectsData.projects_dir || '~/.kestreldock/projects';
      if (state.projectFormMode === 'none') {
        titleEl.textContent = t('projectsManagerTitle');
        subEl.textContent = t('projectsManagerSub', { dir: defaultDir });
        body.appendChild(el('div', { class: 'empty' }, t('projectsEmptyEditor')));
        return;
      }

      if (state.projectFormMode === 'new' || state.projectFormMode === 'attach') {
        const isAttach = state.projectFormMode === 'attach';
        titleEl.textContent = isAttach ? t('projectAttachTitle') : t('projectCreateTitle');
        subEl.textContent = t('projectsManagerSub', { dir: defaultDir });

        const sec = el('div', { class: 'form-section' });
        sec.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const grid = el('div', { class: 'form-grid' });
        const mkField = (label, node, fullWidth = false) => {
          const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
          d.appendChild(el('label', {}, label));
          d.appendChild(node);
          grid.appendChild(d);
          return node;
        };

        const pathInp = mkField(
          isAttach ? t('lblProjAttachPath') : t('lblProjPath'),
          el('input', {
            type: 'text',
            placeholder: isAttach ? '/Volumes/Data/Workspace/my-project' : '',
          }),
          true
        );
        const titleInp = mkField(
          t('lblProjTitle'),
          el('input', { type: 'text', placeholder: isAttach ? t('projTitlePlaceholderAttach') : t('projTitlePlaceholderNew') })
        );
        const idInp = mkField(
          t('lblProjId'),
          el('input', { type: 'text', placeholder: 'spring-launch' })
        );
        const nodeSel = el('select', {});
        buildProjectNodeOptions(nodeSel);
        mkField(t('lblProjNode'), nodeSel);

        let gitSel = null;
        if (!isAttach) {
          gitSel = el('select', {});
          gitSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
          gitSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
          mkField(t('lblProjGitInit'), gitSel);
        }

        const descInp = mkField(
          t('lblDescription'),
          el('input', { type: 'text', placeholder: t('projDescPlaceholder') }),
          true
        );

        sec.appendChild(grid);
        body.appendChild(sec);

        actionsEl.appendChild(
          el('button', {
            class: 'primary',
            onclick: async () => {
              const payload = {
                action: isAttach ? 'attach' : 'create',
                id: idInp.value.trim() || undefined,
                title: titleInp.value.trim() || undefined,
                path: pathInp.value.trim() || undefined,
                description: descInp.value.trim(),
                node_id: nodeSel.value || undefined,
                ...(gitSel ? { git_init: gitSel.value === 'true' } : {}),
              };
              const res = await fetch('/api/projects', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json();
              if (!res.ok) {
                state.projectBanner = { ok: false, text: (data.error && data.error.message) || t('msgSaveFailed') };
                renderProjectEditor();
                return;
              }
              state.selectedProjectId = data.project.id;
              state.projectFormMode = 'view';
              state.projectBanner = {
                ok: true,
                text: isAttach
                  ? t('projAttachedMsg', { id: data.project.id })
                  : t('projCreatedMsg', { id: data.project.id }),
              };
              showToast(state.projectBanner.text, 'ok');
              await fetchProjects();
            },
          }, isAttach ? t('btnAttachProject') : t('btnCreateProject'))
        );
        return;
      }

      const proj = state.selectedProjectDetail;
      if (!proj) {
        body.appendChild(el('div', { class: 'empty' }, t('projectsEmptyEditor')));
        return;
      }

      titleEl.textContent = proj.title + ' (' + proj.id + ')';
      subEl.textContent = proj.root_path;

      const isLocal = !proj.node_id || proj.node_id === 'local' || proj.node_id === state.projectsData.local_node_id;
      const kv = el('div', { class: 'kv-grid' });
      const metaPairs = [
        [t('projKvMode'), proj.mode === 'managed' ? t('projModeManaged') : t('projModeAttached')],
        [t('projKvNode'), proj.node_id],
        [t('projKvStatus'), isLocal ? (proj.exists_locally ? t('projDirOk') : t('projDirMissing')) : t('projDirRemote')],
        [t('projKvCreated'), proj.created_at],
        [t('projKvActive'), proj.last_active_at],
      ];
      for (const [k, v] of metaPairs) {
        const box = el('div', { class: 'kv' });
        box.appendChild(el('div', { class: 'kv-label' }, k));
        box.appendChild(el('div', { class: 'kv-val' }, String(v || '-')));
        kv.appendChild(box);
      }
      body.appendChild(kv);

      const editGrid = el('div', { class: 'form-grid' });
      const titleField = el('div', { class: 'field' });
      titleField.appendChild(el('label', {}, t('lblProjTitle')));
      const editTitleInp = el('input', { type: 'text', value: proj.title || '' });
      titleField.appendChild(editTitleInp);
      editGrid.appendChild(titleField);

      const descField = el('div', { class: 'field' });
      descField.appendChild(el('label', {}, t('lblDescription')));
      const editDescInp = el('input', { type: 'text', value: proj.description || '' });
      descField.appendChild(editDescInp);
      editGrid.appendChild(descField);
      body.appendChild(editGrid);

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title: editTitleInp.value.trim(),
                description: editDescInp.value.trim(),
              }),
            });
            const data = await res.json();
            if (!res.ok) {
              state.projectBanner = { ok: false, text: (data.error && data.error.message) || t('msgSaveFailed') };
              renderProjectEditor();
              return;
            }
            state.projectBanner = { ok: true, text: t('projUpdatedMsg', { id: proj.id }) };
            showToast(state.projectBanner.text, 'ok');
            await fetchProjects();
          },
        }, t('btnSaveProject'))
      );

      if (!proj.archived) {
        actionsEl.appendChild(
          el('button', {
            class: 'ok-btn',
            onclick: () => openDispatchDialog(proj.id),
          }, t('btnDispatchInProject'))
        );
      }

      actionsEl.appendChild(
        el('button', {
          onclick: async () => {
            const nextArchived = !proj.archived;
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archived: nextArchived }),
            });
            if (res.ok) {
              const msg = nextArchived
                ? t('projArchivedMsg', { id: proj.id })
                : t('projRestoredMsg', { id: proj.id });
              state.projectBanner = { ok: true, text: msg };
              showToast(msg, 'ok');
              await fetchProjects();
            }
          },
        }, proj.archived ? t('btnUnarchiveProject') : t('btnArchiveProject'))
      );

      actionsEl.appendChild(
        el('button', {
          class: 'danger',
          onclick: async () => {
            if (!confirm(t('confirmUnregisterProj', { id: proj.id }))) return;
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), { method: 'DELETE' });
            if (res.ok) {
              const msg = t('projRemovedMsg', { id: proj.id });
              state.selectedProjectId = null;
              state.selectedProjectDetail = null;
              state.projectFormMode = 'none';
              state.projectBanner = { ok: true, text: msg };
              showToast(msg, 'ok');
              await fetchProjects();
            }
          },
        }, proj.mode === 'managed' ? t('btnRemoveProject') : t('btnDetachProject'))
      );

      if (proj.mode === 'managed' && isLocal) {
        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteProjFiles', { id: proj.id, path: proj.root_path }))) return;
              const res = await fetch('/api/projects/' + encodeURIComponent(proj.id) + '?delete_files=1', {
                method: 'DELETE',
              });
              if (res.ok) {
                const msg = t('projRemovedFilesMsg', { id: proj.id });
                state.selectedProjectId = null;
                state.selectedProjectDetail = null;
                state.projectFormMode = 'none';
                state.projectBanner = { ok: true, text: msg };
                showToast(msg, 'ok');
                await fetchProjects();
              }
            },
          }, t('btnDeleteProjectFiles'))
        );
      }

      // Outputs section
      const outputs = proj.output_files || [];
      const outBox = el('div', { class: 'mcp-bind-box' });
      outBox.appendChild(el('strong', {}, t('projOutputsTitle', { count: outputs.length })));
      if (outputs.length === 0) {
        outBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:6px;' }, t('projNoOutputs')));
      } else {
        const grid = el('div', { class: 'mcp-tool-list' });
        for (const f of outputs) {
          const item = el('div', { class: 'mcp-tool-item' });
          item.appendChild(el('div', { class: 'mcp-tool-name' }, f.name));
          item.appendChild(el('div', { class: 'mcp-tool-desc' }, f.size + ' B · ' + f.mtime));
          grid.appendChild(item);
        }
        outBox.appendChild(grid);
      }
      body.appendChild(outBox);

      // PROJECT.md context section
      body.appendChild(el('strong', {}, t('projContextTitle')));
      body.appendChild(el('pre', {}, proj.context_markdown || t('projNoContext')));
    }

    function formatStorageBytes(value) {
      const bytes = Number(value) || 0;
      if (bytes < 1024) return bytes + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let size = bytes / 1024;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
      }
      return size.toFixed(size >= 10 ? 1 : 2) + ' ' + units[index];
    }

    function storageStatCard(label, value, detail = '') {
      const card = el('div', { class: 'storage-stat-card' });
      card.appendChild(el('div', { class: 'storage-stat-label' }, label));
      card.appendChild(el('div', { class: 'storage-stat-value' }, value));
      if (detail) {
        card.appendChild(el('div', { class: 'storage-muted', style: 'font-size:11px;margin-top:5px;' }, detail));
      }
      return card;
    }

    function renderStorage() {
      const body = document.getElementById('storageBody');
      if (!body) return;
      body.replaceChildren();

      if (state.storageError) {
        body.appendChild(el('div', { class: 'empty storage-warning' }, state.storageError));
        body.appendChild(el('button', { type: 'button', onclick: fetchStorage }, t('refresh')));
        return;
      }

      const status = state.storageStatus;
      const plan = state.storagePlan;
      if (!status || !plan) {
        body.appendChild(el('div', { class: 'empty' }, state.lang === 'zh' ? '正在加载存储状态…' : 'Loading storage status…'));
        return;
      }

      const local = status.local || {};
      const alertPanel = el('section', { class: 'storage-alert-panel' });
      alertPanel.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '容量告警与恢复记录' : 'Capacity alerts & recovery'));
      if (state.storageAlertsError) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' }, state.storageAlertsError));
      } else if (!state.storageAlerts) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '告警状态暂不可用。' : 'Alert state is unavailable.'));
      } else if (!state.storageAlerts.enabled) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '容量告警已在配置中禁用。' : 'Capacity alerts are disabled in configuration.'));
      } else {
        const alertStatusLabels = state.lang === 'zh'
          ? { ok: '正常', warning: '预警', critical: '严重', unknown: '遥测未知', disabled: '已禁用' }
          : { ok: 'Normal', warning: 'Warning', critical: 'Critical', unknown: 'Telemetry unknown', disabled: 'Disabled' };
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          (state.lang === 'zh' ? '状态：' : 'Status: ')
          + (alertStatusLabels[state.storageAlerts.status] || state.storageAlerts.status)
          + ' · ' + (state.lang === 'zh' ? '活跃告警 ' : 'Active alerts ')
          + (state.storageAlerts.activeAlerts?.length ?? 0)
          + ' · ' + (state.lang === 'zh' ? '待确认 ' : 'Pending ')
          + (state.storageAlerts.pendingCount ?? 0)));
        const activeAlerts = state.storageAlerts.activeAlerts || [];
        if (activeAlerts.length === 0) {
          alertPanel.appendChild(el('div', { class: 'storage-muted' },
            state.lang === 'zh' ? '当前没有已触发的容量告警。' : 'There are no active capacity alerts.'));
        }
        for (const alert of activeAlerts) {
          const item = el('div', { class: 'storage-alert-item' });
          const left = el('div', {});
          left.appendChild(el('div', { class: 'storage-alert-severity ' + alert.severity },
            (alert.severity === 'critical' ? 'CRITICAL' : 'WARNING') + ' · '
            + (alert.type === 'disk_capacity'
              ? (state.lang === 'zh' ? '磁盘容量' : 'Disk capacity')
              : (state.lang === 'zh' ? '增长异常' : 'Growth anomaly'))
            + ' · ' + (alert.title || alert.nodeId)));
          left.appendChild(el('div', { class: 'storage-alert-meta' }, alert.message || ''));
          const right = el('div', { class: 'storage-alert-meta' });
          right.textContent = (state.lang === 'zh' ? '样本 ' : 'Samples ')
            + alert.sampleCount + ' · ' + new Date(alert.lastObservedAt).toLocaleString();
          item.appendChild(left);
          item.appendChild(right);
          alertPanel.appendChild(item);
        }
        const recentEvents = state.storageAlerts.recentEvents || [];
        if (recentEvents.length > 0) {
          alertPanel.appendChild(el('div', { class: 'storage-fleet-secondary' },
            state.lang === 'zh' ? '最近告警变化' : 'Recent alert transitions'));
          for (const event of recentEvents.slice(0, 5)) {
            const line = el('div', { class: 'storage-alert-meta' });
            line.textContent = new Date(event.createdAt).toLocaleString() + ' · '
              + event.action + ' · ' + event.nodeId + ' · ' + (event.message || '');
            alertPanel.appendChild(line);
          }
        }
        alertPanel.appendChild(el('div', { class: 'storage-alert-meta' },
          state.lang === 'zh'
            ? '通过独立采样、滞回和去重控制告警抖动；告警不会自动执行清理、迁移或删除。'
            : 'Distinct samples, hysteresis and deduplication reduce alert flapping. Alerts never trigger cleanup, migration or deletion.'));
      }
      body.appendChild(alertPanel);
      const recoveryBadge = document.getElementById('storageRecoveryBadge');
      if (recoveryBadge) {
        recoveryBadge.textContent = t('storageRecoveryText') + ': ' + (local.quarantineDays ?? 7) +
          (state.lang === 'zh' ? ' 天' : ' days');
      }
      const roots = local.roots || {};
      const localPlan = plan.local || {};
      const rootFiles = Object.values(roots).reduce((sum, root) => sum + (Number(root && root.files) || 0), 0);
      const rootBytes = Object.values(roots).reduce((sum, root) => sum + (Number(root && root.bytes) || 0), 0);
      const top = el('div', { class: 'storage-stat-grid' });
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '本机管理文件' : 'Local managed files',
        String(rootFiles),
        formatStorageBytes(rootBytes),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '隔离区任务' : 'Quarantine jobs',
        String(local.quarantineJobs ?? 0),
        (local.quarantineDays ?? 7) + (state.lang === 'zh' ? ' 天恢复期' : ' day recovery window'),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '本机清理候选' : 'Local cleanup candidates',
        String(localPlan.candidateCount ?? 0),
        formatStorageBytes(localPlan.candidateBytes ?? 0),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '受保护文件' : 'Protected files',
        String(localPlan.protectedCount ?? 0),
        (localPlan.skippedCount ?? 0) + (state.lang === 'zh' ? ' 项跳过或未关联' : ' skipped or unassociated'),
      ));
      body.appendChild(top);

      const filesystem = local.filesystem;
      const filesystemSection = el('section', { class: 'storage-section' });
      filesystemSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '数据所在文件系统空间' : 'Filesystem capacity for KestrelDock data'));
      if (filesystem) {
        const filesystemStats = el('div', { class: 'storage-stat-grid' });
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '容量压力' : 'Capacity pressure',
          Number(filesystem.usedPercent).toFixed(1) + '%',
          formatStorageBytes(filesystem.capacityUsedBytes) + ' / ' + formatStorageBytes(filesystem.totalBytes),
        ));
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '可用空间' : 'Available to KestrelDock',
          formatStorageBytes(filesystem.availableBytes),
          (state.lang === 'zh' ? '文件系统空闲：' : 'Filesystem free: ') + formatStorageBytes(filesystem.freeBytes),
        ));
        const pressureLabels = state.lang === 'zh'
          ? { normal: '正常', warning: '预警', cleanup: '达到清理阈值', emergency: '紧急' }
          : { normal: 'Normal', warning: 'Warning', cleanup: 'Cleanup threshold', emergency: 'Emergency' };
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '磁盘压力级别' : 'Disk pressure level',
          pressureLabels[filesystem.level] || String(filesystem.level),
          (state.lang === 'zh' ? '预警 / 清理 / 紧急：' : 'Warning / cleanup / emergency: ')
            + filesystem.thresholds.warningPercent + '% / '
            + filesystem.thresholds.cleanupPercent + '% / '
            + filesystem.thresholds.emergencyPercent + '%',
        ));
        filesystemSection.appendChild(filesystemStats);
        const pressureNotes = {
          normal: state.lang === 'zh' ? '当前低于预警阈值。' : 'Below the warning threshold.',
          warning: state.lang === 'zh' ? '已达到磁盘预警阈值，建议关注容量趋势。' : 'Warning threshold reached; monitor disk growth.',
          cleanup: state.lang === 'zh' ? '已达到清理阈值；请审查生命周期计划，系统不会自动清理。' : 'Cleanup threshold reached; review the lifecycle plan. No automatic cleanup runs.',
          emergency: state.lang === 'zh' ? '已达到紧急阈值；请优先检查空间增长来源。系统不会自动删除数据。' : 'Emergency threshold reached; investigate disk growth. Data is never deleted automatically.',
        };
        filesystemSection.appendChild(el('div', { class: 'storage-muted' },
          pressureNotes[filesystem.level] || ''));
      } else {
        filesystemSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh'
            ? '无法读取数据目录所在文件系统的容量信息；磁盘阈值暂不可用。'
            : 'Filesystem capacity could not be read; disk thresholds are unavailable.'));
      }
      body.appendChild(filesystemSection);

      // Fleet-wide capacity and scheduler eligibility (read-only).
      const fleetSection = el('section', { class: 'storage-section' });
      fleetSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '集群节点容量与调度资格' : 'Fleet capacity & scheduling eligibility'));
      const fleetTable = el('div', { class: 'storage-fleet-table' });
      const fleetHeader = el('div', { class: 'storage-fleet-row header' });
      const fleetColumnLabels = state.lang === 'zh'
        ? ['节点', '管理数据', '容量使用', '可用空间', '采样状态', '调度资格 / 原因']
        : ['Node', 'Managed data', 'Capacity used', 'Available', 'Sample freshness', 'Scheduling eligibility / reason'];
      for (const label of fleetColumnLabels) {
        fleetHeader.appendChild(el('div', { class: 'storage-fleet-cell' }, label));
      }
      fleetTable.appendChild(fleetHeader);

      const fleetNodes = [{
        nodeId: status.localNodeId || 'local',
        title: status.localNodeId || 'local',
        enabled: true,
        online: true,
        local: true,
        status: local,
        storageCapacity: status.localStorageCapacity || null,
        workerHealth: status.localWorkerHealth || null,
        health: status.localHealth || null,
        scheduling: status.localScheduling || null,
      }, ...(Array.isArray(status.nodes) ? status.nodes.map((node) => ({
        ...node,
        local: false,
        status: node.status && typeof node.status === 'object' ? node.status : null,
      })) : [])];

      const freshnessText = (sampledAt) => {
        if (!sampledAt || !Number.isFinite(Date.parse(sampledAt))) {
          return state.lang === 'zh' ? '未知 / 无采样时间' : 'Unknown / no timestamp';
        }
        const ageMs = Date.now() - Date.parse(sampledAt);
        if (ageMs < -5 * 60 * 1000) {
          return state.lang === 'zh' ? '时钟偏差' : 'Clock skew';
        }
        if (ageMs > 60 * 1000) {
          return state.lang === 'zh' ? '陈旧' : 'Stale';
        }
        const ageSeconds = Math.max(0, Math.floor(ageMs / 1000));
        return (state.lang === 'zh' ? '新鲜 · ' : 'Fresh · ') + ageSeconds
          + (state.lang === 'zh' ? ' 秒前' : 's ago');
      };

      const stateLabels = state.lang === 'zh'
        ? { eligible: '可调度', limited: '受限 / 降权', blocked: '禁止自动调度', unknown: '未知' }
        : { eligible: 'Eligible', limited: 'Limited / penalized', blocked: 'Blocked', unknown: 'Unknown' };
      const nodeStateLabels = state.lang === 'zh'
        ? { online: '在线', offline: '离线', disabled: '已禁用', error: '错误' }
        : { online: 'Online', offline: 'Offline', disabled: 'Disabled', error: 'Error' };
      const healthStateLabels = state.lang === 'zh'
        ? { ready: '就绪', degraded: '降级', unavailable: '不可用', unknown: '未知', stale: '遥测陈旧', offline: '离线', disabled: '已禁用' }
        : { ready: 'Ready', degraded: 'Degraded', unavailable: 'Unavailable', unknown: 'Unknown', stale: 'Stale telemetry', offline: 'Offline', disabled: 'Disabled' };
      const heartbeatStateLabels = state.lang === 'zh'
        ? { fresh: '新鲜', stale: '陈旧', missed: '丢失', unknown: '未知' }
        : { fresh: 'Fresh', stale: 'Stale', missed: 'Missed', unknown: 'Unknown' };

      for (const node of fleetNodes) {
        const nodeStatus = node.status && typeof node.status === 'object' ? node.status : {};
        const rootsForNode = nodeStatus.roots && typeof nodeStatus.roots === 'object'
          ? Object.values(nodeStatus.roots) : [];
        const hasManagedRoots = rootsForNode.length > 0;
        const managedBytes = hasManagedRoots
          ? rootsForNode.reduce((sum, root) => sum + (Number(root && root.bytes) || 0), 0)
          : null;
        const managedFiles = hasManagedRoots
          ? rootsForNode.reduce((sum, root) => sum + (Number(root && root.files) || 0), 0)
          : null;
        const filesystemForNode = nodeStatus.filesystem && typeof nodeStatus.filesystem === 'object'
          ? nodeStatus.filesystem : null;
        const capacity = node.storageCapacity || (node.local && filesystemForNode ? {
          total_bytes: filesystemForNode.totalBytes,
          available_bytes: filesystemForNode.availableBytes,
          used_percent: filesystemForNode.usedPercent,
          pressure_level: filesystemForNode.level,
          sampled_at: filesystemForNode.sampledAt || null,
          state: 'ok',
        } : null);
        const usedPercent = capacity && Number.isFinite(capacity.used_percent)
          ? Number(capacity.used_percent).toFixed(1) + '%' : '—';
        const availableBytes = capacity && Number.isFinite(capacity.available_bytes)
          ? formatStorageBytes(capacity.available_bytes) : '—';
        const totalBytes = capacity && Number.isFinite(capacity.total_bytes)
          ? formatStorageBytes(capacity.total_bytes) : '—';
        const sampledAt = capacity?.sampled_at || filesystemForNode?.sampledAt || null;
        const scheduling = node.scheduling || (node.local ? status.localScheduling : null);
        const schedulingState = scheduling?.state || 'unknown';
        const nodeOnline = node.enabled !== false && node.online !== false;
        const operationalState = node.enabled === false ? 'disabled'
          : !nodeOnline ? 'offline'
          : node.error ? 'error' : 'online';

        const row = el('div', { class: 'storage-fleet-row' });
        const nodeCell = el('div', { class: 'storage-fleet-cell' });
        nodeCell.appendChild(el('div', { class: 'storage-fleet-primary' }, node.title || node.nodeId));
        nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (node.local ? (state.lang === 'zh' ? '本机 · ' : 'Local · ') : '')
          + (nodeStateLabels[operationalState] || operationalState)
          + (node.latencyMs != null ? ' · ' + node.latencyMs + ' ms' : '')));
        const health = node.health && typeof node.health === 'object' ? node.health : null;
        const healthState = health?.state || 'unknown';
        const heartbeatState = health?.heartbeat_state || 'unknown';
        nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (state.lang === 'zh' ? '运行健康：' : 'Runtime health: ')
          + (healthStateLabels[healthState] || healthState)
          + (state.lang === 'zh' ? ' · 心跳：' : ' · Heartbeat: ')
          + (heartbeatStateLabels[heartbeatState] || heartbeatState)));
        if (health?.transition) {
          const transition = health.transition;
          nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
            (state.lang === 'zh' ? '最近状态变化：' : 'Last transition: ')
            + (healthStateLabels[transition.from] || transition.from) + ' → '
            + (healthStateLabels[transition.to] || transition.to)
            + (transition.changed_at ? ' · ' + new Date(transition.changed_at).toLocaleString() : '')));
        }
        const workerHealth = node.workerHealth && typeof node.workerHealth === 'object' ? node.workerHealth : null;
        if (workerHealth) {
          const roles = Array.isArray(workerHealth.role_readiness) ? workerHealth.role_readiness : [];
          const readyRoles = roles.filter((role) => role.state === 'ready').length;
          const backendState = workerHealth.backend_summary?.state || 'unknown';
          const modelSlots = workerHealth.worker_slots?.model;
          const toolSlots = workerHealth.worker_slots?.tool;
          const detail = state.lang === 'zh'
            ? '角色就绪 ' + readyRoles + '/' + roles.length + ' · 后端 ' + backendState
              + ' · 模型槽 ' + String(modelSlots?.active ?? '—') + '/' + String(modelSlots?.limit ?? '—')
              + ' · 工具槽 ' + String(toolSlots?.active ?? '—') + '/' + String(toolSlots?.limit ?? '—')
            : 'Roles ready ' + readyRoles + '/' + roles.length + ' · Backend ' + backendState
              + ' · Model slots ' + String(modelSlots?.active ?? '—') + '/' + String(modelSlots?.limit ?? '—')
              + ' · Tool slots ' + String(toolSlots?.active ?? '—') + '/' + String(toolSlots?.limit ?? '—');
          nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' }, detail));
        }
        row.appendChild(nodeCell);

        const managedCell = el('div', { class: 'storage-fleet-cell' });
        managedCell.appendChild(el('div', { class: 'storage-fleet-primary' },
          managedBytes == null ? '—' : formatStorageBytes(managedBytes)));
        managedCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          managedFiles == null ? (state.lang === 'zh' ? '管理数据不可用' : 'Managed data unavailable')
            : managedFiles + (state.lang === 'zh' ? ' 个文件' : ' files')));
        row.appendChild(managedCell);

        const usedCell = el('div', { class: 'storage-fleet-cell' });
        usedCell.appendChild(el('div', { class: 'storage-fleet-primary' }, usedPercent));
        usedCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          capacity ? (state.lang === 'zh' ? '总容量 ' : 'of ') + totalBytes : (state.lang === 'zh' ? '容量未知' : 'Capacity unknown')));
        row.appendChild(usedCell);

        const availableCell = el('div', { class: 'storage-fleet-cell' });
        availableCell.appendChild(el('div', { class: 'storage-fleet-primary' }, availableBytes));
        availableCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          capacity?.pressure_level || (state.lang === 'zh' ? '压力未知' : 'Pressure unknown')));
        row.appendChild(availableCell);

        const freshnessCell = el('div', { class: 'storage-fleet-cell' });
        freshnessCell.appendChild(el('div', { class: 'storage-fleet-primary' },
          freshnessText(sampledAt)));
        freshnessCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          sampledAt ? new Date(sampledAt).toLocaleString() : (state.lang === 'zh' ? '等待有效遥测' : 'Awaiting valid telemetry')));
        row.appendChild(freshnessCell);

        const schedulingCell = el('div', { class: 'storage-fleet-cell' });
        schedulingCell.appendChild(el('div', {
          class: 'storage-fleet-state ' + schedulingState,
        }, stateLabels[schedulingState] || schedulingState));
        schedulingCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (scheduling?.reasonCode || (state.lang === 'zh' ? '无资格数据' : 'No eligibility data'))
          + (scheduling?.reason ? ' · ' + scheduling.reason : '')));
        row.appendChild(schedulingCell);
        fleetTable.appendChild(row);
      }

      fleetSection.appendChild(fleetTable);
      if (fleetNodes.length <= 1) {
        fleetSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '尚未配置其他计算节点。' : 'No additional compute nodes are configured.'));
      }
      fleetSection.appendChild(el('div', { class: 'storage-muted' },
        state.lang === 'zh'
          ? '容量与调度状态为只读观测；未知或陈旧数据不会被视为可用空间。不会自动清理、迁移或删除数据。'
          : 'Capacity and scheduling are read-only observations. Unknown or stale data is never treated as available space. No data is automatically cleaned, moved, or deleted.'));
      body.appendChild(fleetSection);

      const growthSection = el('section', { class: 'storage-section storage-growth-section' });
      growthSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '存储增长趋势' : 'Storage growth trends'));
      if (state.storageGrowthError) {
        growthSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageGrowthError));
      }
      const growth7 = state.storageGrowth7;
      const growth30 = state.storageGrowth30;
      const points7 = Array.isArray(growth7?.points) ? growth7.points : [];
      const points30 = Array.isArray(growth30?.points) ? growth30.points : [];
      const summarize = (points) => {
        if (!Array.isArray(points) || points.length < 2) return null;
        const first = points[0];
        const last = points[points.length - 1];
        const deltaBytes = Number(last.totalBytes) - Number(first.totalBytes);
        const growthPercent = Number(first.totalBytes) > 0
          ? (deltaBytes / Number(first.totalBytes)) * 100 : null;
        return { deltaBytes, growthPercent, firstDate: first.localDate, lastDate: last.localDate };
      };
      const growth7Summary = summarize(points7);
      const growth30Summary = summarize(points30);
      const latest = points30[points30.length - 1] || points7[points7.length - 1] || null;
      const signedBytes = (value) => (value > 0 ? '+' : value < 0 ? '−' : '') + formatStorageBytes(Math.abs(value));
      const growthStats = el('div', { class: 'storage-stat-grid' });
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '近 7 天净增长' : 'Net growth · 7 days',
        growth7Summary ? signedBytes(growth7Summary.deltaBytes) : '—',
        growth7Summary && growth7Summary.growthPercent !== null
          ? growth7Summary.growthPercent.toFixed(1) + '%' : (state.lang === 'zh' ? '数据不足' : 'Insufficient data'),
      ));
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '近 30 天净增长' : 'Net growth · 30 days',
        growth30Summary ? signedBytes(growth30Summary.deltaBytes) : '—',
        growth30Summary && growth30Summary.growthPercent !== null
          ? growth30Summary.growthPercent.toFixed(1) + '%' : (state.lang === 'zh' ? '数据不足' : 'Insufficient data'),
      ));
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '最近快照时间' : 'Latest snapshot',
        latest?.capturedAt ? new Date(latest.capturedAt).toLocaleString() : '—',
        latest?.localDate || (state.lang === 'zh' ? '尚无快照' : 'No snapshots yet'),
      ));
      const latestDisk = latest?.filesystemCapacityUsedBytes;
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '快照时磁盘已用' : 'Disk used at snapshot',
        latestDisk == null ? '—' : formatStorageBytes(latestDisk),
        latest?.filesystemTotalBytes == null
          ? (state.lang === 'zh' ? '磁盘探测不可用' : 'Filesystem probe unavailable')
          : formatStorageBytes(latest.filesystemTotalBytes) + ' · ' +
            (latest.filesystemUsedPercent == null ? '—' : Number(latest.filesystemUsedPercent).toFixed(1) + '%'),
      ));
      growthSection.appendChild(growthStats);

      const fleetGrowth = state.storageFleetGrowth;
      const forecast = fleetGrowth?.forecast;
      const forecastSection = el('div', { class: 'storage-forecast-card' });
      forecastSection.appendChild(el('div', { class: 'storage-subtitle' },
        state.lang === 'zh' ? '集群托管数据容量预测' : 'Fleet managed-data forecast'));
      if (state.storageFleetGrowthError) {
        forecastSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageFleetGrowthError));
      } else if (!fleetGrowth || !forecast) {
        forecastSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '正在等待集群历史数据。' : 'Waiting for fleet history.'));
      } else {
        if (fleetGrowth.status === 'partial') {
          forecastSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh' ? '集群采样不完整：已报告 ' : 'Partial fleet coverage: ')
            + fleetGrowth.reportedNodeCount + '/' + fleetGrowth.expectedNodeCount
            + (state.lang === 'zh' ? ' 个节点；预测只使用完整日期。' : ' nodes reported; forecasts use complete days only.')));
        }
        if (forecast.status === 'insufficient') {
          forecastSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh'
              ? '历史数据不足：至少需要 3 个完整的集群日样本，当前可用 '
              : 'Insufficient history: at least 3 complete fleet-day samples are required; currently available ')
            + forecast.sampleCount + '.'));
          forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' }, forecast.note));
        } else {
          const signedForecastBytes = (value) => (value > 0 ? '+' : value < 0 ? '−' : '')
            + formatStorageBytes(Math.abs(value));
          const qualityLabels = state.lang === 'zh'
            ? { low: '低', medium: '中', high: '高', insufficient: '不足' }
            : { low: 'Low', medium: 'Medium', high: 'High', insufficient: 'Insufficient' };
          const trendLabels = state.lang === 'zh'
            ? { growth: '增长', stable: '基本稳定', contraction: '收缩', unknown: '未知' }
            : { growth: 'Growing', stable: 'Stable', contraction: 'Contracting', unknown: 'Unknown' };
          const quality = qualityLabels[forecast.dataQuality] || forecast.dataQuality;
          const trend = trendLabels[forecast.trend] || forecast.trend;
          const forecastStats = el('div', { class: 'storage-stat-grid' });
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预计日均变化' : 'Estimated daily change',
            forecast.estimatedDailyGrowthBytes == null
              ? '—' : signedForecastBytes(forecast.estimatedDailyGrowthBytes),
            trend,
          ));
          forecastStats.appendChild(storageStatCard(
            (state.lang === 'zh' ? '未来 ' : 'Projected after ')
              + forecast.horizonDays + (state.lang === 'zh' ? ' 天' : ' days'),
            forecast.projectedManagedBytes == null
              ? '—' : formatStorageBytes(forecast.projectedManagedBytes),
            forecast.estimatedHorizonChangeBytes == null
              ? (state.lang === 'zh' ? '无预测变化量' : 'No projected change')
              : signedForecastBytes(forecast.estimatedHorizonChangeBytes),
          ));
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '数据质量' : 'Data quality',
            quality,
            forecast.sampleCount + (state.lang === 'zh' ? ' 个完整样本' : ' complete samples'),
          ));
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预测区间' : 'Projected range',
            forecast.projectedRangeLowerBytes == null || forecast.projectedRangeUpperBytes == null
              ? '—'
              : formatStorageBytes(forecast.projectedRangeLowerBytes) + ' – '
                + formatStorageBytes(forecast.projectedRangeUpperBytes),
            forecast.lastSampleDate || '—',
          ));
          forecastSection.appendChild(forecastStats);
          forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' }, forecast.note));
        }
      }
      forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' },
        state.lang === 'zh'
          ? '该预测针对 KestrelDock 管理的数据量，不等同于整块磁盘使用量；预测区间由历史波动估算，不是概率置信区间。'
          : 'This forecast applies to KestrelDock-managed data, not total filesystem usage; the range reflects historical dispersion and is not a probabilistic confidence interval.'));
      growthSection.appendChild(forecastSection);

      if (!state.storageGrowthError && points30.length === 0) {
        growthSection.appendChild(el('div', { class: 'empty' },
          state.lang === 'zh' ? '尚无每日快照。点击下方按钮采集今日快照，后续即可形成趋势。' : 'No daily snapshots yet. Capture today’s snapshot below to start a trend.'));
      } else if (!growth7Summary && !growth30Summary) {
        growthSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '目前只有一条真实快照；趋势至少需要两个不同日期的快照。' : 'Only one real snapshot is available; at least two dates are needed to calculate a trend.'));
      }
      if (points30.length > 0) {
        const history = el('div', { class: 'storage-growth-history' });
        for (const point of points30.slice(-5).reverse()) {
          const row = el('div', { class: 'storage-growth-date-row' });
          row.appendChild(el('span', {}, point.localDate + ' · ' + formatStorageBytes(point.totalBytes)));
          row.appendChild(el('span', {}, point.filesystemUsedPercent == null
            ? (state.lang === 'zh' ? '磁盘容量不可用' : 'Disk capacity unavailable')
            : Number(point.filesystemUsedPercent).toFixed(1) + '%'));
          history.appendChild(row);
        }
        growthSection.appendChild(history);
      }
      if (state.storageSnapshotNotice) {
        growthSection.appendChild(el('div', { class: 'storage-muted' }, state.storageSnapshotNotice));
      }
      if (state.storageSnapshotError) {
        growthSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageSnapshotError));
      }
      growthSection.appendChild(el('button', {
        type: 'button',
        disabled: state.storageSnapshotLoading,
        onclick: captureStorageSnapshot,
      }, state.storageSnapshotLoading
        ? (state.lang === 'zh' ? '正在采集快照…' : 'Capturing snapshot…')
        : (state.lang === 'zh' ? '采集今日快照' : 'Capture today’s snapshot')));
      body.appendChild(growthSection);

      const assetSummary = state.storageAssets;
      if (assetSummary) {
        const assetSection = el('section', { class: 'storage-section' });
        assetSection.appendChild(el('div', { class: 'storage-section-title' },
          state.lang === 'zh' ? '统一 Run 数据资产索引' : 'Unified Run data asset index'));
        const assetStats = el('div', { class: 'storage-stat-grid' });
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '登记资产' : 'Indexed assets',
          String(assetSummary.assetCount ?? 0),
          (assetSummary.runCount ?? 0) + (state.lang === 'zh' ? ' 个 Run' : ' Runs'),
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '文件占用' : 'Indexed file bytes',
          formatStorageBytes(assetSummary.totalBytes ?? 0),
          (assetSummary.fileCount ?? 0) + (state.lang === 'zh' ? ' 个文件' : ' files'),
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? 'Outputs 镜像' : 'Output mirrors',
          formatStorageBytes(assetSummary.mirroredBytes ?? 0),
          state.lang === 'zh' ? '与原始 Artifact 关联' : 'Linked to source artifacts',
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '缺失 / 阻断' : 'Missing / blocked',
          String((assetSummary.missingCount ?? 0) + (assetSummary.blockedCount ?? 0)),
          state.lang === 'zh' ? '路径安全与一致性待检查' : 'Path or integrity checks needed',
        ));
        assetSection.appendChild(assetStats);
        assetSection.appendChild(el('button', {
          type: 'button',
          id: 'runStorageDuplicateAuditBtn',
          disabled: state.storageDuplicateLoading,
          onclick: fetchStorageDuplicateAudit,
        }, state.storageDuplicateLoading
          ? (state.lang === 'zh' ? '正在审计重复内容…' : 'Auditing duplicate content…')
          : (state.lang === 'zh' ? '执行只读重复资产审计' : 'Run read-only duplicate audit')));

        if (state.storageDuplicateError) {
          assetSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageDuplicateError));
        }
        const duplicateAudit = state.storageDuplicateAudit;
        if (duplicateAudit) {
          const auditStats = el('div', { class: 'storage-stat-grid' });
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '重复内容组' : 'Duplicate groups',
            String(duplicateAudit.duplicateGroupsTotal ?? 0),
            (duplicateAudit.duplicateFileCount ?? 0) + (state.lang === 'zh' ? ' 个文件' : ' files'),
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '独立重复占用' : 'Independent duplicate bytes',
            formatStorageBytes(duplicateAudit.independentDuplicateBytes ?? 0),
            state.lang === 'zh' ? '不含声明的 Outputs 镜像关系' : 'Excludes declared Outputs mirrors',
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预期镜像占用' : 'Declared mirror bytes',
            formatStorageBytes(duplicateAudit.declaredMirrorBytesInDuplicateGroups ?? 0),
            state.lang === 'zh' ? '兼容性副本，不作为清理建议' : 'Compatibility copies; not cleanup advice',
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '跨 Run 重复' : 'Cross-Run duplicates',
            formatStorageBytes(duplicateAudit.crossRunDuplicateBytes ?? 0),
            (duplicateAudit.crossRunDuplicateGroupsTotal ?? 0) + (state.lang === 'zh' ? ' 组' : ' groups'),
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '同 Run 重复' : 'Within-Run duplicates',
            formatStorageBytes(duplicateAudit.sameRunDuplicateBytes ?? 0),
            (duplicateAudit.sameRunDuplicateGroupsTotal ?? 0) + (state.lang === 'zh' ? ' 组' : ' groups'),
          ));
          assetSection.appendChild(auditStats);
          assetSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh' ? '扫描文件：' : 'Hashed files: ') + (duplicateAudit.hashedFiles ?? 0)
            + ' / ' + (duplicateAudit.candidateFiles ?? 0)
            + (state.lang === 'zh' ? '；按唯一文件大小跳过：' : '; skipped by unique size: ')
            + (duplicateAudit.skippedByUniqueSize ?? 0)
            + (state.lang === 'zh' ? '；元数据哈希不一致：' : '; metadata mismatches: ')
            + (duplicateAudit.metadataMismatchFiles ?? 0)));
        }
        body.appendChild(assetSection);
      }

      const rootSection = el('section', { class: 'storage-section' });
      rootSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '本地存储目录' : 'Local storage roots'));
      for (const kind of ['runs', 'outputs', 'conversations']) {
        const root = roots[kind] || {};
        const row = el('div', { class: 'storage-node-row' });
        row.appendChild(el('div', { class: 'storage-node-name' }, kind));
        row.appendChild(el('div', {}, (root.files ?? 0) + ' files'));
        row.appendChild(el('div', {}, formatStorageBytes(root.bytes ?? 0)));
        row.appendChild(el('div', { class: 'storage-muted', style: 'overflow-wrap:anywhere;' }, root.path || '-'));
        rootSection.appendChild(row);
      }
      body.appendChild(rootSection);

      const nodeSection = el('section', { class: 'storage-section' });
      nodeSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '集群节点存储' : 'Fleet node storage'));
      const nodeHeader = el('div', { class: 'storage-node-row header' });
      for (const label of (state.lang === 'zh' ? ['节点', 'Runs', 'Outputs', '状态'] : ['Node', 'Runs', 'Outputs', 'Status'])) {
        nodeHeader.appendChild(el('div', {}, label));
      }
      nodeSection.appendChild(nodeHeader);
      for (const node of (status.nodes || [])) {
        const row = el('div', { class: 'storage-node-row' });
        row.appendChild(el('div', { class: 'storage-node-name' }, node.title || node.nodeId));
        const nodeStatus = node.status || {};
        const nodeRoots = nodeStatus.roots || {};
        row.appendChild(el('div', {}, node.online ? (nodeRoots.runs?.files ?? '-') + ' / ' + formatStorageBytes(nodeRoots.runs?.bytes ?? 0) : '-'));
        row.appendChild(el('div', {}, node.online ? (nodeRoots.outputs?.files ?? '-') + ' / ' + formatStorageBytes(nodeRoots.outputs?.bytes ?? 0) : '-'));
        const nodeStatusCell = el('div', {});
        nodeStatusCell.appendChild(el(
          'div',
          { class: node.online ? 'badge ok' : 'badge warn' },
          node.online
            ? (state.lang === 'zh' ? '在线' : 'Online')
            : (node.enabled ? (state.lang === 'zh' ? '离线' : 'Offline') : (state.lang === 'zh' ? '已禁用' : 'Disabled')),
        ));
        const nodeFilesystem = nodeStatus.filesystem;
        if (node.online && nodeFilesystem && Number.isFinite(Number(nodeFilesystem.usedPercent))) {
          const nodePressureLabels = state.lang === 'zh'
            ? { normal: '正常', warning: '预警', cleanup: '清理阈值', emergency: '紧急' }
            : { normal: 'Normal', warning: 'Warning', cleanup: 'Cleanup', emergency: 'Emergency' };
          const pressureLevel = nodeFilesystem.level || 'normal';
          nodeStatusCell.appendChild(el(
            'div',
            { class: pressureLevel === 'normal' ? 'storage-muted' : 'storage-warning', style: 'margin-top:4px;' },
            Number(nodeFilesystem.usedPercent).toFixed(1) + '% · '
              + (nodePressureLabels[pressureLevel] || String(pressureLevel)),
          ));
        }
        row.appendChild(nodeStatusCell);
        nodeSection.appendChild(row);
        if (node.error) nodeSection.appendChild(el('div', { class: 'storage-warning' }, node.error));
      }
      if (!(status.nodes || []).length) {
        nodeSection.appendChild(el('div', { class: 'empty' }, state.lang === 'zh' ? '尚未注册远程计算节点。' : 'No remote compute nodes registered.'));
      }
      body.appendChild(nodeSection);

      const planSection = el('section', { class: 'storage-section' });
      planSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '清理预览（只读）' : 'Retention plan (read-only)'));
      const plans = [{
        nodeId: plan.localNodeId || 'local',
        title: state.lang === 'zh' ? '本机' : 'Local',
        plan: localPlan,
      }].concat((plan.nodes || []).filter((node) => node.plan).map((node) => ({
        nodeId: node.nodeId,
        title: node.title || node.nodeId,
        plan: node.plan,
      })));
      for (const item of plans) {
        const nodePlan = item.plan || {};
        const line = el('div', { class: 'storage-candidate' });
        line.appendChild(el('span', { class: 'storage-node-name' }, item.title));
        line.appendChild(el('span', {}, (nodePlan.candidateCount ?? 0) + ' candidates · ' + formatStorageBytes(nodePlan.candidateBytes ?? 0)));
        planSection.appendChild(line);
        for (const candidate of (nodePlan.candidates || []).slice(0, 5)) {
          const candidateRow = el('div', { class: 'storage-candidate storage-muted' });
          candidateRow.appendChild(el('span', {}, candidate.kind + ': ' + candidate.relativePath));
          candidateRow.appendChild(el('span', {}, formatStorageBytes(candidate.sizeBytes ?? 0)));
          planSection.appendChild(candidateRow);
        }
      }
      for (const node of (plan.nodes || []).filter((item) => item.error)) {
        planSection.appendChild(el('div', { class: 'storage-warning' }, node.nodeId + ': ' + node.error));
      }
      body.appendChild(planSection);

      const note = el('div', {
        class: 'storage-muted',
        style: 'font-size:12px;line-height:1.6;padding:10px 12px;border:1px solid var(--border);border-radius:8px;',
      });
      note.textContent = state.lang === 'zh'
        ? '此面板仅显示状态和清理预览，不会移动或永久删除文件。需要隔离时使用对应节点的 kdk retention run --apply；隔离期到期后，永久回收必须在该节点本地使用 kdk retention purge --apply。'
        : 'This dashboard is read-only. It does not move or permanently delete files. To quarantine, run kdk retention run --apply on the target node. After the recovery window, permanent purge must be explicitly run locally with kdk retention purge --apply.';
      body.appendChild(note);
    }

    async function fetchStorageDuplicateAudit() {
      state.storageDuplicateLoading = true;
      state.storageDuplicateError = null;
      renderStorage();
      try {
        const response = await fetch('/api/assets/duplicates?limit=20');
        if (!response.ok) throw new Error('Duplicate audit API returned HTTP ' + response.status);
        state.storageDuplicateAudit = await response.json();
      } catch (error) {
        state.storageDuplicateError = error instanceof Error ? error.message : String(error);
      } finally {
        state.storageDuplicateLoading = false;
        renderStorage();
      }
    }

    function renderIncidentsView() {
      const body = document.getElementById('incidentsBody');
      if (!body) return;
      body.replaceChildren();
      if (state.incidentsError) { body.textContent = t('incidentsLoadError') + ' ' + state.incidentsError; return; }
      const data = state.incidentsData;
      if (!data && state.incidentsLoading) { body.textContent = t('incidentsLoading'); return; }
      const items = data && Array.isArray(data.items) ? data.items : [];
      const controls = document.createElement('div'); controls.className = 'incidents-controls';
      const addSelect = (id, labelText, values, current, onChange) => {
        const field = document.createElement('div'); field.className = 'field';
        const label = document.createElement('label'); label.textContent = labelText; label.htmlFor = id; field.appendChild(label);
        const select = document.createElement('select'); select.id = id;
        values.forEach((item) => { const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; select.appendChild(option); });
        select.value = current; select.addEventListener('change', () => onChange(select.value)); field.appendChild(select); controls.appendChild(field);
      };
      addSelect('incidentStatusFilter', t('incidentsStatusFilter'), [
        { value: 'all', label: t('incidentsAll') }, { value: 'open', label: t('incidentsOpen') },
        { value: 'acknowledged', label: t('incidentsAcknowledged') }, { value: 'resolved', label: t('incidentsResolved') },
      ], state.incidentsFilters.status, (value) => { state.incidentsFilters.status = value; fetchIncidents(true); });
      addSelect('incidentCategoryFilter', t('incidentsCategoryFilter'), [
        { value: 'all', label: t('incidentsAll') }, ...['task','agent','workflow','worker','node','backend','artifact','policy','security','system','approval','review'].map((value) => ({ value, label: value })),
      ], state.incidentsFilters.category, (value) => { state.incidentsFilters.category = value; fetchIncidents(true); });
      addSelect('incidentSeverityFilter', t('incidentsSeverityFilter'), [
        { value: 'all', label: t('incidentsAll') }, ...['debug','info','warning','error','critical'].map((value) => ({ value, label: value })),
      ], state.incidentsFilters.severity, (value) => { state.incidentsFilters.severity = value; fetchIncidents(true); });
      const resourceField = document.createElement('div'); resourceField.className = 'field';
      const resourceLabel = document.createElement('label'); resourceLabel.textContent = t('incidentsResourceFilter'); resourceLabel.htmlFor = 'incidentResourceFilter'; resourceField.appendChild(resourceLabel);
      const resourceInput = document.createElement('input'); resourceInput.id = 'incidentResourceFilter'; resourceInput.value = state.incidentsFilters.resourceId;
      resourceInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { state.incidentsFilters.resourceId = resourceInput.value.trim(); fetchIncidents(true); } });
      resourceField.appendChild(resourceInput); controls.appendChild(resourceField);
      const applyButton = document.createElement('button'); applyButton.type = 'button'; applyButton.textContent = t('incidentsRefreshText');
      applyButton.addEventListener('click', () => { state.incidentsFilters.resourceId = resourceInput.value.trim(); fetchIncidents(true); }); controls.appendChild(applyButton);
      body.appendChild(controls);

      const layout = document.createElement('div'); layout.className = 'incidents-layout';
      const listCard = document.createElement('div'); listCard.className = 'incidents-list-card';
      const listTitle = document.createElement('strong'); listTitle.textContent = t('incidentsListTitle'); listCard.appendChild(listTitle);
      const tableWrap = document.createElement('div'); tableWrap.className = 'incidents-table-wrap';
      const table = document.createElement('table'); table.className = 'incidents-table';
      const head = document.createElement('thead'); const headRow = document.createElement('tr');
      [t('incidentsColIncident'),t('incidentsColStatus'),t('incidentsColSeverity'),t('incidentsColResource'),t('incidentsColOccurrences'),t('incidentsColLastSeen')].forEach((label) => { const th=document.createElement('th'); th.textContent=label; headRow.appendChild(th); });
      head.appendChild(headRow); table.appendChild(head);
      const tbody = document.createElement('tbody');
      items.forEach((item) => {
        const incident = item.incident; const row = document.createElement('tr');
        const titleCell = document.createElement('td'); const titleButton = document.createElement('button'); titleButton.type='button';
        titleButton.className = 'incident-select' + (state.selectedIncidentId === item.id ? ' selected' : '');
        titleButton.textContent = incident.titleCode; titleButton.addEventListener('click', () => loadIncidentDetail(item.id)); titleCell.appendChild(titleButton); row.appendChild(titleCell);
        const statusCell=document.createElement('td'); const statusPill=document.createElement('span'); statusPill.className='incident-pill '+incident.status; statusPill.textContent=incident.status; statusCell.appendChild(statusPill); row.appendChild(statusCell);
        const severityCell=document.createElement('td'); const severityPill=document.createElement('span'); severityPill.className='incident-pill '+incident.severity; severityPill.textContent=incident.severity; severityCell.appendChild(severityPill); row.appendChild(severityCell);
        [incident.resource.kind+':'+incident.resource.id, String(incident.occurrenceCount), new Date(incident.lastSeenAt).toLocaleString()].forEach((value) => { const td=document.createElement('td'); td.textContent=value; row.appendChild(td); });
        tbody.appendChild(row);
      });
      table.appendChild(tbody); tableWrap.appendChild(table); listCard.appendChild(tableWrap);
      if (!items.length && !state.incidentsLoading) { const empty=document.createElement('div'); empty.className='empty'; empty.textContent=t('incidentsNoItems'); listCard.appendChild(empty); }
      if (data && data.hasMore) { const more=document.createElement('button'); more.type='button'; more.textContent=t('incidentsLoadMore'); more.disabled=state.incidentsLoading; more.addEventListener('click', () => fetchIncidents(false)); listCard.appendChild(more); }
      layout.appendChild(listCard);

      const detailCard = document.createElement('div'); detailCard.className='incidents-detail-card';
      const detailTitle = document.createElement('strong'); detailTitle.textContent=t('incidentsDetailTitle'); detailCard.appendChild(detailTitle);
      const detail = state.incidentDetail;
      if (detail && detail.id === state.selectedIncidentId) {
        const title=document.createElement('h3'); title.textContent=detail.titleCode; detailCard.appendChild(title);
        const meta=document.createElement('div'); meta.className='incident-meta-grid';
        const addMeta=(label,value) => { if (value === undefined || value === null || value === '') return; const item=document.createElement('div'); item.className='incident-meta-item'; const l=document.createElement('div'); l.className='incident-meta-label'; l.textContent=label; const v=document.createElement('div'); v.className='incident-meta-value'; v.textContent=String(value); item.append(l,v); meta.appendChild(item); };
        addMeta(t('incidentsColStatus'),detail.status); addMeta(t('incidentsColSeverity'),detail.severity);
        addMeta(t('incidentsColResource'),detail.resource.kind+':'+detail.resource.id); addMeta(t('incidentsColOccurrences'),detail.occurrenceCount);
        addMeta(t('incidentsFirstSeen'),new Date(detail.firstSeenAt).toLocaleString()); addMeta(t('incidentsLastSeen'),new Date(detail.lastSeenAt).toLocaleString());
        addMeta(t('incidentsRunId'),detail.runId); addMeta(t('incidentsTraceId'),detail.traceId); addMeta(t('incidentsCorrelationId'),detail.correlationId);
        addMeta(t('incidentsResolution'),detail.resolutionCode ? detail.resolutionCode+' · '+(detail.resolvedBy || '') : '');
        detailCard.appendChild(meta);
        const evidenceTitle=document.createElement('h4'); evidenceTitle.textContent=t('incidentsEvidenceTitle'); detailCard.appendChild(evidenceTitle);
        (Array.isArray(detail.evidence) ? detail.evidence : []).forEach((evidence) => {
          const item=document.createElement('div'); item.className='incident-evidence';
          const title=document.createElement('div'); title.className='incident-evidence-title'; title.textContent=evidence.eventType+' · '+evidence.summaryCode; item.appendChild(title);
          const time=document.createElement('div'); time.className='incident-meta-label'; time.textContent=new Date(evidence.occurredAt).toLocaleString()+' · '+evidence.severity; item.appendChild(time);
          const details=document.createElement('div'); details.className='incident-evidence-details';
          details.textContent=Object.entries(evidence.details || {}).map(([key,value]) => key+': '+String(value)).join(' · '); item.appendChild(details);
          detailCard.appendChild(item);
        });
      } else {
        const empty=document.createElement('div'); empty.className='empty'; empty.textContent=state.incidentDetailError || t('incidentsSelectPrompt'); detailCard.appendChild(empty);
      }
      const note=document.createElement('div'); note.className='incidents-readonly-note'; note.textContent=t('incidentsReadonlyNote'); detailCard.appendChild(note);
      layout.appendChild(detailCard); body.appendChild(layout);
      const updated=document.createElement('div'); updated.className='metrics-muted'; updated.textContent=(state.incidentLastFetchedAt ? new Date(state.incidentLastFetchedAt).toLocaleString() : ''); body.appendChild(updated);
    }

    async function loadIncidentDetail(id) {
      state.selectedIncidentId = id; state.incidentDetail = null; state.incidentDetailError = null; renderIncidentsView();
      try {
        const response = await fetch('/api/incidents/' + encodeURIComponent(id));
        if (!response.ok) throw new Error('HTTP ' + response.status);
        state.incidentDetail = await response.json();
      } catch (error) { state.incidentDetailError = error && error.message ? error.message : String(error); }
      renderIncidentsView();
    }

    async function fetchIncidents(reset) {
      if (reset) { state.incidentsData = null; state.selectedIncidentId = null; state.incidentDetail = null; state.incidentDetailError = null; }
      state.incidentsLoading = true; state.incidentsError = null; renderIncidentsView();
      const button=document.getElementById('refreshIncidentsBtn'); if (button) button.disabled=true;
      try {
        const params=new URLSearchParams(); params.set('limit','100');
        const filters=state.incidentsFilters;
        if (filters.status !== 'all') params.set('status',filters.status);
        if (filters.category !== 'all') params.set('category',filters.category);
        if (filters.severity !== 'all') params.set('severity',filters.severity);
        if (filters.resourceId) params.set('resource_id',filters.resourceId);
        if (!reset && state.incidentsData && state.incidentsData.nextAfterId) params.set('after_id',String(state.incidentsData.nextAfterId));
        const response=await fetch('/api/incidents?'+params.toString());
        if (!response.ok) throw new Error('HTTP '+response.status);
        const page=await response.json();
        if (reset || !state.incidentsData) state.incidentsData=page;
        else state.incidentsData={ ...page, items:[...(state.incidentsData.items || []),...(page.items || [])] };
        state.incidentLastFetchedAt=new Date().toISOString();
      } catch (error) { state.incidentsError=error && error.message ? error.message : String(error); }
      finally { state.incidentsLoading=false; if (button) button.disabled=false; renderIncidentsView(); }
    }

    async function fetchAgentsCatalog() {
      state.agentsCatalogLoading = true;
      state.agentsCatalogError = null;
      renderAgentsView();
      try {
        const qs = state.agentsVerifyLive ? '?verify=true' : '';
        const res = await fetch('/api/agents/catalog' + qs);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        state.agentsCatalog = Array.isArray(data.agents) ? data.agents : [];
        updateNavCounts();
      } catch (error) {
        state.agentsCatalogError = error && error.message ? error.message : String(error);
      } finally {
        state.agentsCatalogLoading = false;
        renderAgentsView();
      }
    }

    async function fetchAgentRuns() {
      state.agentsRunsLoading = true;
      state.agentsRunsError = null;
      renderAgentsView();
      try {
        const params = new URLSearchParams();
        params.set('limit', '100');
        const f = state.agentsRunsFilters;
        if (f.agentId) params.set('agent_id', f.agentId);
        if (f.agentVersion) params.set('agent_version', f.agentVersion);
        if (f.status && f.status !== 'all') params.set('status', f.status);
        if (f.nodeId) params.set('node_id', f.nodeId);
        if (f.window === '1h') params.set('since', new Date(Date.now() - 3600000).toISOString());
        else if (f.window === '24h') params.set('since', new Date(Date.now() - 86400000).toISOString());
        else if (f.window === '7d') params.set('since', new Date(Date.now() - 7 * 86400000).toISOString());
        const res = await fetch('/api/agents/runs?' + params.toString());
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        state.agentsRuns = Array.isArray(data.runs) ? data.runs : [];
      } catch (error) {
        state.agentsRunsError = error && error.message ? error.message : String(error);
      } finally {
        state.agentsRunsLoading = false;
        renderAgentsView();
      }
    }

    async function loadAgentRunDetail(runId) {
      state.selectedAgentRunId = runId;
      state.selectedAgentRunDetail = null;
      state.selectedAgentRunError = null;
      state.agentsInlinePreviewTitle = null;
      state.agentsInlinePreviewText = null;
      renderAgentsView();
      try {
        const res = await fetch('/api/agents/runs/' + encodeURIComponent(runId));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        state.selectedAgentRunDetail = data.detail || null;
      } catch (error) {
        state.selectedAgentRunError = error && error.message ? error.message : String(error);
      }
      renderAgentsView();
    }

    async function previewAgentApiJson(title, url) {
      state.agentsInlinePreviewTitle = title;
      const safeUrl = kdkSafeSameOriginApiUrl(url);
      if (!safeUrl) {
        state.agentsInlinePreviewText = 'Error: blocked unsafe preview URL';
        renderAgentsView();
        return;
      }
      state.agentsInlinePreviewText = t('loading');
      renderAgentsView();
      try {
        const res = await fetch(safeUrl);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        state.agentsInlinePreviewText = JSON.stringify(data, null, 2);
      } catch (error) {
        state.agentsInlinePreviewText = 'Error: ' + (error && error.message ? error.message : String(error));
      }
      renderAgentsView();
    }

    function renderAgentsView() {
      const body = document.getElementById('agentsBody');
      if (!body) return;
      const tabCat = document.getElementById('agentsTabCatalog');
      const tabStudio = document.getElementById('agentsTabStudio');
      const tabRoute = document.getElementById('agentsTabRoute');
      const tabRuns = document.getElementById('agentsTabRuns');
      if (tabCat) tabCat.classList.toggle('active', state.agentsSubView === 'catalog');
      if (tabStudio) tabStudio.classList.toggle('active', state.agentsSubView === 'studio');
      if (tabRoute) tabRoute.classList.toggle('active', state.agentsSubView === 'route');
      if (tabRuns) tabRuns.classList.toggle('active', state.agentsSubView === 'runs');
      if (state.agentsSubView === 'studio') {
        renderAgentStudioPanel();
        return;
      }
      if (state.agentsSubView === 'route') {
        renderAgentRouteSimulatorPanel();
        return;
      }
      body.replaceChildren();

      if (state.agentsSubView === 'catalog') {
        if (state.agentsCatalogError) {
          body.appendChild(el('div', { class: 'empty' }, t('agentsLoadError') + ' ' + state.agentsCatalogError));
          return;
        }
        if (state.agentsCatalogLoading && state.agentsCatalog.length === 0) {
          body.appendChild(el('div', { class: 'empty' }, t('agentsLoading')));
          return;
        }
        if (state.agentsCatalog.length === 0) {
          body.appendChild(el('div', { class: 'empty' }, t('agentsCatalogEmpty')));
          return;
        }
        const wrap = document.createElement('div');
        wrap.className = 'agents-table-region';
        wrap.setAttribute('tabindex', '0');
        wrap.setAttribute('role', 'region');
        wrap.setAttribute('aria-label', t('agentsTabCatalogText'));
        const table = document.createElement('table');
        table.className = 'incidents-table';
        const thead = document.createElement('thead');
        const hrow = document.createElement('tr');
        [
          t('agentsColAgent'),
          t('agentsColRole'),
          t('agentsColEnablement'),
          t('agentsColDeclared'),
          t('agentsColReadiness'),
          t('agentsColActions'),
        ].forEach((label) => {
          const th = document.createElement('th');
          th.setAttribute('scope', 'col');
          th.textContent = label;
          hrow.appendChild(th);
        });
        thead.appendChild(hrow);
        table.appendChild(thead);
        const tbody = document.createElement('tbody');
        state.agentsCatalog.forEach((agent) => {
          const tr = document.createElement('tr');
          const idTd = document.createElement('td');
          idTd.appendChild(el('strong', {}, agent.id));
          idTd.appendChild(el('div', { class: 'run-id' }, 'v' + agent.version + ' (' + agent.versions_count + ' ver)' + (agent.deprecated ? ' · deprecated' : '') + (agent.rollout_candidate ? ' · rollout' : '')));
          tr.appendChild(idTd);

          const roleTd = document.createElement('td');
          roleTd.textContent = agent.role;
          tr.appendChild(roleTd);

          const enTd = document.createElement('td');
          const enPill = el('span', { class: 'incident-pill ' + (agent.effective_enabled ? 'resolved' : 'error') }, agent.effective_enabled ? t('statusEnabled') : t('statusDisabled'));
          enTd.appendChild(enPill);
          if (!agent.compatible) {
            enTd.appendChild(el('div', { class: 'run-id' }, (state.lang === 'zh' ? '不兼容：' : 'incompatible: ') + (agent.compatibility_reason || 'unknown')));
          }
          tr.appendChild(enTd);

          const decTd = document.createElement('td');
          const dec = agent.declared_capability || {};
          decTd.appendChild(el('div', { class: 'incident-meta-label' }, t('agentsDeclaredTitle')));
          decTd.appendChild(el('div', {}, (dec.adapter || '-') + ' · tier=' + (dec.permission_tier || 'read') + ' · write=' + (dec.write_access || 'none')));
          decTd.appendChild(el('div', { class: 'run-id' }, 'data=' + (dec.data_policy || '-') + ' · tools=' + ((dec.built_in_tools || []).length) + ' · mcp=' + ((dec.mcp_tools || []).length)));
          tr.appendChild(decTd);

          const verTd = document.createElement('td');
          const ver = agent.verified_runtime_readiness || {};
          verTd.appendChild(el('div', { class: 'incident-meta-label' }, t('agentsVerifiedTitle')));
          const vCls = ver.overall_status === 'verified' ? 'resolved' : ver.overall_status === 'partial' ? 'warning' : 'error';
          const verModeLabel = ver.verification_requested
            ? (state.lang === 'zh' ? '（实时）' : ' (live)')
            : (state.lang === 'zh' ? '（静态）' : ' (static)');
          verTd.appendChild(el('span', { class: 'incident-pill ' + vCls }, (ver.overall_status || 'unavailable') + verModeLabel));
          const subParts = [];
          if (ver.backend) subParts.push('backend=' + ver.backend.status);
          if (ver.worker) subParts.push('worker=' + ver.worker.status);
          if (ver.built_in_tools) subParts.push('tools=' + ver.built_in_tools.status);
          verTd.appendChild(el('div', { class: 'run-id' }, subParts.join(' · ')));
          tr.appendChild(verTd);

          const actTd = document.createElement('td');
          const runsBtn = document.createElement('button');
          runsBtn.type = 'button';
          runsBtn.className = 'agents-link-pill';
          runsBtn.textContent = t('agentsViewRunsBtn');
          runsBtn.addEventListener('click', () => {
            state.agentsSubView = 'runs';
            state.agentsRunsFilters.agentId = agent.id;
            fetchAgentRuns();
          });
          actTd.appendChild(runsBtn);
          if (agent.links && agent.links.quality_report) {
            const qBtn = document.createElement('button');
            qBtn.type = 'button';
            qBtn.className = 'agents-link-pill';
            qBtn.style.marginLeft = '6px';
            qBtn.textContent = t('agentsQualityLink');
            qBtn.addEventListener('click', () => previewAgentApiJson(t('agentsQualityLink') + ': ' + agent.id, agent.links.quality_report));
            actTd.appendChild(qBtn);
          }
          tr.appendChild(actTd);
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        wrap.appendChild(table);
        body.appendChild(wrap);
        if (state.agentsInlinePreviewText) {
          const sec = document.createElement('div');
          sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, state.agentsInlinePreviewTitle || 'Preview'));
          sec.appendChild(el('pre', { class: 'agents-inline-preview' }, state.agentsInlinePreviewText));
          body.appendChild(sec);
        }
        return;
      }

      const controls = document.createElement('div');
      controls.className = 'incidents-controls';
      const addTextFilter = (id, labelText, value, onSet) => {
        const field = document.createElement('div'); field.className = 'field';
        const lbl = document.createElement('label'); lbl.htmlFor = id; lbl.textContent = labelText; field.appendChild(lbl);
        const inp = document.createElement('input'); inp.id = id; inp.value = value;
        inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { onSet(inp.value.trim()); fetchAgentRuns(); } });
        inp.addEventListener('change', () => onSet(inp.value.trim()));
        field.appendChild(inp); controls.appendChild(field);
      };
      addTextFilter('agentRunFilterAgent', t('agentsFilterAgent'), state.agentsRunsFilters.agentId, (v) => { state.agentsRunsFilters.agentId = v; });
      addTextFilter('agentRunFilterVersion', t('agentsFilterVersion'), state.agentsRunsFilters.agentVersion, (v) => { state.agentsRunsFilters.agentVersion = v; });
      addTextFilter('agentRunFilterNode', t('agentsFilterNode'), state.agentsRunsFilters.nodeId, (v) => { state.agentsRunsFilters.nodeId = v; });

      const addSelectFilter = (id, labelText, opts, current, onChange) => {
        const field = document.createElement('div'); field.className = 'field';
        const lbl = document.createElement('label'); lbl.htmlFor = id; lbl.textContent = labelText; field.appendChild(lbl);
        const sel = document.createElement('select'); sel.id = id;
        opts.forEach((o) => { const opt = document.createElement('option'); opt.value = o.value; opt.textContent = o.label; sel.appendChild(opt); });
        sel.value = current; sel.addEventListener('change', () => { onChange(sel.value); fetchAgentRuns(); });
        field.appendChild(sel); controls.appendChild(field);
      };
      addSelectFilter('agentRunFilterStatus', t('agentsFilterStatus'), [
        { value: 'all', label: t('incidentsAll') },
        ...['queued', 'preparing', 'running', 'validating', 'succeeded', 'failed', 'cancelled', 'timed_out'].map((s) => ({ value: s, label: tMap('statusLabels', s) })),
      ], state.agentsRunsFilters.status, (v) => { state.agentsRunsFilters.status = v; });
      addSelectFilter('agentRunFilterWindow', t('agentsFilterSince'), [
        { value: 'all', label: t('agentsSinceAll') },
        { value: '1h', label: t('agentsSince1h') },
        { value: '24h', label: t('agentsSince24h') },
        { value: '7d', label: t('agentsSince7d') },
      ], state.agentsRunsFilters.window, (v) => { state.agentsRunsFilters.window = v; });

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.textContent = t('refresh');
      applyBtn.addEventListener('click', fetchAgentRuns);
      controls.appendChild(applyBtn);
      body.appendChild(controls);

      if (state.agentsRunsError) {
        body.appendChild(el('div', { class: 'empty' }, t('agentsLoadError') + ' ' + state.agentsRunsError));
        return;
      }

      const layout = document.createElement('div');
      layout.className = 'incidents-layout';

      const listCard = document.createElement('div');
      listCard.className = 'incidents-list-card';
      listCard.appendChild(el('strong', {}, t('agentsRunsListTitle') + ' (' + state.agentsRuns.length + ')'));
      const tableWrap = document.createElement('div');
      tableWrap.className = 'agents-table-region';
      tableWrap.setAttribute('tabindex', '0');
      tableWrap.setAttribute('role', 'region');
      tableWrap.setAttribute('aria-label', t('agentsRunsListTitle'));
      const table = document.createElement('table');
      table.className = 'incidents-table';
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      [state.lang === 'zh' ? '运行 ID' : 'Run', t('agentsColAgent'), t('agentsFilterStatus'), t('agentsFilterNode'), state.lang === 'zh' ? '轮次/工具' : 'Turns/Tools', t('agentsStopReason')].forEach((lbl) => {
        const th = document.createElement('th'); th.setAttribute('scope', 'col'); th.textContent = lbl; hr.appendChild(th);
      });
      thead.appendChild(hr); table.appendChild(thead);
      const tbody = document.createElement('tbody');
      state.agentsRuns.forEach((run) => {
        const tr = document.createElement('tr');
        const idTd = document.createElement('td');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'incident-select' + (state.selectedAgentRunId === run.run_id ? ' selected' : '');
        btn.textContent = run.run_id;
        btn.addEventListener('click', () => loadAgentRunDetail(run.run_id));
        idTd.appendChild(btn);
        idTd.appendChild(el('div', { class: 'run-id' }, run.role + ' · ' + new Date(run.created_at).toLocaleString()));
        tr.appendChild(idTd);

        const agTd = document.createElement('td');
        agTd.textContent = (run.agent_id || '-') + (run.agent_version ? ' v' + run.agent_version : '');
        tr.appendChild(agTd);

        const stTd = document.createElement('td');
        stTd.appendChild(el('span', { class: 'badge ' + statusClass(run.status) }, tMap('statusLabels', run.status)));
        if (run.verification_outcome) {
          stTd.appendChild(el('div', { class: 'run-id' }, 'verify=' + run.verification_outcome));
        }
        tr.appendChild(stTd);

        const ndTd = document.createElement('td');
        ndTd.textContent = run.node_id || 'local';
        tr.appendChild(ndTd);

        const ttTd = document.createElement('td');
        ttTd.textContent = (run.turns_used ?? '-') + ' / ' + (run.tool_calls_used ?? '-') + (run.child_runs_count ? ' · +' + run.child_runs_count + ' child' : '');
        tr.appendChild(ttTd);

        const srTd = document.createElement('td');
        srTd.textContent = run.stop_reason || '-';
        tr.appendChild(srTd);
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      listCard.appendChild(tableWrap);
      if (state.agentsRuns.length === 0 && !state.agentsRunsLoading) {
        listCard.appendChild(el('div', { class: 'empty' }, t('agentsNoRuns')));
      }
      layout.appendChild(listCard);

      const detailCard = document.createElement('div');
      detailCard.className = 'incidents-detail-card';
      detailCard.appendChild(el('strong', {}, t('agentsRunDetailTitle')));
      const detail = state.selectedAgentRunDetail;
      if (detail && detail.run && detail.run.run_id === state.selectedAgentRunId) {
        const meta = document.createElement('div');
        meta.className = 'incident-meta-grid';
        const addMeta = (k, v) => {
          if (v === undefined || v === null || v === '') return;
          const item = document.createElement('div'); item.className = 'incident-meta-item';
          item.appendChild(el('div', { class: 'incident-meta-label' }, k));
          item.appendChild(el('div', { class: 'incident-meta-value' }, String(v)));
          meta.appendChild(item);
        };
        addMeta('Run ID', detail.run.run_id);
        addMeta(t('agentsColAgent'), (detail.agent_id || '-') + (detail.agent_version ? ' v' + detail.agent_version : ''));
        addMeta(t('agentsColRole'), detail.role);
        addMeta(t('agentsFilterStatus'), detail.status);
        addMeta(t('agentsFilterNode'), detail.node_id);
        addMeta(t('agentsStopReason'), detail.stop_reason || '-');
        addMeta('Trace ID', detail.trace_id);
        addMeta('Parent Run', detail.parent_run_id);
        detailCard.appendChild(meta);

        const linksRow = document.createElement('div');
        linksRow.className = 'agents-links-row';
        const safeTraceHref = kdkSafeHref(detail.links && detail.links.trace_timeline);
        if (safeTraceHref) {
          const tracePreviewBtn = document.createElement('button');
          tracePreviewBtn.type = 'button';
          tracePreviewBtn.className = 'agents-link-pill';
          tracePreviewBtn.textContent = t('agentsPreviewTrace');
          tracePreviewBtn.addEventListener('click', () => previewAgentApiJson(t('agentsTraceLink'), safeTraceHref));
          linksRow.appendChild(tracePreviewBtn);
          const traceA = document.createElement('a');
          traceA.className = 'agents-link-pill';
          traceA.href = safeTraceHref;
          traceA.target = '_blank';
          traceA.rel = 'noopener noreferrer';
          traceA.textContent = t('agentsTraceLink') + ' ↗';
          linksRow.appendChild(traceA);
        }
        const safeQualityHref = kdkSafeHref(detail.links && detail.links.quality_report);
        if (safeQualityHref) {
          const qPreviewBtn = document.createElement('button');
          qPreviewBtn.type = 'button';
          qPreviewBtn.className = 'agents-link-pill';
          qPreviewBtn.textContent = t('agentsPreviewQuality');
          qPreviewBtn.addEventListener('click', () => previewAgentApiJson(t('agentsQualityLink'), safeQualityHref));
          linksRow.appendChild(qPreviewBtn);
          const qA = document.createElement('a');
          qA.className = 'agents-link-pill';
          qA.href = safeQualityHref;
          qA.target = '_blank';
          qA.rel = 'noopener noreferrer';
          qA.textContent = t('agentsQualityLink') + ' ↗';
          linksRow.appendChild(qA);
        }
        detailCard.appendChild(linksRow);

        if (state.agentsInlinePreviewText) {
          detailCard.appendChild(el('div', { class: 'incident-meta-label' }, state.agentsInlinePreviewTitle || 'Preview'));
          detailCard.appendChild(el('pre', { class: 'agents-inline-preview' }, state.agentsInlinePreviewText));
        }

        if (detail.plan_summary) {
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionPlan') + ' (rev ' + detail.plan_summary.revision + ')'));
          (detail.plan_summary.steps || []).forEach((step) => {
            sec.appendChild(el('div', { class: 'run-id' }, '[' + step.status + '] (' + step.kind + ') ' + step.title + (step.toolName ? ' · tool=' + step.toolName : '') + (step.targetAgentId ? ' · agent=' + step.targetAgentId : '')));
          });
          detailCard.appendChild(sec);
        }

        if (detail.checkpoint) {
          const cp = detail.checkpoint;
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionBudgets')));
          sec.appendChild(el('div', { class: 'run-id' },
            'state=' + cp.state
            + ' · turns=' + cp.turnsUsed
            + ' · tools=' + cp.toolCallsUsed
            + ' · tokens=' + cp.tokensUsed
            + ' · outputBytes=' + cp.outputBytesUsed
            + ' · retries=' + cp.retriesUsed
            + ' · elapsedMs=' + cp.elapsedMs
            + ' · resumable=' + String(cp.resumable)
          ));
          if (Array.isArray(cp.toolCalls) && cp.toolCalls.length > 0) {
            sec.appendChild(el('h4', { style: 'margin-top:8px;' }, t('agentsSectionTools') + ' (' + cp.toolCalls.length + ')'));
            cp.toolCalls.forEach((tc) => {
              sec.appendChild(el('div', { class: 'run-id' }, tc.toolName + ' [' + tc.idempotency + '] -> ' + tc.state + ' (attempt ' + tc.attempt + ')'));
            });
          }
          detailCard.appendChild(sec);
        }

        if (Array.isArray(detail.child_runs) && detail.child_runs.length > 0) {
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionChildren') + ' (' + detail.child_runs.length + ')'));
          detail.child_runs.forEach((ch) => {
            const row = document.createElement('div');
            const cBtn = document.createElement('button');
            cBtn.type = 'button'; cBtn.className = 'incident-select';
            cBtn.textContent = ch.run_id + ' (' + ch.role + ' · ' + ch.status + ')';
            cBtn.addEventListener('click', () => loadAgentRunDetail(ch.run_id));
            row.appendChild(cBtn);
            sec.appendChild(row);
          });
          detailCard.appendChild(sec);
        }

        if (Array.isArray(detail.artifacts) && detail.artifacts.length > 0) {
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionArtifacts') + ' (' + detail.artifacts.length + ')'));
          detail.artifacts.forEach((art) => {
            const row = document.createElement('div'); row.className = 'run-id';
            const a = document.createElement('a');
            a.href = '/api/tasks/' + encodeURIComponent(detail.run.run_id) + '/artifacts/' + encodeURIComponent(art.name) + '/download';
            a.textContent = art.name;
            row.appendChild(a);
            row.appendChild(document.createTextNode(' (' + art.sizeBytes + ' B · ' + String(art.sha256 || '').slice(0, 12) + ')'));
            sec.appendChild(row);
          });
          detailCard.appendChild(sec);
        }

        if (detail.verification_result) {
          const vr = detail.verification_result;
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionVerification')));
          sec.appendChild(el('div', { class: 'run-id' }, 'outcome=' + vr.outcome + ' · accepted=' + String(vr.accepted) + ' · selfDeclaredOverridden=' + String(vr.selfDeclarationOverridden) + ' · hash=' + String(vr.decisionHash || '').slice(0, 12)));
          (vr.evidence || []).forEach((ev) => {
            sec.appendChild(el('div', { class: 'run-id' }, '[' + (ev.passed ? 'PASS' : 'FAIL') + '] ' + ev.kind + ':' + ev.checkId + ' — ' + ev.summary));
          });
          detailCard.appendChild(sec);
        }

        if (detail.recovery_plan) {
          const rp = detail.recovery_plan;
          const sec = document.createElement('div'); sec.className = 'agents-section';
          sec.appendChild(el('h4', {}, t('agentsSectionRecovery')));
          sec.appendChild(el('div', { class: 'run-id' }, 'action=' + rp.action + (rp.category ? ' · category=' + rp.category : '') + (rp.targetAgentId ? ' · target=' + rp.targetAgentId : '') + ' · remainingRetries=' + rp.remainingRetries));
          sec.appendChild(el('div', { class: 'run-id' }, rp.rationale));
          detailCard.appendChild(sec);
        }
      } else {
        detailCard.appendChild(el('div', { class: 'empty' }, state.selectedAgentRunError || t('agentsSelectRunPrompt')));
      }
      layout.appendChild(detailCard);
      body.appendChild(layout);
    }

    function renderMetricsView() {
      const body = document.getElementById('metricsBody');
      if (!body) return;
      body.replaceChildren();
      if (state.metricsError) { body.appendChild(document.createTextNode(t('metricsLoadError') + ' ' + state.metricsError)); return; }
      const data = state.metricsData;
      if (!data) { body.textContent = state.metricsLoading ? t('metricsLoading') : t('metricsNoSamples'); return; }
      const samples = Array.isArray(data.samples) ? data.samples : [];
      const now = Date.now();
      const freshness = (sample) => {
        const ts = Date.parse(sample.sampledAt);
        if (!Number.isFinite(ts) || !Number.isFinite(sample.freshnessTtlMs) || sample.freshnessTtlMs <= 0) return 'unknown';
        return now - ts <= sample.freshnessTtlMs ? 'fresh' : 'stale';
      };
      const fmt = (sample) => {
        const value = Number(sample.value);
        if (!Number.isFinite(value)) return '—';
        if (sample.unit === 'bytes') {
          if (Math.abs(value) >= 1073741824) return (value / 1073741824).toFixed(2) + ' GiB';
          if (Math.abs(value) >= 1048576) return (value / 1048576).toFixed(2) + ' MiB';
          if (Math.abs(value) >= 1024) return (value / 1024).toFixed(1) + ' KiB';
        }
        if (sample.unit === 'percent') return value.toFixed(1) + '%';
        return value.toLocaleString() + ' ' + sample.unit;
      };
      const fresh = samples.filter((item) => freshness(item.sample) === 'fresh').length;
      const stale = samples.filter((item) => freshness(item.sample) === 'stale').length;
      const unknown = samples.length - fresh - stale;
      const series = new Set(samples.map((item) => item.sample.name + '|' + item.sample.subject.kind + '|' + item.sample.subject.id));
      const grid = document.createElement('div'); grid.className = 'metrics-stat-grid';
      const stat = (label, value, note) => {
        const card = document.createElement('div'); card.className = 'metrics-stat-card';
        const l = document.createElement('div'); l.className = 'metrics-stat-label'; l.textContent = label; card.appendChild(l);
        const v = document.createElement('div'); v.className = 'metrics-stat-value'; v.textContent = String(value); card.appendChild(v);
        if (note) { const n = document.createElement('div'); n.className = 'metrics-stat-note'; n.textContent = note; card.appendChild(n); }
        grid.appendChild(card);
      };
      stat(t('metricsSamplesLabel'), samples.length, data.node_id);
      stat(t('metricsSeriesLabel'), series.size, t('metricsScopeLocal'));
      stat(t('metricsFreshLabel'), fresh, t('metricsUnknownFreshnessLabel') + ': ' + unknown);
      stat(t('metricsStaleLabel'), stale, data.sampled_at ? new Date(data.sampled_at).toLocaleTimeString() : '');
      body.appendChild(grid);

      const controls = document.createElement('div'); controls.className = 'metrics-controls';
      const field = document.createElement('div'); field.className = 'field';
      const label = document.createElement('label'); label.textContent = t('metricsFilterLabel'); label.htmlFor = 'metricsMetricFilter'; field.appendChild(label);
      const select = document.createElement('select'); select.id = 'metricsMetricFilter';
      const all = document.createElement('option'); all.value = 'all'; all.textContent = t('metricsAllMetrics'); select.appendChild(all);
      (state.metricDefinitions || []).forEach((def) => { const option = document.createElement('option'); option.value = def.name; option.textContent = def.name + ' · ' + def.unit; select.appendChild(option); });
      if (state.metricsSelectedName !== 'all' && !(state.metricDefinitions || []).some((def) => def.name === state.metricsSelectedName)) state.metricsSelectedName = 'all';
      select.value = state.metricsSelectedName; select.addEventListener('change', () => { state.metricsSelectedName = select.value; renderMetricsView(); });
      field.appendChild(select); controls.appendChild(field); body.appendChild(controls);

      const chartCard = document.createElement('div'); chartCard.className = 'metrics-chart-card';
      const chartTitle = document.createElement('strong'); chartTitle.textContent = t('metricsTrendTitle'); chartCard.appendChild(chartTitle);
      const chartHost = document.createElement('div'); chartCard.appendChild(chartHost); body.appendChild(chartCard);
      const selectedName = state.metricsSelectedName === 'all' ? (samples[0] ? samples[0].sample.name : '') : state.metricsSelectedName;
      const named = samples.filter((item) => item.sample.name === selectedName);
      if (named.length) {
        const subjectKey = named[0].sample.subject.kind + ':' + named[0].sample.subject.id;
        const points = named.filter((item) => item.sample.subject.kind + ':' + item.sample.subject.id === subjectKey)
          .slice(0, 40).sort((a, b) => Date.parse(a.sample.sampledAt) - Date.parse(b.sample.sampledAt));
        if (points.length >= 2) {
          const values = points.map((item) => Number(item.sample.value));
          let min = Math.min.apply(null, values), max = Math.max.apply(null, values);
          if (max === min) { min -= 1; max += 1; }
          const width = 720, height = 190, left = 28, right = 12, top = 12, bottom = 24;
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height); svg.setAttribute('class', 'metrics-chart');
          const xy = values.map((value, i) => ({ x: left + i * (width - left - right) / Math.max(1, values.length - 1), y: top + (max - value) / (max - min) * (height - top - bottom) }));
          const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
          line.setAttribute('points', xy.map((point) => point.x + ',' + point.y).join(' '));
          line.setAttribute('fill', 'none'); line.setAttribute('stroke', 'var(--accent)'); line.setAttribute('stroke-width', '3');
          line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round'); svg.appendChild(line);
          xy.forEach((point) => { const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); dot.setAttribute('cx', String(point.x)); dot.setAttribute('cy', String(point.y)); dot.setAttribute('r', '3'); dot.setAttribute('fill', 'var(--accent)'); svg.appendChild(dot); });
          chartHost.appendChild(document.createTextNode(subjectKey)); chartHost.appendChild(svg);
          const range = document.createElement('div'); range.className = 'metrics-muted'; range.textContent = new Date(points[0].sample.sampledAt).toLocaleString() + ' — ' + new Date(points[points.length - 1].sample.sampledAt).toLocaleString(); chartHost.appendChild(range);
        } else { chartHost.textContent = t('metricsTrendEmpty'); }
      } else { chartHost.textContent = t('metricsTrendEmpty'); }

      const tableCard = document.createElement('div'); tableCard.className = 'metrics-table-card';
      const tableTitle = document.createElement('strong'); tableTitle.textContent = t('metricsRecentTitle'); tableCard.appendChild(tableTitle);
      const wrap = document.createElement('div'); wrap.className = 'metrics-table-wrap';
      const table = document.createElement('table'); table.className = 'metrics-table';
      const thead = document.createElement('thead'), hr = document.createElement('tr');
      [t('metricsColMetric'),t('metricsColSubject'),t('metricsColValue'),t('metricsColTime'),t('metricsColSource'),t('metricsColConfidence'),t('metricsColFreshness')].forEach((text) => { const th=document.createElement('th'); th.textContent=text; hr.appendChild(th); });
      thead.appendChild(hr); table.appendChild(thead);
      const tbody = document.createElement('tbody');
      const visible = state.metricsSelectedName === 'all' ? samples : samples.filter((item) => item.sample.name === state.metricsSelectedName);
      visible.slice(0, 40).forEach((item) => {
        const sample=item.sample, tr=document.createElement('tr'), values=[sample.name,sample.subject.kind+':'+sample.subject.id,fmt(sample),new Date(sample.sampledAt).toLocaleString(),sample.source,sample.confidence+' · '+sample.attribution,freshness(sample) === 'fresh' ? t('metricsFreshLabel') : freshness(sample) === 'stale' ? t('metricsStaleLabel') : t('metricsUnknownFreshnessLabel')];
        values.forEach((text) => { const td=document.createElement('td'); td.textContent=String(text); tr.appendChild(td); }); tbody.appendChild(tr);
      });
      table.appendChild(tbody); wrap.appendChild(table); tableCard.appendChild(wrap); body.appendChild(tableCard);
      if (!samples.length) body.appendChild(document.createTextNode(t('metricsNoSamples')));
      const updated = document.createElement('div'); updated.className='metrics-muted'; updated.textContent=t('metricsLastUpdated')+': '+(state.metricsLastFetchedAt ? new Date(state.metricsLastFetchedAt).toLocaleString() : '—'); body.appendChild(updated);
    }

    async function fetchMetrics() {
      state.metricsLoading = true; state.metricsError = null; renderMetricsView();
      const button = document.getElementById('refreshMetricsBtn'); if (button) button.disabled = true;
      try {
        const responses = await Promise.all([fetch('/api/metrics/definitions'), fetch('/api/metrics/latest?limit=500')]);
        if (!responses[0].ok || !responses[1].ok) throw new Error('HTTP ' + (!responses[0].ok ? responses[0].status : responses[1].status));
        const definitions = await responses[0].json(); state.metricDefinitions = Array.isArray(definitions.definitions) ? definitions.definitions : [];
        state.metricsData = await responses[1].json(); state.metricsLastFetchedAt = new Date().toISOString();
      } catch (error) { state.metricsError = error && error.message ? error.message : String(error); }
      finally { state.metricsLoading = false; if (button) button.disabled = false; renderMetricsView(); }
    }

    async function fetchStorage() {
      const button = document.getElementById('refreshStorageBtn');
      if (button) button.disabled = true;
      state.storageError = null;
      try {
        const results = await Promise.all([
          fetch('/api/storage/fleet/status'),
          fetch('/api/storage/fleet/plan'),
          fetch('/api/assets?limit=1'),
        ]);
        const failed = results.find((response) => !response.ok);
        if (failed) throw new Error('Storage API returned HTTP ' + failed.status);
        state.storageStatus = await results[0].json();
        state.storagePlan = await results[1].json();
        const assets = await results[2].json();
        state.storageAssets = assets.summary ?? null;
      } catch (error) {
        state.storageError = error instanceof Error ? error.message : String(error);
      } finally {
        if (button) button.disabled = false;
      }
      try {
        const alertResponse = await fetch('/api/storage/fleet/alerts', { method: 'POST' });
        if (!alertResponse.ok) throw new Error('HTTP ' + alertResponse.status);
        state.storageAlerts = await alertResponse.json();
        state.storageAlertsError = null;
      } catch (error) {
        state.storageAlerts = null;
        state.storageAlertsError = (state.lang === 'zh' ? '无法读取容量告警：' : 'Unable to load capacity alerts: ')
          + (error instanceof Error ? error.message : String(error));
      }
      await fetchStorageGrowth();
      renderStorage();
    }

    async function fetchStorageGrowth() {
      state.storageGrowthError = null;
      state.storageFleetGrowthError = null;
      try {
        const [g7Res, g30Res, fleetRes] = await Promise.all([
          fetch('/api/storage/growth?days=7'),
          fetch('/api/storage/growth?days=30'),
          fetch('/api/storage/fleet/growth?days=365&horizonDays=30'),
        ]);
        if (g7Res.ok) state.storageGrowth7 = await g7Res.json();
        else state.storageGrowth7 = null;
        if (g30Res.ok) state.storageGrowth30 = await g30Res.json();
        else state.storageGrowth30 = null;
        if (fleetRes.ok) state.storageFleetGrowth = await fleetRes.json();
        else {
          state.storageFleetGrowth = null;
          state.storageFleetGrowthError = state.lang === 'zh'
            ? '集群预测接口暂不可用' : 'Fleet forecast API is temporarily unavailable';
        }
        if (!g7Res.ok || !g30Res.ok) {
          state.storageGrowthError = state.lang === 'zh'
            ? '增长趋势接口暂不可用' : 'Growth trend API is temporarily unavailable';
        }
      } catch {
        state.storageGrowth7 = null;
        state.storageGrowth30 = null;
        state.storageFleetGrowth = null;
        state.storageGrowthError = state.lang === 'zh'
          ? '无法读取存储增长趋势' : 'Unable to load storage growth trends';
        state.storageFleetGrowthError = state.storageGrowthError;
      }
    }

    async function captureStorageSnapshot() {
      if (state.storageSnapshotLoading) return;
      state.storageSnapshotLoading = true;
      state.storageSnapshotNotice = null;
      state.storageSnapshotError = null;
      renderStorage();
      try {
        const response = await fetch('/api/storage/snapshot', { method: 'POST' });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(result?.error?.message || 'Snapshot capture failed (HTTP ' + response.status + ')');
        }
        state.storageSnapshotNotice = result.written
          ? (state.lang === 'zh' ? '已新建今日快照' : 'A new snapshot was created for today')
          : (state.lang === 'zh' ? '今日快照已存在，已复用原记录' : 'Today’s snapshot already exists; the saved record was reused');
        await fetchStorageGrowth();
      } catch (error) {
        state.storageSnapshotError = error instanceof Error ? error.message : String(error);
      } finally {
        state.storageSnapshotLoading = false;
        renderStorage();
      }
    }

    async function fetchNodesAndGateway(forceRefresh = false) {
      const [nRes, gRes] = await Promise.all([
        fetch('/api/nodes' + (forceRefresh ? '?refresh=1' : '')),
        fetch('/api/gateway'),
      ]);
      if (nRes.ok) state.nodesData = await nRes.json();
      if (gRes.ok) state.gatewayData = await gRes.json();
      renderNodesList();
      renderNodesDetail();
      updateNavCounts();
    }

    function renderNodesList() {
      const list = document.getElementById('nodesList');
      if (!list) return;
      list.replaceChildren();

      const gwCard = el('div', {
        class: 'task-item' + (state.nodesPanelMode === 'gateway' ? ' active' : ''),
        onclick: () => {
          state.nodesPanelMode = 'gateway';
          state.selectedNodeId = null;
          state.nodesBanner = null;
          renderNodesList();
          renderNodesDetail();
        },
      });
      const gwHead = el('div', { class: 'task-head' });
      gwHead.appendChild(el('strong', {}, t('openGatewayBtn')));
      gwHead.appendChild(el('span', { class: 'badge accent' }, 'OAuth 2.1'));
      gwCard.appendChild(gwHead);
      gwCard.appendChild(
        el('div', { class: 'run-id' }, state.gatewayData ? 'node=' + state.gatewayData.node_id : 'kdk serve')
      );
      list.appendChild(gwCard);

      const loc = state.nodesData.local;
      if (loc) {
        const locCard = el('div', { class: 'task-item', style: 'cursor:default;opacity:0.92;' });
        const lh = el('div', { class: 'task-head' });
        lh.appendChild(el('strong', {}, t('localNodeCard')));
        lh.appendChild(el('span', { class: 'badge ' + pressureClass(loc.pressure_level) }, tMap('pressureLabels', loc.pressure_level)));
        locCard.appendChild(lh);
        locCard.appendChild(
          el('div', { class: 'run-id' }, loc.node_id + ' · ' + loc.profile + ' · slots ' + loc.active_model_workers + '/' + loc.effective_model_limit)
        );
        list.appendChild(locCard);
      }

      const nodes = state.nodesData.nodes || [];
      if (nodes.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('remoteNodesEmpty')));
        return;
      }
      for (const n of nodes) {
        const card = el('div', {
          class: 'task-item' + (state.nodesPanelMode === 'edit' && state.selectedNodeId === n.id ? ' active' : ''),
          onclick: () => {
            state.nodesPanelMode = 'edit';
            state.selectedNodeId = n.id;
            state.nodesBanner = null;
            renderNodesList();
            renderNodesDetail();
          },
        });
        const head = el('div', { class: 'task-head' });
        const left = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
        left.appendChild(el('span', { class: 'status-dot ' + (n.online ? 'ok' : 'err') }));
        left.appendChild(el('strong', {}, n.id));
        if (n.readonly_only) left.appendChild(el('span', { class: 'badge warn' }, 'RO'));
        head.appendChild(left);
        head.appendChild(
          el('span', { class: 'badge ' + (n.online ? 'ok' : 'err') }, n.online ? t('nodeOnline') + ' ' + n.latency_ms + 'ms' : t('nodeOffline'))
        );
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, n.url));
        const sub = n.online && n.info
          ? n.trust_zone + ' · prio=' + n.priority + ' · slots=' + n.info.active_model_workers + '/' + n.info.effective_model_limit + ' · ' + n.info.pressure_level
          : n.trust_zone + ' · prio=' + n.priority + (n.error ? ' · ' + n.error : '');
        card.appendChild(el('div', { class: 'task-summary' }, sub));
        list.appendChild(card);
      }
    }

    function renderNodesDetail() {
      const title = document.getElementById('nodesDetailTitle');
      const sub = document.getElementById('nodesDetailSub');
      const actions = document.getElementById('nodesDetailActions');
      const body = document.getElementById('nodesDetailBody');
      if (!body) return;
      actions.replaceChildren();
      body.replaceChildren();

      if (state.nodesBanner) {
        body.appendChild(el('div', { class: 'banner ' + state.nodesBanner.type }, state.nodesBanner.text));
      }

      if (state.nodesPanelMode === 'gateway') {
        title.textContent = t('gwCardTitle');
        sub.textContent = state.gatewayData ? t('gwConfigFile') + ': ' + state.gatewayData.config_path : t('nodesManagerSub');

        const gw = state.gatewayData;
        if (gw) {
          const kvGrid = el('div', { class: 'kv-grid' });
          const dev = gw.device;
          const items = [
            [t('gwNodeId'), gw.node_id],
            [t('gwSessions'), String(gw.active_sessions || 0)],
            [t('gwWorkspaces'), (gw.allowed_workspaces || []).join(', ')],
            [t('gwPublicUrl'), gw.public_url || t('gwLocalProxyHint')],
            ...(dev
              ? [
                  [t('gwDevice'), dev.hostname + ' · ' + dev.platform + '/' + dev.arch + ' · ' + dev.cpu_cores + 'c/' + dev.memory_total_gb + 'GB'],
                  [t('gwHardwareProfile'), dev.gpu_hint + ' · ' + dev.detected_profile + ' (fp=' + dev.device_fingerprint + ')'],
                ]
              : []),
          ];
          for (const [k, v] of items) {
            const box = el('div', { class: 'kv' });
            box.appendChild(el('div', { class: 'kv-label' }, k));
            box.appendChild(el('div', { class: 'kv-val' }, v));
            kvGrid.appendChild(box);
          }
          body.appendChild(kvGrid);

          const pairCard = el('div', { class: 'card' });
          const pHead = el('div', { class: 'card-head' });
          pHead.appendChild(el('span', { class: 'card-title' }, t('gwAuthCardTitle')));
          const btnRow = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          btnRow.appendChild(
            el('button', {
              class: 'primary',
              onclick: async () => {
                const res = await fetch('/api/gateway/pair', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ read_only: false }),
                });
                if (res.ok) {
                  state.activePairing = await res.json();
                  renderNodesDetail();
                  showToast(t('gwPairFull') + ': ' + state.activePairing.code, 'ok');
                }
              },
            }, t('gwPairFull'))
          );
          btnRow.appendChild(
            el('button', {
              class: 'ok-btn',
              onclick: async () => {
                const res = await fetch('/api/gateway/pair', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ read_only: true }),
                });
                if (res.ok) {
                  state.activePairing = await res.json();
                  renderNodesDetail();
                  showToast(t('gwPairRo') + ': ' + state.activePairing.code, 'ok');
                }
              },
            }, t('gwPairRo'))
          );
          btnRow.appendChild(
            el('button', {
              class: 'danger',
              onclick: async () => {
                if (!confirm(t('gwConfirmRotate'))) return;
                const res = await fetch('/api/gateway/rotate-token', { method: 'POST' });
                if (res.ok) {
                  state.rotatedToken = await res.json();
                  renderNodesDetail();
                  showToast(t('gwMasterRotated'), 'ok');
                }
              },
            }, t('gwRotateToken'))
          );
          pHead.appendChild(btnRow);
          pairCard.appendChild(pHead);

          if (state.activePairing) {
            const pb = el('div', { class: 'pairing-box' });
            const left = el('div');
            left.appendChild(el('div', { class: 'pairing-code' }, state.activePairing.code));
            left.appendChild(
              el('div', { class: 'run-id' }, (state.activePairing.read_only ? '[RO] ' : '[FULL] ') + t('gwPairingHint', { at: state.activePairing.expires_at }))
            );
            pb.appendChild(left);
            pb.appendChild(el('button', { onclick: () => copyText(state.activePairing.code) }, t('gwCopy')));
            pairCard.appendChild(pb);
          }

          if (state.rotatedToken) {
            const tb = el('div', { class: 'pairing-box', style: 'margin-top:10px;' });
            const left = el('div', { style: 'min-width:0;flex:1;' });
            left.appendChild(el('div', { class: 'run-id' }, t('gwNewTokenHint')));
            left.appendChild(el('div', { class: 'kv-val', style: 'margin-top:4px;' }, state.rotatedToken.master_token));
            tb.appendChild(left);
            tb.appendChild(el('button', { onclick: () => copyText(state.rotatedToken.master_token) }, t('gwCopy')));
            pairCard.appendChild(tb);
          }
          body.appendChild(pairCard);

          const oauthCard = el('div', { class: 'card' });
          const oHead = el('div', { class: 'card-head' });
          oHead.appendChild(el('span', { class: 'card-title' }, t('gwOAuthCardTitle')));
          const oBtns = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          oBtns.appendChild(
            el('button', {
              class: 'primary',
              onclick: async () => {
                const name = prompt(t('gwClientNamePrompt'), 'gemini-web');
                if (name === null) return;
                const res = await fetch('/api/gateway/clients', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: name.trim() || 'gemini-web', read_only: false }),
                });
                if (res.ok) {
                  state.newOAuthClient = await res.json();
                  await fetchNodesAndGateway(false);
                  showToast(t('gwClientCreated', { id: state.newOAuthClient.client_id }), 'ok');
                }
              },
            }, t('gwCreateClientFull'))
          );
          oBtns.appendChild(
            el('button', {
              class: 'ok-btn',
              onclick: async () => {
                const res = await fetch('/api/gateway/clients', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: 'gemini-ro', read_only: true }),
                });
                if (res.ok) {
                  state.newOAuthClient = await res.json();
                  await fetchNodesAndGateway(false);
                  showToast(t('gwClientRoCreated'), 'ok');
                }
              },
            }, t('gwCreateClientRo'))
          );
          oHead.appendChild(oBtns);
          oauthCard.appendChild(oHead);

          if (state.newOAuthClient) {
            const nc = state.newOAuthClient;
            const box = el('div', { class: 'pairing-box', style: 'flex-direction:column;align-items:stretch;gap:6px;margin-bottom:10px;' });
            box.appendChild(el('div', { class: 'run-id' }, t('gwClientSecretHint')));
            const r1 = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' });
            r1.appendChild(el('div', { class: 'kv-val' }, 'Client ID: ' + nc.client_id));
            r1.appendChild(el('button', { onclick: () => copyText(nc.client_id) }, t('gwCopyId')));
            const r2 = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' });
            r2.appendChild(el('div', { class: 'kv-val' }, 'Client Secret: ' + nc.client_secret));
            r2.appendChild(el('button', { onclick: () => copyText(nc.client_secret) }, t('gwCopySecret')));
            box.appendChild(r1);
            box.appendChild(r2);
            oauthCard.appendChild(box);
          }

          const clients = gw.oauth_clients || [];
          if (clients.length === 0) {
            oauthCard.appendChild(el('div', { class: 'run-id' }, t('gwNoOAuthClients')));
          } else {
            for (const c of clients) {
              const row = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--border);' });
              const info = el('div', { style: 'min-width:0;' });
              info.appendChild(el('div', { class: 'kv-val' }, c.client_id + (c.read_only ? ' [RO]' : ' [FULL]')));
              info.appendChild(el('div', { class: 'run-id' }, c.name + ' · ' + c.created_at));
              row.appendChild(info);
              row.appendChild(
                el('button', {
                  class: 'danger',
                  onclick: async () => {
                    if (!confirm(t('gwConfirmRevoke', { id: c.client_id }))) return;
                    const res = await fetch('/api/gateway/clients/' + encodeURIComponent(c.client_id), { method: 'DELETE' });
                    if (res.ok) {
                      if (state.newOAuthClient && state.newOAuthClient.client_id === c.client_id) state.newOAuthClient = null;
                      await fetchNodesAndGateway(false);
                      showToast(t('gwRevokedToast', { id: c.client_id }), 'ok');
                    }
                  },
                }, t('gwRevoke'))
              );
              oauthCard.appendChild(row);
            }
          }
          body.appendChild(oauthCard);

          const cmdCard = el('div', { class: 'card' });
          const cHead = el('div', { class: 'card-head' });
          cHead.appendChild(el('span', { class: 'card-title' }, t('gwStartCmd')));
          const serveCmd =
            'kdk serve --port 8790 --node-id ' + gw.node_id +
            ' --allow-workspace "' + (gw.allowed_workspaces || []).join(',') + '"' +
            (gw.public_url ? ' --public-url ' + gw.public_url : '');
          cHead.appendChild(el('button', { onclick: () => copyText(serveCmd) }, t('gwCopyCmd')));
          cmdCard.appendChild(cHead);
          cmdCard.appendChild(el('pre', { style: 'margin:0;' }, serveCmd));
          body.appendChild(cmdCard);
        }
        return;
      }

      const isNew = state.nodesPanelMode === 'new';
      const existing = !isNew
        ? (state.nodesData.nodes || []).find((n) => n.id === state.selectedNodeId)
        : null;
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('nodesManagerSub')));
        return;
      }

      title.textContent = isNew ? t('nodeCreateTitle') : t('nodeEditTitle', { id: existing.id });
      sub.textContent = t('mcpConfigFile') + ': ' + (state.nodesData.config_path || '~/.kestreldock/nodes.yaml');

      if (!isNew && existing) {
        actions.appendChild(
          el('button', {
            class: 'ok-btn',
            onclick: async () => {
              const res = await fetch('/api/nodes/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
              const data = await res.json();
              if (res.ok && data.online && data.info) {
                state.nodesBanner = {
                  type: 'ok',
                  text: t('nodeTestOk', {
                    ms: data.latencyMs,
                    profile: data.info.profile,
                    pressure: data.info.pressure_level,
                    slots: data.info.active_model_workers + '/' + data.info.effective_model_limit,
                  }),
                };
              } else {
                state.nodesBanner = { type: 'err', text: t('nodeTestFail', { err: data.error || (data.error && data.error.message) || 'unreachable' }) };
              }
              await fetchNodesAndGateway(false);
            },
          }, t('btnTestNode'))
        );
        actions.appendChild(
          el('button', {
            onclick: async () => {
              await fetch('/api/nodes/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              await fetchNodesAndGateway(false);
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );
        actions.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteNode', { id: existing.id }))) return;
              await fetch('/api/nodes/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              state.nodesPanelMode = 'gateway';
              state.selectedNodeId = null;
              showToast(t('nodeDeleted', { id: existing.id }), 'ok');
              await fetchNodesAndGateway(false);
            },
          }, t('btnDeleteNode'))
        );
      }

      const secConn = el('div', { class: 'form-section' });
      secConn.appendChild(el('div', { class: 'form-section-title' }, t('secConnectionAuth')));
      const grid = el('div', { class: 'form-grid' });
      const mkF = (parentGrid, labelText, inputEl, fullWidth = false) => {
        const f = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        f.appendChild(el('label', {}, labelText));
        f.appendChild(inputEl);
        parentGrid.appendChild(f);
        return inputEl;
      };
      const idInp = mkF(grid, t('lblNodeId'), el('input', { type: 'text', value: existing ? existing.id : '', placeholder: 'gpu-vllm' }));
      if (!isNew) idInp.disabled = true;
      const titleInp = mkF(grid, t('lblNodeTitle'), el('input', { type: 'text', value: existing ? existing.title : '', placeholder: 'Linux NVIDIA GPU Box' }));
      const urlInp = mkF(grid, t('lblNodeUrl'), el('input', { type: 'text', value: existing ? existing.url : '', placeholder: 'https://gpu-box.tailxxxx.ts.net' }), true);
      const tokenInp = mkF(grid, t('lblNodeToken'), el('input', { type: 'text', value: '', placeholder: '\${GPU_NODE_TOKEN}' }), true);
      secConn.appendChild(grid);
      body.appendChild(secConn);

      const secPol = el('div', { class: 'form-section' });
      secPol.appendChild(el('div', { class: 'form-section-title' }, t('secNetworkPolicies')));
      const polGrid = el('div', { class: 'form-grid' });
      const tzSel = el('select');
      tzSel.appendChild(el('option', { value: 'private_lan' }, t('nodeTzPrivate')));
      tzSel.appendChild(el('option', { value: 'public_cloud' }, t('nodeTzPublic')));
      tzSel.value = existing ? existing.trust_zone : 'private_lan';
      mkF(polGrid, t('lblNodeTrustZone'), tzSel);
      const prioInp = mkF(polGrid, t('lblNodePriority'), el('input', { type: 'number', value: String(existing ? existing.priority : 10) }));
      const wsInp = mkF(polGrid, t('lblNodeWorkspace'), el('input', { type: 'text', value: existing && existing.default_workspace ? existing.default_workspace : '', placeholder: '/home/ubuntu/repos' }));
      const tagsInp = mkF(polGrid, t('lblNodeTags'), el('input', { type: 'text', value: existing && existing.tags ? existing.tags.join(', ') : '', placeholder: 'nvidia, vllm, linux' }));
      secPol.appendChild(polGrid);

      const chkRow = el('div', { class: 'form-check-row', style: 'margin-top:12px;margin-bottom:0;' });
      const roChk = el('input', { type: 'checkbox' });
      roChk.checked = Boolean(existing && existing.readonly_only);
      const roLbl = el('label', { class: 'tool-check' });
      roLbl.appendChild(roChk);
      roLbl.appendChild(el('span', {}, t('lblNodeReadOnly')));
      chkRow.appendChild(roLbl);

      const lanChk = el('input', { type: 'checkbox' });
      lanChk.checked = Boolean(existing && existing.allow_private_http);
      const lanLbl = el('label', { class: 'tool-check' });
      lanLbl.appendChild(lanChk);
      lanLbl.appendChild(el('span', {}, t('lblNodePrivateHttp')));
      chkRow.appendChild(lanLbl);
      secPol.appendChild(chkRow);
      body.appendChild(secPol);

      body.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const nid = idInp.value.trim();
            if (!nid || !urlInp.value.trim()) {
              state.nodesBanner = { type: 'err', text: t('nodeIdUrlRequired') };
              renderNodesDetail();
              return;
            }
            const payload = {
              title: titleInp.value.trim() || nid,
              url: urlInp.value.trim(),
              trust_zone: tzSel.value,
              priority: Number(prioInp.value) || 0,
              readonly_only: roChk.checked,
              allow_private_http: lanChk.checked,
              default_workspace: wsInp.value.trim() || undefined,
              tags: tagsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
            };
            if (tokenInp.value.trim()) payload.token = tokenInp.value.trim();
            const res = await fetch('/api/nodes/' + encodeURIComponent(nid), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.nodesBanner = { type: 'err', text: (data.error && data.error.message) || t('msgSaveFailed') };
              renderNodesDetail();
              return;
            }
            state.nodesPanelMode = 'edit';
            state.selectedNodeId = nid;
            state.nodesBanner = { type: 'ok', text: t('nodeSaved', { id: nid }) };
            showToast(t('nodeSaved', { id: nid }), 'ok');
            await fetchNodesAndGateway(true);
          },
        }, t('btnSaveNode'))
      );

      if (existing && existing.info) {
        const infoCard = el('div', { class: 'card', style: 'margin-top:16px;' });
        infoCard.appendChild(el('div', { class: 'card-title', style: 'margin-bottom:8px;' }, t('nodeLiveTelemetry')));
        const kv = el('div', { class: 'kv-grid', style: 'margin-bottom:0;' });
        const pairs = [
          [t('nodeProfile'), existing.info.profile],
          [t('nodePressure'), tMap('pressureLabels', existing.info.pressure_level)],
          [t('nodeModelSlots'), existing.info.active_model_workers + ' / ' + existing.info.effective_model_limit],
          [t('nodeQueued'), existing.info.queued_jobs + ' / ' + existing.info.max_queue_size],
          [t('nodeCapabilities'), (existing.info.capabilities || []).join(', ') || '-'],
          [t('nodeEnabledRoles'), String((existing.info.enabled_roles || []).length)],
        ];
        for (const [k, v] of pairs) {
          const b = el('div', { class: 'kv' });
          b.appendChild(el('div', { class: 'kv-label' }, k));
          b.appendChild(el('div', { class: 'kv-val' }, v));
          kv.appendChild(b);
        }
        infoCard.appendChild(kv);
        body.appendChild(infoCard);
      }
    }

    function openDispatchDialog(preselectProjectId = '') {
      const dlg = document.getElementById('dispatchDialog');
      const nodeSel = document.getElementById('dispNode');
      nodeSel.replaceChildren(
        el('option', { value: 'local' }, t('dispLocalNode')),
        el('option', { value: 'auto' }, t('dispAutoNode'))
      );
      for (const n of state.nodesData.nodes || []) {
        if (n.enabled) {
          nodeSel.appendChild(
            el('option', { value: n.id }, n.id + ' (' + (n.online ? t('statusOnline') : t('statusOffline')) + ')')
          );
        }
      }
      const projSel = document.getElementById('dispProject');
      if (projSel) {
        projSel.replaceChildren(el('option', { value: '' }, t('dispProjectNone')));
        for (const p of (state.projectsData.projects || []).filter((x) => !x.archived)) {
          projSel.appendChild(el('option', { value: p.id }, p.id + ' — ' + p.title));
        }
        if (typeof preselectProjectId === 'string' && preselectProjectId) {
          projSel.value = preselectProjectId;
        }
      }
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    }

    async function submitQuickDispatch() {
      const role = document.getElementById('dispRole').value;
      const targetNode = document.getElementById('dispNode').value;
      const projectId = document.getElementById('dispProject') ? document.getElementById('dispProject').value : '';
      const task = document.getElementById('dispTask').value.trim();
      const workspace = document.getElementById('dispWorkspace').value.trim();
      const pathsRaw = document.getElementById('dispPaths').value.trim();
      if (!role || !task) {
        showToast(t('dispRequiredErr'), 'err');
        return;
      }
      const btn = document.getElementById('submitDispatchBtn');
      btn.disabled = true;
      btn.textContent = t('dispRunning');
      try {
        const inputs = {};
        if (workspace) inputs.workspace = workspace;
        if (pathsRaw) inputs.paths = pathsRaw.split(',').map((s) => s.trim()).filter(Boolean);
        const payload = {
          role,
          task,
          target_node: targetNode,
          ...(projectId ? { project: projectId } : {}),
          wait_seconds: 2,
          ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
        };
        const res = await fetch('/api/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          showToast((data.error && data.error.message) || t('msgFailed'), 'err');
          return;
        }
        const dlg = document.getElementById('dispatchDialog');
        if (typeof dlg.close === 'function') dlg.close();
        else dlg.removeAttribute('open');
        document.getElementById('dispTask').value = '';
        showToast(t('dispSuccess', { role, id: data.task.run_id }), 'ok');
        switchView('tasks');
        await fetchAll();
        if (data.task && data.task.run_id && !data.task.run_id.startsWith('node:')) {
          selectTask(data.task.run_id);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = t('btnRunTask');
      }
    }

    async function fetchGroups() {
      const [res, mcpRes, wrkRes] = await Promise.all([
        fetch('/api/groups'),
        fetch('/api/mcp-servers'),
        fetch('/api/workers'),
      ]);
      if (mcpRes.ok) state.mcpData = await mcpRes.json();
      if (wrkRes.ok) state.workersData = await wrkRes.json();
      if (res.ok) {
        state.groupsData = await res.json();
        populateRoleFilter();
        renderGroupList();
        renderRoleEditor();
      }
    }

    async function fetchWorkers() {
      const res = await fetch('/api/workers');
      if (res.ok) {
        state.workersData = await res.json();
        renderWorkerPresets();
        renderWorkerList();
        renderWorkerEditor();
      }
    }

    function renderWorkerPresets() {
      const bar = document.getElementById('workerPresetBar');
      bar.replaceChildren();
      bar.appendChild(el('span', { class: 'run-id', style: 'align-self:center;margin-right:4px;' }, t('mcpPresetHint')));
      for (const p of state.workersData.presets || []) {
        bar.appendChild(
          el('button', {
            class: 'preset-chip',
            title: p.description,
            onclick: () => {
              state.workerFormMode = 'new';
              state.selectedWorkerId = null;
              state.workerDraftPreset = p;
              state.workerBanner = null;
              renderWorkerList();
              renderWorkerEditor();
            },
          }, '+ ' + p.title)
        );
      }
    }

    function renderWorkerList() {
      const list = document.getElementById('workerList');
      list.replaceChildren();
      const pi = state.workersData.pi;
      const isZh = state.lang === 'zh';
      const workerStateBadgeClass = (st) => {
        if (st === 'ready') return 'ok';
        if (st === 'auth_missing' || st === 'degraded_fallback') return 'warn';
        return 'err';
      };
      const workerStateLabel = (st) => {
        const zhMap = {
          ready: '就绪 (ready)',
          degraded_fallback: '降级回退 (degraded_fallback)',
          unavailable: '不可用 (unavailable)',
          disabled: '已停用 (disabled)',
          binary_missing: '缺少可执行文件 (binary_missing)',
          env_missing: '缺少环境变量 (env_missing)',
          auth_missing: '未认证 (auth_missing)',
          auth_failed: '认证失效熔断 (auth_failed)',
          quota_exceeded: '配额耗尽冷却 (quota_exceeded)',
        };
        return (isZh && zhMap[st]) ? zhMap[st] : (st || 'unknown');
      };
      const inferenceModeLabel = (mode) => ({
        kdk_backend: isZh ? 'KDK 托管模型' : 'KDK-managed model',
        local_backend: isZh ? '本地 Backend' : 'Local Backend',
        self_managed_cloud: isZh ? '自有云端账号' : 'CLI-owned cloud account',
        unclassified_legacy: isZh ? '未分类兼容配置' : 'Unclassified legacy',
      }[mode] || mode || (isZh ? '未分类' : 'Unclassified'));
      const executionEvidenceLabel = (evidence) => ({
        verified: isZh ? '执行已实测' : 'Execution verified',
        reachable_unverified: isZh ? '仅预检未验真' : 'Pre-check only',
        unavailable: isZh ? '执行不可用' : 'Execution unavailable',
      }[evidence] || evidence);
      if (pi) {
        const piState = pi.state || (pi.available ? 'ready' : pi.fallbackEnabled ? 'degraded_fallback' : 'unavailable');
        const piCard = el('div', { class: 'group-card' });
        const piHead = el('div', { class: 'task-head' });
        piHead.appendChild(el('strong', {}, t('workerBuiltinPiTitle')));
        piHead.appendChild(
          el('span', { class: 'badge ' + workerStateBadgeClass(piState) }, workerStateLabel(piState))
        );
        piHead.appendChild(el('span', { class: 'badge accent' }, inferenceModeLabel('kdk_backend')));
        piCard.appendChild(piHead);
        piCard.appendChild(el('div', { class: 'run-id' }, piState === 'ready'
          ? (pi.resolvedPath || pi.binary)
          : (piState === 'degraded_fallback'
              ? (pi.binary + ' -> generic_agent (' + (isZh ? '建议安装 pi CLI 或保持自动回退' : 'install pi CLI or keep generic_agent fallback') + ')')
              : (pi.binary + ' (' + (isZh ? '未安装且已禁用自动回退' : 'not installed & fallback disabled') + ')'))));
        piCard.appendChild(el('div', { class: 'run-id' }, isZh
          ? '模型由 Role 绑定的 KDK Backend 提供；可为本地或云端，取决于 Backend.is_local。'
          : 'Inference uses the Role-bound KDK Backend; local/cloud locality follows Backend.is_local.'));
        list.appendChild(piCard);
      }

      const workers = state.workersData.workers || [];
      if (workers.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('workersEmptyList')));
        return;
      }
      for (const w of workers) {
        const wState = w.state || (w.available ? 'ready' : 'binary_missing');
        const card = el('div', {
          class: 'task-item' + (w.id === state.selectedWorkerId && state.workerFormMode === 'edit' ? ' active' : ''),
          onclick: () => {
            state.selectedWorkerId = w.id;
            state.workerFormMode = 'edit';
            state.workerDraftPreset = null;
            state.workerBanner = null;
            renderWorkerList();
            renderWorkerEditor();
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, w.title || w.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;flex-wrap:wrap;' });
        if (w.protocol === 'acp') {
          badges.appendChild(el('span', { class: 'badge accent' }, 'ACP'));
        }
        badges.appendChild(el('span', { class: 'badge accent' }, inferenceModeLabel(w.inference_mode)));
        badges.appendChild(el('span', {
          class: 'badge ' + (w.execution_verification_state === 'verified' ? 'ok' : 'warn'),
        }, executionEvidenceLabel(w.execution_verification_state)));
        badges.appendChild(
          el('span', { class: 'badge ' + workerStateBadgeClass(wState) }, workerStateLabel(wState))
        );
        badges.appendChild(
          el('span', { class: 'badge ' + (w.enabled ? 'accent' : 'err') }, w.enabled ? t('on') : t('off'))
        );
        head.appendChild(badges);
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, w.id + ' · ' + w.command + ' · ' + w.network_policy + (w.use_node_backend_proxy ? ' · proxy' : '')));
        if (wState !== 'ready' && (w.auth_hint || w.circuit_expires_at)) {
          const hintParts = [];
          if (w.auth_hint) hintParts.push(w.auth_hint);
          if (w.circuit_expires_at) {
            const secsLeft = Math.max(0, Math.ceil((Date.parse(w.circuit_expires_at) - Date.now()) / 1000));
            hintParts.push((isZh ? '冷却剩余 ' : 'Cooldown ') + String(secsLeft) + 's');
          }
          card.appendChild(el('div', { class: 'run-id', style: 'color:var(--warn,#d97706);margin-top:4px;' }, hintParts.join(' · ')));
        }
        list.appendChild(card);
      }
    }

    function renderWorkerEditor() {
      const titleEl = document.getElementById('workerEditorTitle');
      const subEl = document.getElementById('workerEditorSub');
      const actionsEl = document.getElementById('workerEditorActions');
      const body = document.getElementById('workerEditorBody');
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.workerBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.workerBanner.ok ? 'ok' : 'err') }, state.workerBanner.text)
        );
      }

      if (state.workerFormMode === 'none') {
        titleEl.textContent = t('workersManagerTitle');
        subEl.textContent = t('mcpConfigFile') + ': ' + (state.workersData.config_path || '~/.kestreldock/workers.yaml');
        body.appendChild(el('div', { class: 'empty' }, t('workersEmptyEditor')));
        return;
      }

      const isNew = state.workerFormMode === 'new';
      const existing = isNew ? null : (state.workersData.workers || []).find((x) => x.id === state.selectedWorkerId);
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('workersEmptyEditor')));
        return;
      }

      const preset = isNew ? state.workerDraftPreset : null;
      const initial = existing || (preset ? { id: preset.id, ...preset.config } : {
        id: '',
        title: '',
        enabled: true,
        description: '',
        command: '',
        args: ['{prompt}'],
        prompt_mode: 'arg',
        output_mode: 'text',
        inference_mode: '',
        network_policy: 'allow_egress',
        use_os_sandbox: false,
        fallback_to_builtin: true,
        fallback_on_error: false,
        timeout_seconds: 300,
      });

      titleEl.textContent = isNew ? t('workerCreateTitle') : t('workerEditTitle', { id: existing.id });
      subEl.textContent = t('mcpConfigFile') + ': ' + (state.workersData.config_path || '~/.kestreldock/workers.yaml');

      const mkSectionField = (parentGrid, label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        parentGrid.appendChild(d);
        return node;
      };

      const secBasic = el('div', { class: 'form-section' });
      secBasic.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
      const basicGrid = el('div', { class: 'form-grid' });
      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'claude_code' });
      if (!isNew) idInp.disabled = true;
      mkSectionField(basicGrid, t('lblWorkerId'), idInp);
      const titleInp = mkSectionField(basicGrid, t('lblWorkerTitle'), el('input', { type: 'text', value: initial.title || '', placeholder: 'Claude Code' }));
      const cmdInp = mkSectionField(basicGrid, t('lblWorkerCmd'), el('input', { type: 'text', value: initial.command || '', placeholder: 'claude' }));
      const timeoutInp = mkSectionField(basicGrid, t('lblTimeout'), el('input', { type: 'number', min: '10', max: '3600', value: String(initial.timeout_seconds || 300) }));
      const argsInp = mkSectionField(basicGrid, t('lblWorkerArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: '-p, --output-format, json, {prompt}' }), true);
      const descInp = mkSectionField(basicGrid, t('lblDescription'), el('input', { type: 'text', value: initial.description || '' }), true);
      secBasic.appendChild(basicGrid);
      body.appendChild(secBasic);

      const isZh = state.lang === 'zh';
      if (existing && existing.state && existing.state !== 'ready') {
        const fixParts = [
          (isZh ? '当前分层就绪状态：' : 'Layered readiness state: ') + existing.state,
          existing.auth_hint ? ((isZh ? '修复建议：' : 'Fix hint: ') + existing.auth_hint) : null,
          existing.circuit_expires_at ? ((isZh ? '冷却截止：' : 'Cooldown until: ') + existing.circuit_expires_at) : null,
        ].filter(Boolean);
        body.appendChild(el('div', { class: 'banner err' }, fixParts.join(' | ')));
      }

      const secInference = el('div', { class: 'form-section' });
      secInference.appendChild(el('div', { class: 'form-section-title' }, isZh ? '推理来源与模型依赖' : 'Inference Source & Model Dependency'));
      secInference.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:8px;' }, isZh
        ? '区分 KDK 托管、CLI 直连本地模型和 CLI 自有云端账号。新建 Worker 必须显式选择。'
        : 'Distinguish KDK-managed, direct local-Backend, and CLI-owned cloud inference. New Workers require an explicit choice.'));
      const inferenceGrid = el('div', { class: 'form-grid' });
      const inferenceModeSel = el('select', {});
      inferenceModeSel.appendChild(el('option', { value: '' }, isZh ? '请选择推理模式（必填）' : 'Select inference mode (required)'));
      inferenceModeSel.appendChild(el('option', { value: 'kdk_backend' }, isZh ? 'KDK 托管模型（本地或云端）' : 'KDK-managed model (local or cloud)'));
      inferenceModeSel.appendChild(el('option', { value: 'local_backend' }, isZh ? 'CLI + 本地 Backend' : 'CLI + local Backend'));
      inferenceModeSel.appendChild(el('option', { value: 'self_managed_cloud' }, isZh ? 'CLI 自有云端账号/订阅' : 'CLI-owned cloud account/subscription'));
      if (!isNew && initial.inference_mode === 'unclassified_legacy') {
        inferenceModeSel.appendChild(el('option', { value: 'unclassified_legacy' }, isZh ? '保留未分类兼容配置' : 'Keep unclassified legacy configuration'));
      }
      inferenceModeSel.value = initial.inference_mode || '';
      mkSectionField(inferenceGrid, isZh ? '推理模式 (inference_mode)' : 'Inference Mode', inferenceModeSel, true);

      const backendSel = el('select', {});
      const localBackends = ((backendsData && backendsData.backends) || []).filter((b) => b.is_local === true);
      backendSel.appendChild(el('option', { value: '' }, isZh ? '选择本地 Backend' : 'Select local Backend'));
      for (const b of localBackends) {
        backendSel.appendChild(el('option', { value: b.name }, b.name));
      }
      if (initial.backend && !localBackends.some((b) => b.name === initial.backend)) {
        backendSel.appendChild(el('option', { value: initial.backend }, initial.backend));
      }
      backendSel.value = initial.backend || '';
      const backendField = mkSectionField(inferenceGrid, isZh ? '本地 Backend (backend)' : 'Local Backend', backendSel);

      const modelSel = el('select', {});
      const modelField = mkSectionField(inferenceGrid, isZh ? '本地模型 (model_id)' : 'Local Model', modelSel);
      const updateModelOptions = () => {
        const selectedBackend = localBackends.find((b) => b.name === backendSel.value);
        const configured = selectedBackend && Array.isArray(selectedBackend.models)
          ? selectedBackend.models.filter((m) => m.enabled !== false).map((m) => m.id)
          : [];
        const discovered = selectedBackend && selectedBackend.health && Array.isArray(selectedBackend.health.models)
          ? selectedBackend.health.models
          : [];
        const modelIds = [...new Set([...configured, ...discovered])];
        modelSel.replaceChildren();
        modelSel.appendChild(el('option', { value: '' }, isZh ? '选择模型' : 'Select model'));
        if (initial.model_id && !modelIds.includes(initial.model_id)) modelIds.unshift(initial.model_id);
        for (const modelId of modelIds) modelSel.appendChild(el('option', { value: modelId }, modelId));
        modelSel.value = initial.model_id && modelIds.includes(initial.model_id) ? initial.model_id : '';
      };
      updateModelOptions();
      backendSel.addEventListener('change', updateModelOptions);
      secInference.appendChild(inferenceGrid);

      const secExec = el('div', { class: 'form-section' });
      secExec.appendChild(el('div', { class: 'form-section-title' }, t('secExecutionRuntime')));
      const execGrid = el('div', { class: 'form-grid' });

      const protoSel = el('select', {});
      protoSel.appendChild(el('option', { value: 'cli' }, 'cli (headless args/stdin)'));
      protoSel.appendChild(el('option', { value: 'acp' }, 'acp (unified stdio JSON-RPC)'));
      protoSel.value = initial.protocol || 'cli';
      mkSectionField(execGrid, isZh ? '执行协议 (P25.6)' : 'Execution Protocol (P25.6)', protoSel);

      const proxySel = el('select', {});
      proxySel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      proxySel.appendChild(el('option', { value: 'true' }, t('boolYes') + ' (127.0.0.1 loopbackProxy)'));
      proxySel.value = String(Boolean(initial.use_node_backend_proxy));
      mkSectionField(execGrid, isZh ? '走节点环回代理 (P25.3)' : 'Route via Node Loopback Proxy (P25.3)', proxySel);

      const promptModeSel = el('select', {});
      promptModeSel.appendChild(el('option', { value: 'arg' }, 'arg ({prompt})'));
      promptModeSel.appendChild(el('option', { value: 'stdin' }, 'stdin'));
      promptModeSel.value = initial.prompt_mode || 'arg';
      mkSectionField(execGrid, t('lblWorkerPromptMode'), promptModeSel);

      const outputModeSel = el('select', {});
      outputModeSel.appendChild(el('option', { value: 'text' }, 'text'));
      outputModeSel.appendChild(el('option', { value: 'claude_json' }, 'claude_json'));
      outputModeSel.appendChild(el('option', { value: 'codex_jsonl' }, 'codex_jsonl'));
      outputModeSel.value = initial.output_mode || 'text';
      mkSectionField(execGrid, t('lblWorkerOutputMode'), outputModeSel);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.value = initial.network_policy || 'allow_egress';
      mkSectionField(execGrid, t('lblMcpNetwork'), netSel);

      const applyInferenceMode = (resetTransport) => {
        const mode = inferenceModeSel.value;
        const isLocalBackend = mode === 'local_backend';
        backendField.hidden = !isLocalBackend;
        modelField.hidden = !isLocalBackend;
        proxySel.disabled = mode === 'kdk_backend' || mode === 'self_managed_cloud';
        netSel.disabled = mode === 'kdk_backend' || isLocalBackend || mode === 'self_managed_cloud';
        if (resetTransport && mode === 'kdk_backend') proxySel.value = 'true';
        if (resetTransport && mode === 'self_managed_cloud') proxySel.value = 'false';
        if (resetTransport && isLocalBackend) netSel.value = 'local_only';
        if (resetTransport && mode === 'self_managed_cloud') netSel.value = 'allow_egress';
      };
      inferenceModeSel.addEventListener('change', () => applyInferenceMode(true));
      applyInferenceMode(false);

      const sbSel = el('select', {});
      sbSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      sbSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      sbSel.value = String(Boolean(initial.use_os_sandbox));
      mkSectionField(execGrid, t('lblWorkerSandbox'), sbSel);

      const fbSel = el('select', {});
      fbSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      fbSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      fbSel.value = String(initial.fallback_to_builtin !== false);
      mkSectionField(execGrid, t('lblWorkerFallback'), fbSel);

      const fbErrSel = el('select', {});
      fbErrSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
      fbErrSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
      fbErrSel.value = String(Boolean(initial.fallback_on_error));
      mkSectionField(execGrid, t('lblWorkerFallbackOnError'), fbErrSel);

      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      mkSectionField(execGrid, t('lblMcpEnv'), envTa, true);

      secExec.appendChild(execGrid);
      body.appendChild(secInference);
      body.appendChild(secExec);

      // P25.2: Auth & Layered Readiness Probe (auth_check) form section
      const matchedPreset = (state.workersData.presets || []).find((p) => p.id === (initial.id || ''));
      const ac = initial.auth_check || {};
      const defaultAc = (!initial.auth_check && matchedPreset && matchedPreset.config && matchedPreset.config.auth_check)
        ? matchedPreset.config.auth_check
        : {};
      const secAuth = el('div', { class: 'form-section' });
      secAuth.appendChild(el('div', { class: 'form-section-title' }, isZh ? '认证与分层就绪探测 (P25.2 auth_check)' : 'Auth & Layered Readiness Probe (P25.2 auth_check)'));
      secAuth.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:8px;' },
        isZh
          ? '零 Token L2 就绪预检规则（全部留空则沿用内置预设或跳过 L2 校验）。数组项用逗号分隔。'
          : 'Zero-token L2 readiness pre-check rules (leave all blank to inherit preset defaults or skip L2). Separate list items with commas.',
      ));
      const authGrid = el('div', { class: 'form-grid' });
      const acpArgsInp = mkSectionField(
        authGrid,
        isZh ? 'ACP 握手参数 (acp_args)' : 'ACP Handshake Args (acp_args)',
        el('input', { type: 'text', value: (ac.acp_args || []).join(', '), placeholder: (defaultAc.acp_args || ['acp']).join(', ') }),
      );
      const acpTimeoutInp = mkSectionField(
        authGrid,
        isZh ? 'ACP 超时毫秒 (acp_timeout_ms)' : 'ACP Timeout ms (acp_timeout_ms)',
        el('input', { type: 'number', min: '500', max: '15000', value: ac.acp_timeout_ms ? String(ac.acp_timeout_ms) : '', placeholder: '5000' }),
      );
      const envAnyInp = mkSectionField(
        authGrid,
        isZh ? '凭据环境变量 (env_any)' : 'Credential Env Vars (env_any)',
        el('input', { type: 'text', value: (ac.env_any || []).join(', '), placeholder: (defaultAc.env_any || ['API_KEY']).join(', ') }),
      );
      const filesAnyInp = mkSectionField(
        authGrid,
        isZh ? '凭据文件路径 (files_any)' : 'Credential Files (files_any)',
        el('input', { type: 'text', value: (ac.files_any || []).join(', '), placeholder: (defaultAc.files_any || ['~/.config/tool/auth.json']).join(', ') }),
      );
      const statusCmdInp = mkSectionField(
        authGrid,
        isZh ? '只读状态子命令 (status_command)' : 'Read-Only Status Args (status_command)',
        el('input', { type: 'text', value: (ac.status_command || []).join(', '), placeholder: (defaultAc.status_command || ['auth', 'status']).join(', ') }),
      );
      const cacheTtlInp = mkSectionField(
        authGrid,
        isZh ? 'L2 缓存有效期毫秒 (cache_ttl_ms)' : 'L2 Cache TTL ms (cache_ttl_ms)',
        el('input', { type: 'number', min: '1000', max: '900000', value: ac.cache_ttl_ms ? String(ac.cache_ttl_ms) : '', placeholder: '300000' }),
      );
      const authHintInp = mkSectionField(
        authGrid,
        isZh ? '未认证修复提示 (auth_hint)' : 'Remediation Hint (auth_hint)',
        el('input', { type: 'text', value: ac.auth_hint || '', placeholder: defaultAc.auth_hint || "Run '<cli> login' or set API key" }),
        true,
      );
      secAuth.appendChild(authGrid);
      body.appendChild(secAuth);

      const parseCsvList = (raw) => String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
      const showWorkerValidationError = (text) => {
        state.workerBanner = { ok: false, text };
        let banner = body.querySelector('.banner.err');
        if (!banner) {
          banner = el('div', { class: 'banner err' });
          body.prepend(banner);
        }
        banner.textContent = text;
      };

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const targetId = idInp.value.trim();
            const selectedInferenceMode = inferenceModeSel.value;
            if (isNew && !['kdk_backend', 'local_backend', 'self_managed_cloud'].includes(selectedInferenceMode)) {
              showWorkerValidationError(isZh ? '新建 Worker 必须选择推理模式。' : 'Select an inference mode for the new Worker.');
              return;
            }
            if (selectedInferenceMode === 'local_backend' && (!backendSel.value || !modelSel.value)) {
              showWorkerValidationError(isZh ? '本地 Backend 模式必须选择 Backend 和模型。' : 'Select both Backend and model for local Backend mode.');
              return;
            }
            const builtAuthCheck = {};
            const acpArgsVal = parseCsvList(acpArgsInp.value);
            if (acpArgsVal.length > 0) builtAuthCheck.acp_args = acpArgsVal;
            const acpTimeoutNum = Number.parseInt(acpTimeoutInp.value, 10);
            if (Number.isFinite(acpTimeoutNum) && acpTimeoutNum >= 500) builtAuthCheck.acp_timeout_ms = acpTimeoutNum;
            const envAnyVal = parseCsvList(envAnyInp.value);
            if (envAnyVal.length > 0) builtAuthCheck.env_any = envAnyVal;
            const filesAnyVal = parseCsvList(filesAnyInp.value);
            if (filesAnyVal.length > 0) builtAuthCheck.files_any = filesAnyVal;
            const statusCmdVal = parseCsvList(statusCmdInp.value);
            if (statusCmdVal.length > 0) builtAuthCheck.status_command = statusCmdVal;
            const cacheTtlNum = Number.parseInt(cacheTtlInp.value, 10);
            if (Number.isFinite(cacheTtlNum) && cacheTtlNum >= 1000) builtAuthCheck.cache_ttl_ms = cacheTtlNum;
            if (authHintInp.value.trim()) builtAuthCheck.auth_hint = authHintInp.value.trim();

            const payload = {
              title: titleInp.value.trim() || targetId,
              enabled: existing ? existing.enabled : true,
              description: descInp.value.trim(),
              command: cmdInp.value.trim(),
              args: argsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
              protocol: protoSel.value,
              ...(['kdk_backend', 'local_backend', 'self_managed_cloud'].includes(selectedInferenceMode)
                ? { inference_mode: selectedInferenceMode }
                : {}),
              ...(selectedInferenceMode === 'local_backend'
                ? { backend: backendSel.value, model_id: modelSel.value }
                : { backend: null, model_id: null }),
              use_node_backend_proxy: proxySel.value === 'true',
              prompt_mode: promptModeSel.value,
              output_mode: outputModeSel.value,
              network_policy: netSel.value,
              use_os_sandbox: sbSel.value === 'true',
              fallback_to_builtin: fbSel.value === 'true',
              fallback_on_error: fbErrSel.value === 'true',
              timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 300,
              env: parseKvLines(envTa.value, '='),
              auth_check: Object.keys(builtAuthCheck).length > 0 ? builtAuthCheck : null,
            };
            const res = await fetch('/api/workers/' + encodeURIComponent(targetId), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.workerBanner = { ok: false, text: data.error ? data.error.message : t('msgSaveFailed') };
              renderWorkerEditor();
              return;
            }
            state.selectedWorkerId = data.worker.id;
            state.workerFormMode = 'edit';
            state.workerDraftPreset = null;
            state.workerBanner = { ok: true, text: t('workerSaved', { id: data.worker.id }) };
            await fetchWorkers();
          },
        }, t('btnSaveWorker'))
      );

      if (existing) {
        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              state.workerBanner = { ok: true, text: t('workerTesting') };
              renderWorkerEditor();
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
              const data = await res.json();
              if (res.ok && data.ok) {
                const acpMeta = data.acp && data.acp.defaultModel ? (' · ACP model=' + data.acp.defaultModel) : '';
                state.workerBanner = { ok: true, text: t('workerTestOk', { path: data.resolvedPath, ver: (data.versionOutput || 'OK') + acpMeta }) };
              } else {
                const stTag = data.state ? ('[' + data.state + '] ') : '';
                state.workerBanner = { ok: false, text: t('workerTestFail', { err: stTag + (data.error || data.authHint || ('HTTP ' + res.status)) }) };
              }
              await fetchWorkers();
            },
          }, t('btnTestWorker') + ' (L1/L2)')
        );

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              state.workerBanner = { ok: true, text: isZh ? '正在执行 L3 端到端冒烟测试...' : 'Running L3 live smoke test...' };
              renderWorkerEditor();
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ live: true }),
              });
              const data = await res.json();
              if (res.ok && data.ok && data.liveOk) {
                state.workerBanner = {
                  ok: true,
                  text: (isZh ? 'L3 实测通过 (' : 'L3 Live OK (') + String(data.liveLatencyMs || 0) + 'ms): ' + String(data.liveOutputPreview || 'OK'),
                };
              } else {
                const stTag = data.state ? ('[' + data.state + '] ') : '';
                state.workerBanner = {
                  ok: false,
                  text: (isZh ? 'L3 实测失败：' : 'L3 Live Failed: ') + stTag + String(data.error || data.authHint || ('HTTP ' + res.status)),
                };
              }
              await fetchWorkers();
            },
          }, isZh ? '实测冒烟 (L3 Live)' : 'Live Smoke Test (L3)')
        );

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              if (res.ok) {
                state.workerBanner = { ok: true, text: (existing.enabled ? t('msgDisabled') : t('msgEnabled')) + existing.id };
                await fetchWorkers();
              }
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );

        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteWorker', { id: existing.id }))) return;
              const res = await fetch('/api/workers/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              if (res.ok) {
                state.selectedWorkerId = null;
                state.workerFormMode = 'none';
                state.workerBanner = { ok: true, text: t('workerDeleted', { id: existing.id }) };
                await fetchWorkers();
              }
            },
          }, t('btnDeleteWorker'))
        );

        // P20.4: Bulk bind/unbind worker to Role Groups or individual Roles
        const bindCard = el('div', { class: 'form-section' });
        bindCard.appendChild(el('div', { class: 'form-section-title' }, t('workerBindTitle')));
        bindCard.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:10px;' }, t('workerBindHint')));

        const groupsList = (state.groupsData && state.groupsData.groups) ? state.groupsData.groups : [];
        const groupChecks = [];
        const roleChecks = [];

        if (groupsList.length > 0) {
          bindCard.appendChild(el('div', { style: 'font-size:12px;font-weight:600;margin:6px 0 4px' }, t('workerBindGroups')));
          const grpWrap = el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px' });
          for (const g of groupsList) {
            const cb = el('input', { type: 'checkbox', value: g.id });
            const isBound = Array.isArray(g.default_allowed_workers) && g.default_allowed_workers.includes(existing.id);
            const lbl = el('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:3px 8px;border:1px solid var(--border);border-radius:6px;cursor:pointer' });
            lbl.appendChild(cb);
            lbl.appendChild(document.createTextNode(g.id + (isBound ? ' ✓' : '')));
            grpWrap.appendChild(lbl);
            groupChecks.push(cb);
          }
          bindCard.appendChild(grpWrap);

          bindCard.appendChild(el('div', { style: 'font-size:12px;font-weight:600;margin:6px 0 4px' }, t('workerBindRoles')));
          const roleWrap = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;max-height:140px;overflow-y:auto;margin-bottom:8px' });
          for (const g of groupsList) {
            for (const r of g.roles || []) {
              const cb = el('input', { type: 'checkbox', value: r.id });
              const isBound = Array.isArray(r.allowed_workers) && r.allowed_workers.includes(existing.id);
              const lbl = el('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border:1px solid var(--border);border-radius:6px;cursor:pointer' });
              lbl.appendChild(cb);
              lbl.appendChild(document.createTextNode(r.id + (isBound ? ' ✓' : '')));
              roleWrap.appendChild(lbl);
              roleChecks.push(cb);
            }
          }
          bindCard.appendChild(roleWrap);
        }

        const setDefaultCb = el('input', { type: 'checkbox' });
        const setDefaultLbl = el('label', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;margin-bottom:10px;cursor:pointer' });
        setDefaultLbl.appendChild(setDefaultCb);
        setDefaultLbl.appendChild(document.createTextNode(t('workerBindSetDefault')));
        bindCard.appendChild(setDefaultLbl);

        const runBulkBind = async (unbind) => {
          const selectedGroups = groupChecks.filter((c) => c.checked).map((c) => c.value);
          const selectedRoles = roleChecks.filter((c) => c.checked).map((c) => c.value);
          if (selectedGroups.length === 0 && selectedRoles.length === 0) {
            state.workerBanner = { ok: false, text: t('workerBindSelectTarget') };
            renderWorkerEditor();
            return;
          }
          const res = await fetch('/api/workers/' + encodeURIComponent(existing.id) + '/bind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              groups: selectedGroups,
              roles: selectedRoles,
              set_default: !!setDefaultCb.checked,
              unbind: !!unbind,
            }),
          });
          const data = await res.json();
          if (res.ok) {
            const count = (data.updated_groups || []).length + (data.updated_roles || []).length;
            state.workerBanner = {
              ok: true,
              text: t(unbind ? 'workerUnboundOk' : 'workerBoundOk', { id: existing.id, count: String(count) }),
            };
            await fetchGroups();
            renderWorkerEditor();
          } else {
            state.workerBanner = {
              ok: false,
              text: t('workerBindFailed', { err: (data.error && data.error.message) || ('HTTP ' + res.status) }),
            };
            renderWorkerEditor();
          }
        };

        const bindBtns = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
        bindBtns.appendChild(el('button', { class: 'primary', onclick: () => runBulkBind(false) }, t('btnBindWorker')));
        bindBtns.appendChild(el('button', { onclick: () => runBulkBind(true) }, t('btnUnbindWorker')));
        bindCard.appendChild(bindBtns);
        body.appendChild(bindCard);
      }
    }

    async function fetchMcpServers() {
      const res = await fetch('/api/mcp-servers');
      if (res.ok) {
        state.mcpData = await res.json();
        renderMcpPresets();
        renderMcpList();
        renderMcpEditor();
      }
    }

    function parseKvLines(text, sep) {
      const out = {};
      for (const line of String(text || '').split('\\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf(sep);
        if (idx <= 0) continue;
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim();
        if (k) out[k] = v;
      }
      return out;
    }

    function formatKvLines(obj, sep) {
      if (!obj) return '';
      return Object.entries(obj).map(([k, v]) => k + sep + v).join('\\n');
    }

    function renderMcpPresets() {
      const bar = document.getElementById('mcpPresetBar');
      bar.replaceChildren();
      bar.appendChild(el('span', { class: 'run-id', style: 'align-self:center;margin-right:4px;' }, t('mcpPresetHint')));
      for (const p of state.mcpData.presets || []) {
        bar.appendChild(
          el('button', {
            class: 'preset-chip',
            title: p.description,
            onclick: () => {
              state.mcpFormMode = 'new';
              state.selectedMcpId = null;
              state.mcpDraftPreset = p;
              state.mcpBanner = null;
              renderMcpList();
              renderMcpEditor();
            },
          }, '+ [' + p.category + '] ' + p.title)
        );
      }
    }

    function renderMcpList() {
      const list = document.getElementById('mcpList');
      list.replaceChildren();
      const servers = state.mcpData.servers || [];
      if (servers.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('mcpEmptyList')));
        return;
      }
      for (const s of servers) {
        const card = el('div', {
          class: 'task-item' + (s.id === state.selectedMcpId && state.mcpFormMode === 'edit' ? ' active' : ''),
          onclick: () => {
            state.selectedMcpId = s.id;
            state.mcpFormMode = 'edit';
            state.mcpDraftPreset = null;
            state.mcpBanner = null;
            renderMcpList();
            renderMcpEditor();
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, s.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;' });
        badges.appendChild(
          el('span', { class: 'badge ' + (s.network_policy === 'local_only' ? 'accent' : 'warn') }, s.network_policy)
        );
        badges.appendChild(
          el('span', { class: 'badge ' + (s.enabled ? 'ok' : 'err') }, s.enabled ? t('on') : t('off'))
        );
        head.appendChild(badges);
        card.appendChild(head);
        const endpoint = s.transport === 'stdio'
          ? (s.command || '') + ' ' + (s.args || []).join(' ')
          : (s.url || '');
        card.appendChild(
          el('div', { class: 'run-id' }, s.transport + ' · conc=' + s.max_concurrency + ' · ' + t('mcpToolCount', { count: s.discovered_tool_count || 0 }))
        );
        card.appendChild(el('div', { class: 'task-summary' }, endpoint.trim() || s.description || '-'));
        list.appendChild(card);
      }
    }

    function renderMcpEditor() {
      const titleEl = document.getElementById('mcpEditorTitle');
      const subEl = document.getElementById('mcpEditorSub');
      const actionsEl = document.getElementById('mcpEditorActions');
      const body = document.getElementById('mcpEditorBody');
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.mcpBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.mcpBanner.ok ? 'ok' : 'err') }, state.mcpBanner.text)
        );
      }

      if (state.mcpFormMode === 'none') {
        titleEl.textContent = t('mcpManagerTitle');
        subEl.textContent = t('mcpConfigFile') + ': ' + (state.mcpData.config_path || '~/.kestreldock/mcp_servers.yaml');
        body.appendChild(el('div', { class: 'empty' }, t('mcpEmptyEditor')));
        return;
      }

      const isNew = state.mcpFormMode === 'new';
      const existing = isNew ? null : (state.mcpData.servers || []).find((x) => x.id === state.selectedMcpId);
      if (!isNew && !existing) {
        body.appendChild(el('div', { class: 'empty' }, t('mcpEmptyEditor')));
        return;
      }

      const preset = isNew ? state.mcpDraftPreset : null;
      const initial = existing || (preset ? { id: preset.id, ...preset.config } : {
        id: '',
        enabled: true,
        transport: 'stdio',
        description: '',
        command: 'npx',
        args: [],
        network_policy: 'local_only',
        max_concurrency: 2,
        tool_timeout_seconds: 180,
        idle_ttl_seconds: 600,
      });

      titleEl.textContent = isNew ? t('mcpCreateTitle') : t('mcpEditTitle', { id: existing.id });
      subEl.textContent = t('mcpConfigFile') + ': ' + (state.mcpData.config_path || '~/.kestreldock/mcp_servers.yaml');

      const mkMcpField = (parentGrid, label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        parentGrid.appendChild(d);
        return node;
      };

      const secMain = el('div', { class: 'form-section' });
      secMain.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
      const grid = el('div', { class: 'form-grid' });

      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'blender' });
      if (!isNew) idInp.disabled = true;
      mkMcpField(grid, t('lblMcpId'), idInp);

      const transportSel = el('select', {});
      transportSel.appendChild(el('option', { value: 'stdio' }, state.lang === 'zh' ? 'stdio（本地命令）' : 'stdio (local command)'));
      transportSel.appendChild(el('option', { value: 'streamable_http' }, state.lang === 'zh' ? 'streamable_http（远端 URL）' : 'streamable_http (remote URL)'));
      transportSel.value = initial.transport || 'stdio';
      mkMcpField(grid, t('lblMcpTransport'), transportSel);

      const descInp = el('input', { type: 'text', value: initial.description || '' });
      mkMcpField(grid, t('lblDescription'), descInp, true);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.value = initial.network_policy || 'local_only';
      mkMcpField(grid, t('lblMcpNetwork'), netSel);

      const concInp = el('input', { type: 'number', min: '1', max: '32', value: String(initial.max_concurrency || 2) });
      mkMcpField(grid, t('lblMcpConcurrency'), concInp);

      const timeoutInp = el('input', { type: 'number', min: '5', max: '3600', value: String(initial.tool_timeout_seconds || 180) });
      mkMcpField(grid, t('lblMcpTimeout'), timeoutInp);

      const ttlInp = el('input', { type: 'number', min: '10', max: '86400', value: String(initial.idle_ttl_seconds || 600) });
      mkMcpField(grid, t('lblMcpIdleTtl'), ttlInp);

      secMain.appendChild(grid);
      body.appendChild(secMain);

      const stdioCard = el('div', { class: 'form-section' });
      stdioCard.appendChild(el('div', { class: 'form-section-title' }, t('secStdioTransport')));
      const stdioSection = el('div', { class: 'form-grid' });
      const cmdInp = mkMcpField(stdioSection, t('lblMcpCommand'), el('input', { type: 'text', value: initial.command || '', placeholder: 'uvx' }));
      const argsInp = mkMcpField(stdioSection, t('lblMcpArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: 'blender-mcp' }));
      const cwdInp = mkMcpField(stdioSection, t('lblMcpCwd'), el('input', { type: 'text', value: initial.cwd || '' }), true);
      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      mkMcpField(stdioSection, t('lblMcpEnv'), envTa, true);
      stdioCard.appendChild(stdioSection);
      body.appendChild(stdioCard);

      const httpCard = el('div', { class: 'form-section' });
      httpCard.appendChild(el('div', { class: 'form-section-title' }, t('secHttpTransport')));
      const httpSection = el('div', { class: 'form-grid' });
      const urlInp = mkMcpField(httpSection, t('lblMcpUrl'), el('input', { type: 'text', value: initial.url || '', placeholder: 'https://your-mcp-endpoint/mcp' }), true);
      const hdrTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      hdrTa.value = formatKvLines(initial.headers, ': ');
      mkMcpField(httpSection, t('lblMcpHeaders'), hdrTa, true);
      httpCard.appendChild(httpSection);
      body.appendChild(httpCard);

      const syncTransportVis = () => {
        const isStdio = transportSel.value === 'stdio';
        stdioCard.style.display = isStdio ? 'block' : 'none';
        httpCard.style.display = isStdio ? 'none' : 'block';
      };
      transportSel.addEventListener('change', syncTransportVis);
      syncTransportVis();

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const targetId = idInp.value.trim();
            const isStdio = transportSel.value === 'stdio';
            const payload = {
              enabled: existing ? existing.enabled : true,
              transport: transportSel.value,
              description: descInp.value.trim(),
              network_policy: netSel.value,
              max_concurrency: Number.parseInt(concInp.value, 10) || 2,
              tool_timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 180,
              idle_ttl_seconds: Number.parseInt(ttlInp.value, 10) || 600,
              ...(isStdio
                ? {
                    command: cmdInp.value.trim(),
                    args: argsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                    cwd: cwdInp.value.trim() || undefined,
                    env: parseKvLines(envTa.value, '='),
                  }
                : {
                    url: urlInp.value.trim(),
                    headers: parseKvLines(hdrTa.value, ':'),
                  }),
            };
            const res = await fetch('/api/mcp-servers/' + encodeURIComponent(targetId), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) {
              state.mcpBanner = { ok: false, text: data.error ? data.error.message : t('msgSaveFailed') };
              renderMcpEditor();
              return;
            }
            state.selectedMcpId = data.server.id;
            state.mcpFormMode = 'edit';
            state.mcpDraftPreset = null;
            state.mcpBanner = { ok: true, text: t('mcpSaved', { id: data.server.id }) };
            await fetchMcpServers();
          },
        }, t('btnSaveMcp'))
      );

      if (existing) {
        const testBtn = el('button', {
          onclick: async () => {
            state.mcpTestingId = existing.id;
            state.mcpBanner = { ok: true, text: t('mcpTesting') };
            renderMcpEditor();
            const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id) + '/test', { method: 'POST' });
            const data = await res.json();
            state.mcpTestingId = null;
            if (res.ok && data.ok) {
              state.mcpBanner = { ok: true, text: t('mcpTestOk', { ms: data.latencyMs, count: (data.tools || []).length }) };
            } else {
              state.mcpBanner = { ok: false, text: t('mcpTestFail', { err: data.error || ('HTTP ' + res.status) }) };
            }
            await fetchMcpServers();
          },
        }, state.mcpTestingId === existing.id ? t('mcpTesting') : t('btnTestMcp'));
        if (state.mcpTestingId === existing.id) testBtn.disabled = true;
        actionsEl.appendChild(testBtn);

        actionsEl.appendChild(
          el('button', {
            onclick: async () => {
              const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !existing.enabled }),
              });
              if (res.ok) {
                state.mcpBanner = { ok: true, text: (existing.enabled ? t('msgDisabled') : t('msgEnabled')) + existing.id };
                await fetchMcpServers();
              }
            },
          }, existing.enabled ? t('btnDisable') : t('btnEnable'))
        );

        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteMcp', { id: existing.id }))) return;
              const res = await fetch('/api/mcp-servers/' + encodeURIComponent(existing.id), { method: 'DELETE' });
              if (res.ok) {
                state.selectedMcpId = null;
                state.mcpFormMode = 'none';
                state.mcpBanner = { ok: true, text: t('mcpDeleted', { id: existing.id }) };
                await fetchMcpServers();
              }
            },
          }, t('btnDeleteMcp'))
        );

        // Discovered tools preview
        const tools = existing.cached_tools || [];
        const toolsSec = el('div', { class: 'mcp-bind-box' });
        toolsSec.appendChild(el('strong', {}, t('mcpDiscoveredTools', { count: tools.length })));
        if (tools.length === 0) {
          toolsSec.appendChild(el('div', { class: 'run-id', style: 'margin-top:6px;' }, t('mcpNoDiscoveredTools')));
        } else {
          const tGrid = el('div', { class: 'mcp-tool-list' });
          for (const tool of tools) {
            const card = el('div', { class: 'mcp-tool-item' });
            card.appendChild(el('div', { class: 'mcp-tool-name' }, tool.name));
            if (tool.description) {
              card.appendChild(el('div', { class: 'mcp-tool-desc' }, tool.description));
            }
            tGrid.appendChild(card);
          }
          toolsSec.appendChild(tGrid);
        }
        body.appendChild(toolsSec);
      }
    }

    function findRoleById(roleId) {
      for (const g of state.groupsData.groups || []) {
        for (const r of g.roles || []) {
          if (r.id === roleId) return r;
        }
      }
      return null;
    }

    function renderGroupList() {
      const list = document.getElementById('groupList');
      list.replaceChildren();
      const groups = state.groupsData.groups || [];
      if (groups.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('noGroupsFound')));
        return;
      }

      for (const g of groups) {
        const card = el('div', { class: 'group-card' });
        const head = el('div', { class: 'group-head' });
        const titleWrap = el('div');
        titleWrap.appendChild(el('strong', {}, g.title));
        titleWrap.appendChild(el('div', { class: 'run-id' }, g.id + ' · ' + tMap('sourceLabels', g.source)));

        const controls = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
        controls.appendChild(
          el('button', {
            class: g.enabled ? 'primary' : '',
            onclick: () => toggleGroup(g.id, !g.enabled),
          }, g.enabled ? t('on') : t('off'))
        );
        if (g.source === 'user') {
          controls.appendChild(
            el('button', {
              class: 'danger',
              onclick: () => deleteGroup(g.id),
            }, t('del'))
          );
        }
        head.appendChild(titleWrap);
        head.appendChild(controls);
        card.appendChild(head);

        for (const r of g.roles || []) {
          const row = el('div', {
            class: 'role-row' + (r.id === state.selectedRoleId && state.roleFormMode === 'edit_role' ? ' active' : ''),
            onclick: () => {
              state.selectedRoleId = r.id;
              state.roleFormMode = 'edit_role';
              state.roleBanner = null;
              renderGroupList();
              renderRoleEditor();
            },
          });
          const left = el('div');
          left.appendChild(el('div', {}, r.name));
          left.appendChild(el('div', { class: 'run-id' }, r.adapter + (r.capability ? ' · ' + r.capability : '')));
          const right = el('div', { style: 'display:flex;gap:4px;' });
          if (r.source !== 'builtin') {
            right.appendChild(el('span', { class: 'badge purple' }, tMap('sourceLabels', r.source)));
          }
          right.appendChild(
            el('span', { class: 'badge ' + (r.effectiveEnabled ? 'ok' : 'err') }, r.effectiveEnabled ? t('on') : t('off'))
          );
          row.appendChild(left);
          row.appendChild(right);
          card.appendChild(row);
        }
        list.appendChild(card);
      }
    }

    function renderRoleEditor() {
      const titleEl = document.getElementById('roleEditorTitle');
      const subEl = document.getElementById('roleEditorSub');
      const actionsEl = document.getElementById('roleEditorActions');
      const body = document.getElementById('roleEditorBody');
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.roleBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.roleBanner.ok ? 'ok' : 'err') }, state.roleBanner.text)
        );
      }

      if (state.roleFormMode === 'new_group') {
        titleEl.textContent = t('createGroupTitle');
        subEl.textContent = t('savedIn') + ': ' + (state.groupsData.user_roles_dir || '~/.kestreldock/roles');
        const sec = el('div', { class: 'form-section' });
        sec.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const grid = el('div', { class: 'form-grid' });

        const fId = el('div', { class: 'field' });
        fId.appendChild(el('label', {}, t('lblGroupId')));
        const inpId = el('input', { type: 'text', id: 'ngId', placeholder: 'marketing' });
        fId.appendChild(inpId);

        const fTitle = el('div', { class: 'field' });
        fTitle.appendChild(el('label', {}, t('lblDisplayTitle')));
        const inpTitle = el('input', { type: 'text', id: 'ngTitle', placeholder: state.lang === 'zh' ? '市场营销 (Marketing)' : 'Marketing' });
        fTitle.appendChild(inpTitle);

        const fDesc = el('div', { class: 'field field-full' });
        fDesc.appendChild(el('label', {}, t('lblDescription')));
        const inpDesc = el('input', { type: 'text', id: 'ngDesc', placeholder: state.lang === 'zh' ? '描述该分组的业务范围与用途' : 'Campaign ideas, positioning & messaging' });
        fDesc.appendChild(inpDesc);

        grid.appendChild(fId);
        grid.appendChild(fTitle);
        grid.appendChild(fDesc);
        sec.appendChild(grid);
        body.appendChild(sec);

        actionsEl.appendChild(
          el('button', {
            class: 'primary',
            onclick: async () => {
              const res = await fetch('/api/groups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  id: inpId.value.trim(),
                  title: inpTitle.value.trim(),
                  description: inpDesc.value.trim(),
                }),
              });
              const data = await res.json();
              if (!res.ok) {
                state.roleBanner = { ok: false, text: data.error ? data.error.message : t('msgFailed') };
                renderRoleEditor();
                return;
              }
              state.roleBanner = { ok: true, text: t('msgCreatedGroup') + data.group.id };
              state.roleFormMode = 'none';
              await fetchGroups();
            },
          }, t('btnCreateGroup'))
        );
        return;
      }

      if (state.roleFormMode === 'new_role' || state.roleFormMode === 'edit_role') {
        const isNew = state.roleFormMode === 'new_role';
        const role = isNew ? null : findRoleById(state.selectedRoleId);
        if (!isNew && !role) {
          body.appendChild(el('div', { class: 'empty' }, t('roleNotFound')));
          return;
        }

        const dir = state.groupsData.user_roles_dir || '~/.kestreldock/roles';
        titleEl.textContent = isNew ? t('createRoleTitle') : role.id + ' (' + tMap('sourceLabels', role.source) + ')';
        subEl.textContent = isNew ? t('newRoleSub', { dir }) : t('editRoleSub', { dir });

        const mkRoleField = (parentGrid, label, inputNode, fullWidth = false) => {
          const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
          d.appendChild(el('label', {}, label));
          d.appendChild(inputNode);
          parentGrid.appendChild(d);
          return inputNode;
        };

        const secBasic = el('div', { class: 'form-section' });
        secBasic.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const basicGrid = el('div', { class: 'form-grid' });

        const groupSel = el('select', {});
        for (const g of state.groupsData.groups || []) {
          groupSel.appendChild(el('option', { value: g.id }, g.id + ' (' + g.title + ')'));
        }
        if (role) {
          groupSel.value = role.group;
          groupSel.disabled = true;
        }
        mkRoleField(basicGrid, t('lblGroup'), groupSel);

        const nameInp = el('input', { type: 'text', value: role ? role.name : '', placeholder: 'script_writer' });
        if (role) nameInp.disabled = true;
        mkRoleField(basicGrid, t('lblRoleName'), nameInp);

        const descInp = el('input', { type: 'text', value: role ? role.description : '', placeholder: state.lang === 'zh' ? '描述该角色的核心职责' : 'What this role does' });
        mkRoleField(basicGrid, t('lblDescription'), descInp, true);
        secBasic.appendChild(basicGrid);
        body.appendChild(secBasic);

        const secExec = el('div', { class: 'form-section' });
        secExec.appendChild(el('div', { class: 'form-section-title' }, t('secExecutionRuntime')));
        const execGrid = el('div', { class: 'form-grid' });

        const adapterSel = el('select', {});
        for (const a of ['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage']) {
          adapterSel.appendChild(el('option', { value: a }, a));
        }
        adapterSel.value = role ? role.adapter : 'pi_worker';
        mkRoleField(execGrid, t('lblAdapter'), adapterSel);

        const workerIdSel = el('select', {});
        const extWorkers = state.workersData.workers || [];
        if (extWorkers.length === 0) {
          workerIdSel.appendChild(el('option', { value: '' }, t('workerNoneConfigured')));
        } else {
          for (const w of extWorkers) {
            workerIdSel.appendChild(
              el('option', { value: w.id }, w.id + ' (' + w.command + ' · ' + w.network_policy + ')')
            );
          }
        }
        if (role && role.worker_id) workerIdSel.value = role.worker_id;
        const workerIdField = el('div', { class: 'field' });
        workerIdField.appendChild(el('label', {}, t('lblRoleWorkerId')));
        workerIdField.appendChild(workerIdSel);
        execGrid.appendChild(workerIdField);
        const syncWorkerFieldVis = () => {
          workerIdField.style.display = adapterSel.value === 'cli_worker' ? 'flex' : 'none';
        };
        adapterSel.addEventListener('change', syncWorkerFieldVis);
        syncWorkerFieldVis();

        const capSel = el('select', {});
        capSel.appendChild(el('option', { value: '' }, t('capNone')));
        const capBindings = (backendsData && backendsData.capability_bindings) || {};
        for (const c of state.groupsData.capabilities || ['general_research', 'coding_fast', 'coding_deep', 'vision_inspect']) {
          const bnd = capBindings[c];
          const suffix = bnd && bnd.backend && bnd.model_id ? ('  [' + bnd.backend + ' · ' + bnd.model_id + ']') : '';
          capSel.appendChild(el('option', { value: c }, c + suffix));
        }
        capSel.value = role && role.capability ? role.capability : (isNew ? 'general_research' : '');
        const capField = el('div', { class: 'field' });
        const capLabelRow = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;' });
        capLabelRow.appendChild(el('label', {}, t('lblCapability')));
        capLabelRow.appendChild(
          el('button', {
            type: 'button',
            class: 'wf-mini-btn',
            onclick: () => {
              backendsSubMode = 'bindings';
              switchView('backends');
            },
          }, t('roleOpenBindingsBtn'))
        );
        capField.appendChild(capLabelRow);
        capField.appendChild(capSel);
        execGrid.appendChild(capField);

        const timeoutInp = el('input', { type: 'number', value: String(role ? role.timeout_seconds : 240) });
        mkRoleField(execGrid, t('lblTimeout'), timeoutInp);

        const turnsInp = el('input', { type: 'number', value: String(role ? role.max_turns : 4) });
        mkRoleField(execGrid, t('lblMaxTurns'), turnsInp);

        const queuePriorityInp = el('input', {
          type: 'number', min: '-10', max: '10', step: '1',
          value: String(role ? (role.queue_priority ?? 0) : 0),
        });
        mkRoleField(execGrid, t('lblQueuePriority'), queuePriorityInp);

        const maxConcurrentInp = el('input', {
          type: 'number', min: '1', max: '64', step: '1',
          value: role && role.max_concurrent_tasks != null ? String(role.max_concurrent_tasks) : '',
          placeholder: '—',
        });
        mkRoleField(execGrid, t('lblMaxConcurrentTasks'), maxConcurrentInp);
        secExec.appendChild(execGrid);
        body.appendChild(secExec);

        const secSec = el('div', { class: 'form-section' });
        secSec.appendChild(el('div', { class: 'form-section-title' }, t('secSecurityPolicy')));
        const secGrid = el('div', { class: 'form-grid' });

        const policySel = el('select', {});
        policySel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
        policySel.appendChild(el('option', { value: 'cloud_allowed' }, 'cloud_allowed'));
        policySel.value = role ? role.data_policy : 'local_only';
        mkRoleField(secGrid, t('lblDataPolicy'), policySel);

        const sbSel = el('select', {});
        for (const s of ['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net']) {
          sbSel.appendChild(el('option', { value: s }, s));
        }
        sbSel.value = role ? role.sandbox_profile : 'readonly_local_only';
        mkRoleField(secGrid, t('lblSandboxProfile'), sbSel);

        const waSel = el('select', {});
        for (const w of ['none', 'artifacts_only', 'workspace_direct', 'isolated_worktree']) {
          waSel.appendChild(el('option', { value: w }, w));
        }
        waSel.value = role ? role.write_access : 'artifacts_only';
        mkRoleField(secGrid, t('lblWriteAccess'), waSel);

        const permissionSel = el('select', {});
        for (const p of ['read', 'write', 'execute', 'deploy', 'admin']) {
          permissionSel.appendChild(el('option', { value: p }, p));
        }
        permissionSel.value = role ? (role.permission_tier || 'read') : 'read';
        mkRoleField(secGrid, t('lblPermissionTier'), permissionSel);

        const toolsInp = el('input', { type: 'text', value: role ? (role.tools || []).join(', ') : 'read' });
        mkRoleField(secGrid, t('lblTools'), toolsInp, true);
        secSec.appendChild(secGrid);
        body.appendChild(secSec);

        // External MCP Tool Allowlist Picker
        const mcpBox = el('div', { class: 'mcp-bind-box' });
        mcpBox.appendChild(el('strong', {}, t('roleMcpSectionTitle')));
        mcpBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:3px;' }, t('roleMcpSectionHint')));

        const configuredServers = state.mcpData.servers || [];
        const existingBindingsMap = new Map();
        for (const b of (role && role.mcp_tools) || []) {
          existingBindingsMap.set(b.server, new Set(b.allow || []));
        }
        const mcpBindingControls = [];

        if (configuredServers.length === 0) {
          mcpBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:8px;' }, t('roleMcpNoneConfigured')));
        } else {
          for (const srv of configuredServers) {
            const card = el('div', { class: 'mcp-bind-card' });
            const head = el('div', { class: 'mcp-bind-head' });
            const leftHead = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
            leftHead.appendChild(el('strong', {}, srv.id));
            leftHead.appendChild(
              el('span', { class: 'badge ' + (srv.network_policy === 'local_only' ? 'accent' : 'warn') }, srv.network_policy)
            );
            if (!srv.enabled) {
              leftHead.appendChild(el('span', { class: 'badge err' }, t('off')));
            }
            head.appendChild(leftHead);
            const policyWarnBadge = el('span', { class: 'badge err', style: 'display:none;' }, t('roleMcpRequiresCloud'));
            head.appendChild(policyWarnBadge);
            card.appendChild(head);

            const boundSet = existingBindingsMap.get(srv.id) || new Set();
            const discovered = srv.cached_tools || [];
            const discoveredNames = new Set(discovered.map((d) => d.name));
            const checkboxes = [];

            if (discovered.length > 0) {
              const checksWrap = el('div', { class: 'tool-checks' });
              for (const dt of discovered) {
                const lbl = el('label', { class: 'tool-check', title: dt.description || dt.name });
                const cb = el('input', { type: 'checkbox' });
                cb.checked = boundSet.has(dt.name) || boundSet.has('*');
                lbl.appendChild(cb);
                lbl.appendChild(document.createTextNode(dt.name));
                checksWrap.appendChild(lbl);
                checkboxes.push({ name: dt.name, cb });
              }
              card.appendChild(checksWrap);
            } else {
              card.appendChild(el('div', { class: 'run-id', style: 'margin-bottom:6px;' }, t('roleMcpNotTestedHint')));
            }

            const extraNames = Array.from(boundSet).filter((n) => !discoveredNames.has(n));
            const manualInp = el('input', {
              type: 'text',
              value: extraNames.join(', '),
              placeholder: t('roleMcpManualPlaceholder'),
            });
            card.appendChild(manualInp);
            mcpBox.appendChild(card);
            mcpBindingControls.push({ srv, checkboxes, manualInp, policyWarnBadge });
          }
        }

        const syncMcpPolicyWarnings = () => {
          const isLocalOnly = policySel.value === 'local_only';
          for (const item of mcpBindingControls) {
            const blocked = isLocalOnly && item.srv.network_policy !== 'local_only';
            item.policyWarnBadge.style.display = blocked ? 'inline-block' : 'none';
          }
        };
        policySel.addEventListener('change', syncMcpPolicyWarnings);
        syncMcpPolicyWarnings();
        body.appendChild(mcpBox);

        const soulSec = el('div', { class: 'form-section' });
        soulSec.appendChild(el('div', { class: 'form-section-title' }, t('lblSoul')));
        const soulTa = el('textarea', { class: 'soul-editor' });
        soulTa.value = role
          ? role.soulContent
          : '# Role: Custom Worker\\n\\nYou are a focused local sub-agent inside KestrelDock.\\n\\n## Responsibilities\\n- Complete the requested task concisely and accurately.\\n\\n## Output Expectations\\nProvide a clear Markdown report with Summary, Sections, and Notes.';
        soulSec.appendChild(soulTa);
        body.appendChild(soulSec);

        actionsEl.appendChild(
          el('button', {
            class: 'primary',
            onclick: async () => {
              const mcpToolsPayload = [];
              for (const item of mcpBindingControls) {
                const selected = new Set();
                for (const c of item.checkboxes) {
                  if (c.cb.checked) selected.add(c.name);
                }
                for (const m of item.manualInp.value.split(',').map((s) => s.trim()).filter(Boolean)) {
                  selected.add(m);
                }
                if (selected.size > 0) {
                  mcpToolsPayload.push({ server: item.srv.id, allow: Array.from(selected) });
                }
              }
              const payload = {
                group: groupSel.value,
                name: nameInp.value.trim(),
                description: descInp.value.trim(),
                enabled: role ? role.enabled : true,
                adapter: adapterSel.value,
                worker_id: adapterSel.value === 'cli_worker' ? (workerIdSel.value || undefined) : undefined,
                capability: capSel.value || null,
                data_policy: policySel.value,
                sandbox_profile: sbSel.value,
                write_access: waSel.value,
                permission_tier: permissionSel.value,
                tools: toolsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                mcp_tools: mcpToolsPayload,
                timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 240,
                max_turns: Number.parseInt(turnsInp.value, 10) || 4,
                queue_priority: Number.parseInt(queuePriorityInp.value, 10) || 0,
                max_concurrent_tasks: maxConcurrentInp.value.trim() === ''
                  ? null : Number.parseInt(maxConcurrentInp.value, 10),
                soulContent: soulTa.value,
              };
              const url = isNew
                ? '/api/roles'
                : '/api/roles/' + encodeURIComponent(role.group) + '/' + encodeURIComponent(role.name);
              const res = await fetch(url, {
                method: isNew ? 'POST' : 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json();
              if (!res.ok) {
                state.roleBanner = { ok: false, text: data.error ? data.error.message : t('msgSaveFailed') };
                renderRoleEditor();
                return;
              }
              state.selectedRoleId = data.role.id;
              state.roleFormMode = 'edit_role';
              state.roleBanner = { ok: true, text: t('msgSavedRole', { id: data.role.id }) };
              await fetchGroups();
            },
          }, isNew ? t('btnCreateRole') : t('btnSaveChanges'))
        );

        if (role) {
          actionsEl.appendChild(
            el('button', {
              onclick: async () => {
                const res = await fetch(
                  '/api/roles/' + encodeURIComponent(role.group) + '/' + encodeURIComponent(role.name),
                  {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: !role.enabled }),
                  }
                );
                if (res.ok) {
                  state.roleBanner = { ok: true, text: (role.enabled ? t('msgDisabled') : t('msgEnabled')) + role.id };
                  await fetchGroups();
                }
              },
            }, role.enabled ? t('btnDisable') : t('btnEnable'))
          );

          if (role.source === 'user' || role.source === 'user_override') {
            actionsEl.appendChild(
              el('button', {
                class: 'danger',
                onclick: async () => {
                  const msg = role.source === 'user_override'
                    ? t('confirmRevertRole', { id: role.id })
                    : t('confirmDeleteRole', { id: role.id });
                  if (!confirm(msg)) return;
                  const res = await fetch(
                    '/api/roles/' + encodeURIComponent(role.group) + '/' + encodeURIComponent(role.name),
                    { method: 'DELETE' }
                  );
                  const data = await res.json();
                  if (!res.ok) {
                    state.roleBanner = { ok: false, text: data.error ? data.error.message : t('msgFailed') };
                    renderRoleEditor();
                    return;
                  }
                  if (data.action === 'deleted') {
                    state.selectedRoleId = null;
                    state.roleFormMode = 'none';
                  }
                  state.roleBanner = { ok: true, text: data.action + ': ' + data.id };
                  await fetchGroups();
                },
              }, role.source === 'user_override' ? t('btnRevertOverride') : t('btnDeleteRole'))
            );
          }
        }
        return;
      }

      titleEl.textContent = t('rolesManagerTitle');
      subEl.textContent = t('rolesManagerDir') + ': ' + (state.groupsData.user_roles_dir || '~/.kestreldock/roles');
      body.appendChild(el('div', { class: 'empty' }, t('rolesManagerEmpty')));
    }

    async function toggleGroup(groupId, enabled) {
      const res = await fetch('/api/groups/' + encodeURIComponent(groupId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (res.ok) {
        state.roleBanner = { ok: true, text: (enabled ? t('msgEnabledGroup') : t('msgDisabledGroup')) + groupId };
        await fetchGroups();
      }
    }

    async function deleteGroup(groupId) {
      if (!confirm(t('confirmDeleteGroup', { id: groupId }))) return;
      const res = await fetch('/api/groups/' + encodeURIComponent(groupId), { method: 'DELETE' });
      if (res.ok) {
        state.selectedRoleId = null;
        state.roleFormMode = 'none';
        state.roleBanner = { ok: true, text: t('msgDeletedGroup') + groupId };
        await fetchGroups();
      }
    }

    async function refreshSelected(runId) {
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId));
      if (!res.ok) return;
      state.selectedDetail = await res.json();
      renderDetail();
    }

    async function loadArtifact(runId, name) {
      state.activeArtifact = name;
      const res = await fetch(
        '/api/tasks/' + encodeURIComponent(runId) + '/artifacts/' + encodeURIComponent(name) + '?max_bytes=65536'
      );
      if (res.ok) {
        const data = await res.json();
        state.artifactText = data.content || t('emptyContent');
      } else {
        state.artifactText = 'HTTP ' + res.status;
      }
      renderDetail();
    }

    async function loadWorkerLog(runId) {
      const res = await fetch(
        '/api/tasks/' + encodeURIComponent(runId) + '/artifacts/worker.log?max_bytes=65536'
      );
      if (res.ok) {
        const data = await res.json();
        state.workerLogText = data.content || '';
      } else {
        state.workerLogText = t('noWorkerLogForTask');
      }
      renderDetail();
    }

    function openTaskStream(runId) {
      if (state.taskStream) {
        state.taskStream.close();
        state.taskStream = null;
      }
      const es = new EventSource('/api/tasks/' + encodeURIComponent(runId) + '/stream');
      es.addEventListener('task_event', (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (state.selectedDetail && state.selectedRunId === runId) {
            state.selectedDetail.events = state.selectedDetail.events || [];
            state.selectedDetail.events.push({
              ts: parsed.ts || new Date().toISOString(),
              eventType: parsed.event || 'event',
              payload: parsed,
            });
            if (state.activeTab === 'events') renderDetail();
          }
        } catch (err) {
          console.warn('[kdk-dashboard] failed to handle task_event SSE payload', err);
        }
      });
      es.addEventListener('worker_log', (ev) => {
        if (state.selectedRunId === runId) {
          state.workerLogText += ev.data + '\\n';
          if (state.activeTab === 'logs') renderDetail();
        }
      });
      state.taskStream = es;
    }

    async function selectTask(runId) {
      state.selectedRunId = runId;
      state.artifactText = '';
      state.workerLogText = '';
      state.diffPreview = null;
      renderTaskList();
      await refreshSelected(runId);
      await loadWorkerLog(runId);
      await loadDiffPreview(runId);
      openTaskStream(runId);
    }

    async function loadDiffPreview(runId) {
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId) + '/diff');
      if (res.ok) {
        state.diffPreview = await res.json();
        if (state.activeTab === 'diff') renderDetail();
      }
    }

    async function triggerReview(runId) {
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId) + '/review', {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        alert('Review failed: ' + (data.error ? data.error.message : res.status));
        return;
      }
      await fetchAll();
      await loadDiffPreview(runId);
    }

    async function approveTask(runId) {
      if (!confirm(t('confirmApprove', { id: runId }))) {
        return;
      }
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId) + '/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'Approved via KestrelDock Web Dashboard' }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert((data.error ? data.error.message : res.status));
        return;
      }
      await fetchAll();
      await loadDiffPreview(runId);
    }

    async function rejectTask(runId) {
      if (!confirm(t('confirmReject', { id: runId }))) {
        return;
      }
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId) + '/reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'Rejected via KestrelDock Web Dashboard' }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert('Reject failed: ' + (data.error ? data.error.message : res.status));
        return;
      }
      await fetchAll();
      await loadDiffPreview(runId);
    }

    async function cancelTask(runId) {
      await fetch('/api/tasks/' + encodeURIComponent(runId) + '/cancel', { method: 'POST' });
      await fetchAll();
    }

    document.getElementById('refreshBtn').addEventListener('click', fetchAll);
    document.getElementById('langZh').addEventListener('click', () => setLanguage('zh'));
    document.getElementById('langEn').addEventListener('click', () => setLanguage('en'));
    document.getElementById('themeAuto').addEventListener('click', () => applyTheme('system'));
    document.getElementById('themeLight').addEventListener('click', () => applyTheme('light'));
    document.getElementById('themeDark').addEventListener('click', () => applyTheme('dark'));
    document.getElementById('navDomainWorkspace').addEventListener('click', () => switchView(domainLastView.workspace));
    document.getElementById('navDomainStudio').addEventListener('click', () => switchView(domainLastView.studio));
    document.getElementById('navDomainProviders').addEventListener('click', () => switchView(domainLastView.providers));
    document.getElementById('navDomainObservability').addEventListener('click', () => switchView(domainLastView.observability));
    const railCollapseBtn = document.getElementById('railCollapseBtn');
    const appShellEl = document.getElementById('appShell');
    if (railCollapseBtn && appShellEl) {
      try {
        if (localStorage.getItem('kdk_rail_collapsed') === '1') {
          appShellEl.classList.add('rail-collapsed');
        }
      } catch {}
      railCollapseBtn.addEventListener('click', () => {
        const collapsed = appShellEl.classList.toggle('rail-collapsed');
        try { localStorage.setItem('kdk_rail_collapsed', collapsed ? '1' : '0'); } catch {}
      });
    }
    document.getElementById('navTasks').addEventListener('click', () => switchView('tasks'));
    document.getElementById('navSessions').addEventListener('click', () => switchView('sessions'));
    document.getElementById('navAgents').addEventListener('click', () => switchView('agents'));
    document.getElementById('navWorkflows').addEventListener('click', () => switchView('workflows'));
    document.getElementById('agentsTabCatalog').addEventListener('click', () => { state.agentsSubView = 'catalog'; renderAgentsView(); });
    document.getElementById('agentsTabStudio').addEventListener('click', () => { state.agentsSubView = 'studio'; renderAgentsView(); });
    document.getElementById('agentsTabRoute').addEventListener('click', () => { state.agentsSubView = 'route'; renderAgentsView(); });
    document.getElementById('agentsTabRuns').addEventListener('click', () => { state.agentsSubView = 'runs'; fetchAgentRuns(); });
    document.getElementById('agentsVerifyToggle').addEventListener('change', (ev) => { state.agentsVerifyLive = Boolean(ev.target && ev.target.checked); fetchAgentsCatalog(); });
    document.getElementById('refreshAgentsBtn').addEventListener('click', () => { fetchAgentsCatalog(); fetchAgentRuns(); });
    document.getElementById('navProjects').addEventListener('click', () => switchView('projects'));
    document.getElementById('navNodes').addEventListener('click', () => switchView('nodes'));
    document.getElementById('newProjectBtn').addEventListener('click', () => {
      state.projectFormMode = 'new';
      state.selectedProjectId = null;
      state.selectedProjectDetail = null;
      state.projectBanner = null;
      renderProjectsList();
      renderProjectEditor();
    });
    document.getElementById('attachProjectBtn').addEventListener('click', () => {
      state.projectFormMode = 'attach';
      state.selectedProjectId = null;
      state.selectedProjectDetail = null;
      state.projectBanner = null;
      renderProjectsList();
      renderProjectEditor();
    });
    document.getElementById('toggleArchivedProjectsBtn').addEventListener('click', () => {
      state.showArchivedProjects = !state.showArchivedProjects;
      renderProjectsList();
    });
    document.getElementById('refreshProjectsBtn').addEventListener('click', fetchProjects);
    document.getElementById('navRoles').addEventListener('click', () => switchView('roles'));
    document.getElementById('navMcp').addEventListener('click', () => switchView('mcp'));
    document.getElementById('navWorkers').addEventListener('click', () => switchView('workers'));
    document.getElementById('navBackends').addEventListener('click', () => switchView('backends'));

    // ---- Model Backends & Cloud API Keys View ----
    function esc(str) {
      return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    const BACKEND_PRESETS = [
      { name: 'nvidia_nim', label: 'NVIDIA NIM', driver: 'openai_compat', base_url: 'https://integrate.api.nvidia.com/v1', api_key_env: 'NVIDIA_API_KEY', is_local: false },
      { name: 'groq', label: 'Groq', driver: 'openai_compat', base_url: 'https://api.groq.com/openai/v1', api_key_env: 'GROQ_API_KEY', is_local: false },
      { name: 'openai', label: 'OpenAI', driver: 'openai_compat', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY', is_local: false },
      { name: 'deepseek', label: 'DeepSeek', driver: 'openai_compat', base_url: 'https://api.deepseek.com/v1', api_key_env: 'DEEPSEEK_API_KEY', is_local: false },
      { name: 'gemini_cloud', label: 'Gemini', driver: 'openai_compat', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', api_key_env: 'GEMINI_API_KEY', is_local: false },
      { name: 'openrouter', label: 'OpenRouter', driver: 'openai_compat', base_url: 'https://openrouter.ai/api/v1', api_key_env: 'OPENROUTER_API_KEY', is_local: false },
      { name: 'local_openai', label: 'Local / oMLX', driver: 'openai_compat', base_url: 'http://127.0.0.1:8080/v1', api_key_env: '', is_local: true },
    ];
    let backendsData = null;
    let selectedBackendName = null;
    let backendsSubMode = 'bindings';
    const backendModelsCache = {};
    const backendModelsLoading = {};

    function mergeDiscoveredModels(backendName, models) {
      if (!backendName || !Array.isArray(models) || models.length === 0) return;
      backendModelsCache[backendName] = Array.from(new Set(models.map((m) => String(m).trim()).filter(Boolean))).sort();
    }

    async function fetchModelsForBackend(backendName) {
      if (!backendName || backendModelsLoading[backendName]) return backendModelsCache[backendName] || [];
      backendModelsLoading[backendName] = true;
      try {
        const res = await fetch('/api/backends/' + encodeURIComponent(backendName) + '/test', { method: 'POST' });
        const data = await res.json();
        if (data && data.ok && Array.isArray(data.models)) {
          mergeDiscoveredModels(backendName, data.models);
        }
        return backendModelsCache[backendName] || [];
      } catch {
        return backendModelsCache[backendName] || [];
      } finally {
        backendModelsLoading[backendName] = false;
      }
    }

    async function fetchBackends(probe) {
      try {
        const res = await fetch('/api/backends' + (probe ? '?probe=1' : ''));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        backendsData = await res.json();
        for (const b of (backendsData.backends || [])) {
          if (b.health && b.health.ok && Array.isArray(b.health.models) && b.health.models.length > 0) {
            mergeDiscoveredModels(b.name, b.health.models);
          }
        }
        document.getElementById('cntBackends').textContent = String((backendsData.backends || []).length);
        renderBackendPresets();
        renderBackendsList();
        if (state.viewMode === 'roles' && state.roleFormMode === 'edit_role') {
          renderRoleEditor();
        }
        if (state.viewMode === 'agents' && state.agentsSubView === 'route') {
          renderAgentsView();
        }
        if (backendsSubMode === 'editor' && selectedBackendName) {
          const found = (backendsData.backends || []).find((b) => b.name === selectedBackendName);
          if (found) renderBackendEditor(found, false);
          else renderBindingsEditor();
        } else {
          renderBindingsEditor();
        }
      } catch (err) {
        const list = document.getElementById('backendList');
        if (list) list.replaceChildren(el('div', { class: 'empty' }, t('backendLoadFailed') + String(err)));
      }
    }

    function renderBackendPresets() {
      const bar = document.getElementById('backendPresetBar');
      bar.replaceChildren();
      for (const p of BACKEND_PRESETS) {
        const btn = document.createElement('button');
        btn.className = 'preset-chip';
        btn.type = 'button';
        btn.textContent = '+ ' + p.label;
        btn.addEventListener('click', () => {
          backendsSubMode = 'editor';
          selectedBackendName = p.name;
          renderBackendEditor({
            name: p.name,
            driver: p.driver,
            base_url: p.base_url,
            health_check: '/v1/models',
            is_local: p.is_local,
            api_key_env: p.api_key_env,
            has_api_key: false,
            api_key_masked: '',
            source: 'user',
          }, true);
        });
        bar.appendChild(btn);
      }
    }

    function renderBackendsList() {
      const list = document.getElementById('backendList');
      const items = (backendsData && backendsData.backends) || [];
      list.replaceChildren();
      if (!items.length) {
        list.appendChild(el('div', { class: 'empty' }, t('backendsEmptyList')));
        return;
      }
      for (const b of items) {
        const card = el('div', {
          class: 'task-item' + (backendsSubMode === 'editor' && selectedBackendName === b.name ? ' active' : ''),
          onclick: () => {
            backendsSubMode = 'editor';
            selectedBackendName = b.name;
            renderBackendsList();
            renderBackendEditor(b, false);
          },
        });
        const scopeBadge = b.is_local ? t('backendLocal') : t('backendCloud');
        const keyInfo = b.api_key_env
          ? ('ENV:' + b.api_key_env + ' (' + (b.api_key_env_set ? t('backendEnvSet') : t('backendEnvUnset')) + ')')
          : (b.has_api_key ? ('KEY:' + b.api_key_masked) : t('backendNoKey'));
        const healthBadge = b.health
          ? (b.health.ok ? (' · OK ' + b.health.latencyMs + 'ms') : (' · ' + t('nodeOffline')))
          : '';
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, b.name));
        head.appendChild(el('span', { class: 'badge ' + (b.is_local ? 'ok' : 'accent') }, scopeBadge));
        card.appendChild(head);
        card.appendChild(el('div', { class: 'task-meta' }, b.driver + ' · ' + b.base_url));
        card.appendChild(el('div', { class: 'task-meta' }, keyInfo + ' · ' + b.source + healthBadge));
        list.appendChild(card);
      }
    }

    function renderBackendEditor(b, isNew) {
      document.getElementById('backendEditorTitle').textContent = isNew
        ? t('backendAddTitle')
        : t('backendEditTitle', { name: b.name });
      document.getElementById('backendEditorSub').textContent = t('backendSavedSub', {
        path: (backendsData && backendsData.config_path) || '~/.kestreldock/backends.yaml',
      });
      const actions = document.getElementById('backendEditorActions');
      actions.replaceChildren();
      if (!isNew && (b.source === 'user' || b.source === 'override')) {
        actions.appendChild(
          el('button', {
            type: 'button',
            class: 'danger',
            onclick: async () => {
              const res = await fetch('/api/backends/' + encodeURIComponent(b.name), { method: 'DELETE' });
              const data = await res.json();
              if (!res.ok) {
                showToast((data.error && data.error.message) || t('msgFailed'), 'err');
                return;
              }
              backendsSubMode = 'bindings';
              selectedBackendName = null;
              await fetchBackends(false);
            },
          }, b.source === 'override' ? t('btnResetProfile') : t('btnDelete'))
        );
      }

      const drivers = (backendsData && backendsData.available_drivers) || [
        'openai_compat', 'llamacpp_openai', 'omlx_openai', 'vllm_openai', 'sglang_openai'
      ];

      const body = document.getElementById('backendEditorBody');
      body.replaceChildren();

      const sec = el('div', { class: 'form-section' });
      sec.appendChild(el('div', { class: 'form-section-title' }, t('secConnectionAuth')));
      const grid = el('div', { class: 'form-grid' });
      const mkBe = (label, node, fullWidth = false) => {
        const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        grid.appendChild(d);
        return node;
      };

      const nameInp = el('input', { id: 'beName', type: 'text', value: b.name || '', placeholder: 'e.g. cloud_primary' });
      if (!isNew) nameInp.readOnly = true;
      mkBe(t('lblBackendName'), nameInp);

      const driverSel = el('select', { id: 'beDriver' });
      for (const d of drivers) {
        const opt = el('option', { value: d }, d);
        if (d === b.driver) opt.selected = true;
        driverSel.appendChild(opt);
      }
      mkBe(t('lblBackendDriver'), driverSel);

      const urlInp = mkBe(t('lblBackendUrl'), el('input', { id: 'beBaseUrl', type: 'text', value: b.base_url || '', placeholder: 'https://api.openai.com/v1' }), true);
      const apiKeyInp = mkBe(t('lblBackendApiKey', { masked: b.api_key_masked || t('backendNoKey') }), el('input', { id: 'beApiKey', type: 'password', value: '', placeholder: 'sk-...', autocomplete: 'off' }));
      const apiKeyEnvInp = mkBe(t('lblBackendApiKeyEnv'), el('input', { id: 'beApiKeyEnv', type: 'text', value: b.api_key_env || '', placeholder: 'OPENAI_API_KEY' }));
      const healthInp = mkBe(t('lblBackendHealthPath'), el('input', { id: 'beHealthCheck', type: 'text', value: b.health_check || '/v1/models' }), true);
      sec.appendChild(grid);

      const checks = el('div', { class: 'form-check-row', style: 'margin-top:12px;' });
      const isLocalChk = el('input', { id: 'beIsLocal', type: 'checkbox' });
      isLocalChk.checked = Boolean(b.is_local);
      const isLocalLbl = el('label', { class: 'tool-check' });
      isLocalLbl.appendChild(isLocalChk);
      isLocalLbl.appendChild(el('span', {}, t('lblBackendIsLocal')));
      checks.appendChild(isLocalLbl);

      const compatTemplateChk = el('input', { id: 'beCompatTemplate', type: 'checkbox' });
      compatTemplateChk.checked = Boolean(b.compat ? b.compat.send_chat_template_kwargs : b.is_local);
      const compatLbl = el('label', { class: 'tool-check' });
      compatLbl.appendChild(compatTemplateChk);
      compatLbl.appendChild(el('span', {}, state.lang === 'zh' ? '发送 chat_template_kwargs' : 'Send chat_template_kwargs'));
      checks.appendChild(compatLbl);

      const probeEnabledChk = el('input', { id: 'beProbeEnabled', type: 'checkbox' });
      probeEnabledChk.checked = Boolean(b.probe && b.probe.enabled);
      const probeLbl = el('label', { class: 'tool-check' });
      probeLbl.appendChild(probeEnabledChk);
      probeLbl.appendChild(el('span', {}, state.lang === 'zh' ? '启用定时探活(仅已启用模型)' : 'Background probe (enabled models only)'));
      checks.appendChild(probeLbl);

      let clearChk = null;
      if (!isNew && b.has_api_key) {
        clearChk = el('input', { id: 'beClearApiKey', type: 'checkbox' });
        const clearLbl = el('label', { class: 'tool-check' });
        clearLbl.appendChild(clearChk);
        clearLbl.appendChild(el('span', {}, t('lblBackendClearKey')));
        checks.appendChild(clearLbl);
      }
      sec.appendChild(checks);

      // P22.5: Multi-API-Key Pool editor
      const keyPoolSec = el('div', { class: 'form-section' });
      const keyStrategySel = el('select', { id: 'beKeyStrategy', style: 'max-width:160px;' },
        el('option', { value: 'round_robin', ...(b.key_strategy !== 'failover' ? { selected: 'selected' } : {}) }, 'round_robin'),
        el('option', { value: 'failover', ...(b.key_strategy === 'failover' ? { selected: 'selected' } : {}) }, 'failover'),
      );
      const keyPoolEntries = Array.isArray(b.api_keys)
        ? b.api_keys.map((k) => ({
            id: k.id || 'key',
            label: k.label || k.id || '',
            api_key: '',
            api_key_masked: k.api_key_masked || '',
            api_key_env: k.api_key_env || '',
            enabled: k.enabled !== false,
          }))
        : [];
      const keyHealthById = new Map(
        (((backendsData && backendsData.pool_health && backendsData.pool_health.keys) || []).filter((k) => k.backend === b.name))
          .map((k) => [k.key_id, k]),
      );
      const keyRowsHost = el('div', { style: 'display:grid;gap:6px;margin-top:8px;' });
      const renderKeyPoolRows = () => {
        keyRowsHost.replaceChildren();
        if (keyPoolEntries.length === 0) {
          keyRowsHost.appendChild(el('div', { class: 'run-id' }, state.lang === 'zh'
            ? '未配置多 Key 池（当前使用上方单个 API Key）。点击「+ 添加 Key」可配置多 Key 轮询与 429 自动冷却。'
            : 'No multi-key pool configured (using single key above). Click "+ Add Key" for rotation and 429 cooldown.'));
          return;
        }
        keyPoolEntries.forEach((entry, idx) => {
          const kh = keyHealthById.get(entry.id);
          const row = el('div', { style: 'display:grid;grid-template-columns:110px 1fr 1fr auto auto auto;gap:6px;align-items:center;' });
          const idInp = el('input', { type: 'text', value: entry.id, placeholder: 'key-1' });
          idInp.addEventListener('input', () => { entry.id = idInp.value.trim(); });
          const secInp = el('input', { type: 'password', value: entry.api_key, placeholder: entry.api_key_masked || 'nvapi-... / sk-...', autocomplete: 'off' });
          secInp.addEventListener('input', () => { entry.api_key = secInp.value; });
          const envInp = el('input', { type: 'text', value: entry.api_key_env, placeholder: 'ENV_VAR (optional)' });
          envInp.addEventListener('input', () => { entry.api_key_env = envInp.value.trim(); });
          const enChk = el('input', { type: 'checkbox', title: 'Enabled' });
          enChk.checked = entry.enabled !== false;
          enChk.addEventListener('change', () => { entry.enabled = enChk.checked; });
          const badge = el('span', { class: 'badge ' + (kh && kh.status === 'healthy' ? 'ok' : (kh && kh.status !== 'disabled' ? 'warn' : '')) },
            kh ? kh.status : (entry.enabled ? 'ready' : 'disabled'));
          const rmBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn danger',
            onclick: () => {
              keyPoolEntries.splice(idx, 1);
              renderKeyPoolRows();
            },
          }, '✕');
          row.appendChild(idInp);
          row.appendChild(secInp);
          row.appendChild(envInp);
          row.appendChild(enChk);
          row.appendChild(badge);
          row.appendChild(rmBtn);
          keyRowsHost.appendChild(row);
        });
      };
      const keyPoolHead = el('div', { class: 'form-section-title' });
      keyPoolHead.appendChild(el('span', {}, state.lang === 'zh' ? '多 API Key 池与轮询策略' : 'Multi-API-Key Pool & Rotation'));
      const keyPoolActions = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
      keyPoolActions.appendChild(keyStrategySel);
      keyPoolActions.appendChild(el('button', {
        type: 'button',
        class: 'wf-mini-btn',
        onclick: () => {
          keyPoolEntries.push({
            id: 'key-' + (keyPoolEntries.length + 1),
            label: 'key-' + (keyPoolEntries.length + 1),
            api_key: '',
            api_key_masked: '',
            api_key_env: '',
            enabled: true,
          });
          renderKeyPoolRows();
        },
      }, state.lang === 'zh' ? '+ 添加 Key' : '+ Add Key'));
      keyPoolHead.appendChild(keyPoolActions);
      keyPoolSec.appendChild(keyPoolHead);
      keyPoolSec.appendChild(keyRowsHost);
      renderKeyPoolRows();

      const btnBar = el('div', { class: 'cp-actions', style: 'margin-top:6px;' });
      const statusMsg = el('span', { id: 'beStatusMsg', class: 'run-id' });
      const collectPayload = () => ({
        driver: driverSel.value,
        base_url: urlInp.value.trim(),
        api_key: apiKeyInp.value,
        api_key_env: apiKeyEnvInp.value.trim() || undefined,
        clear_api_key: Boolean(clearChk && clearChk.checked),
        key_strategy: keyStrategySel.value,
        ...(keyPoolEntries.length > 0
          ? {
              api_keys: keyPoolEntries
                .filter((k) => k.id && k.id.trim())
                .map((k) => ({
                  id: k.id.trim(),
                  label: k.label || k.id.trim(),
                  ...(k.api_key ? { api_key: k.api_key } : {}),
                  ...(k.api_key_env ? { api_key_env: k.api_key_env } : {}),
                  enabled: k.enabled !== false,
                })),
            }
          : { api_keys: [] }),
        compat: {
          send_chat_template_kwargs: compatTemplateChk.checked,
          send_response_format: true,
        },
        probe: {
          enabled: probeEnabledChk.checked,
          interval_seconds: (b.probe && b.probe.interval_seconds) || 600,
          skip_if_recently_used_sec: (b.probe && b.probe.skip_if_recently_used_sec) || 300,
          check_tool_calling: true,
          timeout_ms: (b.probe && b.probe.timeout_ms) || 10000,
        },
        health_check: healthInp.value.trim() || '/v1/models',
        is_local: isLocalChk.checked,
      });

      const modelsSec = el('div', { class: 'form-section' });
      const modelsHeadTitle = el('span', {}, '');
      const modelsFilterInp = el('input', {
        type: 'search',
        class: 'model-filter-inp',
        style: 'max-width:200px;',
        placeholder: t('modelsFilterPlaceholder'),
      });
      const probeEnabledModelsBtn = el('button', {
        type: 'button',
        class: 'wf-mini-btn',
        disabled: isNew,
        onclick: async () => {
          const targetBackend = nameInp.value.trim();
          if (!targetBackend) return;
          probeEnabledModelsBtn.disabled = true;
          try {
            const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/probe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ force: true, check_tools: true }),
            });
            const data = await res.json();
            if (res.ok && data.summary) {
              showToast((state.lang === 'zh' ? '已探活模型数：' : 'Probed models: ') + data.summary.probed, 'ok');
              await fetchBackends(false);
            } else {
              showToast((data.error && data.error.message) || t('msgFailed'), 'err');
            }
          } finally {
            probeEnabledModelsBtn.disabled = false;
          }
        },
      }, state.lang === 'zh' ? '⚡ 探活已启用模型' : '⚡ Probe Enabled');
      const modelsHead = el('div', { class: 'form-section-title' });
      modelsHead.appendChild(modelsHeadTitle);
      const modelsHeadRight = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
      modelsHeadRight.appendChild(modelsFilterInp);
      modelsHeadRight.appendChild(probeEnabledModelsBtn);
      modelsHead.appendChild(modelsHeadRight);
      modelsSec.appendChild(modelsHead);
      const modelsListWrap = el('div', { class: 'model-catalog-list' });
      modelsSec.appendChild(modelsListWrap);

      const capSlotOptions = Array.from(
        new Set(['coding_fast', 'coding_deep', 'general_research', 'vision_inspect', ...Object.keys((backendsData && backendsData.capability_bindings) || {})])
      );

      const configuredModelMap = new Map(((b.models || [])).map((m) => [m.id, m]));
      const modelHealthMap = new Map(
        (((backendsData && backendsData.pool_health && backendsData.pool_health.models) || []).filter((m) => m.backend === b.name))
          .map((m) => [m.model_id, m]),
      );

      let currentDiscoveredModels = Array.from(new Set([
        ...((b.health && Array.isArray(b.health.models)) ? b.health.models : []),
        ...(backendModelsCache[b.name] || []),
        ...((b.models || []).map((m) => m.id)),
        ...Array.from(modelHealthMap.keys()),
      ])).sort();

      const renderDiscoveredModelsList = () => {
        modelsHeadTitle.textContent = t('modelsDiscoveredTitle', { count: currentDiscoveredModels.length });
        modelsListWrap.replaceChildren();
        const q = modelsFilterInp.value.trim().toLowerCase();
        const filtered = q
          ? currentDiscoveredModels.filter((m) => m.toLowerCase().includes(q))
          : currentDiscoveredModels;
        if (currentDiscoveredModels.length === 0) {
          modelsListWrap.appendChild(el('div', { class: 'run-id' }, t('modelsEmptyHint')));
          return;
        }
        if (filtered.length === 0) {
          modelsListWrap.appendChild(el('div', { class: 'run-id' }, '-'));
          return;
        }
        for (const modelId of filtered) {
          const cfgModel = configuredModelMap.get(modelId);
          const mh = modelHealthMap.get(modelId);
          const isEnabled = cfgModel ? cfgModel.enabled !== false : true;
          const row = el('div', { class: 'model-catalog-row' });

          const left = el('div', { style: 'display:flex;gap:8px;align-items:center;min-width:0;' });
          const toggleChk = el('input', { type: 'checkbox', title: state.lang === 'zh' ? '启用/关闭该模型' : 'Enable/disable model' });
          toggleChk.checked = isEnabled;
          toggleChk.disabled = isNew;
          toggleChk.addEventListener('change', async () => {
            const targetBackend = nameInp.value.trim();
            if (!targetBackend) return;
            const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/' + encodeURIComponent(modelId), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled: toggleChk.checked }),
            });
            if (res.ok) {
              showToast(modelId + ': ' + (toggleChk.checked ? 'enabled' : 'disabled'), 'ok');
              await fetchBackends(false);
            } else {
              toggleChk.checked = !toggleChk.checked;
              const errData = await res.json().catch(() => ({}));
              showToast((errData.error && errData.error.message) || t('msgFailed'), 'err');
            }
          });
          left.appendChild(toggleChk);
          left.appendChild(el('span', { class: 'model-catalog-id' }, modelId));
          if (mh) {
            const stText = mh.status + (mh.latency_ms !== null ? (' ' + mh.latency_ms + 'ms') : '') +
              (mh.supports_tools === true ? ' · tools✓' : (mh.supports_tools === false ? ' · tools✗' : ''));
            const badgeCls = mh.status === 'healthy' ? 'ok' : (mh.status === 'disabled' ? '' : (mh.status === 'untested' ? '' : 'warn'));
            left.appendChild(el('span', { class: 'badge ' + badgeCls }, stText));
          }
          row.appendChild(left);

          const probeOneBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn',
            disabled: isNew || !isEnabled,
            onclick: async () => {
              const targetBackend = nameInp.value.trim();
              if (!targetBackend) return;
              probeOneBtn.disabled = true;
              try {
                const res = await fetch('/api/backends/' + encodeURIComponent(targetBackend) + '/models/probe', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ model_id: modelId, force: true, check_tools: true }),
                });
                const data = await res.json();
                if (res.ok) {
                  const hit = data.summary && data.summary.results && data.summary.results[0];
                  showToast(modelId + ': ' + (hit ? (hit.status + (hit.latency_ms !== null ? ' ' + hit.latency_ms + 'ms' : '')) : 'probed'), hit && hit.status === 'healthy' ? 'ok' : 'warn');
                  await fetchBackends(false);
                } else {
                  showToast((data.error && data.error.message) || t('msgFailed'), 'err');
                }
              } finally {
                probeOneBtn.disabled = false;
              }
            },
          }, state.lang === 'zh' ? '探活' : 'Probe');

          const slotSel = el('select', { class: 'cp-inline-select', style: 'min-block-size:26px;padding:2px 6px;font-size:11.5px;' });
          for (const cap of capSlotOptions) {
            slotSel.appendChild(el('option', { value: cap }, cap));
          }
          const bindBtn = el('button', {
            type: 'button',
            class: 'wf-mini-btn primary',
            disabled: isNew,
            onclick: async () => {
              const targetBackend = nameInp.value.trim();
              if (!targetBackend) return;
              const existingBindings = (backendsData && backendsData.capability_bindings) || {};
              const nextPayload = {};
              for (const [ck, cv] of Object.entries(existingBindings)) {
                if (cv && cv.backend && cv.model_id) {
                  nextPayload[ck] = {
                    backend: cv.backend,
                    model_id: cv.model_id,
                    ...(cv.reasoning_mode ? { reasoning_mode: cv.reasoning_mode } : {}),
                    ...(Array.isArray(cv.fallbacks) && cv.fallbacks.length ? { fallbacks: cv.fallbacks } : {}),
                  };
                }
              }
              const prevSlot = existingBindings[slotSel.value];
              nextPayload[slotSel.value] = {
                backend: targetBackend,
                model_id: modelId,
                ...(prevSlot && Array.isArray(prevSlot.fallbacks) && prevSlot.fallbacks.length ? { fallbacks: prevSlot.fallbacks } : {}),
              };
              const res = await fetch('/api/backends/config', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ capability_bindings: nextPayload }),
              });
              if (res.ok) {
                showToast(t('modelsBindOk', { cap: slotSel.value, backend: targetBackend, model: modelId }), 'ok');
                await fetchBackends(false);
              } else {
                const errData = await res.json().catch(() => ({}));
                showToast((errData.error && errData.error.message) || t('msgSaveFailed'), 'err');
              }
            },
          }, t('modelsQuickBind'));
          const right = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
          right.appendChild(probeOneBtn);
          right.appendChild(slotSel);
          right.appendChild(bindBtn);
          row.appendChild(right);
          modelsListWrap.appendChild(row);
        }
      };
      modelsFilterInp.addEventListener('input', renderDiscoveredModelsList);

      btnBar.appendChild(
        el('button', {
          id: 'beTestBtn',
          type: 'button',
          onclick: async () => {
            statusMsg.textContent = t('backendTesting');
            const targetName = nameInp.value.trim();
            const res = await fetch('/api/backends/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: targetName, ...collectPayload() }),
            });
            const data = await res.json();
            if (data.ok) {
              const foundModels = Array.isArray(data.models) ? data.models : [];
              if (targetName) mergeDiscoveredModels(targetName, foundModels);
              currentDiscoveredModels = Array.from(new Set([...currentDiscoveredModels, ...foundModels])).sort();
              renderDiscoveredModelsList();
              statusMsg.textContent = 'OK (' + data.latencyMs + 'ms) · ' + t('backendModelsCount', { count: foundModels.length });
            } else {
              statusMsg.textContent = t('backendFailedPrefix') + (data.error || 'unreachable');
            }
          },
        }, t('btnTestConn') + ' / ' + t('btnFetchModels'))
      );

      btnBar.appendChild(
        el('button', {
          id: 'beSaveBtn',
          type: 'button',
          class: 'primary',
          onclick: async () => {
            const name = nameInp.value.trim();
            if (!name) { statusMsg.textContent = t('backendNameRequired'); return; }
            statusMsg.textContent = t('backendSaving');
            const res = await fetch('/api/backends/' + encodeURIComponent(name), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(collectPayload()),
            });
            const data = await res.json();
            if (!res.ok) {
              statusMsg.textContent = ((data.error && data.error.message) || t('msgSaveFailed'));
              return;
            }
            selectedBackendName = name;
            statusMsg.textContent = t('backendSavedOk');
            showToast(t('backendSavedOk'), 'ok');
            await fetchBackends(false);
          },
        }, t('btnSaveBackend'))
      );
      btnBar.appendChild(statusMsg);
      sec.appendChild(btnBar);
      body.appendChild(sec);
      body.appendChild(keyPoolSec);
      renderDiscoveredModelsList();
      body.appendChild(modelsSec);
    }

    function renderBindingsEditor() {
      backendsSubMode = 'bindings';
      document.getElementById('backendEditorTitle').textContent = t('bindingsTitle');
      document.getElementById('backendEditorSub').textContent = t('bindingsSub');
      document.getElementById('backendEditorActions').replaceChildren();

      const backends = (backendsData && backendsData.backends) || [];
      const bindings = (backendsData && backendsData.capability_bindings) || {};
      const allowCloud = Boolean(backendsData && backendsData.allow_cloud_for_builtin_roles);
      const caps = Array.from(new Set(['coding_fast', 'coding_deep', 'general_research', 'vision_inspect', ...Object.keys(bindings)]));

      const body = document.getElementById('backendEditorBody');
      body.replaceChildren();

      const policySec = el('div', { class: 'form-section' });
      const allowLbl = el('label', { style: 'display:flex;align-items:flex-start;gap:10px;cursor:pointer;' });
      const allowChk = el('input', { id: 'allowCloudBuiltinChk', type: 'checkbox', style: 'margin-top:3px;' });
      allowChk.checked = allowCloud;
      const allowText = el('span', {});
      allowText.appendChild(el('strong', {}, t('bindingsAllowCloudTitle')));
      allowText.appendChild(el('div', { class: 'run-id', style: 'margin-top:4px;line-height:1.45;font-family:var(--sans);' }, t('bindingsAllowCloudDesc')));
      allowLbl.appendChild(allowChk);
      allowLbl.appendChild(allowText);
      policySec.appendChild(allowLbl);
      body.appendChild(policySec);

      const slotsSec = el('div', { class: 'form-section' });
      const slotsTitleRow = el('div', { class: 'form-section-title' });
      slotsTitleRow.appendChild(el('span', {}, t('bindingsSlotsTitle')));
      slotsTitleRow.appendChild(
        el('button', {
          type: 'button',
          class: 'wf-mini-btn',
          onclick: () => fetchBackends(true),
        }, '↻ ' + t('btnProbeAll'))
      );
      slotsSec.appendChild(slotsTitleRow);

      const rowsWrap = el('div', { style: 'display:grid;gap:4px;margin-bottom:14px;' });
      const slotControls = [];
      for (const cap of caps) {
        const cur = bindings[cap] || { backend: (backends[0] && backends[0].name) || '', model_id: '', reasoning_mode: 'off' };
        const row = el('div', { class: 'cap-binding-row' });
        row.appendChild(el('code', { style: 'font-family:var(--mono);font-size:12px;color:var(--accent);font-weight:600;padding-top:8px;' }, cap));

        const bSel = el('select', { class: 'cap-backend-sel', 'data-cap': cap });
        for (const b of backends) {
          const cnt = (backendModelsCache[b.name] || []).length;
          const cntStr = cnt > 0 ? (' · ' + cnt) : '';
          const opt = el('option', { value: b.name }, b.name + ' (' + (b.is_local ? t('backendLocal') : t('backendCloud')) + cntStr + ')');
          if (b.name === cur.backend) opt.selected = true;
          bSel.appendChild(opt);
        }

        const pickerCell = el('div', { class: 'model-picker-cell' });
        const filterInp = el('input', {
          type: 'search',
          class: 'model-filter-inp',
          placeholder: t('modelsFilterPlaceholder'),
          style: 'display:none;',
        });
        const pickerRow = el('div', { class: 'model-picker-row' });
        const mSel = el('select', { class: 'cap-model-sel', 'data-cap': cap });
        const mInp = el('input', {
          type: 'text',
          class: 'cap-model-inp',
          'data-cap': cap,
          value: cur.model_id || '',
          placeholder: 'model_id (e.g. gpt-4o-mini)',
        });
        const fetchBtn = el('button', {
          type: 'button',
          class: 'wf-mini-btn',
          title: t('btnFetchModels'),
          style: 'min-block-size:34px;padding:0 9px;flex-shrink:0;',
        }, '↻');

        let forceCustom = false;
        const syncModelOptions = () => {
          const bName = bSel.value;
          const allModels = backendModelsCache[bName] || [];
          const q = filterInp.value.trim().toLowerCase();
          const filtered = q ? allModels.filter((m) => m.toLowerCase().includes(q)) : allModels;
          const curVal = mInp.value.trim();

          if (allModels.length > 0 && !forceCustom) {
            filterInp.style.display = allModels.length > 10 ? 'block' : 'none';
            mSel.style.display = 'block';
            mInp.style.display = 'none';
            mSel.replaceChildren();
            if (!curVal) {
              mSel.appendChild(el('option', { value: '' }, t('modelsSelectPlaceholder')));
            }
            const hasCurInList = curVal && filtered.includes(curVal);
            if (curVal && !hasCurInList) {
              mSel.appendChild(el('option', { value: curVal }, curVal + ' (current)'));
            }
            for (const m of filtered) {
              mSel.appendChild(el('option', { value: m }, m));
            }
            mSel.appendChild(el('option', { value: '__custom__' }, '✎ ' + t('modelsCustomOption')));
            mSel.value = curVal || (filtered[0] || '');
            if (mSel.value && mSel.value !== '__custom__') {
              mInp.value = mSel.value;
            }
          } else {
            filterInp.style.display = 'none';
            mSel.style.display = 'none';
            mInp.style.display = 'block';
          }
        };

        mSel.addEventListener('change', () => {
          if (mSel.value === '__custom__') {
            forceCustom = true;
            syncModelOptions();
            mInp.focus();
          } else {
            mInp.value = mSel.value;
          }
        });
        filterInp.addEventListener('input', syncModelOptions);
        fetchBtn.addEventListener('click', async () => {
          const bName = bSel.value;
          if (!bName) return;
          fetchBtn.disabled = true;
          fetchBtn.textContent = '...';
          forceCustom = false;
          const fetched = await fetchModelsForBackend(bName);
          fetchBtn.disabled = false;
          fetchBtn.textContent = '↻';
          if (fetched.length > 0) {
            showToast(bName + ': ' + t('backendModelsCount', { count: fetched.length }), 'ok');
          }
          syncModelOptions();
        });
        bSel.addEventListener('change', async () => {
          forceCustom = false;
          filterInp.value = '';
          const bName = bSel.value;
          if (bName && !(backendModelsCache[bName] && backendModelsCache[bName].length > 0)) {
            fetchBtn.disabled = true;
            fetchBtn.textContent = '...';
            await fetchModelsForBackend(bName);
            fetchBtn.disabled = false;
            fetchBtn.textContent = '↻';
          }
          syncModelOptions();
        });

        pickerRow.appendChild(mSel);
        pickerRow.appendChild(mInp);
        pickerRow.appendChild(fetchBtn);
        pickerCell.appendChild(filterInp);
        pickerCell.appendChild(pickerRow);
        syncModelOptions();

        const reasonSel = el('select', { class: 'cap-reasoning-sel', 'data-cap': cap, title: t('lblReasoningMode') });
        for (const rm of ['off', 'low', 'medium', 'high']) {
          const opt = el('option', { value: rm }, rm);
          if ((cur.reasoning_mode || 'off') === rm) opt.selected = true;
          reasonSel.appendChild(opt);
        }

        row.appendChild(bSel);
        row.appendChild(pickerCell);
        row.appendChild(reasonSel);
        const fbInit = Array.isArray(cur.fallbacks)
          ? cur.fallbacks.map((f) => f.backend + ' :: ' + f.model_id).join('\\n')
          : '';
        const fbArea = el('textarea', {
          class: 'mono',
          rows: 2,
          style: 'grid-column:1 / -1;font-size:11.5px;margin-top:4px;',
          placeholder: state.lang === 'zh'
            ? '可选兜底模型链（每行一个，格式：backend :: model_id，例如 groq :: llama-3.3-70b-versatile）'
            : 'Optional fallback chain (one per line: backend :: model_id, e.g. groq :: llama-3.3-70b-versatile)',
        }, fbInit);
        row.appendChild(fbArea);
        rowsWrap.appendChild(row);
        slotControls.push({ cap, bSel, mInp, reasonSel, fbArea });
      }
      slotsSec.appendChild(rowsWrap);

      const actionsRow = el('div', { class: 'cp-actions' });
      const msgEl = el('span', { id: 'bindingsStatusMsg', class: 'run-id' });
      actionsRow.appendChild(
        el('button', {
          id: 'saveBindingsBtn',
          type: 'button',
          class: 'primary',
          onclick: async () => {
            msgEl.textContent = t('backendSaving');
            const capPayload = {};
            for (const sc of slotControls) {
              const modelId = sc.mInp.value.trim();
              if (sc.cap && sc.bSel.value && modelId) {
                const fallbacks = (sc.fbArea.value || '')
                  .split(/\\r?\\n/)
                  .map((line) => line.trim())
                  .filter(Boolean)
                  .map((line) => {
                    const parts = line.split('::');
                    return parts.length >= 2
                      ? { backend: parts[0].trim(), model_id: parts.slice(1).join('::').trim() }
                      : null;
                  })
                  .filter((x) => x && x.backend && x.model_id);
                capPayload[sc.cap] = {
                  backend: sc.bSel.value,
                  model_id: modelId,
                  reasoning_mode: sc.reasonSel.value || 'off',
                  fallbacks,
                };
              }
            }
            const res = await fetch('/api/backends/config', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                allow_cloud_for_builtin_roles: allowChk.checked,
                capability_bindings: capPayload,
              }),
            });
            const data = await res.json();
            if (!res.ok) {
              msgEl.textContent = (data.error && data.error.message) || t('msgSaveFailed');
              return;
            }
            msgEl.textContent = t('backendSavedOk');
            showToast(t('backendSavedOk'), 'ok');
            await fetchBackends(false);
          },
        }, t('btnSaveBindings'))
      );
      actionsRow.appendChild(
        el('button', {
          id: 'probeAllBackendsBtn',
          type: 'button',
          onclick: () => fetchBackends(true),
        }, t('btnProbeAll'))
      );
      actionsRow.appendChild(msgEl);
      slotsSec.appendChild(actionsRow);
      body.appendChild(slotsSec);
    }

    document.getElementById('newBackendBtn').addEventListener('click', () => {
      backendsSubMode = 'editor';
      selectedBackendName = 'cloud_primary';
      renderBackendEditor({
        name: 'cloud_primary',
        driver: 'openai_compat',
        base_url: 'https://api.openai.com/v1',
        health_check: '/v1/models',
        is_local: false,
        api_key_env: 'OPENAI_API_KEY',
        has_api_key: false,
        api_key_masked: '',
        source: 'user',
      }, true);
    });
    document.getElementById('openBindingsBtn').addEventListener('click', () => {
      renderBindingsEditor();
      renderBackendsList();
    });
    document.getElementById('refreshBackendsBtn').addEventListener('click', () => fetchBackends(true));
    document.getElementById('navStorage').addEventListener('click', () => switchView('storage'));
    document.getElementById('navMetrics').addEventListener('click', () => switchView('metrics'));
    document.getElementById('navIncidents').addEventListener('click', () => switchView('incidents'));
    document.getElementById('refreshIncidentsBtn').addEventListener('click', () => fetchIncidents(true));
    document.getElementById('refreshMetricsBtn').addEventListener('click', fetchMetrics);
    document.getElementById('refreshStorageBtn').addEventListener('click', fetchStorage);
    document.getElementById('openGatewayBtn').addEventListener('click', () => {
      state.nodesPanelMode = 'gateway';
      state.selectedNodeId = null;
      state.nodesBanner = null;
      renderNodesList();
      renderNodesDetail();
    });
    document.getElementById('newNodeBtn').addEventListener('click', () => {
      state.nodesPanelMode = 'new';
      state.selectedNodeId = null;
      state.nodesBanner = null;
      renderNodesList();
      renderNodesDetail();
    });
    document.getElementById('refreshNodesBtn').addEventListener('click', () => fetchNodesAndGateway(true));
    document.getElementById('openDispatchBtn').addEventListener('click', () => openDispatchDialog(''));
    document.getElementById('closeDispatchBtn').addEventListener('click', () => document.getElementById('dispatchDialog').close());
    document.getElementById('cancelDispatchBtn').addEventListener('click', () => document.getElementById('dispatchDialog').close());
    document.getElementById('submitDispatchBtn').addEventListener('click', submitQuickDispatch);
    document.getElementById('refreshGroupsBtn').addEventListener('click', fetchGroups);
    document.getElementById('refreshMcpBtn').addEventListener('click', fetchMcpServers);
    document.getElementById('refreshWorkersBtn').addEventListener('click', fetchWorkers);
    document.getElementById('newWorkerBtn').addEventListener('click', () => {
      state.workerFormMode = 'new';
      state.selectedWorkerId = null;
      state.workerDraftPreset = null;
      state.workerBanner = null;
      renderWorkerList();
      renderWorkerEditor();
    });
    document.getElementById('newMcpBtn').addEventListener('click', () => {
      state.mcpFormMode = 'new';
      state.selectedMcpId = null;
      state.mcpDraftPreset = null;
      state.mcpBanner = null;
      renderMcpList();
      renderMcpEditor();
    });
    document.getElementById('newGroupBtn').addEventListener('click', () => {
      state.roleFormMode = 'new_group';
      state.roleBanner = null;
      renderRoleEditor();
    });
    document.getElementById('newRoleBtn').addEventListener('click', () => {
      state.roleFormMode = 'new_role';
      state.roleBanner = null;
      renderRoleEditor();
    });
    document.getElementById('filterRole').addEventListener('change', renderTaskList);
    document.getElementById('filterStatus').addEventListener('change', renderTaskList);
    for (const btn of document.querySelectorAll('.tab')) {
      btn.addEventListener('click', () => {
        for (const b of document.querySelectorAll('.tab')) b.classList.remove('active');
        btn.classList.add('active');
        state.activeTab = btn.getAttribute('data-tab') || 'overview';
        if (state.activeTab === 'logs' && state.selectedRunId) {
          loadWorkerLog(state.selectedRunId);
        } else if (state.activeTab === 'diff' && state.selectedRunId) {
          loadDiffPreview(state.selectedRunId);
        } else {
          renderDetail();
        }
      });
    }

    function connectGlobalStream() {
      const es = new EventSource('/api/stream');
      es.onopen = () => {
        state.sseStatus = 'connected';
        document.getElementById('mSse').textContent = t('sseConnected');
        document.getElementById('mSseBar').textContent = t('sseConnected');
        const dot = document.getElementById('sseDot');
        if (dot) dot.className = 'status-dot ok';
      };
      es.onerror = () => {
        state.sseStatus = 'reconnecting';
        document.getElementById('mSse').textContent = t('sseReconnecting');
        document.getElementById('mSseBar').textContent = t('sseReconnecting');
        const dot = document.getElementById('sseDot');
        if (dot) dot.className = 'status-dot warn';
      };
      es.addEventListener('snapshot', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          state.status = data.status;
          state.tasks = data.tasks;
          renderStatus();
          renderTaskList();
          updateNavCounts();
          if (state.selectedRunId) {
            const match = state.tasks.find((task) => task.run_id === state.selectedRunId);
            if (match && state.selectedDetail) {
              state.selectedDetail.task = match;
              if (state.activeTab === 'overview') renderDetail();
            }
          }
        } catch (err) {
          console.warn('[kdk-dashboard] failed to handle snapshot SSE payload', err);
        }
      });
    }

    async function fetchFleetContext(nodeId = state.selectedFleetNodeId, forceRefresh = false) {
      try {
        const params = new URLSearchParams();
        params.set('node_id', nodeId || 'all');
        if (forceRefresh) params.set('refresh', '1');
        const res = await fetch('/api/fleet/context?' + params.toString());
        if (!res.ok) return;
        state.fleetContext = await res.json();
        state.selectedFleetNodeId = state.fleetContext.selected_node_id || 'all';
        renderHubNodeSwitcher();
      } catch (err) {
        console.warn('[kdk-dashboard] failed to fetch fleet context', err);
      }
    }

    function renderHubNodeSwitcher() {
      const sel = document.getElementById('hubNodeSwitcher');
      const banner = document.getElementById('hubNodeContextBanner');
      if (!sel || !banner) return;
      const ctx = state.fleetContext;
      sel.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = ctx
        ? t('hubNodeAll') + ' (' + ctx.fleet_summary.online_nodes + '/' + ctx.fleet_summary.total_nodes + ')'
        : t('hubNodeAll');
      sel.appendChild(allOpt);
      if (ctx && Array.isArray(ctx.nodes)) {
        ctx.nodes.forEach((n) => {
          const opt = document.createElement('option');
          opt.value = n.id;
          opt.textContent = (n.online ? '● ' : '○ ') + n.label + (n.edition ? ' [' + n.edition + ']' : '');
          sel.appendChild(opt);
        });
      }
      sel.value = state.selectedFleetNodeId || 'all';

      banner.replaceChildren();
      if (!ctx || state.selectedFleetNodeId === 'all') {
        banner.hidden = true;
        return;
      }
      banner.hidden = false;
      const detail = ctx.selected_detail || {};
      const meta = document.createElement('div');
      meta.className = 'hub-node-banner-meta';
      meta.appendChild(el('strong', {}, t('hubNodeContextPrefix') + ': ' + (detail.node_id || state.selectedFleetNodeId)));
      meta.appendChild(el('span', { class: 'badge ' + (detail.online ? 'ok' : 'err') }, detail.online ? t('statusOnline') : t('statusOffline')));
      if (detail.edition) meta.appendChild(el('span', { class: 'badge accent' }, detail.edition));
      if (detail.version) meta.appendChild(el('span', { class: 'run-id' }, 'v' + detail.version));
      if (detail.pressure_level) meta.appendChild(el('span', { class: 'run-id' }, 'pressure=' + detail.pressure_level));
      if (detail.circuit && detail.circuit.state) meta.appendChild(el('span', { class: 'run-id' }, 'circuit=' + detail.circuit.state));
      if (detail.process_memory && detail.process_memory.rss_bytes) {
        meta.appendChild(el('span', { class: 'run-id' }, 'rss=' + Math.round(detail.process_memory.rss_bytes / 1048576) + 'MB'));
      }
      banner.appendChild(meta);
      banner.appendChild(el('span', { class: 'hub-node-banner-note' }, t('hubNodeAuthDisclaimer')));
    }

    ${renderAgentStudioClientScript()}
    ${renderWorkflowsClientScript()}
    ${renderNodeControlPlaneClientScript()}
    ${renderSessionsClientScript()}

    applyTheme(state.theme);
    applyStaticI18n();
    const hubSwitcherEl = document.getElementById('hubNodeSwitcher');
    if (hubSwitcherEl) {
      hubSwitcherEl.addEventListener('change', (ev) => {
        const nextId = ev.target && ev.target.value ? ev.target.value : 'all';
        state.selectedFleetNodeId = nextId;
        state.agentsRunsFilters.nodeId = nextId === 'all' ? '' : nextId;
        fetchFleetContext(nextId, false);
        if (state.viewMode === 'agents') fetchAgentRuns();
        if (state.viewMode === 'sessions' && typeof syncSessionsNodeFromHub === 'function') {
          syncSessionsNodeFromHub(nextId);
        }
      });
    }
    fetchAll();
    fetchFleetContext('all', false);
    if (typeof checkGitHubReleaseBadge === 'function') checkGitHubReleaseBadge(false);
    connectGlobalStream();
    try {
      const initialHash = (location.hash || '').replace(/^#/, '');
      if (initialHash && DOMAIN_BY_VIEW[initialHash]) {
        switchView(initialHash);
      }
    } catch {}
  </script>
</body>
</html>
`;
}
