export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KestrelDock — Local Control Plane Monitor</title>
  <style>
    :root {
      --bg: #0d1117;
      --panel: #161b22;
      --panel-alt: #1c2128;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --ok: #3fb950;
      --warn: #d29922;
      --err: #f85149;
      --purple: #a371f7;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.45;
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel-alt);
    }
    .badge.ok { color: var(--ok); border-color: rgba(63,185,80,0.4); }
    .badge.warn { color: var(--warn); border-color: rgba(210,153,34,0.4); }
    .badge.err { color: var(--err); border-color: rgba(248,81,73,0.4); }
    .badge.accent { color: var(--accent); border-color: rgba(88,166,255,0.4); }
    .badge.purple { color: var(--purple); border-color: rgba(163,113,247,0.4); }
    .metrics-bar {
      display: flex;
      gap: 12px;
      padding: 8px 16px;
      background: #11161d;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--muted);
    }
    .metric strong { color: var(--text); font-family: var(--mono); }
    main {
      flex: 1;
      display: grid;
      grid-template-columns: 390px 1fr;
      min-height: 0;
    }
    .sidebar {
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: var(--panel);
    }
    .filters {
      display: flex;
      gap: 8px;
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
    }
    select, button {
      background: var(--panel-alt);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 8px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    button.danger { color: var(--err); border-color: rgba(248,81,73,0.45); }
    button.danger:hover { background: rgba(248,81,73,0.12); }
    button.primary { color: var(--ok); border-color: rgba(63,185,80,0.5); }
    button.primary:hover { background: rgba(63,185,80,0.14); }
    .diff-view {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 0;
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      margin-top: 10px;
    }
    .diff-line { padding: 1px 12px; white-space: pre; }
    .diff-add { background: rgba(63,185,80,0.15); color: #aff5b4; }
    .diff-del { background: rgba(248,81,73,0.16); color: #ffdcd7; }
    .diff-hunk { background: rgba(88,166,255,0.12); color: #79c0ff; }
    .diff-meta { color: var(--muted); font-weight: 600; }
    .approval-box {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 10px 12px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 12px;
    }
    .nav-tabs { display: flex; gap: 6px; }
    .nav-btn.active { border-color: var(--accent); color: var(--accent); background: rgba(88,166,255,0.12); }
    .lang-switch {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
      background: var(--panel-alt);
    }
    .lang-btn {
      border: none;
      border-radius: 0;
      padding: 4px 9px;
      font-size: 11px;
      color: var(--muted);
      background: transparent;
    }
    .lang-btn.active {
      color: var(--text);
      background: rgba(88,166,255,0.2);
      font-weight: 600;
    }
    .group-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 10px;
      background: var(--panel-alt);
      overflow: hidden;
    }
    .group-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 10px;
      background: #141920;
      border-bottom: 1px solid var(--border);
      gap: 8px;
    }
    .role-row {
      padding: 8px 10px;
      border-bottom: 1px solid rgba(48,54,61,0.5);
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .role-row:last-child { border-bottom: none; }
    .role-row:hover { background: rgba(88,166,255,0.06); }
    .role-row.active { background: #1c2635; }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 11px; color: var(--muted); }
    input[type="text"], input[type="number"], textarea {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      font-size: 12px;
      font-family: var(--sans);
    }
    textarea.soul-editor {
      width: 100%;
      min-height: 260px;
      font-family: var(--mono);
      line-height: 1.5;
      resize: vertical;
    }
    .banner {
      padding: 8px 12px;
      border-radius: 6px;
      margin-bottom: 12px;
      font-size: 12px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .banner.ok { border-color: rgba(63,185,80,0.5); color: var(--ok); }
    .banner.err { border-color: rgba(248,81,73,0.5); color: var(--err); }
    .task-list {
      flex: 1;
      overflow-y: auto;
      padding: 6px;
    }
    .task-item {
      padding: 10px;
      border: 1px solid transparent;
      border-radius: 8px;
      margin-bottom: 6px;
      background: var(--panel-alt);
      cursor: pointer;
    }
    .task-item:hover { border-color: var(--border); }
    .task-item.active { border-color: var(--accent); background: #1c2635; }
    .task-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }
    .run-id { font-family: var(--mono); font-size: 11px; color: var(--muted); }
    .task-summary {
      font-size: 12px;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .detail {
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
    }
    .detail-header {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .tabs {
      display: flex;
      gap: 4px;
      padding: 8px 16px 0;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
    }
    .tab {
      border-radius: 6px 6px 0 0;
      border-bottom: none;
      padding: 6px 12px;
      color: var(--muted);
    }
    .tab.active {
      color: var(--text);
      background: var(--bg);
      border-color: var(--border);
    }
    .detail-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
    }
    pre {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      margin: 8px 0 16px;
    }
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 8px;
      margin-bottom: 16px;
    }
    .kv {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
    }
    .kv-label { font-size: 11px; color: var(--muted); }
    .kv-val { font-family: var(--mono); font-size: 12px; margin-top: 2px; word-break: break-all; }
    .artifact-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .empty { color: var(--muted); text-align: center; padding: 40px 16px; }
    .preset-bar { display: flex; gap: 6px; flex-wrap: wrap; padding: 8px 12px; border-bottom: 1px solid var(--border); background: #12171e; }
    .preset-chip { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: #1e2a3a; border: 1px solid #2e425c; color: var(--accent); cursor: pointer; }
    .preset-chip:hover { border-color: var(--accent); background: #24364d; }
    .mcp-bind-box { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin: 12px 0; }
    .mcp-bind-card { border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; margin-top: 8px; background: #0f141b; }
    .mcp-bind-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .tool-checks { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
    .tool-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-family: var(--mono); background: var(--panel); border: 1px solid var(--border); border-radius: 6px; padding: 3px 8px; cursor: pointer; }
    .tool-check input { width: auto; margin: 0; }
    .mcp-tool-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; margin-top: 8px; }
    .mcp-tool-item { background: var(--panel); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; }
    .mcp-tool-name { font-family: var(--mono); font-size: 12px; color: var(--accent); font-weight: 600; }
    .mcp-tool-desc { font-size: 11px; color: var(--muted); margin-top: 3px; }
    @media (max-width: 860px) {
      main { grid-template-columns: 1fr; }
      .sidebar { max-height: 40vh; border-right: none; border-bottom: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>KestrelDock</span>
      <span id="profileBadge" class="badge accent">loading...</span>
      <span id="pressureBadge" class="badge">pressure: -</span>
      <div class="nav-tabs">
        <button id="navTasks" class="nav-btn active">Tasks Monitor</button>
        <button id="navRoles" class="nav-btn">Roles &amp; Groups</button>
        <button id="navMcp" class="nav-btn">MCP Servers</button>
        <button id="navWorkers" class="nav-btn">Workers</button>
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
      <div id="backendBadges" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
      <div class="lang-switch" id="langSwitch" role="group" aria-label="Language">
        <button id="langZh" class="lang-btn" data-lang="zh">中文</button>
        <button id="langEn" class="lang-btn" data-lang="en">EN</button>
      </div>
    </div>
  </header>

  <div class="metrics-bar" id="metricsBar">
    <span class="metric"><span id="lblModel">Model Workers</span>: <strong id="mModel">-</strong></span>
    <span class="metric"><span id="lblTool">Tool Workers</span>: <strong id="mTool">-</strong></span>
    <span class="metric"><span id="lblQueued">Queued</span>: <strong id="mQueued">-</strong></span>
    <span class="metric"><span id="lblSandbox">Sandbox</span>: <strong id="mSandbox">-</strong></span>
    <span class="metric"><span id="lblWorkerCli">Worker CLI</span>: <strong id="mWorkerCli">-</strong></span>
    <span class="metric"><span id="lblSse">SSE</span>: <strong id="mSse">connecting</strong></span>
  </div>

  <main id="tasksView">
    <section class="sidebar">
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
          <div class="run-id" id="mcpEditorSub">Configure external MCP servers once (Blender, Remotion, Google Flow, etc.) and bind tool allowlists per role.</div>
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

  <script>
    const I18N = {
      en: {
        pageTitle: 'KestrelDock — Local Control Plane Monitor',
        navTasks: 'Tasks Monitor',
        navRoles: 'Roles & Groups',
        navMcp: 'MCP Servers',
        navWorkers: 'Workers',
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
        kvL1Hash: 'L1 Prefix Hash',
        noneDeterministic: 'none (deterministic)',
        secError: 'Error',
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
        lblTools: 'Allowed Tools (comma-separated)',
        lblTimeout: 'Timeout (seconds)',
        lblMaxTurns: 'Max Turns',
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
        workerDeleted: 'Removed CLI worker {id}',
        confirmDeleteWorker: 'Delete external CLI worker {id} from workers.yaml?',
        workerBuiltinPiTitle: 'Built-in Default: pi (pi_worker)',
        workerStatusReady: 'Installed',
        workerStatusFallback: 'Not Found (Auto-Fallback)',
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
        pageTitle: 'KestrelDock — 本地多 Agent 观测与审批看板',
        navTasks: '任务监控',
        navRoles: '角色与分组',
        navMcp: 'MCP 服务',
        navWorkers: 'Worker 引擎',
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
        kvL1Hash: 'L1 冻结前缀哈希',
        noneDeterministic: '无（确定性零模型）',
        secError: '错误信息',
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
        lblTools: '允许工具白名单（逗号分隔）',
        lblTimeout: '超时上限（秒）',
        lblMaxTurns: '最大轮次',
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
      },
    };

    function detectInitialLang() {
      try {
        const saved = localStorage.getItem('kestreldock_lang');
        if (saved === 'zh' || saved === 'en') return saved;
      } catch {}
      return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    const state = {
      lang: detectInitialLang(),
      sseStatus: 'connecting',
      status: null,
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

    function applyStaticI18n() {
      document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
      document.title = t('pageTitle');
      document.getElementById('navTasks').textContent = t('navTasks');
      document.getElementById('navRoles').textContent = t('navRoles');
      document.getElementById('navMcp').textContent = t('navMcp');
      document.getElementById('navWorkers').textContent = t('navWorkers');
      document.getElementById('langZh').classList.toggle('active', state.lang === 'zh');
      document.getElementById('langEn').classList.toggle('active', state.lang === 'en');
      document.getElementById('lblModel').textContent = t('lblModel');
      document.getElementById('lblTool').textContent = t('lblTool');
      document.getElementById('lblQueued').textContent = t('lblQueued');
      document.getElementById('lblSandbox').textContent = t('lblSandbox');
      document.getElementById('lblWorkerCli').textContent = t('lblWorkerCli');
      document.getElementById('lblSse').textContent = t('lblSse');
      document.getElementById('mSse').textContent =
        state.sseStatus === 'connected'
          ? t('sseConnected')
          : state.sseStatus === 'reconnecting'
            ? t('sseReconnecting')
            : t('sseConnecting');
      document.getElementById('refreshBtn').textContent = t('refresh');
      document.getElementById('newGroupBtn').textContent = t('newGroupBtn');
      document.getElementById('newRoleBtn').textContent = t('newRoleBtn');
      document.getElementById('refreshGroupsBtn').textContent = t('refresh');
      document.getElementById('newMcpBtn').textContent = t('newMcpBtn');
      document.getElementById('refreshMcpBtn').textContent = t('refresh');
      document.getElementById('newWorkerBtn').textContent = t('newWorkerBtn');
      document.getElementById('refreshWorkersBtn').textContent = t('refresh');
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
      document.getElementById('mSandbox').textContent = st.platform.sandbox_provider;
      const piRt = st.workerRuntimes && st.workerRuntimes.pi;
      document.getElementById('mWorkerCli').textContent = piRt
        ? (piRt.available ? piRt.binary + ' (OK)' : piRt.binary + ' -> ' + t('workerCliFallback'))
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
        const grid = el('div', { class: 'kv-grid' });
        const kvs = [
          [t('kvStatus'), tMap('statusLabels', task.status)],
          [t('kvRole'), task.role],
          [t('kvDuration'), task.metrics && task.metrics.totalMs ? task.metrics.totalMs + ' ms' : '-'],
          [t('kvModelCalls'), task.metrics && task.metrics.modelCalls !== undefined ? String(task.metrics.modelCalls) : '-'],
          [t('kvCacheHit'), task.metrics && task.metrics.cacheHitRatio !== undefined ? (task.metrics.cacheHitRatio * 100).toFixed(1) + '%' : '-'],
          [t('kvSandbox'), task.audit ? task.audit.sandboxType : '-'],
          [t('kvModel'), task.audit && task.audit.baseModelId ? task.audit.baseModelId : t('noneDeterministic')],
          [t('kvL1Hash'), task.audit && task.audit.l1PrefixHash ? task.audit.l1PrefixHash.slice(0, 16) : '-'],
        ];
        for (const [k, v] of kvs) {
          const box = el('div', { class: 'kv' });
          box.appendChild(el('div', { class: 'kv-label' }, k));
          box.appendChild(el('div', { class: 'kv-val' }, v));
          grid.appendChild(box);
        }
        body.appendChild(grid);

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
        for (const a of arts) {
          bar.appendChild(
            el('button', {
              onclick: () => loadArtifact(task.run_id, a.name),
            }, a.name + ' (' + a.sizeBytes + 'B)')
          );
        }
        body.appendChild(bar);
        body.appendChild(
          el('pre', {}, state.artifactText || t('selectArtifactHint'))
        );
      }
    }

    async function fetchAll() {
      const [stRes, tasksRes, grpRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/tasks?limit=100'),
        fetch('/api/groups'),
      ]);
      if (stRes.ok) state.status = await stRes.json();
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
      renderStatus();
      renderTaskList();
      if (state.selectedRunId) {
        await refreshSelected(state.selectedRunId);
      }
    }

    function populateRoleFilter() {
      const sel = document.getElementById('filterRole');
      const prev = sel.value;
      sel.replaceChildren(el('option', { value: '' }, t('allRoles')));
      for (const g of state.groupsData.groups || []) {
        const og = el('optgroup', { label: g.id + ' — ' + g.title });
        for (const r of g.roles || []) {
          og.appendChild(el('option', { value: r.name }, r.id));
        }
        sel.appendChild(og);
      }
      sel.value = prev;
    }

    function switchView(mode) {
      state.viewMode = mode;
      document.getElementById('tasksView').style.display = mode === 'tasks' ? 'grid' : 'none';
      document.getElementById('rolesView').style.display = mode === 'roles' ? 'grid' : 'none';
      document.getElementById('mcpView').style.display = mode === 'mcp' ? 'grid' : 'none';
      document.getElementById('workersView').style.display = mode === 'workers' ? 'grid' : 'none';
      document.getElementById('navTasks').classList.toggle('active', mode === 'tasks');
      document.getElementById('navRoles').classList.toggle('active', mode === 'roles');
      document.getElementById('navMcp').classList.toggle('active', mode === 'mcp');
      document.getElementById('navWorkers').classList.toggle('active', mode === 'workers');
      if (mode === 'roles') {
        fetchMcpServers();
        fetchWorkers();
        fetchGroups();
      } else if (mode === 'mcp') {
        fetchMcpServers();
      } else if (mode === 'workers') {
        fetchWorkers();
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
      if (pi) {
        const piCard = el('div', { class: 'group-card' });
        const piHead = el('div', { class: 'task-head' });
        piHead.appendChild(el('strong', {}, t('workerBuiltinPiTitle')));
        piHead.appendChild(
          el('span', { class: 'badge ' + (pi.available ? 'ok' : 'warn') }, pi.available ? t('workerStatusReady') : t('workerStatusFallback'))
        );
        piCard.appendChild(piHead);
        piCard.appendChild(el('div', { class: 'run-id' }, pi.available ? pi.resolvedPath : (pi.binary + ' -> generic_agent')));
        list.appendChild(piCard);
      }

      const workers = state.workersData.workers || [];
      if (workers.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('workersEmptyList')));
        return;
      }
      for (const w of workers) {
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
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;' });
        badges.appendChild(
          el('span', { class: 'badge ' + (w.available ? 'ok' : 'warn') }, w.available ? t('workerStatusReady') : t('workerStatusFallback'))
        );
        badges.appendChild(
          el('span', { class: 'badge ' + (w.enabled ? 'accent' : 'err') }, w.enabled ? t('on') : t('off'))
        );
        head.appendChild(badges);
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, w.id + ' · ' + w.command + ' · ' + w.network_policy));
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
        network_policy: 'allow_egress',
        use_os_sandbox: false,
        fallback_to_builtin: true,
        fallback_on_error: false,
        timeout_seconds: 300,
      });

      titleEl.textContent = isNew ? t('workerCreateTitle') : t('workerEditTitle', { id: existing.id });
      subEl.textContent = t('mcpConfigFile') + ': ' + (state.workersData.config_path || '~/.kestreldock/workers.yaml');

      const grid = el('div', { class: 'form-grid' });
      const mkField = (label, node) => {
        const d = el('div', { class: 'field' });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        grid.appendChild(d);
        return node;
      };

      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'claude_code' });
      if (!isNew) idInp.disabled = true;
      mkField(t('lblWorkerId'), idInp);

      const titleInp = mkField(t('lblWorkerTitle'), el('input', { type: 'text', value: initial.title || '', placeholder: 'Claude Code' }));
      const cmdInp = mkField(t('lblWorkerCmd'), el('input', { type: 'text', value: initial.command || '', placeholder: 'claude' }));
      const argsInp = mkField(t('lblWorkerArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: '-p, --output-format, json, {prompt}' }));

      const promptModeSel = el('select', {});
      promptModeSel.appendChild(el('option', { value: 'arg' }, 'arg ({prompt})'));
      promptModeSel.appendChild(el('option', { value: 'stdin' }, 'stdin'));
      promptModeSel.value = initial.prompt_mode || 'arg';
      mkField(t('lblWorkerPromptMode'), promptModeSel);

      const outputModeSel = el('select', {});
      outputModeSel.appendChild(el('option', { value: 'text' }, 'text'));
      outputModeSel.appendChild(el('option', { value: 'claude_json' }, 'claude_json'));
      outputModeSel.appendChild(el('option', { value: 'codex_jsonl' }, 'codex_jsonl'));
      outputModeSel.value = initial.output_mode || 'text';
      mkField(t('lblWorkerOutputMode'), outputModeSel);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.value = initial.network_policy || 'allow_egress';
      mkField(t('lblMcpNetwork'), netSel);

      const timeoutInp = mkField(t('lblTimeout'), el('input', { type: 'number', min: '10', max: '3600', value: String(initial.timeout_seconds || 300) }));

      const sbSel = el('select', {});
      sbSel.appendChild(el('option', { value: 'false' }, 'false'));
      sbSel.appendChild(el('option', { value: 'true' }, 'true'));
      sbSel.value = String(Boolean(initial.use_os_sandbox));
      mkField(t('lblWorkerSandbox'), sbSel);

      const fbSel = el('select', {});
      fbSel.appendChild(el('option', { value: 'true' }, 'true'));
      fbSel.appendChild(el('option', { value: 'false' }, 'false'));
      fbSel.value = String(initial.fallback_to_builtin !== false);
      mkField(t('lblWorkerFallback'), fbSel);

      const fbErrSel = el('select', {});
      fbErrSel.appendChild(el('option', { value: 'false' }, 'false'));
      fbErrSel.appendChild(el('option', { value: 'true' }, 'true'));
      fbErrSel.value = String(Boolean(initial.fallback_on_error));
      mkField(t('lblWorkerFallbackOnError'), fbErrSel);

      const descInp = mkField(t('lblDescription'), el('input', { type: 'text', value: initial.description || '' }));

      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      const envWrap = el('div', { class: 'field', style: 'grid-column:1 / -1;' });
      envWrap.appendChild(el('label', {}, t('lblMcpEnv')));
      envWrap.appendChild(envTa);
      grid.appendChild(envWrap);

      body.appendChild(grid);

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const targetId = idInp.value.trim();
            const payload = {
              title: titleInp.value.trim() || targetId,
              enabled: existing ? existing.enabled : true,
              description: descInp.value.trim(),
              command: cmdInp.value.trim(),
              args: argsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
              prompt_mode: promptModeSel.value,
              output_mode: outputModeSel.value,
              network_policy: netSel.value,
              use_os_sandbox: sbSel.value === 'true',
              fallback_to_builtin: fbSel.value === 'true',
              fallback_on_error: fbErrSel.value === 'true',
              timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 300,
              env: parseKvLines(envTa.value, '='),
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
                state.workerBanner = { ok: true, text: t('workerTestOk', { path: data.resolvedPath, ver: data.versionOutput || 'OK' }) };
              } else {
                state.workerBanner = { ok: false, text: t('workerTestFail', { err: data.error || ('HTTP ' + res.status) }) };
              }
              await fetchWorkers();
            },
          }, t('btnTestWorker'))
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
          }, '+ ' + p.title)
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

      const grid = el('div', { class: 'form-grid' });
      const mkField = (label, node) => {
        const d = el('div', { class: 'field' });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        grid.appendChild(d);
        return node;
      };

      const idInp = el('input', { type: 'text', value: initial.id || '', placeholder: 'blender' });
      if (!isNew) idInp.disabled = true;
      mkField(t('lblMcpId'), idInp);

      const transportSel = el('select', {});
      transportSel.appendChild(el('option', { value: 'stdio' }, 'stdio (local command)'));
      transportSel.appendChild(el('option', { value: 'streamable_http' }, 'streamable_http (remote URL)'));
      transportSel.value = initial.transport || 'stdio';
      mkField(t('lblMcpTransport'), transportSel);

      const descInp = el('input', { type: 'text', value: initial.description || '' });
      mkField(t('lblDescription'), descInp);

      const netSel = el('select', {});
      netSel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
      netSel.appendChild(el('option', { value: 'allow_egress' }, 'allow_egress'));
      netSel.value = initial.network_policy || 'local_only';
      mkField(t('lblMcpNetwork'), netSel);

      const concInp = el('input', { type: 'number', min: '1', max: '32', value: String(initial.max_concurrency || 2) });
      mkField(t('lblMcpConcurrency'), concInp);

      const timeoutInp = el('input', { type: 'number', min: '5', max: '3600', value: String(initial.tool_timeout_seconds || 180) });
      mkField(t('lblMcpTimeout'), timeoutInp);

      const ttlInp = el('input', { type: 'number', min: '10', max: '86400', value: String(initial.idle_ttl_seconds || 600) });
      mkField(t('lblMcpIdleTtl'), ttlInp);

      body.appendChild(grid);

      const stdioSection = el('div', { class: 'form-grid' });
      const mkStdio = (label, node) => {
        const d = el('div', { class: 'field' });
        d.appendChild(el('label', {}, label));
        d.appendChild(node);
        stdioSection.appendChild(d);
        return node;
      };
      const cmdInp = mkStdio(t('lblMcpCommand'), el('input', { type: 'text', value: initial.command || '', placeholder: 'uvx' }));
      const argsInp = mkStdio(t('lblMcpArgs'), el('input', { type: 'text', value: (initial.args || []).join(', '), placeholder: 'blender-mcp' }));
      const cwdInp = mkStdio(t('lblMcpCwd'), el('input', { type: 'text', value: initial.cwd || '' }));
      const envTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      envTa.value = formatKvLines(initial.env, '=');
      const envWrap = el('div', { class: 'field', style: 'grid-column:1 / -1;' });
      envWrap.appendChild(el('label', {}, t('lblMcpEnv')));
      envWrap.appendChild(envTa);
      stdioSection.appendChild(envWrap);
      body.appendChild(stdioSection);

      const httpSection = el('div', { class: 'form-grid' });
      const urlWrap = el('div', { class: 'field', style: 'grid-column:1 / -1;' });
      urlWrap.appendChild(el('label', {}, t('lblMcpUrl')));
      const urlInp = el('input', { type: 'text', value: initial.url || '', placeholder: 'https://your-mcp-endpoint/mcp' });
      urlWrap.appendChild(urlInp);
      httpSection.appendChild(urlWrap);
      const hdrWrap = el('div', { class: 'field', style: 'grid-column:1 / -1;' });
      hdrWrap.appendChild(el('label', {}, t('lblMcpHeaders')));
      const hdrTa = el('textarea', { style: 'min-height:76px;font-family:var(--mono);font-size:12px;' });
      hdrTa.value = formatKvLines(initial.headers, ': ');
      hdrWrap.appendChild(hdrTa);
      httpSection.appendChild(hdrWrap);
      body.appendChild(httpSection);

      const syncTransportVis = () => {
        const isStdio = transportSel.value === 'stdio';
        stdioSection.style.display = isStdio ? 'grid' : 'none';
        httpSection.style.display = isStdio ? 'none' : 'grid';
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
        const grid = el('div', { class: 'form-grid' });

        const fId = el('div', { class: 'field' });
        fId.appendChild(el('label', {}, t('lblGroupId')));
        const inpId = el('input', { type: 'text', id: 'ngId', placeholder: 'marketing' });
        fId.appendChild(inpId);

        const fTitle = el('div', { class: 'field' });
        fTitle.appendChild(el('label', {}, t('lblDisplayTitle')));
        const inpTitle = el('input', { type: 'text', id: 'ngTitle', placeholder: '市场营销 (Marketing)' });
        fTitle.appendChild(inpTitle);

        const fDesc = el('div', { class: 'field' });
        fDesc.appendChild(el('label', {}, t('lblDescription')));
        const inpDesc = el('input', { type: 'text', id: 'ngDesc', placeholder: 'Campaign ideas, positioning & messaging' });
        fDesc.appendChild(inpDesc);

        grid.appendChild(fId);
        grid.appendChild(fTitle);
        grid.appendChild(fDesc);
        body.appendChild(grid);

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

        const grid = el('div', { class: 'form-grid' });

        const mkField = (label, inputNode) => {
          const d = el('div', { class: 'field' });
          d.appendChild(el('label', {}, label));
          d.appendChild(inputNode);
          grid.appendChild(d);
          return inputNode;
        };

        const groupSel = el('select', {});
        for (const g of state.groupsData.groups || []) {
          groupSel.appendChild(el('option', { value: g.id }, g.id + ' (' + g.title + ')'));
        }
        if (role) {
          groupSel.value = role.group;
          groupSel.disabled = true;
        }
        mkField(t('lblGroup'), groupSel);

        const nameInp = el('input', { type: 'text', value: role ? role.name : '', placeholder: 'script_writer' });
        if (role) nameInp.disabled = true;
        mkField(t('lblRoleName'), nameInp);

        const descInp = el('input', { type: 'text', value: role ? role.description : '', placeholder: 'What this role does' });
        mkField(t('lblDescription'), descInp);

        const adapterSel = el('select', {});
        for (const a of ['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage']) {
          adapterSel.appendChild(el('option', { value: a }, a));
        }
        adapterSel.value = role ? role.adapter : 'pi_worker';
        mkField(t('lblAdapter'), adapterSel);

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
        grid.appendChild(workerIdField);
        const syncWorkerFieldVis = () => {
          workerIdField.style.display = adapterSel.value === 'cli_worker' ? 'flex' : 'none';
        };
        adapterSel.addEventListener('change', syncWorkerFieldVis);
        syncWorkerFieldVis();

        const capSel = el('select', {});
        capSel.appendChild(el('option', { value: '' }, t('capNone')));
        for (const c of state.groupsData.capabilities || ['general_research', 'coding_fast', 'coding_deep', 'vision_inspect']) {
          capSel.appendChild(el('option', { value: c }, c));
        }
        capSel.value = role && role.capability ? role.capability : (isNew ? 'general_research' : '');
        mkField(t('lblCapability'), capSel);

        const policySel = el('select', {});
        policySel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
        policySel.appendChild(el('option', { value: 'cloud_allowed' }, 'cloud_allowed'));
        policySel.value = role ? role.data_policy : 'local_only';
        mkField(t('lblDataPolicy'), policySel);

        const sbSel = el('select', {});
        for (const s of ['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net']) {
          sbSel.appendChild(el('option', { value: s }, s));
        }
        sbSel.value = role ? role.sandbox_profile : 'readonly_local_only';
        mkField(t('lblSandboxProfile'), sbSel);

        const waSel = el('select', {});
        for (const w of ['none', 'artifacts_only', 'isolated_worktree']) {
          waSel.appendChild(el('option', { value: w }, w));
        }
        waSel.value = role ? role.write_access : 'artifacts_only';
        mkField(t('lblWriteAccess'), waSel);

        const toolsInp = el('input', { type: 'text', value: role ? (role.tools || []).join(', ') : 'read' });
        mkField(t('lblTools'), toolsInp);

        const timeoutInp = el('input', { type: 'number', value: String(role ? role.timeout_seconds : 240) });
        mkField(t('lblTimeout'), timeoutInp);

        const turnsInp = el('input', { type: 'number', value: String(role ? role.max_turns : 4) });
        mkField(t('lblMaxTurns'), turnsInp);

        body.appendChild(grid);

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

        const soulWrap = el('div', { class: 'field' });
        soulWrap.appendChild(el('label', {}, t('lblSoul')));
        const soulTa = el('textarea', { class: 'soul-editor' });
        soulTa.value = role
          ? role.soulContent
          : '# Role: Custom Worker\\n\\nYou are a focused local sub-agent inside KestrelDock.\\n\\n## Responsibilities\\n- Complete the requested task concisely and accurately.\\n\\n## Output Expectations\\nProvide a clear Markdown report with Summary, Sections, and Notes.';
        soulWrap.appendChild(soulTa);
        body.appendChild(soulWrap);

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
                tools: toolsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                mcp_tools: mcpToolsPayload,
                timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 240,
                max_turns: Number.parseInt(turnsInp.value, 10) || 4,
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
        } catch {}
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
    document.getElementById('navTasks').addEventListener('click', () => switchView('tasks'));
    document.getElementById('navRoles').addEventListener('click', () => switchView('roles'));
    document.getElementById('navMcp').addEventListener('click', () => switchView('mcp'));
    document.getElementById('navWorkers').addEventListener('click', () => switchView('workers'));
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
      };
      es.onerror = () => {
        state.sseStatus = 'reconnecting';
        document.getElementById('mSse').textContent = t('sseReconnecting');
      };
      es.addEventListener('snapshot', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          state.status = data.status;
          state.tasks = data.tasks;
          renderStatus();
          renderTaskList();
          if (state.selectedRunId) {
            const match = state.tasks.find((task) => task.run_id === state.selectedRunId);
            if (match && state.selectedDetail) {
              state.selectedDetail.task = match;
              if (state.activeTab === 'overview') renderDetail();
            }
          }
        } catch {}
      });
    }

    applyStaticI18n();
    fetchAll();
    connectGlobalStream();
  </script>
</body>
</html>
`;
}
