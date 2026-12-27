/**
 * Phase 1 — Workflow Studio UI module (P15 / P18.1–P18.3).
 *
 * Features:
 * - Workflow Catalog browsing, version history, templates, sanitized bundle import/export
 * - Visual Stage/Metadata/Input-Schema Editor + Raw JSON mode with real-time `POST /api/workflows/validate`
 * - Interactive zero-dependency layered SVG DAG viewer (click any node to edit in visual mode)
 * - Draft -> Validate -> Publish -> Rollback lifecycle controls
 * - Parameterized Workflow Run Console with auto-generated input form, human approval (`Approve`/`Reject`),
 *   `Resume`/`Cancel`, run events, artifacts, and artifact lineage tracing (`GET /api/workflow-artifacts/:id/lineage`).
 */

export function renderWorkflowsViewMarkup(): string {
  return `
      <main id="workflowsView" class="storage-view" style="display:none;">
        <section class="detail incidents-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="workflowsTitle">Workflow Studio &amp; Run Console</strong>
              <div class="run-id" id="workflowsSubtitle">Author, validate, version, visualize (SVG DAG), execute, and approve multi-stage P15 workflows.</div>
            </div>
            <div class="cp-actions">
              <button id="wfNewDraftBtn" type="button" class="primary">+ New Workflow</button>
              <button id="wfImportBundleBtn" type="button">Import Bundle (.kdkwf)</button>
              <button id="refreshWorkflowsBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="workflowsBody">
            <div class="empty">Open Workflows to load the Workflow Catalog and Runs.</div>
          </div>
        </section>
      </main>`;
}

