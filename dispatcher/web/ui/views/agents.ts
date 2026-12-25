/**
 * Modular Dashboard View — Agent Operations & Observability.
 */

export function renderAgentsViewMarkup(): string {
  return `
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
      </main>`;
}

export function renderAgentsClientScript(): string {
  return `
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
    }`;
}
