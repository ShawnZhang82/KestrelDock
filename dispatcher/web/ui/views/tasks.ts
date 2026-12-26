/**
 * Modular Dashboard View — Tasks, Detail Inspector, Approvals & Quick Dispatch.
 */

export function renderTasksViewMarkup(): string {
  return `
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
      </main>`;
}

export function renderTasksClientScript(): string {
  return `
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
          [t('kvFulfillment'), task.fulfillment ? tMap('fulfillmentLabels', task.fulfillment) : '-'],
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
    }`;
}
