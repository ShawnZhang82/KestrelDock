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
    </div>
    <div id="backendBadges" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
  </header>

  <div class="metrics-bar" id="metricsBar">
    <span class="metric">Model Workers: <strong id="mModel">-</strong></span>
    <span class="metric">Tool Workers: <strong id="mTool">-</strong></span>
    <span class="metric">Queued: <strong id="mQueued">-</strong></span>
    <span class="metric">Sandbox: <strong id="mSandbox">-</strong></span>
    <span class="metric">SSE: <strong id="mSse">connecting</strong></span>
  </div>

  <main>
    <section class="sidebar">
      <div class="filters">
        <select id="filterRole">
          <option value="">All Roles</option>
          <option value="tool_runner">tool_runner</option>
          <option value="scout">scout</option>
          <option value="reviewer">reviewer</option>
          <option value="tester">tester</option>
          <option value="writer">writer</option>
          <option value="researcher">researcher</option>
          <option value="ui_inspector">ui_inspector</option>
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
        <button class="tab active" data-tab="overview">Overview &amp; Result</button>
        <button class="tab" data-tab="diff">Diff &amp; Approval</button>
        <button class="tab" data-tab="events">Events</button>
        <button class="tab" data-tab="logs">Worker Log</button>
        <button class="tab" data-tab="artifacts">Artifacts</button>
      </div>
      <div class="detail-body" id="detailBody">
        <div class="empty">No task selected.</div>
      </div>
    </section>
  </main>

  <script>
    const state = {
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
    };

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
      pBadge.textContent = 'pressure: ' + st.scheduler.pressureLevel;
      pBadge.className = 'badge ' + pressureClass(st.scheduler.pressureLevel);

      document.getElementById('mModel').textContent =
        st.scheduler.activeModel + '/' + st.scheduler.effectiveModelLimit;
      document.getElementById('mTool').textContent =
        st.scheduler.activeTool + '/' + st.scheduler.activeToolLimit;
      document.getElementById('mQueued').textContent =
        st.scheduler.queuedTotal + '/' + st.scheduler.maxQueueSize;
      document.getElementById('mSandbox').textContent = st.platform.sandbox_provider;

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
        container.appendChild(el('div', { class: 'empty' }, 'No matching tasks.'));
        return;
      }

      for (const t of filtered) {
        const item = el('div', {
          class: 'task-item' + (t.run_id === state.selectedRunId ? ' active' : ''),
          onclick: () => selectTask(t.run_id),
        });
        const head = el('div', { class: 'task-head' });
        const left = el('div', { style: 'display:flex;gap:6px;align-items:center;' });
        left.appendChild(el('span', { class: 'badge purple' }, t.role));
        left.appendChild(el('span', { class: 'badge ' + statusClass(t.status) }, t.status));
        if (t.approval_status) {
          left.appendChild(
            el(
              'span',
              {
                class:
                  'badge ' +
                  (t.approval_status === 'approved'
                    ? 'ok'
                    : t.approval_status === 'rejected'
                      ? 'err'
                      : 'warn'),
              },
              t.approval_status
            )
          );
        }
        const dur = t.metrics && t.metrics.totalMs ? t.metrics.totalMs + 'ms' : '';
        head.appendChild(left);
        head.appendChild(el('span', { class: 'run-id' }, dur));
        item.appendChild(head);
        item.appendChild(el('div', { class: 'run-id' }, t.run_id));
        item.appendChild(
          el(
            'div',
            { class: 'task-summary' },
            t.summary || (t.error ? t.error.code + ': ' + t.error.message : '(in progress)')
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
        body.replaceChildren(el('div', { class: 'empty' }, 'No task selected.'));
        return;
      }

      const t = detail.task;
      tabBar.style.display = 'flex';
      document.getElementById('detailTitle').textContent = t.role + ' — ' + t.run_id;
      document.getElementById('detailSub').textContent =
        'status=' + t.status + ' · created=' + t.created_at;

      actions.replaceChildren();
      const nonTerminal = !['succeeded', 'failed', 'cancelled', 'timed_out'].includes(t.status);
      if (nonTerminal) {
        actions.appendChild(
          el('button', {
            class: 'danger',
            onclick: () => cancelTask(t.run_id),
          }, 'Cancel Task')
        );
      }

      body.replaceChildren();
      if (state.activeTab === 'overview') {
        const grid = el('div', { class: 'kv-grid' });
        const kvs = [
          ['Status', t.status],
          ['Role', t.role],
          ['Duration', t.metrics && t.metrics.totalMs ? t.metrics.totalMs + ' ms' : '-'],
          ['Model Calls', t.metrics && t.metrics.modelCalls !== undefined ? String(t.metrics.modelCalls) : '-'],
          ['Cache Hit', t.metrics && t.metrics.cacheHitRatio !== undefined ? (t.metrics.cacheHitRatio * 100).toFixed(1) + '%' : '-'],
          ['Sandbox', t.audit ? t.audit.sandboxType : '-'],
          ['Model', t.audit && t.audit.baseModelId ? t.audit.baseModelId : 'none (deterministic)'],
          ['L1 Prefix Hash', t.audit && t.audit.l1PrefixHash ? t.audit.l1PrefixHash.slice(0, 16) : '-'],
        ];
        for (const [k, v] of kvs) {
          const box = el('div', { class: 'kv' });
          box.appendChild(el('div', { class: 'kv-label' }, k));
          box.appendChild(el('div', { class: 'kv-val' }, v));
          grid.appendChild(box);
        }
        body.appendChild(grid);

        if (t.error) {
          body.appendChild(el('strong', {}, 'Error'));
          body.appendChild(el('pre', {}, JSON.stringify(t.error, null, 2)));
        }
        body.appendChild(el('strong', {}, 'Structured Result'));
        body.appendChild(el('pre', {}, JSON.stringify(t.result, null, 2)));
        body.appendChild(el('strong', {}, 'Audit Metadata'));
        body.appendChild(el('pre', {}, JSON.stringify(t.audit, null, 2)));
      } else if (state.activeTab === 'diff') {
        const dp = state.diffPreview;
        if (!dp) {
          body.appendChild(el('div', { class: 'empty' }, 'Loading diff preview...'));
          return;
        }
        const box = el('div', { class: 'approval-box' });
        const info = el('div');
        info.appendChild(
          el(
            'div',
            {},
            'Approval Status: ' + (dp.approval_status || 'n/a') +
              ' · Changed Files: ' + (dp.changed_files.length)
          )
        );
        if (dp.review_run_id) {
          const revBtn = el(
            'button',
            { style: 'margin-top:6px;', onclick: () => selectTask(dp.review_run_id) },
            'Open Reviewer Run: ' + dp.review_run_id
          );
          info.appendChild(revBtn);
        }
        box.appendChild(info);

        if (dp.approval_status === 'pending_approval') {
          const btnGroup = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
          btnGroup.appendChild(
            el('button', { onclick: () => triggerReview(t.run_id) }, 'Run Reviewer Cross-Check')
          );
          btnGroup.appendChild(
            el(
              'button',
              { class: 'primary', onclick: () => approveTask(t.run_id) },
              'Approve & Apply Patch'
            )
          );
          btnGroup.appendChild(
            el(
              'button',
              { class: 'danger', onclick: () => rejectTask(t.run_id) },
              'Reject & Discard'
            )
          );
          box.appendChild(btnGroup);
        }
        body.appendChild(box);

        if (dp.changed_files.length > 0) {
          body.appendChild(el('strong', {}, 'Changed Files: ' + dp.changed_files.join(', ')));
        }

        const diffBox = el('div', { class: 'diff-view' });
        if (!dp.patch_diff) {
          diffBox.appendChild(el('div', { class: 'empty' }, 'No patch.diff generated for this task.'));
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
        body.appendChild(el('pre', {}, lines.join('\\n') || '(no events yet)'));
      } else if (state.activeTab === 'logs') {
        body.appendChild(el('pre', {}, state.workerLogText || '(no worker.log output)'));
      } else if (state.activeTab === 'artifacts') {
        const bar = el('div', { class: 'artifact-bar' });
        const arts = t.artifacts || [];
        if (arts.length === 0) {
          body.appendChild(el('div', { class: 'empty' }, 'No artifacts recorded.'));
          return;
        }
        for (const a of arts) {
          bar.appendChild(
            el('button', {
              onclick: () => loadArtifact(t.run_id, a.name),
            }, a.name + ' (' + a.sizeBytes + 'B)')
          );
        }
        body.appendChild(bar);
        body.appendChild(
          el('pre', {}, state.artifactText || 'Select an artifact above to preview.')
        );
      }
    }

    async function fetchAll() {
      const [stRes, tasksRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/tasks?limit=100'),
      ]);
      if (stRes.ok) state.status = await stRes.json();
      if (tasksRes.ok) {
        const data = await tasksRes.json();
        state.tasks = data.tasks || [];
      }
      renderStatus();
      renderTaskList();
      if (state.selectedRunId) {
        await refreshSelected(state.selectedRunId);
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
        state.artifactText = data.content || '(empty)';
      } else {
        state.artifactText = 'Failed to load artifact: HTTP ' + res.status;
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
        state.workerLogText = '(no worker.log for this task)';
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
      if (!confirm('Apply patch.diff from ' + runId + ' to the main workspace and clean up the isolated worktree?')) {
        return;
      }
      const res = await fetch('/api/tasks/' + encodeURIComponent(runId) + '/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'Approved via KestrelDock Web Dashboard' }),
      });
      const data = await res.json();
      if (!res.ok) {
        alert('Approve failed: ' + (data.error ? data.error.message : res.status));
        return;
      }
      await fetchAll();
      await loadDiffPreview(runId);
    }

    async function rejectTask(runId) {
      if (!confirm('Reject patch from ' + runId + ' and delete the isolated worktree?')) {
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
        document.getElementById('mSse').textContent = 'connected';
      };
      es.onerror = () => {
        document.getElementById('mSse').textContent = 'reconnecting...';
      };
      es.addEventListener('snapshot', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          state.status = data.status;
          state.tasks = data.tasks;
          renderStatus();
          renderTaskList();
          if (state.selectedRunId) {
            const match = state.tasks.find((t) => t.run_id === state.selectedRunId);
            if (match && state.selectedDetail) {
              state.selectedDetail.task = match;
              if (state.activeTab === 'overview') renderDetail();
            }
          }
        } catch {}
      });
    }

    fetchAll();
    connectGlobalStream();
  </script>
</body>
</html>
`;
}
