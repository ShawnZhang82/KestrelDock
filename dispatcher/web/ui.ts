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

import { renderBaseStyles } from './ui/base-styles.js';
import { renderI18nDictionaryScript } from './ui/i18n.js';
import { renderAgentsClientScript, renderAgentsViewMarkup } from './ui/views/agents.js';
import { renderIncidentsClientScript, renderIncidentsViewMarkup } from './ui/views/incidents.js';
import { renderMetricsClientScript, renderMetricsViewMarkup } from './ui/views/metrics.js';
import { renderNodesClientScript, renderNodesViewMarkup } from './ui/views/nodes.js';
import { renderTasksClientScript, renderTasksViewMarkup } from './ui/views/tasks.js';
import { renderControlPlaneStyles } from './ui/styles.js';
import { renderSharedClientHelpers } from './ui/shared-client.js';
import { renderAgentStudioClientScript } from './ui/views/agent-studio.js';
import { renderNodeControlPlaneClientScript } from './ui/views/node-ops.js';
import { renderSessionsClientScript, renderSessionsViewMarkup } from './ui/views/sessions.js';
import { renderCommandCenterClientScript, renderCommandCenterViewMarkup } from './ui/views/command-center.js';
import { renderSchedulesClientScript, renderSchedulesViewMarkup } from './ui/views/schedules.js';
import { renderWorkflowsClientScript, renderWorkflowsViewMarkup } from './ui/views/workflows.js';
import { renderBackendsClientScript, renderBackendsViewMarkup } from './ui/views/backends.js';
import { renderMcpClientScript, renderMcpViewMarkup } from './ui/views/mcp.js';
import { renderProjectsClientScript, renderProjectsViewMarkup } from './ui/views/projects.js';
import { renderRolesClientScript, renderRolesViewMarkup } from './ui/views/roles.js';
import { renderStorageClientScript, renderStorageViewMarkup } from './ui/views/storage.js';
import { renderWorkersClientScript, renderWorkersViewMarkup } from './ui/views/workers.js';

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
    ${renderBaseStyles()}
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
          <a id="openDashboardV3Link" href="/" class="badge accent" style="text-decoration:none;cursor:pointer;" title="Switch to Conversation-First Dashboard v3">✨ Dashboard v3</a>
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
        <button id="navCommand" type="button" class="domain-subtab-btn" data-domain="workspace" role="tab" aria-selected="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
          <span id="navCommandLabel">Agent Console</span>
          <span class="nav-count" id="cntCommand">0</span>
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
        <button id="navSchedules" type="button" class="domain-subtab-btn" data-domain="studio" role="tab" aria-selected="false" hidden>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
          <span id="navSchedulesLabel">Schedules</span>
          <span class="nav-count" id="cntSchedules">0</span>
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

      ${renderTasksViewMarkup()}

      ${renderProjectsViewMarkup()}

      ${renderNodesViewMarkup()}

      ${renderRolesViewMarkup()}

      ${renderMcpViewMarkup()}

      ${renderWorkersViewMarkup()}
      ${renderBackendsViewMarkup()}
      ${renderStorageViewMarkup()}
      ${renderMetricsViewMarkup()}
      ${renderIncidentsViewMarkup()}
      ${renderAgentsViewMarkup()}
      ${renderWorkflowsViewMarkup()}
      ${renderSchedulesViewMarkup()}
      ${renderCommandCenterViewMarkup()}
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

    ${renderI18nDictionaryScript()}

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
      skillsData: { builtin_skills_dir: '', user_skills_dir: '', skills: [] },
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
      const navSchedulesLbl = document.getElementById('navSchedulesLabel');
      if (navSchedulesLbl) navSchedulesLbl.textContent = t('navSchedules');
      const navCommandLbl = document.getElementById('navCommandLabel');
      if (navCommandLbl) navCommandLbl.textContent = t('navCommand');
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

    ${renderTasksClientScript()}

    const DOMAIN_BY_VIEW = {
      tasks: 'workspace',
      command: 'workspace',
      sessions: 'workspace',
      projects: 'workspace',
      workflows: 'studio',
      agents: 'studio',
      schedules: 'studio',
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
        ['command', 'commandView', 'navCommand'],
        ['sessions', 'sessionsView', 'navSessions'],
        ['agents', 'agentsView', 'navAgents'],
        ['workflows', 'workflowsView', 'navWorkflows'],
        ['schedules', 'schedulesView', 'navSchedules'],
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
      } else if (mode === 'command') {
        fetchAgentsCatalog();
        fetchGroups();
        fetchCommandCenterAll();
      } else if (mode === 'agents') {
        fetchAgentsCatalog();
        fetchAgentRuns();
        if (!state.groupsData) fetchGroups();
        if (!backendsData) fetchBackends(false);
      } else if (mode === 'workflows') {
        fetchWorkflowsAll();
      } else if (mode === 'schedules') {
        fetchSchedulesList();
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

    ${renderProjectsClientScript()}

    ${renderStorageClientScript()}

    ${renderIncidentsClientScript()}

    ${renderAgentsClientScript()}

    ${renderMetricsClientScript()}


    ${renderNodesClientScript()}


    ${renderRolesClientScript()}
    ${renderWorkersClientScript()}

    ${renderMcpClientScript()}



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
    const navCommandBtnEl = document.getElementById('navCommand');
    if (navCommandBtnEl) navCommandBtnEl.addEventListener('click', () => switchView('command'));
    document.getElementById('navSessions').addEventListener('click', () => switchView('sessions'));
    document.getElementById('navAgents').addEventListener('click', () => switchView('agents'));
    document.getElementById('navWorkflows').addEventListener('click', () => switchView('workflows'));
    const navSchedulesBtnEl = document.getElementById('navSchedules');
    if (navSchedulesBtnEl) navSchedulesBtnEl.addEventListener('click', () => switchView('schedules'));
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

    ${renderBackendsClientScript()}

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
    ${renderSchedulesClientScript()}
    ${renderCommandCenterClientScript()}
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
