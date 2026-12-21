/**
 * Phase 0 — Modular Dashboard Control Plane v2 styles.
 * Uses semantic ARIA state styling ([aria-selected="true"] border underline),
 * single-row scrollable tablists, responsive studio layouts, and safe DAG/session visuals.
 */
export function renderControlPlaneStyles(): string {
  return `
    /* ---- Control Plane v2 Modular Views (Phase 0-3) ---- */
    .cp-tablist {
      display: flex;
      align-items: center;
      gap: 4px;
      overflow-x: auto;
      scrollbar-width: none;
      border-bottom: 1px solid var(--border);
      padding-bottom: 2px;
      margin-bottom: 12px;
    }
    .cp-tablist::-webkit-scrollbar { display: none; }
    .cp-tab {
      position: relative;
      flex: none;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 6px 6px 0 0;
      padding: 7px 12px;
      font-size: 12px;
      color: var(--muted);
      cursor: pointer;
      white-space: nowrap;
    }
    .cp-tab:hover { color: var(--fg); background: color-mix(in srgb, var(--accent) 8%, transparent); }
    .cp-tab[aria-selected="true"] {
      color: var(--accent);
      font-weight: 600;
    }
    .cp-tab[aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 4px -2px 4px;
      border-block-end: 2.5px solid var(--accent);
    }

    .cp-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      font-size: 12px;
      margin-bottom: 12px;
    }
    .cp-banner.ok { border-color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
    .cp-banner.err { border-color: var(--err); background: color-mix(in srgb, var(--err) 12%, transparent); }
    .cp-banner.warn { border-color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
    .cp-banner.info { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); }

    .cp-split {
      display: grid;
      grid-template-columns: minmax(280px, 350px) minmax(0, 1fr);
      gap: 14px;
      align-items: start;
    }
    .cp-grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px 14px;
      align-items: start;
    }
    @media (max-width: 980px) {
      .cp-split { grid-template-columns: 1fr; }
    }
    @media (max-width: 720px) {
      .cp-grid-2 { grid-template-columns: 1fr; }
    }
    .cp-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      min-width: 0;
      box-shadow: var(--shadow-xs);
    }
    .cp-card-title {
      font-size: 13px;
      font-weight: 650;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cp-kv {
      display: grid;
      grid-template-columns: minmax(96px, 136px) minmax(0, 1fr);
      gap: 6px 12px;
      font-size: 12px;
      align-items: baseline;
      margin: 0;
    }
    .cp-kv dt { color: var(--muted); font-weight: 500; }
    .cp-kv dd { margin: 0; overflow-wrap: anywhere; }

    .cp-form-stack {
      display: grid;
      gap: 12px;
      max-width: 860px;
    }
    .cp-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
      min-width: 0;
    }
    .cp-field label { color: var(--text-2); font-size: 11.5px; font-weight: 500; line-height: 1.3; }
    .cp-field input:not([type="checkbox"]):not([type="radio"]),
    .cp-field select,
    .cp-field textarea {
      width: 100%;
      box-sizing: border-box;
      padding: 6px 10px;
      min-block-size: 34px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--panel);
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
    }
    .cp-field textarea { min-block-size: 72px; resize: vertical; line-height: 1.48; }
    .cp-field textarea.mono { font-family: var(--mono); }
    .cp-inline-input {
      flex: 1 1 150px;
      min-width: 140px;
      max-width: 240px;
      min-block-size: 32px;
      padding: 5px 9px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--panel);
      color: var(--text);
      font-size: 12px;
    }
    .cp-inline-select {
      min-block-size: 32px;
      width: auto;
      max-width: 220px;
      padding: 5px 9px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--panel);
      color: var(--text);
      font-size: 12px;
    }
    .cp-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    /* Workflow SVG DAG Canvas */
    .wf-dag-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg);
      padding: 12px;
      margin-bottom: 14px;
    }
    .wf-dag-svg {
      display: block;
      min-width: 480px;
      max-width: 100%;
      height: auto;
    }
    .wf-stage-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: grid;
      gap: 8px;
      background: var(--panel-alt);
    }
    .wf-mode-switch {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
      background: var(--panel-alt);
    }
    .wf-mode-btn {
      border: none;
      border-radius: 0;
      min-block-size: 28px;
      padding: 4px 11px;
      font-size: 11.5px;
      color: var(--muted);
      background: transparent;
    }
    .wf-mode-btn.active {
      background: var(--active-bg);
      color: var(--accent);
      font-weight: 600;
    }
    .wf-editor-section {
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--panel-alt);
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .wf-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 10px;
      padding-bottom: 7px;
      border-bottom: 1px solid var(--border);
      font-size: 12.5px;
      font-weight: 650;
    }
    .wf-stage-workbench {
      display: grid;
      grid-template-columns: minmax(210px, 260px) minmax(0, 1fr);
      gap: 12px;
      align-items: start;
    }
    @media (max-width: 900px) {
      .wf-stage-workbench { grid-template-columns: 1fr; }
    }
    .wf-stage-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .wf-stage-item {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--panel);
      padding: 8px 10px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 5px;
      transition: border-color 120ms var(--ease), background-color 120ms var(--ease);
    }
    .wf-stage-item:hover { border-color: var(--border-strong); }
    .wf-stage-item.active { border-color: var(--accent); background: var(--active-bg); }
    .wf-stage-item-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 12px;
    }
    .wf-stage-item-top strong {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .wf-stage-item-actions {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .wf-mini-btn {
      min-block-size: 22px;
      padding: 1px 6px;
      font-size: 11px;
      border-radius: 4px;
    }
    .wf-stage-inspector {
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--panel);
      padding: 12px 14px;
      display: grid;
      gap: 10px;
    }
    .wf-io-row {
      display: grid;
      grid-template-columns: minmax(110px, 1.1fr) minmax(100px, 0.9fr) auto auto;
      gap: 8px;
      align-items: center;
      margin-bottom: 6px;
    }
    @media (max-width: 680px) {
      .wf-io-row { grid-template-columns: 1fr 1fr; }
    }
    .wf-dep-checks {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .wf-issue-list {
      display: grid;
      gap: 6px;
      margin-top: 10px;
    }
    .wf-issue-item {
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--err-border);
      background: var(--err-bg);
      color: var(--err);
      font-size: 12px;
    }
    .wf-dag-node { cursor: pointer; }
    .wf-dag-node:hover rect { filter: brightness(1.06); }

    /* Model Picker & Discovered Models */
    .model-picker-cell {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
    }
    .model-picker-row {
      display: flex;
      gap: 6px;
      align-items: center;
      min-width: 0;
    }
    .model-picker-row select,
    .model-picker-row input[type="text"] {
      flex: 1 1 auto;
      min-width: 0;
    }
    .model-filter-inp {
      min-block-size: 28px !important;
      padding: 4px 8px !important;
      font-size: 11.5px !important;
      background: var(--panel-alt) !important;
    }
    .model-catalog-list {
      max-height: 260px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 8px;
      padding-right: 2px;
    }
    .model-catalog-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--panel-alt);
      font-size: 12px;
    }
    .model-catalog-id {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 500;
      overflow-wrap: anywhere;
      flex: 1 1 200px;
    }

    /* Fleet Summary Strip */
    .fleet-summary-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 10px;
      align-items: center;
      padding: 10px 14px;
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 10px;
      background: var(--panel);
      box-shadow: var(--shadow-xs);
      font-size: 12px;
    }

    /* Session Timeline */
    .session-msg {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 10px;
      background: var(--panel);
      box-shadow: var(--shadow-xs);
      max-width: 920px;
    }
    .session-msg-head {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 8px;
      font-size: 12px;
    }
    .session-transcript {
      white-space: pre-wrap;
      font-family: var(--mono);
      font-size: 12px;
      max-height: 280px;
      overflow-y: auto;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px 12px;
      margin-top: 8px;
    }
    .session-compose {
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      background: var(--panel);
      padding: 14px 16px;
      margin-top: 14px;
      max-width: 920px;
      display: grid;
      gap: 12px;
      box-shadow: var(--shadow-xs);
    }
    .cp-chip-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .cp-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      text-decoration: none;
    }

    /* ---- Plan A: 5-Domain Collapsible Rail + Contextual Sub-Tab Strip ---- */
    .rail-section-label {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      padding: 10px 8px 4px;
      opacity: 0.78;
    }
    .rail-section-label:first-child { padding-top: 2px; }
    .rail-collapse-btn {
      margin-left: auto;
      inline-size: 24px;
      block-size: 24px;
      padding: 0;
      display: grid;
      place-items: center;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      flex-shrink: 0;
    }
    .rail-collapse-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .app-shell.rail-collapsed {
      grid-template-columns: 60px minmax(0, 1fr);
    }
    .app-shell.rail-collapsed .brand {
      flex-direction: column;
      gap: 8px;
      padding: 4px 0 10px;
    }
    .app-shell.rail-collapsed .brand-meta,
    .app-shell.rail-collapsed .rail-section-label,
    .app-shell.rail-collapsed .nav-label,
    .app-shell.rail-collapsed .nav-count,
    .app-shell.rail-collapsed .rail-foot {
      display: none;
    }
    .app-shell.rail-collapsed .rail-collapse-btn { margin-left: 0; }
    .app-shell.rail-collapsed .nav-btn {
      justify-content: center;
      padding: 10px 0;
    }

    .domain-subtabs {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 0 14px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
      scrollbar-width: none;
      flex-shrink: 0;
    }
    .domain-subtabs::-webkit-scrollbar { display: none; }
    .domain-subtabs[hidden] { display: none; }
    .domain-subtab-btn {
      position: relative;
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 9px 12px;
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
    }
    .domain-subtab-btn svg {
      inline-size: 14px;
      block-size: 14px;
      flex-shrink: 0;
    }
    .domain-subtab-btn:hover { color: var(--text); }
    .domain-subtab-btn[aria-selected="true"] {
      color: var(--accent);
      font-weight: 600;
    }
    .domain-subtab-btn[aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 6px 0 6px;
      border-block-end: 2.5px solid var(--accent);
    }
    .domain-subtab-btn[hidden] { display: none; }
    .domain-subtab-btn .nav-count {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--panel-alt);
      border: 1px solid var(--border);
      color: var(--muted);
    }
  `;
}