export function renderWorkflowsClientScript(): string {
  return `
    // ---- Phase 1: Workflow Studio & Run Console ----
    const wfState = {
      subTab: 'catalog', // 'catalog' | 'runs' | 'templates'
      editorMode: 'visual', // 'visual' | 'json'
      selectedStageIndex: 0,
      catalog: [],
      templates: [],
      runs: [],
      selectedWorkflowId: '',
      selectedVersion: '1.0.0',
      versions: [],
      selectedRunId: '',
      selectedRun: null,
      runEvents: [],
      runArtifacts: [],
      approvalContexts: {},
      runCollaboration: null,
      approvalFormByStage: {},
      artifactLineage: null,
      allowBreakingPublish: false,
      validationResult: null,
      banner: null,
      draftJson: '',
      draftVersion: '1.0.0',
      draftWorkflowId: 'custom.pipeline',
      runTargetWorkflowId: '',
      runTargetDef: null,
      runInputMode: 'form', // 'form' | 'json'
      runFormValues: {},
      runInputsJson: '{"brief":"Run from Dashboard"}',
      bundleWizardOpen: false,
      bundleRawJson: '',
      bundleInspection: null,
      bundleConflictPolicy: 'bump_version',
      bundleInstallTools: true,
      bundleSanitizeExport: true,
      fleetReadiness: null,
      fleetSyncResult: null,
      pullSourceNodeId: '',
      pullToolName: '',
      pullAttachPublish: false,
      pullResult: null,
    };

    function makeDefaultWorkflowDef(workflowId) {
      return {
        schemaVersion: 1,
        workflowId: workflowId || 'custom.pipeline',
        name: state.lang === 'zh' ? '自定义工作流' : 'Custom Pipeline',
        owner: 'platform',
        description: state.lang === 'zh' ? '多阶段结构化工作流' : 'Structured multi-stage workflow',
        tags: ['custom'],
        inputSchema: { fields: { brief: { type: 'string', required: true } } },
        outputSchema: { fields: { summary: { type: 'string', required: false } } },
        permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] },
        compatibility: { minKdkVersion: '0.5.0' },
        placement: { scope: 'fleet_portable', strategy: 'per_stage' },
        maxParallel: 2,
        failurePolicy: 'stop',
        nodes: [
          {
            id: 'stage_1',
            kind: 'worker_tool',
            dependsOn: [],
            toolName: 'shell_exec',
            toolArgs: { command: 'pwd' },
          },
        ],
        edges: [],
      };
    }

    function parseWorkflowDraftSafe() {
      try {
        const parsed = JSON.parse(wfState.draftJson || '{}');
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }

    function ensureWorkflowDefShape(raw) {
      const def = raw && typeof raw === 'object' ? raw : makeDefaultWorkflowDef(wfState.draftWorkflowId);
      def.schemaVersion = 1;
      if (!def.workflowId) def.workflowId = wfState.draftWorkflowId || 'custom.pipeline';
      if (!def.name) def.name = def.workflowId;
      if (!def.owner) def.owner = 'platform';
      if (typeof def.description !== 'string') def.description = '';
      if (!Array.isArray(def.tags)) def.tags = [];
      if (!def.inputSchema || typeof def.inputSchema !== 'object') def.inputSchema = { fields: {} };
      if (!def.inputSchema.fields || typeof def.inputSchema.fields !== 'object') def.inputSchema.fields = {};
      if (!def.outputSchema || typeof def.outputSchema !== 'object') def.outputSchema = { fields: {} };
      if (!def.outputSchema.fields || typeof def.outputSchema.fields !== 'object') def.outputSchema.fields = {};
      if (!def.permissionRequirements || typeof def.permissionRequirements !== 'object') {
        def.permissionRequirements = { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] };
      }
      if (!def.compatibility || typeof def.compatibility !== 'object') def.compatibility = { minKdkVersion: '0.5.0' };
      if (!def.placement || typeof def.placement !== 'object') {
        def.placement = { scope: 'fleet_portable', strategy: 'per_stage' };
      }
      if (!Number.isFinite(Number(def.maxParallel)) || Number(def.maxParallel) < 1) def.maxParallel = 2;
      if (!def.failurePolicy) def.failurePolicy = 'stop';
      if (!Array.isArray(def.nodes)) def.nodes = [];
      if (!Array.isArray(def.edges)) def.edges = [];
      return def;
    }

    function commitWorkflowDef(def, rerender) {
      wfState.draftWorkflowId = def.workflowId || wfState.draftWorkflowId;
      wfState.draftJson = JSON.stringify(def, null, 2);
      if (rerender !== false) renderWorkflowsView();
    }

    function collectWorkflowAgentChoices() {
      const out = [];
      const seen = new Set();
      // P28.1: Role-first ordering — canonical Roles come first (bind via P24.1 node.roleId)
      for (const g of ((state.groupsData && state.groupsData.groups) || [])) {
        for (const r of (g.roles || [])) {
          const rid = r.id || r.name;
          if (rid && !seen.has('role:' + rid)) {
            seen.add('role:' + rid);
            out.push({
              value: rid,
              bindingKind: 'role',
              label: '[Role] ' + rid + (r.description ? ' — ' + r.description.slice(0, 32) : ''),
            });
          }
        }
      }
      // Explicit custom Agents (version-pinned / canary governance) come next
      for (const a of (state.agentsCatalog || [])) {
        if (a && a.id && a.source === 'local_registry' && !seen.has('agent:' + a.id)) {
          seen.add('agent:' + a.id);
          out.push({
            value: a.id,
            bindingKind: 'agent',
            label: '[Agent] ' + a.id + (a.role && a.role !== a.id ? ' (' + a.role + ')' : ''),
          });
        }
      }
      if (!out.length) {
        for (const fallback of ['coding/scout', 'coding/reviewer', 'general/tool_runner', 'copywriting/drafter']) {
          out.push({ value: fallback, bindingKind: 'role', label: '[Role] ' + fallback });
        }
      }
      return out;
    }

    function wfKindLabel(kind) {
      const zh = state.lang === 'zh';
      const map = zh
        ? {
            agent: 'Agent 任务',
            worker_tool: '工具执行',
            compete: '多 Agent 竞优',
            team: '工作组协同',
            approval: '人工审批',
            human_approval: '人工审批',
            quality_gate: '质量门禁',
            condition: '条件分支',
            artifact: '产物收集',
            subworkflow: '子工作流',
          }
        : {
            agent: 'Agent Task',
            worker_tool: 'Worker Tool',
            compete: 'Agent Compete',
            team: 'Agent Team',
            approval: 'Approval Gate',
            human_approval: 'Approval Gate',
            quality_gate: 'Quality Gate',
            condition: 'Condition',
            artifact: 'Artifact',
            subworkflow: 'Subworkflow',
          };
      return map[kind] || kind || 'stage';
    }

    function makeStageByKind(kind, nodes, afterStageId) {
      const existingIds = new Set((nodes || []).map((n) => n.id));
      const prefixMap = {
        agent: 'agent',
        worker_tool: 'tool',
        compete: 'compete',
        team: 'team',
        approval: 'approval',
        quality_gate: 'gate',
        condition: 'cond',
        artifact: 'artifact',
        subworkflow: 'subwf',
      };
      const prefix = prefixMap[kind] || 'stage';
      let idx = (nodes || []).length + 1;
      let id = prefix + '_' + idx;
      while (existingIds.has(id)) {
        idx += 1;
        id = prefix + '_' + idx;
      }
      const deps = afterStageId ? [afterStageId] : [];
      if (kind === 'agent') {
        const choices = collectWorkflowAgentChoices();
        const firstChoice = choices[0] || { value: 'coding/scout', bindingKind: 'role' };
        return {
          id,
          kind: 'agent',
          dependsOn: deps,
          ...(firstChoice.bindingKind === 'agent'
            ? { agentId: firstChoice.value }
            : { roleId: firstChoice.value }),
          taskPrompt: state.lang === 'zh' ? '基于输入 {{brief}} 完成当前阶段任务。' : 'Complete this stage using input {{brief}}.',
        };
      }
      if (kind === 'approval') {
        return {
          id,
          kind: 'approval',
          dependsOn: deps,
          approverPolicy: 'operator_manual',
          description: state.lang === 'zh' ? '请人工确认上游产出后放行。' : 'Review upstream output before proceeding.',
        };
      }
      if (kind === 'quality_gate') {
        return {
          id,
          kind: 'quality_gate',
          dependsOn: deps,
          qualityGateValidatorIds: ['default_check'],
        };
      }
      if (kind === 'condition') {
        return {
          id,
          kind: 'condition',
          dependsOn: deps,
          conditionExpression: 'true',
        };
      }
      if (kind === 'artifact') {
        return {
          id,
          kind: 'artifact',
          dependsOn: deps,
          artifactName: 'report.md',
        };
      }
      if (kind === 'subworkflow') {
        return {
          id,
          kind: 'subworkflow',
          dependsOn: deps,
          subworkflowId: '',
          approvedSubworkflow: true,
        };
      }
      return {
        id,
        kind: 'worker_tool',
        dependsOn: deps,
        toolName: 'shell_exec',
        toolArgs: { command: 'pwd' },
      };
    }

    function applyWorkflowsStaticI18n() {
      const zh = state.lang === 'zh';
      const setT = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };
      setT('workflowsTitle', zh ? '工作流编排与运行台' : 'Workflow Studio & Run Console');
      setT('workflowsSubtitle', zh ? '可视化编排、校验、版本管理、DAG 拓扑预览、运行并审批多阶段工作流。' : 'Author, validate, version, visualize (SVG DAG), execute, and approve multi-stage P15 workflows.');
      setT('wfNewDraftBtn', zh ? '+ 新建工作流' : '+ New Workflow');
      setT('wfImportBundleBtn', zh ? '导入工作流包 (.kdkwf)' : 'Import Bundle (.kdkwf)');
      setT('refreshWorkflowsBtn', t('refresh'));
    }

    function renderWorkflowDagSvg(definition, stageStatusMap, selectedStageId, onSelectStage) {
      const wrap = kdkEl('div', { class: 'wf-dag-wrap' });
      const nodes = Array.isArray(definition && definition.nodes) ? definition.nodes : [];
      if (!nodes.length) {
        wrap.appendChild(kdkEl('div', { class: 'empty' }, state.lang === 'zh' ? '尚未定义阶段节点，请点击下方「+ 添加阶段」。' : 'No stages defined yet. Add a stage below.'));
        return wrap;
      }

      const byId = new Map(nodes.map((n) => [n.id, n]));
      const depthMap = new Map();
      const visiting = new Set();
      const getDepth = (id) => {
        if (depthMap.has(id)) return depthMap.get(id);
        if (visiting.has(id)) return 0;
        visiting.add(id);
        const node = byId.get(id);
        const deps = Array.isArray(node && node.dependsOn) ? node.dependsOn : [];
        let d = 0;
        for (const dep of deps) {
          if (byId.has(dep)) d = Math.max(d, getDepth(dep) + 1);
        }
        visiting.delete(id);
        depthMap.set(id, d);
        return d;
      };
      const layers = new Map();
      for (const n of nodes) {
        const d = getDepth(n.id);
        if (!layers.has(d)) layers.set(d, []);
        layers.get(d).push(n);
      }

      const layerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
      const colW = 212;
      const rowH = 82;
      const boxW = 172;
      const boxH = 56;
      const padX = 20;
      const padY = 18;
      const maxRows = Math.max(1, ...layerKeys.map((k) => layers.get(k).length));
      const svgW = Math.max(460, padX * 2 + layerKeys.length * colW);
      const svgH = Math.max(108, padY * 2 + maxRows * rowH);

      const pos = new Map();
      layerKeys.forEach((lk, colIdx) => {
        const colNodes = layers.get(lk);
        colNodes.forEach((n, rowIdx) => {
          pos.set(n.id, { x: padX + colIdx * colW, y: padY + rowIdx * rowH });
        });
      });

      const svg = kdkSvg('svg', {
        class: 'wf-dag-svg',
        viewBox: '0 0 ' + svgW + ' ' + svgH,
        width: svgW,
        height: svgH,
        role: 'img',
        'aria-label': 'Workflow DAG topology',
      });

      const defs = kdkSvg('defs', {});
      const marker = kdkSvg('marker', {
        id: 'wfArrow',
        viewBox: '0 0 10 10',
        refX: '9',
        refY: '5',
        markerWidth: '6',
        markerHeight: '6',
        orient: 'auto-start-reverse',
      }, kdkSvg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'currentColor', opacity: '0.6' }));
      defs.appendChild(marker);
      svg.appendChild(defs);

      const edgeCondMap = new Map();
      for (const e of (Array.isArray(definition && definition.edges) ? definition.edges : [])) {
        if (e && e.from && e.to && e.condition) {
          edgeCondMap.set(e.from + '->' + e.to, String(e.condition));
        }
      }
      for (const n of nodes) {
        const dst = pos.get(n.id);
        if (!dst) continue;
        for (const dep of (Array.isArray(n.dependsOn) ? n.dependsOn : [])) {
          const src = pos.get(dep);
          if (!src) continue;
          const x1 = src.x + boxW;
          const y1 = src.y + boxH / 2;
          const x2 = dst.x;
          const y2 = dst.y + boxH / 2;
          const cx = (x1 + x2) / 2;
          const cond = edgeCondMap.get(dep + '->' + n.id);
          svg.appendChild(kdkSvg('path', {
            d: 'M ' + x1 + ' ' + y1 + ' C ' + cx + ' ' + y1 + ', ' + cx + ' ' + y2 + ', ' + x2 + ' ' + y2,
            fill: 'none',
            stroke: cond ? '#f59e0b' : 'currentColor',
            'stroke-width': cond ? '2' : '1.6',
            ...(cond ? { 'stroke-dasharray': '5 3' } : {}),
            opacity: cond ? '0.85' : '0.45',
            'marker-end': 'url(#wfArrow)',
          }));
        }
      }

      const kindStroke = {
        agent: '#3b82f6',
        worker_tool: '#10b981',
        compete: '#f97316',
        team: '#6366f1',
        approval: '#f59e0b',
        human_approval: '#f59e0b',
        quality_gate: '#8b5cf6',
        condition: '#ec4899',
        artifact: '#14b8a6',
        subworkflow: '#06b6d4',
      };
      const statusStroke = {
        succeeded: '#10b981',
        running: '#3b82f6',
        awaiting_approval: '#f59e0b',
        waiting_approval: '#f59e0b',
        failed: '#ef4444',
        cancelled: '#94a3b8',
      };

      nodes.forEach((n, idx) => {
        const p = pos.get(n.id);
        if (!p) return;
        const st = stageStatusMap && stageStatusMap[n.id] ? stageStatusMap[n.id] : null;
        const isSel = selectedStageId && selectedStageId === n.id;
        const stroke = isSel ? 'var(--accent)' : ((st && statusStroke[st]) || kindStroke[n.kind] || '#64748b');
        const g = kdkSvg('g', onSelectStage ? { class: 'wf-dag-node' } : {});
        if (onSelectStage) {
          g.addEventListener('click', () => onSelectStage(idx, n.id));
        }
        g.appendChild(kdkSvg('rect', {
          x: p.x,
          y: p.y,
          width: boxW,
          height: boxH,
          rx: 8,
          fill: isSel ? 'var(--active-bg)' : 'var(--panel)',
          stroke: stroke,
          'stroke-width': isSel ? '2.6' : (st ? '2.2' : '1.5'),
        }));
        g.appendChild(kdkSvg('text', {
          x: p.x + 10,
          y: p.y + 22,
          fill: 'currentColor',
          'font-size': '12',
          'font-weight': '600',
        }, String(n.id).slice(0, 21)));
        const subInfo = st
          ? tMap('statusLabels', st)
          : (n.roleId || n.agentId || n.role || n.toolName || n.approverPolicy || n.conditionExpression || n.artifactName || '');
        g.appendChild(kdkSvg('text', {
          x: p.x + 10,
          y: p.y + 41,
          fill: stroke,
          'font-size': '10.5',
        }, (wfKindLabel(n.kind) + (subInfo ? ' · ' + String(subInfo) : '')).slice(0, 26)));
        svg.appendChild(g);
      });

      wrap.appendChild(svg);
      if (onSelectStage) {
        wrap.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:6px;' },
          state.lang === 'zh' ? '提示：点击 DAG 中的任意节点可直接选中并在下方编辑该阶段。' : 'Tip: Click any node in the DAG to select and edit that stage below.'));
      }
      return wrap;
    }

    async function loadRunTargetWorkflowDef(workflowId) {
      wfState.runTargetWorkflowId = workflowId || '';
      wfState.runTargetDef = null;
      if (!workflowId) return;
      try {
        const data = await kdkFetch('/api/workflows/' + encodeURIComponent(workflowId) + '/versions');
        const versions = (data && data.versions) || [];
        const active = versions.find((v) => v.active)
          || [...versions].reverse().find((v) => (v.state || v.status) === 'published')
          || versions[versions.length - 1];
        if (active && active.definition) {
          wfState.runTargetDef = active.definition;
          const fields = (active.definition.inputSchema && active.definition.inputSchema.fields) || {};
          const nextForm = {};
          for (const [k, spec] of Object.entries(fields)) {
            if (spec && spec.type === 'boolean') nextForm[k] = false;
            else if (spec && spec.type === 'number') nextForm[k] = 0;
            else if (spec && spec.type === 'array') nextForm[k] = '[]';
            else if (spec && spec.type === 'object') nextForm[k] = '{}';
            else nextForm[k] = wfState.runFormValues[k] !== undefined ? wfState.runFormValues[k] : '';
          }
          wfState.runFormValues = nextForm;
          wfState.runInputsJson = JSON.stringify(buildRunInputsFromForm(fields, nextForm), null, 2);
        }
      } catch {}
    }

    function buildRunInputsFromForm(fields, values) {
      const out = {};
      for (const [k, spec] of Object.entries(fields || {})) {
        const raw = values[k];
        if (spec && spec.type === 'boolean') {
          out[k] = Boolean(raw);
        } else if (spec && spec.type === 'number') {
          if (raw !== '' && raw !== undefined && raw !== null) out[k] = Number(raw);
        } else if (spec && (spec.type === 'object' || spec.type === 'array')) {
          if (typeof raw === 'string' && raw.trim()) {
            try { out[k] = JSON.parse(raw); } catch { out[k] = raw; }
          }
        } else if (raw !== '' && raw !== undefined && raw !== null) {
          out[k] = String(raw);
        }
      }
      return out;
    }

    async function fetchWorkflowsAll() {
      try {
        const [catRes, runsRes, tplRes] = await Promise.all([
          kdkFetch('/api/workflows').catch(() => ({ workflows: [] })),
          kdkFetch('/api/workflow-runs?limit=50').catch(() => ({ runs: [] })),
          kdkFetch('/api/workflows/templates').catch(() => ({ templates: [] })),
        ]);
        wfState.catalog = (catRes && catRes.workflows) || [];
        wfState.runs = (runsRes && runsRes.runs) || [];
        wfState.templates = (tplRes && tplRes.templates) || [];
        const cntEl = document.getElementById('cntWorkflows');
        if (cntEl) cntEl.textContent = String(wfState.catalog.length);
        if (!wfState.draftJson) {
          wfState.draftJson = JSON.stringify(makeDefaultWorkflowDef(wfState.draftWorkflowId), null, 2);
        }
        if (wfState.catalog.length && !wfState.runTargetWorkflowId) {
          const preferred = wfState.selectedWorkflowId || wfState.catalog[0].workflowId;
          await loadRunTargetWorkflowDef(preferred);
        }
        renderWorkflowsView();
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
        renderWorkflowsView();
      }
    }

    function bumpPatchSemver(ver) {
      const parts = String(ver || '1.0.0').split('.').map((n) => Number.parseInt(n, 10));
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
        return parts[0] + '.' + parts[1] + '.' + (parts[2] + 1);
      }
      return String(ver || '1.0.0') + '-draft';
    }

    function loadVersionIntoEditor(verRec, options) {
      if (!verRec) return;
      const asNewDraft = options && options.asNewDraft === true;
      wfState.selectedVersion = verRec.version;
      wfState.draftWorkflowId = verRec.workflowId;
      wfState.draftVersion = asNewDraft ? bumpPatchSemver(verRec.version) : verRec.version;
      wfState.draftJson = JSON.stringify(verRec.definition || {}, null, 2);
      wfState.selectedStageIndex = 0;
      wfState.validationResult = null;
      wfState.runTargetWorkflowId = verRec.workflowId;
      wfState.runTargetDef = verRec.definition || null;
      if (asNewDraft) {
        const zh = state.lang === 'zh';
        wfState.banner = {
          kind: 'info',
          text: zh
            ? ('已基于 ' + verRec.version + ' 初始化新草稿 ' + wfState.draftVersion + '，修改后点击「保存草稿」。')
            : ('Initialized new draft ' + wfState.draftVersion + ' from ' + verRec.version + '. Edit and click Save Draft.'),
        };
      }
      renderWorkflowsView();
    }

    async function selectWorkflowInCatalog(workflowId, preferredVersion) {
      wfState.selectedWorkflowId = workflowId;
      wfState.validationResult = null;
      wfState.banner = null;
      wfState.selectedStageIndex = 0;
      try {
        const data = await kdkFetch('/api/workflows/' + encodeURIComponent(workflowId) + '/versions');
        wfState.versions = (data && data.versions) || [];
        const picked =
          (preferredVersion && wfState.versions.find((v) => v.version === preferredVersion))
          || wfState.versions.find((v) => v.active)
          || wfState.versions[wfState.versions.length - 1];
        if (picked) {
          wfState.selectedVersion = picked.version;
          wfState.draftWorkflowId = picked.workflowId;
          wfState.draftVersion = picked.version;
          wfState.draftJson = JSON.stringify(picked.definition || {}, null, 2);
          wfState.runTargetWorkflowId = picked.workflowId;
          wfState.runTargetDef = picked.definition || null;
        }
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
      }
      renderWorkflowsView();
    }

    async function selectWorkflowRun(runId) {
      wfState.selectedRunId = runId;
      wfState.artifactLineage = null;
      wfState.approvalContexts = {};
      try {
        const [runRes, evRes, artRes, collabRes] = await Promise.all([
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId)),
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/events?limit=100').catch(() => ({ events: [] })),
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/artifacts').catch(() => ({ artifacts: [] })),
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/collaboration').catch(() => null),
        ]);
        wfState.selectedRun = runRes.run;
        wfState.runEvents = (evRes && evRes.events) || [];
        wfState.runArtifacts = (artRes && artRes.artifacts) || [];
        wfState.runCollaboration = collabRes;
        const stages = Array.isArray(wfState.selectedRun && wfState.selectedRun.stages)
          ? wfState.selectedRun.stages
          : Object.values((wfState.selectedRun && wfState.selectedRun.stages) || {});
        const awaitingIds = stages
          .filter((s) => s && (s.status === 'awaiting_approval' || s.status === 'waiting_approval'))
          .map((s) => s.stageId || s.id || s.nodeId)
          .filter(Boolean);
        await Promise.all(awaitingIds.map(async (sid) => {
          try {
            const ctxRes = await kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/stages/' + encodeURIComponent(sid) + '/approval-context');
            if (ctxRes && ctxRes.approval) wfState.approvalContexts[sid] = ctxRes.approval;
          } catch {}
        }));
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
      }
      renderWorkflowsView();
    }

    function renderVisualWorkflowEditor(rightCard, def) {
      const zh = state.lang === 'zh';
      const nodes = def.nodes;
      if (wfState.selectedStageIndex >= nodes.length) {
        wfState.selectedStageIndex = Math.max(0, nodes.length - 1);
      }

      // Section 1: Workflow Metadata & Policies
      const metaSec = kdkEl('div', { class: 'wf-editor-section' });
      metaSec.appendChild(kdkEl('div', { class: 'wf-section-head' },
        kdkEl('span', {}, zh ? '1. 工作流基础信息与策略' : '1. Workflow Metadata & Policies'),
      ));

      const idInp = kdkEl('input', { id: 'wfEdId', type: 'text', value: wfState.draftWorkflowId });
      idInp.addEventListener('change', () => {
        def.workflowId = idInp.value.trim() || wfState.draftWorkflowId;
        wfState.draftWorkflowId = def.workflowId;
        commitWorkflowDef(def, false);
      });
      const verInp = kdkEl('input', { id: 'wfEdVer', type: 'text', value: wfState.draftVersion, placeholder: '1.0.0' });
      verInp.addEventListener('change', () => {
        wfState.draftVersion = verInp.value.trim() || '1.0.0';
      });
      const nameInp = kdkEl('input', { type: 'text', value: def.name || '', placeholder: zh ? '展示名称' : 'Display name' });
      nameInp.addEventListener('change', () => { def.name = nameInp.value.trim(); commitWorkflowDef(def, false); });
      const ownerInp = kdkEl('input', { type: 'text', value: def.owner || 'platform', placeholder: 'platform' });
      ownerInp.addEventListener('change', () => { def.owner = ownerInp.value.trim() || 'platform'; commitWorkflowDef(def, false); });
      const descInp = kdkEl('input', { type: 'text', value: def.description || '', placeholder: zh ? '简述该工作流的用途与产出' : 'What this workflow accomplishes' });
      descInp.addEventListener('change', () => { def.description = descInp.value.trim(); commitWorkflowDef(def, false); });
      const tagsInp = kdkEl('input', { type: 'text', value: (def.tags || []).join(', '), placeholder: 'coding, review' });
      tagsInp.addEventListener('change', () => {
        def.tags = tagsInp.value.split(',').map((s) => s.trim()).filter(Boolean);
        commitWorkflowDef(def, false);
      });

      const tierSel = kdkEl('select', {});
      for (const tier of ['read', 'write', 'execute', 'deploy', 'admin']) {
        const o = kdkEl('option', { value: tier }, tier);
        if ((def.permissionRequirements && def.permissionRequirements.maxTier) === tier) o.selected = true;
        tierSel.appendChild(o);
      }
      tierSel.addEventListener('change', () => {
        def.permissionRequirements = def.permissionRequirements || {};
        def.permissionRequirements.maxTier = tierSel.value;
        commitWorkflowDef(def, false);
      });

      const failSel = kdkEl('select', {});
      for (const fp of [
        ['stop', zh ? '失败即停止 (stop)' : 'Stop on failure (stop)'],
        ['continue', zh ? '继续执行非依赖阶段 (continue)' : 'Continue independent (continue)'],
        ['fallback', zh ? '降级回退 (fallback)' : 'Fallback (fallback)'],
      ]) {
        const o = kdkEl('option', { value: fp[0] }, fp[1]);
        if (def.failurePolicy === fp[0]) o.selected = true;
        failSel.appendChild(o);
      }
      failSel.addEventListener('change', () => { def.failurePolicy = failSel.value; commitWorkflowDef(def, false); });

      const parallelInp = kdkEl('input', { type: 'number', min: '1', max: '16', value: String(def.maxParallel || 2) });
      parallelInp.addEventListener('change', () => {
        def.maxParallel = Math.max(1, Number.parseInt(parallelInp.value, 10) || 1);
        commitWorkflowDef(def, false);
      });

      const scopeSel = kdkEl('select', {});
      for (const sc of [
        ['fleet_portable', zh ? '全集群便携 (fleet_portable)' : 'Fleet portable (fleet_portable)'],
        ['pool_restricted', zh ? '限定节点池 (pool_restricted)' : 'Pool restricted (pool_restricted)'],
        ['node_restricted', zh ? '限定节点 (node_restricted)' : 'Node restricted (node_restricted)'],
      ]) {
        const o = kdkEl('option', { value: sc[0] }, sc[1]);
        if ((def.placement && def.placement.scope) === sc[0]) o.selected = true;
        scopeSel.appendChild(o);
      }
      scopeSel.addEventListener('change', () => {
        def.placement = def.placement || { scope: 'fleet_portable', strategy: 'per_stage' };
        def.placement.scope = scopeSel.value;
        commitWorkflowDef(def, false);
      });

      const stratSel = kdkEl('select', {});
      for (const st of [
        ['per_stage', zh ? '按阶段调度 (per_stage)' : 'Per stage (per_stage)'],
        ['single_node', zh ? '单节点运行 (single_node)' : 'Single node (single_node)'],
        ['multi_node', zh ? '多节点并行 (multi_node)' : 'Multi node (multi_node)'],
      ]) {
        const o = kdkEl('option', { value: st[0] }, st[1]);
        if ((def.placement && def.placement.strategy) === st[0]) o.selected = true;
        stratSel.appendChild(o);
      }
      stratSel.addEventListener('change', () => {
        def.placement = def.placement || { scope: 'fleet_portable', strategy: 'per_stage' };
        def.placement.strategy = stratSel.value;
        commitWorkflowDef(def, false);
      });

      const roleReadySel = kdkEl('select', {});
      for (const rr of [
        ['auto', zh ? '自动角色就绪 (auto)' : 'Auto role readiness (auto)'],
        ['required', zh ? '强制角色就绪 (required)' : 'Required role readiness (required)'],
        ['off', zh ? '关闭角色校验 (off)' : 'Off (off)'],
      ]) {
        const o = kdkEl('option', { value: rr[0] }, rr[1]);
        if (((def.placement && def.placement.roleReadinessPolicy) || 'auto') === rr[0]) o.selected = true;
        roleReadySel.appendChild(o);
      }
      roleReadySel.addEventListener('change', () => {
        def.placement = def.placement || { scope: 'fleet_portable', strategy: 'per_stage' };
        def.placement.roleReadinessPolicy = roleReadySel.value;
        commitWorkflowDef(def, false);
      });

      const allowedToolsInp = kdkEl('input', {
        type: 'text',
        value: ((def.permissionRequirements && def.permissionRequirements.allowedTools) || []).join(', '),
        placeholder: 'fs_read, fs_search, shell_exec',
      });
      allowedToolsInp.addEventListener('change', () => {
        def.permissionRequirements = def.permissionRequirements || { maxTier: 'execute' };
        const parsedTools = allowedToolsInp.value.split(',').map((s) => s.trim()).filter(Boolean);
        if (parsedTools.length > 0) def.permissionRequirements.allowedTools = parsedTools;
        else delete def.permissionRequirements.allowedTools;
        commitWorkflowDef(def, false);
      });

      metaSec.appendChild(kdkEl('div', { class: 'cp-grid-2' },
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdId' }, zh ? '工作流 ID' : 'Workflow ID'), idInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdVer' }, zh ? '草稿版本 (SemVer)' : 'Draft SemVer'), verInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工作流名称' : 'Workflow Name'), nameInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '负责人' : 'Owner'), ownerInp),
        kdkEl('div', { class: 'cp-field field-full' }, kdkEl('label', {}, zh ? '说明描述' : 'Description'), descInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '标签（逗号分隔）' : 'Tags (comma-separated)'), tagsInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '最高权限等级' : 'Max Permission Tier'), tierSel),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '失败策略' : 'Failure Policy'), failSel),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '最大并发阶段数' : 'Max Parallel Stages'), parallelInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '节点调度范围' : 'Placement Scope'), scopeSel),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '节点调度策略' : 'Placement Strategy'), stratSel),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '角色就绪策略' : 'Role Readiness Policy'), roleReadySel),
        kdkEl('div', { class: 'cp-field field-full' }, kdkEl('label', {}, zh ? '允许使用的工具（留空表示不限，逗号分隔）' : 'Allowed Tools (optional, comma-separated)'), allowedToolsInp),
      ));
      rightCard.appendChild(metaSec);

      // Section 2: Input Parameters Schema
      const ioSec = kdkEl('div', { class: 'wf-editor-section' });
      const inputFields = def.inputSchema.fields || {};
      const inputKeys = Object.keys(inputFields);
      ioSec.appendChild(kdkEl('div', { class: 'wf-section-head' },
        kdkEl('span', {}, (zh ? '2. 输入参数定义' : '2. Input Parameters') + ' (' + inputKeys.length + ')'),
        kdkEl('button', {
          type: 'button',
          class: 'wf-mini-btn',
          onclick: () => {
            let idx = inputKeys.length + 1;
            let key = 'param_' + idx;
            while (inputFields[key]) { idx += 1; key = 'param_' + idx; }
            def.inputSchema.fields[key] = { type: 'string', required: false };
            commitWorkflowDef(def, true);
          },
        }, zh ? '+ 添加参数' : '+ Add Input'),
      ));
      if (!inputKeys.length) {
        ioSec.appendChild(kdkEl('div', { class: 'run-id' }, zh ? '暂无输入参数，点击右上角「+ 添加参数」定义（可在阶段提示词中通过 {{参数名}} 引用）。' : 'No input parameters yet. Add one to reference via {{param}} in stage prompts.'));
      } else {
        for (const k of inputKeys) {
          const spec = inputFields[k] || { type: 'string', required: false };
          const keyInp = kdkEl('input', { type: 'text', value: k, placeholder: 'brief' });
          keyInp.addEventListener('change', () => {
            const nk = keyInp.value.trim();
            if (!nk || nk === k) return;
            const rebuilt = {};
            for (const [ok, ov] of Object.entries(def.inputSchema.fields)) {
              rebuilt[ok === k ? nk : ok] = ov;
            }
            def.inputSchema.fields = rebuilt;
            commitWorkflowDef(def, true);
          });
          const typeSel = kdkEl('select', {});
          for (const tp of ['string', 'number', 'boolean', 'object', 'array', 'artifact_ref']) {
            const o = kdkEl('option', { value: tp }, tp);
            if ((spec.type || 'string') === tp) o.selected = true;
            typeSel.appendChild(o);
          }
          typeSel.addEventListener('change', () => {
            def.inputSchema.fields[k] = { ...spec, type: typeSel.value };
            commitWorkflowDef(def, false);
          });
          const reqChk = kdkEl('input', { type: 'checkbox', checked: Boolean(spec.required) });
          reqChk.addEventListener('change', () => {
            def.inputSchema.fields[k] = { ...spec, required: reqChk.checked };
            commitWorkflowDef(def, false);
          });
          const delBtn = kdkEl('button', {
            type: 'button',
            class: 'danger wf-mini-btn',
            onclick: () => {
              delete def.inputSchema.fields[k];
              commitWorkflowDef(def, true);
            },
          }, '✕');
          ioSec.appendChild(kdkEl('div', { class: 'wf-io-row' },
            keyInp,
            typeSel,
            kdkEl('label', { class: 'tool-check', style: 'white-space:nowrap;' }, reqChk, zh ? '必填' : 'req'),
            delBtn,
          ));
        }
      }
      rightCard.appendChild(ioSec);

      // Section 3: Stages Workbench (List + Inspector)
      const stSec = kdkEl('div', { class: 'wf-editor-section' });
      const addStageAction = (kind) => {
        const activeNode = nodes[wfState.selectedStageIndex] || nodes[nodes.length - 1];
        const nextNode = makeStageByKind(kind, nodes, activeNode ? activeNode.id : null);
        nodes.push(nextNode);
        wfState.selectedStageIndex = nodes.length - 1;
        commitWorkflowDef(def, true);
      };
      stSec.appendChild(kdkEl('div', { class: 'wf-section-head' },
        kdkEl('span', {}, (zh ? '3. 阶段节点编排' : '3. Stage Workbench') + ' (' + nodes.length + ')'),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', { type: 'button', class: 'wf-mini-btn primary', onclick: () => addStageAction('agent') }, zh ? '+ Agent 阶段' : '+ Agent'),
          kdkEl('button', { type: 'button', class: 'wf-mini-btn', onclick: () => addStageAction('worker_tool') }, zh ? '+ 工具执行' : '+ Tool'),
          kdkEl('button', { type: 'button', class: 'wf-mini-btn', onclick: () => addStageAction('approval') }, zh ? '+ 人工审批' : '+ Approval'),
          kdkEl('button', { type: 'button', class: 'wf-mini-btn', onclick: () => addStageAction('quality_gate') }, zh ? '+ 质量门禁' : '+ Gate'),
          kdkEl('button', { type: 'button', class: 'wf-mini-btn', onclick: () => addStageAction('condition') }, zh ? '+ 条件分支' : '+ Condition'),
        ),
      ));

      const workbench = kdkEl('div', { class: 'wf-stage-workbench' });

      // Left list of stages
      const listCol = kdkEl('div', { class: 'wf-stage-list' });
      if (!nodes.length) {
        listCol.appendChild(kdkEl('div', { class: 'empty', style: 'padding:20px 10px;' }, zh ? '暂无阶段，点击上方按钮添加。' : 'No stages yet. Use the buttons above to add one.'));
      } else {
        nodes.forEach((node, idx) => {
          const isSel = idx === wfState.selectedStageIndex;
          const depsCount = Array.isArray(node.dependsOn) ? node.dependsOn.length : 0;
          const item = kdkEl('div', {
            class: 'wf-stage-item' + (isSel ? ' active' : ''),
            onclick: () => { wfState.selectedStageIndex = idx; renderWorkflowsView(); },
          },
            kdkEl('div', { class: 'wf-stage-item-top' },
              kdkEl('strong', {}, '#' + (idx + 1) + ' ' + (node.id || 'stage')),
              kdkEl('span', { class: 'badge ' + (node.kind === 'agent' ? 'accent' : (node.kind === 'approval' ? 'warn' : 'ok')) }, wfKindLabel(node.kind)),
            ),
            kdkEl('div', { class: 'run-id' },
              (depsCount ? ((zh ? '依赖：' : 'deps: ') + node.dependsOn.join(', ')) : (zh ? '入口阶段（无前置依赖）' : 'Entry stage (no deps)')),
            ),
            kdkEl('div', { class: 'wf-stage-item-actions' },
              kdkEl('button', {
                type: 'button',
                class: 'wf-mini-btn',
                disabled: idx === 0,
                title: zh ? '上移' : 'Move up',
                onclick: (ev) => {
                  ev.stopPropagation();
                  const tmp = nodes[idx - 1];
                  nodes[idx - 1] = nodes[idx];
                  nodes[idx] = tmp;
                  wfState.selectedStageIndex = idx - 1;
                  commitWorkflowDef(def, true);
                },
              }, '↑'),
              kdkEl('button', {
                type: 'button',
                class: 'wf-mini-btn',
                disabled: idx === nodes.length - 1,
                title: zh ? '下移' : 'Move down',
                onclick: (ev) => {
                  ev.stopPropagation();
                  const tmp = nodes[idx + 1];
                  nodes[idx + 1] = nodes[idx];
                  nodes[idx] = tmp;
                  wfState.selectedStageIndex = idx + 1;
                  commitWorkflowDef(def, true);
                },
              }, '↓'),
              kdkEl('button', {
                type: 'button',
                class: 'wf-mini-btn',
                title: zh ? '复制阶段' : 'Duplicate',
                onclick: (ev) => {
                  ev.stopPropagation();
                  const copy = JSON.parse(JSON.stringify(node));
                  let nIdx = nodes.length + 1;
                  let newId = node.id + '_copy';
                  const ids = new Set(nodes.map((x) => x.id));
                  while (ids.has(newId)) { nIdx += 1; newId = node.id + '_' + nIdx; }
                  copy.id = newId;
                  nodes.splice(idx + 1, 0, copy);
                  wfState.selectedStageIndex = idx + 1;
                  commitWorkflowDef(def, true);
                },
              }, zh ? '复制' : 'Copy'),
              kdkEl('button', {
                type: 'button',
                class: 'wf-mini-btn danger',
                title: zh ? '删除阶段' : 'Delete stage',
                onclick: (ev) => {
                  ev.stopPropagation();
                  const removedId = node.id;
                  nodes.splice(idx, 1);
                  for (const other of nodes) {
                    if (Array.isArray(other.dependsOn)) {
                      other.dependsOn = other.dependsOn.filter((d) => d !== removedId);
                    }
                  }
                  if (Array.isArray(def.edges)) {
                    def.edges = def.edges.filter((e) => e && e.from !== removedId && e.to !== removedId);
                  }
                  wfState.selectedStageIndex = Math.max(0, Math.min(wfState.selectedStageIndex, nodes.length - 1));
                  commitWorkflowDef(def, true);
                },
              }, zh ? '删除' : 'Del'),
            ),
          );
          listCol.appendChild(item);
        });
      }
      workbench.appendChild(listCol);

      // Right inspector for selected stage
      const insp = kdkEl('div', { class: 'wf-stage-inspector' });
      const activeNode = nodes[wfState.selectedStageIndex];
      if (!activeNode) {
        insp.appendChild(kdkEl('div', { class: 'empty', style: 'padding:20px;' }, zh ? '请从左侧或上方 DAG 中选择一个阶段进行配置。' : 'Select a stage from the list or DAG above to configure it.'));
      } else {
        insp.appendChild(kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:4px;' },
          kdkEl('span', {}, (zh ? '阶段配置：' : 'Stage Inspector: ') + activeNode.id),
          kdkEl('span', { class: 'badge accent' }, wfKindLabel(activeNode.kind)),
        ));

        const stIdInp = kdkEl('input', { type: 'text', value: activeNode.id || '' });
        stIdInp.addEventListener('change', () => {
          const oldId = activeNode.id;
          const nextId = stIdInp.value.trim();
          if (!nextId || nextId === oldId) return;
          activeNode.id = nextId;
          for (const other of nodes) {
            if (Array.isArray(other.dependsOn)) {
              other.dependsOn = other.dependsOn.map((d) => (d === oldId ? nextId : d));
            }
            if (other.inputMappings && typeof other.inputMappings === 'object') {
              const oldPrefix = '$node.' + oldId + '.';
              const newPrefix = '$node.' + nextId + '.';
              for (const [mk, mv] of Object.entries(other.inputMappings)) {
                if (typeof mv === 'string' && mv.startsWith(oldPrefix)) {
                  other.inputMappings[mk] = newPrefix + mv.slice(oldPrefix.length);
                }
              }
            }
            if (typeof other.taskPrompt === 'string') {
              other.taskPrompt = other.taskPrompt
                .split('nodes.' + oldId + '.').join('nodes.' + nextId + '.')
                .split('$node.' + oldId + '.').join('$node.' + nextId + '.');
            }
          }
          if (Array.isArray(def.edges)) {
            const oldCondPrefix = '$node.' + oldId + '.';
            const newCondPrefix = '$node.' + nextId + '.';
            def.edges = def.edges.map((e) => {
              if (!e || typeof e !== 'object') return e;
              return {
                ...e,
                from: e.from === oldId ? nextId : e.from,
                to: e.to === oldId ? nextId : e.to,
                ...(typeof e.condition === 'string' ? { condition: e.condition.split(oldCondPrefix).join(newCondPrefix) } : {}),
              };
            });
          }
          commitWorkflowDef(def, true);
        });

        const kindSel = kdkEl('select', {});
        for (const kd of ['agent', 'worker_tool', 'compete', 'team', 'approval', 'quality_gate', 'condition', 'artifact', 'subworkflow']) {
          const o = kdkEl('option', { value: kd }, wfKindLabel(kd) + ' (' + kd + ')');
          if (activeNode.kind === kd) o.selected = true;
          kindSel.appendChild(o);
        }
        kindSel.addEventListener('change', () => {
          const fresh = makeStageByKind(kindSel.value, nodes, null);
          const preserved = {
            id: activeNode.id,
            dependsOn: Array.isArray(activeNode.dependsOn) ? activeNode.dependsOn : [],
            ...(activeNode.description ? { description: activeNode.description } : {}),
            ...(activeNode.timeoutSeconds ? { timeoutSeconds: activeNode.timeoutSeconds } : {}),
            ...(activeNode.requiredPermissionTier ? { requiredPermissionTier: activeNode.requiredPermissionTier } : {}),
            ...(activeNode.inputMappings ? { inputMappings: activeNode.inputMappings } : {}),
            ...(Array.isArray(activeNode.outputFields) ? { outputFields: activeNode.outputFields } : {}),
            ...(activeNode.runtimeDependencies ? { runtimeDependencies: activeNode.runtimeDependencies } : {}),
          };
          nodes[wfState.selectedStageIndex] = { ...fresh, ...preserved, kind: kindSel.value };
          commitWorkflowDef(def, true);
        });

        const timeoutInp = kdkEl('input', { type: 'number', min: '5', max: '7200', value: activeNode.timeoutSeconds != null ? String(activeNode.timeoutSeconds) : '', placeholder: zh ? '默认' : 'default' });
        timeoutInp.addEventListener('change', () => {
          const v = Number.parseInt(timeoutInp.value, 10);
          if (Number.isFinite(v) && v > 0) activeNode.timeoutSeconds = v;
          else delete activeNode.timeoutSeconds;
          commitWorkflowDef(def, false);
        });

        const reqTierSel = kdkEl('select', {});
        reqTierSel.appendChild(kdkEl('option', { value: '' }, zh ? '继承工作流设置' : 'Inherit workflow maxTier'));
        for (const tier of ['read', 'write', 'execute', 'deploy', 'admin']) {
          const o = kdkEl('option', { value: tier }, tier);
          if (activeNode.requiredPermissionTier === tier) o.selected = true;
          reqTierSel.appendChild(o);
        }
        reqTierSel.addEventListener('change', () => {
          if (reqTierSel.value) activeNode.requiredPermissionTier = reqTierSel.value;
          else delete activeNode.requiredPermissionTier;
          commitWorkflowDef(def, false);
        });

        const stDescInp = kdkEl('input', { type: 'text', value: activeNode.description || '', placeholder: zh ? '可选说明' : 'Optional stage description' });
        stDescInp.addEventListener('change', () => {
          if (stDescInp.value.trim()) activeNode.description = stDescInp.value.trim();
          else delete activeNode.description;
          commitWorkflowDef(def, false);
        });

        insp.appendChild(kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '阶段 ID' : 'Stage ID'), stIdInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '阶段类型' : 'Stage Kind'), kindSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '超时（秒）' : 'Timeout (s)'), timeoutInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '阶段权限等级' : 'Permission Tier'), reqTierSel),
          kdkEl('div', { class: 'cp-field field-full' }, kdkEl('label', {}, zh ? '阶段描述' : 'Stage Description'), stDescInp),
        ));

        // Upstream dependencies checkboxes
        const otherNodes = nodes.filter((n) => n.id !== activeNode.id);
        const depWrap = kdkEl('div', { class: 'cp-field' },
          kdkEl('label', {}, zh ? '前置依赖阶段（勾选后自动连线）' : 'Upstream Dependencies (dependsOn)'),
        );
        if (!otherNodes.length) {
          depWrap.appendChild(kdkEl('div', { class: 'run-id' }, zh ? '当前仅此 1 个阶段，添加更多阶段后可勾选连线。' : 'Add another stage to wire dependencies.'));
        } else {
          const checks = kdkEl('div', { class: 'wf-dep-checks' });
          const curDeps = new Set(Array.isArray(activeNode.dependsOn) ? activeNode.dependsOn : []);
          for (const on of otherNodes) {
            const cb = kdkEl('input', { type: 'checkbox', checked: curDeps.has(on.id) });
            cb.addEventListener('change', () => {
              const nextDeps = new Set(Array.isArray(activeNode.dependsOn) ? activeNode.dependsOn : []);
              if (cb.checked) {
                nextDeps.add(on.id);
                if (Array.isArray(def.edges) && def.edges.length > 0 && !def.edges.some((e) => e && e.from === on.id && e.to === activeNode.id)) {
                  def.edges.push({ from: on.id, to: activeNode.id });
                }
              } else {
                nextDeps.delete(on.id);
                if (Array.isArray(def.edges)) {
                  def.edges = def.edges.filter((e) => !(e && e.from === on.id && e.to === activeNode.id));
                }
              }
              activeNode.dependsOn = Array.from(nextDeps);
              commitWorkflowDef(def, true);
            });
            checks.appendChild(kdkEl('label', { class: 'tool-check' }, cb, on.id));
          }
          depWrap.appendChild(checks);
        }
        insp.appendChild(depWrap);

        // Kind-specific fields
        if (activeNode.kind === 'agent') {
          const choices = collectWorkflowAgentChoices();
          const curAgent = activeNode.roleId || activeNode.agentId || activeNode.role || '';
          const agentSel = kdkEl('select', {});
          const hasCur = choices.some((c) => c.value === curAgent);
          if (curAgent && !hasCur) {
            agentSel.appendChild(kdkEl('option', { value: curAgent, selected: 'selected' }, curAgent + (zh ? '（当前值）' : ' (current)')));
          }
          for (const ch of choices) {
            const o = kdkEl('option', { value: ch.value }, ch.label);
            if (ch.value === curAgent) o.selected = true;
            agentSel.appendChild(o);
          }
          agentSel.addEventListener('change', () => {
            delete activeNode.role;
            delete activeNode.agentRequirements;
            const chosen = choices.find((c) => c.value === agentSel.value);
            if (chosen && chosen.bindingKind === 'agent') {
              delete activeNode.roleId;
              activeNode.agentId = agentSel.value;
            } else {
              delete activeNode.agentId;
              activeNode.roleId = agentSel.value;
            }
            commitWorkflowDef(def, true);
          });

          const promptTa = kdkEl('textarea', {
            rows: 4,
            placeholder: zh ? '填写给该 Agent 的任务指令，可使用 {{参数名}} 引用输入参数...' : 'Describe the task prompt; reference workflow inputs via {{param}}...',
          }, activeNode.taskPrompt || activeNode.taskTemplate || '');
          promptTa.addEventListener('change', () => {
            delete activeNode.taskTemplate;
            activeNode.taskPrompt = promptTa.value;
            commitWorkflowDef(def, false);
          });

          const varRow = kdkEl('div', { class: 'cp-chip-row', style: 'margin-top:0;' });
          if (inputKeys.length) {
            varRow.appendChild(kdkEl('span', { class: 'run-id', style: 'align-self:center;' }, zh ? '快捷插入变量：' : 'Insert variable:'));
            for (const ik of inputKeys) {
              varRow.appendChild(kdkEl('button', {
                type: 'button',
                class: 'preset-chip',
                onclick: () => {
                  const token = '{{' + ik + '}}';
                  promptTa.value = (promptTa.value ? promptTa.value + ' ' : '') + token;
                  activeNode.taskPrompt = promptTa.value;
                  commitWorkflowDef(def, false);
                  promptTa.focus();
                },
              }, '{{' + ik + '}}'));
            }
          }

          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '执行 Agent / 角色' : 'Target Agent / Role'), agentSel));
          const maxTurnsInp = kdkEl('input', { type: 'number', min: '1', max: '50', value: activeNode.maxTurns != null ? String(activeNode.maxTurns) : '', placeholder: zh ? '默认' : 'default' });
          maxTurnsInp.addEventListener('change', () => {
            const v = Number.parseInt(maxTurnsInp.value, 10);
            if (Number.isFinite(v) && v >= 1) activeNode.maxTurns = v;
            else delete activeNode.maxTurns;
            commitWorkflowDef(def, false);
          });
          const degChk = kdkEl('input', { type: 'checkbox', checked: activeNode.acceptDegradedFulfillment === true });
          degChk.addEventListener('change', () => {
            activeNode.acceptDegradedFulfillment = degChk.checked;
            commitWorkflowDef(def, false);
          });
          insp.appendChild(kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '最大对话轮数 (maxTurns)' : 'Max Turns'), maxTurnsInp),
            kdkEl('div', { class: 'cp-field', style: 'justify-content:flex-end;' }, kdkEl('label', { class: 'tool-check' }, degChk, zh ? '允许降级交付 (acceptDegradedFulfillment)' : 'Accept degraded fulfillment')),
          ));
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '任务提示词 (taskPrompt)' : 'Task Prompt (taskPrompt)'), promptTa, inputKeys.length ? varRow : null));
        } else if (activeNode.kind === 'worker_tool') {
          const commonTools = ['shell_exec', 'fs_read', 'fs_search', 'git_diff', 'custom_tool_run'];
          const toolInp = kdkEl('input', { type: 'text', value: activeNode.toolName || '', list: 'wfCommonToolsList', placeholder: 'shell_exec' });
          const dl = kdkEl('datalist', { id: 'wfCommonToolsList' }, ...commonTools.map((tn) => kdkEl('option', { value: tn })));
          toolInp.addEventListener('change', () => {
            activeNode.toolName = toolInp.value.trim();
            commitWorkflowDef(def, true);
          });
          const argsTa = kdkEl('textarea', { class: 'mono', rows: 4, placeholder: '{"command":"pwd"}' }, JSON.stringify(activeNode.toolArgs || {}, null, 2));
          argsTa.addEventListener('change', () => {
            try {
              const parsed = JSON.parse(argsTa.value || '{}');
              activeNode.toolArgs = parsed;
              wfState.banner = null;
              commitWorkflowDef(def, false);
            } catch (err) {
              wfState.banner = { kind: 'err', text: (zh ? '工具参数 JSON 格式无效：' : 'Invalid toolArgs JSON: ') + String(err.message || err) };
              renderWorkflowsView();
            }
          });
          const rtDepsTa = kdkEl('textarea', { class: 'mono', rows: 4, placeholder: '{"schemaVersion":1,"customTools":[...]}' }, activeNode.runtimeDependencies ? JSON.stringify(activeNode.runtimeDependencies, null, 2) : '');
          rtDepsTa.addEventListener('change', () => {
            const raw = rtDepsTa.value.trim();
            if (!raw) { delete activeNode.runtimeDependencies; commitWorkflowDef(def, false); return; }
            try {
              activeNode.runtimeDependencies = JSON.parse(raw);
              wfState.banner = null;
              commitWorkflowDef(def, false);
            } catch (err) {
              wfState.banner = { kind: 'err', text: (zh ? 'runtimeDependencies JSON 格式无效：' : 'Invalid runtimeDependencies JSON: ') + String(err.message || err) };
              renderWorkflowsView();
            }
          });
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工具名称 (toolName)' : 'Tool Name (toolName)'), toolInp, dl));
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工具参数 (toolArgs JSON)' : 'Tool Arguments (toolArgs JSON)'), argsTa));
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '运行时依赖 (runtimeDependencies JSON，可选)' : 'Runtime Dependencies (JSON, optional)'), rtDepsTa));
        } else if (activeNode.kind === 'team') {
          const tc = activeNode.teamConfig || (activeNode.teamConfig = { teamId: '' });
          const teamIdInp = kdkEl('input', { type: 'text', value: tc.teamId || '', placeholder: 'team_...' });
          teamIdInp.addEventListener('change', () => {
            tc.teamId = teamIdInp.value.trim();
            commitWorkflowDef(def, true);
          });
          const modeSel = kdkEl('select', {});
          modeSel.appendChild(kdkEl('option', { value: '' }, zh ? '继承工作组默认模式' : 'Inherit team default'));
          for (const md of ['collaborative', 'pipeline', 'debate', 'supervisor']) {
            modeSel.appendChild(kdkEl('option', { value: md }, md));
          }
          modeSel.value = tc.modeOverride || '';
          modeSel.addEventListener('change', () => {
            if (modeSel.value) tc.modeOverride = modeSel.value;
            else delete tc.modeOverride;
            commitWorkflowDef(def, false);
          });
          const teamPromptTa = kdkEl('textarea', { rows: 4, placeholder: zh ? '工作组协同任务提示词（支持 {{inputs.*}}）' : 'Team stage prompt (supports {{inputs.*}})' }, activeNode.taskPrompt || '');
          teamPromptTa.addEventListener('change', () => {
            activeNode.taskPrompt = teamPromptTa.value;
            commitWorkflowDef(def, false);
          });
          insp.appendChild(kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工作组 ID (teamConfig.teamId)' : 'Team ID (teamConfig.teamId)'), teamIdInp),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '协同模式覆盖 (modeOverride)' : 'Mode Override'), modeSel),
          ));
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工作组任务提示词 (taskPrompt)' : 'Team Task Prompt'), teamPromptTa));
        } else if (activeNode.kind === 'approval') {
          const polInp = kdkEl('input', { type: 'text', value: activeNode.approverPolicy || 'operator_manual', placeholder: 'operator_manual' });
          polInp.addEventListener('change', () => {
            activeNode.approverPolicy = polInp.value.trim() || 'operator_manual';
            commitWorkflowDef(def, true);
          });
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '审批策略 (approverPolicy)' : 'Approver Policy (approverPolicy)'), polInp));
        } else if (activeNode.kind === 'quality_gate') {
          const valInp = kdkEl('input', { type: 'text', value: (activeNode.qualityGateValidatorIds || []).join(', '), placeholder: 'lint_check, test_pass' });
          valInp.addEventListener('change', () => {
            activeNode.qualityGateValidatorIds = valInp.value.split(',').map((s) => s.trim()).filter(Boolean);
            commitWorkflowDef(def, false);
          });
          const qgPolicyTa = kdkEl('textarea', { class: 'mono', rows: 5, placeholder: '{"gateId":"...","requireTechnicalValidity":true,"maxReworkIterations":1}' }, activeNode.qualityGatePolicy ? JSON.stringify(activeNode.qualityGatePolicy, null, 2) : '');
          qgPolicyTa.addEventListener('change', () => {
            const raw = qgPolicyTa.value.trim();
            if (!raw) { delete activeNode.qualityGatePolicy; commitWorkflowDef(def, false); return; }
            try {
              activeNode.qualityGatePolicy = JSON.parse(raw);
              wfState.banner = null;
              commitWorkflowDef(def, false);
            } catch (err) {
              wfState.banner = { kind: 'err', text: (zh ? 'qualityGatePolicy JSON 格式无效：' : 'Invalid qualityGatePolicy JSON: ') + String(err.message || err) };
              renderWorkflowsView();
            }
          });
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '校验器 ID 列表（逗号分隔）' : 'Validator IDs (comma-separated)'), valInp));
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '门控策略 (qualityGatePolicy JSON)' : 'Quality Gate Policy (JSON)'), qgPolicyTa));
        } else if (activeNode.kind === 'condition') {
          const exprInp = kdkEl('input', { type: 'text', value: activeNode.conditionExpression || '', placeholder: 'true' });
          exprInp.addEventListener('change', () => {
            activeNode.conditionExpression = exprInp.value.trim();
            commitWorkflowDef(def, true);
          });
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '条件表达式 (conditionExpression)' : 'Condition Expression'), exprInp));
        } else if (activeNode.kind === 'artifact') {
          const artInp = kdkEl('input', { type: 'text', value: activeNode.artifactName || '', placeholder: 'report.md' });
          artInp.addEventListener('change', () => {
            activeNode.artifactName = artInp.value.trim();
            commitWorkflowDef(def, true);
          });
          insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '产物文件名 (artifactName)' : 'Artifact Name'), artInp));
        } else if (activeNode.kind === 'subworkflow') {
          const swIdInp = kdkEl('input', { type: 'text', value: activeNode.subworkflowId || '', placeholder: 'ops.workspace_check' });
          swIdInp.addEventListener('change', () => { activeNode.subworkflowId = swIdInp.value.trim(); commitWorkflowDef(def, true); });
          const swVerInp = kdkEl('input', { type: 'text', value: activeNode.subworkflowVersion || '', placeholder: '1.0.0' });
          swVerInp.addEventListener('change', () => {
            if (swVerInp.value.trim()) activeNode.subworkflowVersion = swVerInp.value.trim();
            else delete activeNode.subworkflowVersion;
            commitWorkflowDef(def, false);
          });
          const appChk = kdkEl('input', { type: 'checkbox', checked: activeNode.approvedSubworkflow === true });
          appChk.addEventListener('change', () => { activeNode.approvedSubworkflow = appChk.checked; commitWorkflowDef(def, false); });
          insp.appendChild(kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '子工作流 ID' : 'Subworkflow ID'), swIdInp),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '子工作流版本（可选）' : 'Subworkflow Version'), swVerInp),
          ));
          insp.appendChild(kdkEl('label', { class: 'tool-check', style: 'width:fit-content;' }, appChk, zh ? '已显式批准该子工作流 (approvedSubworkflow)' : 'Explicitly approved subworkflow'));
        }

        // Common stage dataflow fields: inputMappings & outputFields
        const mapTa = kdkEl('textarea', {
          class: 'mono',
          rows: 4,
          placeholder: '{"topic":"$input.topic","summary":"$node.prev.summary"}',
        }, activeNode.inputMappings ? JSON.stringify(activeNode.inputMappings, null, 2) : '');
        mapTa.addEventListener('change', () => {
          const raw = mapTa.value.trim();
          if (!raw) { delete activeNode.inputMappings; commitWorkflowDef(def, false); return; }
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Must be a JSON object');
            activeNode.inputMappings = parsed;
            wfState.banner = null;
            commitWorkflowDef(def, false);
          } catch (err) {
            wfState.banner = { kind: 'err', text: (zh ? 'inputMappings JSON 无效：' : 'Invalid inputMappings JSON: ') + String(err.message || err) };
            renderWorkflowsView();
          }
        });
        const outFieldsInp = kdkEl('input', {
          type: 'text',
          value: Array.isArray(activeNode.outputFields) ? activeNode.outputFields.join(', ') : '',
          placeholder: 'summary, sections',
        });
        outFieldsInp.addEventListener('change', () => {
          const arr = outFieldsInp.value.split(',').map((s) => s.trim()).filter(Boolean);
          if (arr.length > 0) activeNode.outputFields = arr;
          else delete activeNode.outputFields;
          commitWorkflowDef(def, false);
        });
        insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '输入映射 (inputMappings JSON)' : 'Input Mappings (JSON)'), mapTa));
        insp.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '声明输出字段 (outputFields，逗号分隔)' : 'Declared Output Fields (comma-separated)'), outFieldsInp));
      }
      workbench.appendChild(insp);
      stSec.appendChild(workbench);
      rightCard.appendChild(stSec);
    }

    function renderValidationFeedback(container) {
      if (!wfState.validationResult) return;
      const zh = state.lang === 'zh';
      const vr = wfState.validationResult;
      const validation = vr.validation || {};
      const issues = Array.isArray(validation.issues) ? validation.issues : [];
      if (issues.length > 0) {
        const list = kdkEl('div', { class: 'wf-issue-list' });
        for (const iss of issues) {
          list.appendChild(kdkEl('div', { class: 'wf-issue-item' },
            kdkEl('strong', {}, (iss.path || 'definition') + ': '),
            iss.message || iss.code || 'Invalid',
          ));
        }
        container.appendChild(list);
      }
      container.appendChild(kdkEl('details', { style: 'margin-top:10px;' },
        kdkEl('summary', { style: 'cursor:pointer;font-size:12px;color:var(--muted);' }, zh ? '查看完整校验与调度预检 JSON' : 'View full validation & placement JSON'),
        kdkEl('pre', { class: 'session-transcript' }, JSON.stringify(vr, null, 2)),
      ));
    }

    function renderWorkflowsView() {
      const body = document.getElementById('workflowsBody');
      if (!body) return;
      const zh = state.lang === 'zh';
      body.replaceChildren();

      body.appendChild(kdkRenderTabs([
        { id: 'catalog', label: zh ? '目录与可视化编排' : 'Catalog & Visual Editor' },
        { id: 'runs', label: (zh ? '运行台与审批' : 'Runs & Approvals') + ' (' + wfState.runs.length + ')' },
        { id: 'templates', label: zh ? '模板与导入导出' : 'Templates & Import/Export' },
      ], wfState.subTab, (next) => {
        wfState.subTab = next;
        renderWorkflowsView();
      }, zh ? '工作流选项卡' : 'Workflow Studio Tabs'));

      if (wfState.banner) {
        body.appendChild(kdkBanner(wfState.banner.kind, wfState.banner.text));
      }

      if (wfState.subTab === 'templates') {
        const grid = kdkEl('div', { class: 'cp-grid-2' });
        for (const tpl of wfState.templates) {
          grid.appendChild(kdkEl('div', { class: 'cp-card' },
            kdkEl('div', { class: 'cp-card-title' },
              kdkEl('span', {}, tpl.title),
              kdkEl('span', { class: 'badge accent' }, tpl.id),
            ),
            kdkEl('p', { style: 'font-size:12px;color:var(--muted);margin:0 0 10px 0;' }, tpl.description),
            renderWorkflowDagSvg(tpl.definition, null, null, null),
            kdkEl('div', { class: 'cp-actions' },
              kdkEl('button', {
                type: 'button',
                class: 'primary',
                onclick: () => {
                  wfState.draftWorkflowId = tpl.id;
                  wfState.draftVersion = tpl.version || '1.0.0';
                  wfState.draftJson = JSON.stringify(tpl.definition, null, 2);
                  wfState.selectedStageIndex = 0;
                  wfState.validationResult = null;
                  wfState.subTab = 'catalog';
                  wfState.editorMode = 'visual';
                  wfState.banner = { kind: 'info', text: zh ? ('已载入模板 ' + tpl.id + ' 到可视化编辑器，可调整阶段后点击校验并保存草稿。') : ('Loaded template ' + tpl.id + ' into visual editor. Validate and Save Draft to persist.') };
                  renderWorkflowsView();
                },
              }, zh ? '载入可视化编辑器' : 'Load into Editor'),
            ),
          ));
        }

        const importArea = kdkEl('textarea', { class: 'mono', rows: 8, placeholder: zh ? '在此粘贴脱敏后的工作流 JSON 定义...' : 'Paste sanitized WorkflowDefinitionV1 JSON here...' });
        const importCard = kdkEl('div', { class: 'cp-card', style: 'margin-top:12px;' },
          kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, zh ? '导入 / 导出 JSON 定义' : 'Import / Export Workflow JSON')),
          kdkEl('div', { class: 'cp-field' }, importArea),
          kdkEl('div', { class: 'cp-actions', style: 'margin-top:10px;' },
            kdkEl('button', {
              type: 'button',
              class: 'primary',
              onclick: () => {
                try {
                  const parsed = JSON.parse(importArea.value);
                  wfState.draftWorkflowId = parsed.workflowId || 'imported.workflow';
                  wfState.draftVersion = '1.0.0';
                  wfState.draftJson = JSON.stringify(parsed, null, 2);
                  wfState.selectedStageIndex = 0;
                  wfState.subTab = 'catalog';
                  wfState.banner = { kind: 'ok', text: zh ? '已导入工作流 JSON 到编辑器。' : 'Imported workflow JSON into editor.' };
                  renderWorkflowsView();
                } catch (err) {
                  wfState.banner = { kind: 'err', text: (zh ? 'JSON 格式无效：' : 'Invalid JSON: ') + String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, zh ? '导入到编辑器' : 'Import JSON'),
            kdkEl('button', {
              type: 'button',
              onclick: () => {
                importArea.value = wfState.draftJson || '';
              },
            }, zh ? '导出当前草稿到框内' : 'Export Current Draft'),
          ),
        );
        body.appendChild(grid);
        body.appendChild(importCard);
        return;
      }

      if (wfState.subTab === 'runs') {
        const grid = kdkEl('div', { class: 'cp-split' });
        const left = kdkEl('div', { class: 'cp-card' });
        left.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, zh ? '发起工作流运行' : 'Start Workflow Run'),
          kdkEl('div', { class: 'wf-mode-switch' },
            kdkEl('button', {
              type: 'button',
              class: 'wf-mode-btn' + (wfState.runInputMode === 'form' ? ' active' : ''),
              onclick: () => { wfState.runInputMode = 'form'; renderWorkflowsView(); },
            }, zh ? '表单' : 'Form'),
            kdkEl('button', {
              type: 'button',
              class: 'wf-mode-btn' + (wfState.runInputMode === 'json' ? ' active' : ''),
              onclick: () => { wfState.runInputMode = 'json'; renderWorkflowsView(); },
            }, 'JSON'),
          ),
        ));

        const wfSel = kdkEl('select', { id: 'wfRunSelect' });
        for (const w of wfState.catalog) {
          const opt = kdkEl('option', { value: w.workflowId }, w.workflowId + (w.activeVersion ? ' @' + w.activeVersion : (zh ? '（草稿）' : ' (draft)')));
          if (w.workflowId === (wfState.runTargetWorkflowId || wfState.selectedWorkflowId)) opt.selected = true;
          wfSel.appendChild(opt);
        }
        wfSel.addEventListener('change', async () => {
          await loadRunTargetWorkflowDef(wfSel.value);
          renderWorkflowsView();
        });

        const formStack = kdkEl('div', { class: 'cp-form-stack', style: 'margin-bottom:14px;' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfRunSelect' }, zh ? '目标工作流' : 'Workflow'), wfSel),
        );

        const targetFields = (wfState.runTargetDef && wfState.runTargetDef.inputSchema && wfState.runTargetDef.inputSchema.fields) || {};
        const targetFieldKeys = Object.keys(targetFields);
        const inputsInp = kdkEl('textarea', { id: 'wfRunInputs', class: 'mono', rows: 4 }, wfState.runInputsJson);
        inputsInp.addEventListener('change', () => { wfState.runInputsJson = inputsInp.value; });

        if (wfState.runInputMode === 'form' && targetFieldKeys.length > 0) {
          for (const fk of targetFieldKeys) {
            const spec = targetFields[fk] || { type: 'string' };
            const curVal = wfState.runFormValues[fk];
            let ctrl;
            if (spec.type === 'boolean') {
              const cb = kdkEl('input', { type: 'checkbox', checked: Boolean(curVal) });
              cb.addEventListener('change', () => {
                wfState.runFormValues[fk] = cb.checked;
                wfState.runInputsJson = JSON.stringify(buildRunInputsFromForm(targetFields, wfState.runFormValues), null, 2);
              });
              ctrl = kdkEl('label', { class: 'tool-check', style: 'width:fit-content;' }, cb, fk + (spec.required ? ' *' : ''));
              formStack.appendChild(ctrl);
              continue;
            } else if (spec.type === 'number') {
              ctrl = kdkEl('input', { type: 'number', value: curVal != null ? String(curVal) : '' });
            } else if (spec.type === 'object' || spec.type === 'array') {
              ctrl = kdkEl('textarea', { class: 'mono', rows: 2 }, typeof curVal === 'string' ? curVal : JSON.stringify(curVal || (spec.type === 'array' ? [] : {})));
            } else {
              ctrl = kdkEl('input', { type: 'text', value: curVal != null ? String(curVal) : '', placeholder: spec.description || (fk + ' (' + (spec.type || 'string') + ')') });
            }
            ctrl.addEventListener('change', () => {
              wfState.runFormValues[fk] = ctrl.value;
              wfState.runInputsJson = JSON.stringify(buildRunInputsFromForm(targetFields, wfState.runFormValues), null, 2);
            });
            formStack.appendChild(kdkEl('div', { class: 'cp-field' },
              kdkEl('label', {}, fk + (spec.required ? ' *' : '') + ' (' + (spec.type || 'string') + ')'),
              ctrl,
            ));
          }
        } else {
          formStack.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfRunInputs' }, zh ? '输入参数 (JSON)' : 'Inputs (JSON)'), inputsInp));
        }

        formStack.appendChild(kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            disabled: wfState.catalog.length === 0,
            onclick: async () => {
              try {
                const inputs = wfState.runInputMode === 'form' && targetFieldKeys.length > 0
                  ? buildRunInputsFromForm(targetFields, wfState.runFormValues)
                  : JSON.parse((document.getElementById('wfRunInputs') ? document.getElementById('wfRunInputs').value : wfState.runInputsJson) || '{}');
                const res = await kdkFetch('/api/workflows/' + encodeURIComponent(wfSel.value) + '/runs', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ inputs }),
                });
                wfState.banner = { kind: 'ok', text: (zh ? '已启动工作流运行：' : 'Started workflow run ') + (res.run && res.run.runId) };
                await fetchWorkflowsAll();
                if (res.run && res.run.runId) await selectWorkflowRun(res.run.runId);
              } catch (err) {
                wfState.banner = { kind: 'err', text: String(err.message || err) };
                renderWorkflowsView();
              }
            },
          }, zh ? '▶ 运行工作流' : '▶ Run Workflow'),
        ));
        left.appendChild(formStack);

        left.appendChild(kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, zh ? '最近运行记录' : 'Recent Workflow Runs')));
        const runList = kdkEl('div', { style: 'display:grid;gap:6px;' });
        if (!wfState.runs.length) {
          runList.appendChild(kdkEl('div', { class: 'empty' }, zh ? '暂无工作流运行记录。' : 'No workflow runs yet.'));
        } else {
          for (const r of wfState.runs) {
            runList.appendChild(kdkEl('div', {
              class: 'task-item' + (wfState.selectedRunId === r.runId ? ' active' : ''),
              onclick: () => selectWorkflowRun(r.runId),
            },
              kdkEl('div', { class: 'task-row' },
                kdkEl('strong', {}, r.workflowId + '@' + (r.pinnedVersion || r.workflowVersion || '?')),
                kdkEl('span', { class: 'badge ' + (r.status === 'succeeded' ? 'ok' : (r.status === 'failed' ? 'err' : 'warn')) }, tMap('statusLabels', r.status)),
              ),
              kdkEl('div', { class: 'task-meta' }, r.runId + ' · ' + (r.createdAt || '')),
            ));
          }
        }
        left.appendChild(runList);
        grid.appendChild(left);

        const right = kdkEl('div', { class: 'cp-card' });
        if (!wfState.selectedRun) {
          right.appendChild(kdkEl('div', { class: 'empty' }, zh ? '选择左侧运行记录查看 DAG 状态、人工审批与产物血缘。' : 'Select a run to inspect live stage DAG, approvals, events, and artifact lineage.'));
        } else {
          const run = wfState.selectedRun;
          const stageMap = {};
          const stages = Array.isArray(run.stages) ? run.stages : Object.values(run.stages || {});
          for (const s of stages) {
            if (s && s.stageId) stageMap[s.stageId] = s.status;
            else if (s && s.id) stageMap[s.id] = s.status;
            else if (s && s.nodeId) stageMap[s.nodeId] = s.status;
          }
          right.appendChild(kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, run.runId + ' (' + run.workflowId + '@' + (run.pinnedVersion || run.workflowVersion || '?') + ')'),
            kdkEl('span', { class: 'badge accent' }, tMap('statusLabels', run.status)),
          ));
          if (run.snapshot && run.snapshot.definition) {
            right.appendChild(renderWorkflowDagSvg(run.snapshot.definition, stageMap, null, null));
          }
          right.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-bottom:10px;' },
            kdkEl('button', {
              type: 'button',
              onclick: async () => {
                try {
                  await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/resume', { method: 'POST' });
                  wfState.banner = { kind: 'ok', text: (zh ? '已恢复运行：' : 'Resumed ') + run.runId };
                  await selectWorkflowRun(run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, zh ? '恢复运行' : 'Resume'),
            kdkEl('button', {
              type: 'button',
              class: 'danger',
              onclick: async () => {
                try {
                  await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/cancel', { method: 'POST' });
                  wfState.banner = { kind: 'warn', text: (zh ? '已取消运行：' : 'Cancelled ') + run.runId };
                  await selectWorkflowRun(run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, zh ? '取消运行' : 'Cancel'),
          ));

          const stageAssignments = run.snapshot && run.snapshot.placementSnapshot
            && Array.isArray(run.snapshot.placementSnapshot.stageAssignments)
            ? run.snapshot.placementSnapshot.stageAssignments
            : [];
          for (const s of stages) {
            const sid = s.stageId || s.id || s.nodeId;
            const assignment = stageAssignments.find((item) => item.nodeId === sid);
            const assignedNodeId = s.assignedNodeId || (assignment && assignment.assignedNodeId);
            const fulfillment = s.output && s.output.fulfillment;
            const awaiting = s.status === 'awaiting_approval' || s.status === 'waiting_approval';
            let approvalPanel = null;
            if (awaiting) {
              const aCtx = wfState.approvalContexts[sid] || s.approvalContext || null;
              const formKey = run.runId + ':' + sid;
              if (!wfState.approvalFormByStage[formKey]) {
                wfState.approvalFormByStage[formKey] = {
                  note: '',
                  decisionsJson: '',
                  redoStagesCsv: '',
                  inputOverridesJson: '',
                };
              }
              const aForm = wfState.approvalFormByStage[formKey];
              const noteInp = kdkEl('input', { type: 'text', value: aForm.note, placeholder: zh ? '审批备注 / 驳回原因' : 'Approval note / rejection reason' });
              noteInp.addEventListener('input', () => { aForm.note = noteInp.value; });
              const decInp = kdkEl('input', { type: 'text', class: 'mono', value: aForm.decisionsJson, placeholder: '{"burn_hardsub": true}' });
              decInp.addEventListener('input', () => { aForm.decisionsJson = decInp.value; });
              const redoInp = kdkEl('input', { type: 'text', class: 'mono', value: aForm.redoStagesCsv, placeholder: zh ? '可选重跑阶段（逗号分隔）' : 'Optional redo stages (comma-separated)' });
              redoInp.addEventListener('input', () => { aForm.redoStagesCsv = redoInp.value; });
              const ovInp = kdkEl('input', { type: 'text', class: 'mono', value: aForm.inputOverridesJson, placeholder: '{"voice":"zh-CN-XiaoxiaoNeural"}' });
              ovInp.addEventListener('input', () => { aForm.inputOverridesJson = ovInp.value; });

              const submitApproval = async (decisionStatus) => {
                try {
                  const payload = { status: decisionStatus, note: aForm.note || (decisionStatus === 'approved' ? 'approved-in-dashboard' : 'rejected-in-dashboard') };
                  if (aForm.decisionsJson.trim()) payload.decisions = JSON.parse(aForm.decisionsJson);
                  const redoList = aForm.redoStagesCsv.split(',').map((x) => x.trim()).filter(Boolean);
                  if (redoList.length > 0) payload.redo_stages = redoList;
                  if (aForm.inputOverridesJson.trim()) payload.input_overrides = JSON.parse(aForm.inputOverridesJson);
                  await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/stages/' + encodeURIComponent(sid) + '/approve', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  });
                  wfState.banner = { kind: decisionStatus === 'approved' ? 'ok' : 'warn', text: (decisionStatus === 'approved' ? (zh ? '已提交审批：' : 'Submitted approval for ') : (zh ? '已驳回阶段：' : 'Rejected stage ')) + sid };
                  await selectWorkflowRun(run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              };

              approvalPanel = kdkEl('div', { style: 'margin-top:8px;padding-top:8px;border-top:1px solid var(--border);display:grid;gap:8px;' },
                aCtx ? kdkEl('div', { class: 'run-id', style: 'white-space:pre-wrap;color:var(--text);' },
                  (zh ? '待审摘要：' : 'Review Summary: ') + String(aCtx.summary || ''),
                ) : null,
                aCtx && aCtx.reviewInputs && Object.keys(aCtx.reviewInputs).length > 0
                  ? kdkEl('details', { open: 'open' },
                      kdkEl('summary', { style: 'cursor:pointer;font-size:12px;color:var(--muted);' }, zh ? '待审内容详情 (reviewInputs & artifacts)' : 'Review Packet (reviewInputs & artifacts)'),
                      kdkEl('pre', { class: 'session-transcript', style: 'max-height:260px;' }, JSON.stringify({
                        reviewInputs: aCtx.reviewInputs,
                        upstreamSummaries: aCtx.upstreamSummaries,
                        artifacts: (aCtx.artifacts || []).map((a) => ({ stageId: a.stageId, file: String(a.uri || '').split('/').pop(), sizeBytes: a.sizeBytes, artifactId: a.artifactId })),
                        redoCandidates: aCtx.availableActions && aCtx.availableActions.redoCandidateStages,
                      }, null, 2)),
                    )
                  : null,
                kdkEl('div', { class: 'cp-grid-2' },
                  kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '审批备注 (note)' : 'Note'), noteInp),
                  kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '决策字段 (decisions JSON，可选)' : 'Decisions JSON (optional)'), decInp),
                  kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '局部重跑阶段 (redo_stages，可选)' : 'Redo Stages (optional)'), redoInp),
                  kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '参数覆写 (input_overrides JSON，可选)' : 'Input Overrides JSON (optional)'), ovInp),
                ),
                kdkEl('div', { class: 'cp-actions' },
                  kdkEl('button', { type: 'button', class: 'primary', onclick: () => submitApproval('approved') }, zh ? '批准 / 执行决策' : 'Approve / Submit Decision'),
                  kdkEl('button', { type: 'button', class: 'danger', onclick: () => submitApproval('rejected') }, zh ? '驳回阶段' : 'Reject Stage'),
                ),
              );
            }
            const stCard = kdkEl('div', { class: 'wf-stage-card', style: 'margin-bottom:8px;' },
              kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
                kdkEl('span', {}, sid + (assignedNodeId ? ' @ ' + assignedNodeId : '')
                  + (assignment && assignment.assignedWorkerRef ? ' · ' + assignment.assignedWorkerRef : '')),
                kdkEl('div', { class: 'cp-actions' },
                  kdkEl('span', { class: 'badge ' + (s.status === 'succeeded' ? 'ok' : (awaiting ? 'warn' : (s.status === 'failed' ? 'err' : ''))) }, tMap('statusLabels', s.status)),
                  fulfillment && fulfillment !== 'complete'
                    ? kdkEl('span', { class: 'badge warn' }, tMap('fulfillmentLabels', fulfillment))
                    : null,
                ),
              ),
              s.summary && !awaiting ? kdkEl('div', { class: 'run-id', style: 'margin-top:4px;' }, String(s.summary).slice(0, 220)) : null,
              approvalPanel,
            );
            right.appendChild(stCard);
          }

          if (wfState.runArtifacts.length) {
            const artRow = kdkEl('div', { class: 'cp-chip-row' });
            for (const a of wfState.runArtifacts) {
              artRow.appendChild(kdkEl('button', {
                type: 'button',
                class: 'cp-chip',
                onclick: async () => {
                  try {
                    const lin = await kdkFetch('/api/workflow-artifacts/' + encodeURIComponent(a.artifactId) + '/lineage');
                    wfState.artifactLineage = lin.lineage;
                    renderWorkflowsView();
                  } catch (err) {
                    wfState.banner = { kind: 'err', text: String(err.message || err) };
                    renderWorkflowsView();
                  }
                },
              }, (zh ? '产物：' : 'Artifact: ') + ((a.stageId ? a.stageId + '/' : '') + (a.name || String(a.uri || '').split('/').pop() || a.artifactId))));
            }
            right.appendChild(artRow);
          }
          if (wfState.artifactLineage) {
            right.appendChild(kdkEl('pre', { class: 'session-transcript' }, JSON.stringify(wfState.artifactLineage, null, 2)));
          }
          const collab = wfState.runCollaboration;
          if (collab && (
            (collab.blackboard && collab.blackboard.version > 0) ||
            (Array.isArray(collab.competitions) && collab.competitions.length > 0) ||
            (Array.isArray(collab.delegations) && collab.delegations.length > 0)
          )) {
            const collabCard = kdkEl('div', { class: 'wf-stage-card', style: 'margin-top:10px;' },
              kdkEl('div', { class: 'cp-card-title' },
                kdkEl('span', {}, zh ? '多 Agent 协作、竞争与共享黑板 (P36/P37)' : 'Multi-Agent Collaboration, Competition & Blackboard (P36/P37)'),
                collab.blackboard ? kdkEl('span', { class: 'badge accent' }, 'Blackboard v' + collab.blackboard.version) : null,
              ),
            );
            if (collab.blackboard && collab.blackboard.version > 0) {
              collabCard.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-bottom:4px;' }, (zh ? '共享黑板状态 (CAS)：' : 'Shared Blackboard (CAS):')));
              collabCard.appendChild(kdkEl('pre', { class: 'session-transcript', style: 'max-height:180px;' }, JSON.stringify(collab.blackboard.data || {}, null, 2)));
            }
            if (Array.isArray(collab.competitions) && collab.competitions.length > 0) {
              collabCard.appendChild(kdkEl('div', { class: 'run-id', style: 'margin:6px 0 4px;' }, (zh ? '竞争赛马结果：' : 'Competition Tournaments:')));
              for (const comp of collab.competitions) {
                collabCard.appendChild(kdkEl('div', { style: 'font-size:12px;margin-bottom:4px;' },
                  (comp.stageId || '') + ' (' + (comp.strategy || '') + ') -> winner: ' + (comp.winnerCandidateId || 'none')
                  + (comp.judgeRationale ? ' — ' + String(comp.judgeRationale).slice(0, 140) : ''),
                ));
              }
            }
            if (Array.isArray(collab.delegations) && collab.delegations.length > 0) {
              collabCard.appendChild(kdkEl('div', { class: 'run-id', style: 'margin:6px 0 4px;' }, (zh ? '动态委派子任务树：' : 'Delegated Subtasks:')));
              for (const del of collab.delegations) {
                collabCard.appendChild(kdkEl('div', { style: 'font-size:12px;margin-bottom:3px;' },
                  (del.parentRunId || '') + ' -> ' + (del.runId || '') + ' [' + (del.role || '') + ' · ' + (del.status || '') + ']',
                ));
              }
            }
            right.appendChild(collabCard);
          }
        }
        grid.appendChild(right);
        body.appendChild(grid);
        return;
      }

      // Default tab: Catalog & Visual/JSON Editor
      const grid = kdkEl('div', { class: 'cp-split' });

      // Left: Catalog list & versions
      const leftCard = kdkEl('div', { class: 'cp-card' });
      leftCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? '工作流目录 (' + wfState.catalog.length + ')' : 'Workflow Catalog (' + wfState.catalog.length + ')'),
      ));
      const catList = kdkEl('div', { style: 'display:grid;gap:6px;margin-bottom:12px;' });
      if (!wfState.catalog.length) {
        catList.appendChild(kdkEl('div', { class: 'empty' }, zh ? '暂无已注册工作流，可从右侧可视化编排后保存草稿，或切换到「模板」一键载入。' : 'No workflows registered yet — author one on the right or load a template.'));
      } else {
        for (const w of wfState.catalog) {
          catList.appendChild(kdkEl('div', {
            class: 'task-item' + (wfState.selectedWorkflowId === w.workflowId ? ' active' : ''),
            onclick: () => selectWorkflowInCatalog(w.workflowId),
          },
            kdkEl('div', { class: 'task-row' },
              kdkEl('strong', {}, w.workflowId),
              kdkEl('span', { class: 'badge ' + (w.activeVersion ? 'ok' : 'warn') }, w.activeVersion ? 'v' + w.activeVersion : (zh ? '草稿' : 'draft')),
            ),
            kdkEl('div', { class: 'task-meta' }, (w.name || '') + (zh ? ' · 版本数：' : ' · versions: ') + (w.versionsCount != null ? w.versionsCount : (w.versionCount || 1))),
          ));
        }
      }
      leftCard.appendChild(catList);

      if (wfState.versions.length) {
        const allowBreakChk = kdkEl('input', { type: 'checkbox', checked: wfState.allowBreakingPublish === true });
        allowBreakChk.addEventListener('change', () => { wfState.allowBreakingPublish = allowBreakChk.checked; });
        leftCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, zh ? '版本历史与发布/回滚' : 'Versions & Publish/Rollback'),
          kdkEl('label', { class: 'tool-check', style: 'font-size:11px;font-weight:400;' }, allowBreakChk, zh ? '允许破坏性升级' : 'Allow breaking'),
        ));
        for (const v of [...wfState.versions].reverse()) {
          const vState = v.state || v.status || 'draft';
          const verStatusLabel = zh
            ? (vState === 'published' ? (v.active ? '已发布(激活)' : '已发布') : vState === 'validated' ? '已校验' : vState === 'draft' ? '草稿' : vState === 'deprecated' ? '已弃用' : vState === 'archived' ? '已归档' : vState)
            : (v.active ? vState + ' (active)' : vState);
          const isEditingThis = wfState.draftWorkflowId === v.workflowId && wfState.draftVersion === v.version;
          leftCard.appendChild(kdkEl('div', { class: 'wf-stage-card', style: 'margin-bottom:6px;' + (isEditingThis ? 'border-color:var(--accent);' : '') },
            kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
              kdkEl('span', {}, v.version),
              kdkEl('span', { class: 'badge ' + (v.active ? 'ok' : (vState === 'published' ? 'accent' : 'warn')) }, verStatusLabel),
            ),
            kdkEl('div', { class: 'cp-actions', style: 'flex-wrap:wrap;' },
              kdkEl('button', {
                type: 'button',
                onclick: () => loadVersionIntoEditor(v, { asNewDraft: false }),
              }, zh ? '载入' : 'Load'),
              vState !== 'draft'
                ? kdkEl('button', {
                    type: 'button',
                    onclick: () => loadVersionIntoEditor(v, { asNewDraft: true }),
                  }, zh ? '+ 新建草稿' : '+ New Draft')
                : null,
              vState === 'draft' || vState === 'validated'
                ? kdkEl('button', {
                    type: 'button',
                    class: 'primary',
                    onclick: async () => {
                      try {
                        if (vState === 'draft') {
                          await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/validate', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          });
                        }
                        await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/publish', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ allow_breaking_upgrade: wfState.allowBreakingPublish === true }),
                        });
                        wfState.banner = { kind: 'ok', text: (zh ? '已发布：' : 'Published ') + v.workflowId + '@' + v.version };
                        await fetchWorkflowsAll();
                        await selectWorkflowInCatalog(v.workflowId, v.version);
                      } catch (err) {
                        wfState.banner = { kind: 'err', text: String(err.message || err) };
                        renderWorkflowsView();
                      }
                    },
                  }, vState === 'draft' ? (zh ? '校验并发布' : 'Validate & Publish') : (zh ? '发布' : 'Publish'))
                : (vState === 'published' || vState === 'deprecated') && !v.active
                  ? kdkEl('button', {
                      type: 'button',
                      onclick: async () => {
                        const reason = prompt(zh ? '请输入回滚原因：' : 'Rollback reason:', 'dashboard-rollback') || 'dashboard-rollback';
                        try {
                          await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/rollback', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ version: v.version, reason }),
                          });
                          wfState.banner = { kind: 'ok', text: (zh ? '已回滚 ' : 'Rolled back ') + v.workflowId + ' -> ' + v.version };
                          await fetchWorkflowsAll();
                          await selectWorkflowInCatalog(v.workflowId, v.version);
                        } catch (err) {
                          wfState.banner = { kind: 'err', text: String(err.message || err) };
                          renderWorkflowsView();
                        }
                      },
                    }, zh ? '回滚' : 'Rollback')
                  : null,
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  try {
                    const sanitize = wfState.bundleSanitizeExport !== false;
                    const res = await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/bundle?sanitize=' + (sanitize ? 'true' : 'false'));
                    if (!res || !res.ok || !res.bundle) {
                      wfState.banner = { kind: 'err', text: (res && res.error && res.error.message) ? res.error.message : (zh ? '导出被安全脱敏检查拦截。' : 'Export blocked by sanitizer.') };
                      renderWorkflowsView();
                      return;
                    }
                    const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json;charset=utf-8' });
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = v.workflowId.replace(/[^a-zA-Z0-9._-]+/g, '_') + '_' + v.version + '.kdkwf.json';
                    a.click();
                    URL.revokeObjectURL(a.href);
                    wfState.banner = { kind: 'ok', text: (zh ? '已导出脱敏工作流包：' : 'Exported sanitized bundle: ') + v.workflowId + '@' + v.version };
                    renderWorkflowsView();
                  } catch (err) {
                    wfState.banner = { kind: 'err', text: String(err.message || err) };
                    renderWorkflowsView();
                  }
                },
              }, zh ? '导出包' : 'Export Bundle'),
            ),
          ));
        }
      }
      grid.appendChild(leftCard);

      // Right: Live SVG DAG + Visual / JSON Editor
      const rightCard = kdkEl('div', { class: 'cp-card' });
      const parsedDef = parseWorkflowDraftSafe();
      const shapedDef = parsedDef ? ensureWorkflowDefShape(parsedDef) : null;
      const activeStageId = shapedDef && shapedDef.nodes[wfState.selectedStageIndex]
        ? shapedDef.nodes[wfState.selectedStageIndex].id
        : null;

      const runValidateAction = async () => {
        const jsonEl = document.getElementById('wfEdJson');
        if (jsonEl) wfState.draftJson = jsonEl.value;
        const def = parseWorkflowDraftSafe();
        if (!def) {
          wfState.banner = { kind: 'err', text: zh ? 'JSON 语法无效，请检查格式。' : 'Invalid JSON syntax.' };
          renderWorkflowsView();
          return;
        }
        try {
          wfState.validationResult = await kdkFetch('/api/workflows/validate?resolve_placement=true', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ definition: def, resolve_placement: true }),
          });
          const ok = wfState.validationResult && wfState.validationResult.validation && wfState.validationResult.validation.ok;
          const issCount = (wfState.validationResult && wfState.validationResult.validation && wfState.validationResult.validation.issues || []).length;
          wfState.banner = {
            kind: ok ? 'ok' : 'err',
            text: ok
              ? (zh ? '校验通过（Schema + DAG 拓扑 + 节点调度预检）。' : 'Validation passed (schema + DAG + placement).')
              : (zh ? ('校验未通过，发现 ' + issCount + ' 个问题，请查看下方明细。') : ('Validation failed with ' + issCount + ' issue(s) — see details below.')),
          };
        } catch (err) {
          wfState.banner = { kind: 'err', text: String(err.message || err) };
        }
        renderWorkflowsView();
      };

      const runSaveDraftAction = async () => {
        const idEl = document.getElementById('wfEdId');
        const verEl = document.getElementById('wfEdVer');
        const jsonEl = document.getElementById('wfEdJson');
        if (idEl) wfState.draftWorkflowId = idEl.value.trim();
        if (verEl) wfState.draftVersion = verEl.value.trim() || '1.0.0';
        if (jsonEl) wfState.draftJson = jsonEl.value;
        const def = parseWorkflowDraftSafe();
        if (!def || !wfState.draftWorkflowId) {
          wfState.banner = { kind: 'err', text: zh ? '需要有效的工作流 ID 与定义。' : 'Valid Workflow ID and definition are required.' };
          renderWorkflowsView();
          return;
        }
        def.workflowId = wfState.draftWorkflowId;
        wfState.draftJson = JSON.stringify(def, null, 2);
        const existingSameVer = wfState.versions.find(
          (v) => v.workflowId === wfState.draftWorkflowId && v.version === wfState.draftVersion,
        );
        const isExistingDraft = existingSameVer && (existingSameVer.state || existingSameVer.status) === 'draft';
        try {
          if (isExistingDraft) {
            await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.draftWorkflowId) + '/versions/' + encodeURIComponent(wfState.draftVersion), {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ definition: def }),
            });
            wfState.banner = { kind: 'ok', text: (zh ? '已更新草稿：' : 'Updated draft ') + wfState.draftWorkflowId + '@' + wfState.draftVersion };
          } else {
            await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.draftWorkflowId) + '/drafts', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ version: wfState.draftVersion, definition: def }),
            });
            wfState.banner = { kind: 'ok', text: (zh ? '已创建草稿：' : 'Created draft ') + wfState.draftWorkflowId + '@' + wfState.draftVersion };
          }
          await fetchWorkflowsAll();
          await selectWorkflowInCatalog(wfState.draftWorkflowId, wfState.draftVersion);
        } catch (err) {
          wfState.banner = { kind: 'err', text: String(err.message || err) };
          renderWorkflowsView();
        }
      };

      rightCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? 'DAG 拓扑预览与工作流编辑器' : 'Live SVG DAG & Workflow Editor'),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('div', { class: 'wf-mode-switch' },
            kdkEl('button', {
              type: 'button',
              class: 'wf-mode-btn' + (wfState.editorMode === 'visual' ? ' active' : ''),
              onclick: () => {
                const jsonEl = document.getElementById('wfEdJson');
                if (jsonEl) wfState.draftJson = jsonEl.value;
                if (!parseWorkflowDraftSafe()) {
                  wfState.banner = { kind: 'err', text: zh ? '当前 JSON 语法有误，修复后才能切回可视化编辑。' : 'Fix JSON syntax errors before switching to Visual mode.' };
                  renderWorkflowsView();
                  return;
                }
                wfState.editorMode = 'visual';
                renderWorkflowsView();
              },
            }, zh ? '可视化编排' : 'Visual'),
            kdkEl('button', {
              type: 'button',
              class: 'wf-mode-btn' + (wfState.editorMode === 'json' ? ' active' : ''),
              onclick: () => { wfState.editorMode = 'json'; renderWorkflowsView(); },
            }, zh ? '高级 JSON' : 'Raw JSON'),
          ),
          kdkEl('button', { type: 'button', onclick: runValidateAction }, zh ? '校验配置' : 'Validate'),
          kdkEl('button', { type: 'button', class: 'primary', onclick: runSaveDraftAction }, zh ? '保存草稿' : 'Save Draft'),
        ),
      ));

      rightCard.appendChild(renderWorkflowDagSvg(shapedDef, null, activeStageId, (idx) => {
        wfState.selectedStageIndex = idx;
        wfState.editorMode = 'visual';
        renderWorkflowsView();
      }));

      if (wfState.editorMode === 'visual' && shapedDef) {
        renderVisualWorkflowEditor(rightCard, shapedDef);
      } else {
        const wfIdInp = kdkEl('input', { id: 'wfEdId', type: 'text', value: wfState.draftWorkflowId });
        const wfVerInp = kdkEl('input', { id: 'wfEdVer', type: 'text', value: wfState.draftVersion });
        const wfJsonArea = kdkEl('textarea', { id: 'wfEdJson', class: 'mono', rows: 16 }, wfState.draftJson);
        wfJsonArea.addEventListener('change', () => { wfState.draftJson = wfJsonArea.value; });
        rightCard.appendChild(kdkEl('div', { class: 'cp-form-stack' },
          kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdId' }, zh ? '工作流 ID' : 'Workflow ID'), wfIdInp),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdVer' }, zh ? '草稿版本 (SemVer)' : 'Draft SemVer'), wfVerInp),
          ),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdJson' }, zh ? '工作流定义 (WorkflowDefinitionV1 JSON)' : 'WorkflowDefinitionV1 (JSON)'), wfJsonArea),
        ));
      }

      renderValidationFeedback(rightCard);
      grid.appendChild(rightCard);

      if (wfState.bundleWizardOpen) {
        const wiz = kdkEl('div', { class: 'cp-card', style: 'margin-bottom:14px;border:1px solid var(--accent);' });
        wiz.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, zh ? '导入共享工作流包 (.kdkwf) — 3 步安全审查向导' : 'Import Shared Workflow Bundle (.kdkwf) — 3-Step Quarantine Wizard'),
          kdkEl('button', { type: 'button', onclick: () => { wfState.bundleWizardOpen = false; renderWorkflowsView(); } }, zh ? '关闭' : 'Close'),
        ));
        const fileInp = kdkEl('input', { type: 'file', accept: '.json,.kdkwf,.kdkwf.json' });
        fileInp.addEventListener('change', async () => {
          const f = fileInp.files && fileInp.files[0];
          if (!f) return;
          wfState.bundleRawJson = await f.text();
          wfState.bundleInspection = null;
          renderWorkflowsView();
        });
        const rawArea = kdkEl('textarea', { class: 'mono', rows: 6, placeholder: zh ? '粘贴 .kdkwf.json 内容或通过上方选择文件...' : 'Paste .kdkwf.json bundle or choose a file above...' }, wfState.bundleRawJson);
        rawArea.addEventListener('change', () => { wfState.bundleRawJson = rawArea.value; });

        const conflictSel = kdkEl('select', { class: 'cp-inline-select' },
          kdkEl('option', { value: 'bump_version', ...(wfState.bundleConflictPolicy === 'bump_version' ? { selected: 'selected' } : {}) }, zh ? '冲突策略：递增版本号' : 'Conflict: bump_version'),
          kdkEl('option', { value: 'rename_id', ...(wfState.bundleConflictPolicy === 'rename_id' ? { selected: 'selected' } : {}) }, zh ? '冲突策略：自动重命名' : 'Conflict: rename_id'),
          kdkEl('option', { value: 'skip', ...(wfState.bundleConflictPolicy === 'skip' ? { selected: 'selected' } : {}) }, zh ? '冲突策略：跳过' : 'Conflict: skip'),
          kdkEl('option', { value: 'fail', ...(wfState.bundleConflictPolicy === 'fail' ? { selected: 'selected' } : {}) }, zh ? '冲突策略：报错中止' : 'Conflict: fail'),
        );
        conflictSel.addEventListener('change', () => { wfState.bundleConflictPolicy = conflictSel.value; });

        wiz.appendChild(kdkEl('div', { class: 'cp-form-stack' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '步骤 1：选择或粘贴 .kdkwf.json 工作流包' : 'Step 1: Choose or paste .kdkwf.json bundle'), fileInp, rawArea),
          kdkEl('div', { class: 'cp-actions' },
            kdkEl('button', {
              type: 'button',
              class: 'primary',
              onclick: async () => {
                wfState.bundleRawJson = rawArea.value;
                try {
                  const parsed = JSON.parse(wfState.bundleRawJson);
                  wfState.bundleInspection = await kdkFetch('/api/workflows/bundles/inspect', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ bundle: parsed, resolve_placement: true }),
                  });
                  wfState.banner = {
                    kind: wfState.bundleInspection.ok ? 'ok' : 'err',
                    text: wfState.bundleInspection.ok
                      ? (zh ? '工作流包隔离预检通过（只读）。' : 'Bundle verified (read-only quarantine).')
                      : (zh ? '工作流包未通过安全检查。' : 'Bundle failed quarantine checks.'),
                  };
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                }
                renderWorkflowsView();
              },
            }, zh ? '步骤 2：安全检视与预检' : 'Step 2: Quarantine Inspect'),
            conflictSel,
            kdkEl('button', {
              type: 'button',
              onclick: async () => {
                try {
                  const parsed = JSON.parse(rawArea.value || wfState.bundleRawJson);
                  const res = await kdkFetch('/api/workflows/bundles/import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      bundle: parsed,
                      conflict_policy: wfState.bundleConflictPolicy,
                      install_tools: wfState.bundleInstallTools,
                    }),
                  });
                  wfState.banner = {
                    kind: res.ok ? 'ok' : 'err',
                    text: res.ok
                      ? ((zh ? '已导入为草稿：' : 'Imported draft ') + (res.version ? res.version.workflowId + '@' + res.version.version : ''))
                      : (zh ? '导入被拒绝。' : 'Bundle import rejected.'),
                  };
                  if (res.ok) {
                    wfState.bundleWizardOpen = false;
                    await fetchWorkflowsAll();
                  }
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                }
                renderWorkflowsView();
              },
            }, zh ? '步骤 3：确认导入为草稿' : 'Step 3: Import as Draft'),
          ),
        ));

        if (wfState.bundleInspection) {
          wiz.appendChild(kdkEl('pre', { class: 'session-transcript' }, JSON.stringify({
            ok: wfState.bundleInspection.ok,
            manifest: wfState.bundleInspection.manifest,
            bundledTools: (wfState.bundleInspection.bundledTools || []).map((bt) => ({ name: bt.name, runtime: bt.runtime, sha256: bt.sha256, codePreview: bt.codePreview })),
            networkEgressHosts: wfState.bundleInspection.networkEgressHosts,
            placement: wfState.bundleInspection.placement,
            issues: wfState.bundleInspection.issues,
          }, null, 2)));
        }
        body.appendChild(wiz);
      }
      body.appendChild(grid);

      if (wfState.selectedWorkflowId) {
        const fleetCard = kdkEl('div', { class: 'cp-card', style: 'margin-top:12px;' });
        const runLoadFleetReadiness = async () => {
          try {
            wfState.fleetReadiness = await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.selectedWorkflowId) + '/fleet-readiness');
            wfState.banner = { kind: 'ok', text: (zh ? '已刷新集群就绪矩阵：' : 'Loaded Fleet Readiness Matrix: ') + wfState.selectedWorkflowId };
          } catch (err) {
            wfState.banner = { kind: 'err', text: String(err.message || err) };
          }
          renderWorkflowsView();
        };
        const runSyncTools = async (dryRun) => {
          try {
            wfState.fleetSyncResult = await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.selectedWorkflowId) + '/sync-tools', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dry_run: dryRun, overwrite: true }),
            });
            const s = wfState.fleetSyncResult && wfState.fleetSyncResult.summary ? wfState.fleetSyncResult.summary : {};
            wfState.banner = {
              kind: wfState.fleetSyncResult && wfState.fleetSyncResult.ok ? 'ok' : 'err',
              text: dryRun
                ? ((zh ? '同步预演完成：待同步 ' : 'Sync dry-run: planned ') + String(s.planned || 0) + (zh ? '，跳过 ' : ', skipped ') + String(s.skipped || 0))
                : ((zh ? '工具同步完成：新增 ' : 'Tools synced: created ') + String(s.created || 0) + (zh ? '，更新 ' : ', updated ') + String(s.updated || 0) + (zh ? '，失败 ' : ', failed ') + String(s.failed || 0)),
            };
            if (!dryRun) {
              wfState.fleetReadiness = await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.selectedWorkflowId) + '/fleet-readiness');
            }
          } catch (err) {
            wfState.banner = { kind: 'err', text: String(err.message || err) };
          }
          renderWorkflowsView();
        };

        fleetCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, zh ? '集群就绪矩阵与工具双向协同 (P24)' : 'Fleet Readiness & Tool Collaboration (P24)'),
          kdkEl('div', { class: 'cp-actions' },
            kdkEl('button', { type: 'button', onclick: runLoadFleetReadiness }, zh ? '检查集群就绪' : 'Check Fleet Readiness'),
            kdkEl('button', { type: 'button', onclick: () => runSyncTools(true) }, zh ? '预演同步工具' : 'Dry-Run Sync Tools'),
            kdkEl('button', { type: 'button', onclick: () => runSyncTools(false) }, zh ? '同步工具到联邦节点' : 'Sync Tools to Fleet'),
          ),
        ));

        if (wfState.fleetReadiness) {
          const fr = wfState.fleetReadiness;
          const fs = fr.fleetSummary || {};
          fleetCard.appendChild(kdkEl('div', { class: 'cp-list-meta', style: 'margin-bottom:8px;' },
            (zh ? '版本：' : 'Version: ') + fr.workflowId + '@' + fr.version
            + ' | ' + (zh ? '全阶段集群覆盖：' : 'All stages covered: ') + (fs.allStagesCoveredByFleet ? (zh ? '是' : 'Yes') : (zh ? '否' : 'No'))
            + ' | ' + (zh ? '需同步工具节点：' : 'Nodes needing tool sync: ') + String(fs.nodesNeedingToolSync || 0),
          ));
          const placementStages = fr.placement && Array.isArray(fr.placement.stages) ? fr.placement.stages : [];
          for (const stage of placementStages) {
            const selectedWorker = stage.selectedWorker && stage.selectedWorker.workerRef
              ? stage.selectedWorker.workerRef
              : '-';
            fleetCard.appendChild(kdkEl('div', { class: 'cp-list-item' },
              kdkEl('div', {},
                kdkEl('div', { class: 'cp-list-title' },
                  stage.nodeId + ' @ ' + String(stage.selectedNodeId || '-') + ' · ' + selectedWorker,
                ),
                kdkEl('div', { class: 'cp-list-meta' },
                  (zh ? '需求快照：' : 'Requirement snapshot: ') + JSON.stringify(stage.requirementSnapshot || null),
                ),
              ),
            ));
          }
          for (const nodeRow of (fr.nodes || [])) {
            fleetCard.appendChild(kdkEl('div', { class: 'cp-list-item' },
              kdkEl('div', {},
                kdkEl('div', { class: 'cp-list-title' },
                  nodeRow.nodeId + (nodeRow.isLocal ? (zh ? '（Hub 本机）' : ' (Hub local)') : ''),
                  ' ',
                  kdkEl('span', { class: 'badge ' + (nodeRow.readyStageCount === nodeRow.totalStages ? 'ok' : nodeRow.readyStageCount > 0 ? 'warn' : 'bad') },
                    String(nodeRow.readyStageCount) + '/' + String(nodeRow.totalStages) + (zh ? ' 阶段就绪' : ' stages ready'),
                  ),
                ),
                kdkEl('div', { class: 'cp-list-meta' },
                  (nodeRow.eligibleStages.length ? ((zh ? '可执行：' : 'Eligible: ') + nodeRow.eligibleStages.join(', ')) : (zh ? '暂无可执行阶段' : 'No eligible stages'))
                  + (nodeRow.syncableTools && nodeRow.syncableTools.length ? (' | ' + (zh ? '可同步工具：' : 'Syncable tools: ') + nodeRow.syncableTools.join(', ')) : '')
                  + (nodeRow.missingRoles && nodeRow.missingRoles.length ? (' | ' + (zh ? '缺角色：' : 'Missing roles: ') + nodeRow.missingRoles.join(', ')) : '')
                  + (nodeRow.missingBinaries && nodeRow.missingBinaries.length ? (' | ' + (zh ? '缺二进制：' : 'Missing binaries: ') + nodeRow.missingBinaries.join(', ')) : '')
                  + (nodeRow.workerIssues && nodeRow.workerIssues.length
                    ? (' | ' + (zh ? 'Worker 诊断：' : 'Worker issues: ') + nodeRow.workerIssues.map((wi) => typeof wi === 'string' ? wi : (wi.worker + '(' + wi.state + ')' + (wi.hint ? ': ' + wi.hint : ''))).join('; '))
                    : ''),
                ),
              ),
            ));
          }
        }

        if (wfState.fleetSyncResult) {
          fleetCard.appendChild(kdkEl('pre', { class: 'session-transcript', style: 'margin-top:8px;' }, JSON.stringify(wfState.fleetSyncResult, null, 2)));
        }

        // Node -> Hub Pull Tool inline bar
        const pullNodeInp = kdkEl('input', { type: 'text', value: wfState.pullSourceNodeId, placeholder: zh ? '源节点 ID（如 mac-m5 / allen-winpad）' : 'Source node ID (e.g. mac-m5)' });
        pullNodeInp.addEventListener('input', () => { wfState.pullSourceNodeId = pullNodeInp.value.trim(); });
        const pullToolInp = kdkEl('input', { type: 'text', value: wfState.pullToolName, placeholder: zh ? '自定义工具名称' : 'Custom tool name' });
        pullToolInp.addEventListener('input', () => { wfState.pullToolName = pullToolInp.value.trim(); });
        const runPullTool = async (dryRun) => {
          if (!wfState.pullSourceNodeId || !wfState.pullToolName) {
            wfState.banner = { kind: 'err', text: zh ? '请填写源节点 ID 与自定义工具名称。' : 'Enter source node ID and custom tool name.' };
            renderWorkflowsView();
            return;
          }
          try {
            wfState.pullResult = await kdkFetch('/api/workflows/tools/pull', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                source_node_id: wfState.pullSourceNodeId,
                tool_name: wfState.pullToolName,
                dry_run: dryRun,
                attach_to_workflow: {
                  workflow_id: wfState.selectedWorkflowId,
                  pin_sha256: true,
                  publish: wfState.pullAttachPublish === true,
                },
              }),
            });
            wfState.banner = {
              kind: 'ok',
              text: dryRun
                ? ((zh ? '工具回流预检完成：' : 'Pull preview ready: ') + wfState.pullToolName + ' (' + wfState.pullResult.changeKind + ')')
                : ((zh ? '已拉回工具并更新工作流版本：' : 'Pulled tool & promoted workflow: ') + (wfState.pullResult.workflowVersion ? wfState.pullResult.workflowVersion.workflowId + '@' + wfState.pullResult.workflowVersion.version : wfState.pullToolName)),
            };
            if (!dryRun) {
              await fetchWorkflowsAll();
              await selectWorkflowInCatalog(wfState.selectedWorkflowId);
            }
          } catch (err) {
            wfState.banner = { kind: 'err', text: String(err.message || err) };
          }
          renderWorkflowsView();
        };
        fleetCard.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-top:10px;flex-wrap:wrap;gap:6px;' },
          kdkEl('span', { class: 'cp-list-meta' }, zh ? '节点工具回流到 Hub：' : 'Pull Tool from Node to Hub:'),
          pullNodeInp,
          pullToolInp,
          kdkEl('button', { type: 'button', onclick: () => runPullTool(true) }, zh ? '回流预检' : 'Preview Pull'),
          kdkEl('button', { type: 'button', onclick: () => runPullTool(false) }, zh ? '拉回并生成新版本' : 'Pull & Bump Version'),
        ));
        if (wfState.pullResult) {
          fleetCard.appendChild(kdkEl('pre', { class: 'session-transcript', style: 'margin-top:8px;' }, JSON.stringify(wfState.pullResult, null, 2)));
        }

        body.appendChild(fleetCard);
      }
    }

    document.getElementById('wfNewDraftBtn').addEventListener('click', () => {
      wfState.subTab = 'catalog';
      wfState.editorMode = 'visual';
      wfState.selectedWorkflowId = '';
      wfState.selectedStageIndex = 0;
      wfState.versions = [];
      wfState.validationResult = null;
      wfState.draftWorkflowId = 'custom.pipeline-' + String(Date.now()).slice(-4);
      wfState.draftVersion = '1.0.0';
      wfState.draftJson = JSON.stringify(makeDefaultWorkflowDef(wfState.draftWorkflowId), null, 2);
      wfState.banner = { kind: 'info', text: state.lang === 'zh' ? '已初始化新的工作流草稿，可在可视化界面直接编辑阶段。' : 'Initialized new workflow draft in visual editor.' };
      renderWorkflowsView();
    });
    document.getElementById('wfImportBundleBtn').addEventListener('click', () => {
      wfState.subTab = 'catalog';
      wfState.bundleWizardOpen = !wfState.bundleWizardOpen;
      renderWorkflowsView();
    });
    document.getElementById('refreshWorkflowsBtn').addEventListener('click', fetchWorkflowsAll);
  `;
}
