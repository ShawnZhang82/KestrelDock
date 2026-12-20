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

    .cp-grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
    }
    .cp-card {
      background: var(--surface-2, rgba(128,128,128,0.06));
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .cp-card-title {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .cp-kv {
      display: grid;
      grid-template-columns: minmax(110px, 150px) 1fr;
      gap: 6px 10px;
      font-size: 12px;
      align-items: baseline;
    }
    .cp-kv dt { color: var(--muted); }
    .cp-kv dd { margin: 0; word-break: break-word; }

    .cp-form-stack {
      display: grid;
      gap: 10px;
      max-width: 780px;
    }
    .cp-field {
      display: grid;
      gap: 4px;
      font-size: 12px;
    }
    .cp-field label { color: var(--muted); font-weight: 500; }
    .cp-field input, .cp-field select, .cp-field textarea {
      width: 100%;
      box-sizing: border-box;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-family: inherit;
      font-size: 12px;
    }
    .cp-field textarea.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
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
      background: var(--surface-2, rgba(128,128,128,0.05));
    }

    /* Fleet Summary Strip */
    .fleet-summary-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 12px;
      background: var(--surface-2, rgba(128,128,128,0.06));
      font-size: 12px;
    }

    /* Session Timeline */
    .session-msg {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 10px;
      background: var(--surface-2, rgba(128,128,128,0.05));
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
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      max-height: 280px;
      overflow-y: auto;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      margin-top: 8px;
    }
    .session-compose {
      border-top: 1px solid var(--border);
      padding-top: 12px;
      margin-top: 12px;
      display: grid;
      gap: 8px;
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
  `;
}
