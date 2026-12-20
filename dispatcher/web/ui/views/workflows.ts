/**
 * Phase 1 — Workflow Studio UI module (P15 / P18.1–P18.3).
 *
 * Features:
 * - Workflow Catalog browsing, version history, templates, sanitized JSON import/export
 * - Structured Stage/Placement Editor + JSON editor with real-time `POST /api/workflows/validate`
 * - Zero-dependency layered SVG DAG viewer (reused in both authoring and live run views)
 * - Draft -> Publish -> Rollback lifecycle controls
 * - Parameterized Workflow Run Console with human approval (`Approve`/`Reject`), `Resume`/`Cancel`,
 *   run events, artifacts, and artifact lineage tracing (`GET /api/workflow-artifacts/:id/lineage`).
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
      artifactLineage: null,
      validationResult: null,
      banner: null,
      draftJson: '',
      draftVersion: '1.0.0',
      draftWorkflowId: 'custom.pipeline',
      bundleWizardOpen: false,
      bundleRawJson: '',
      bundleInspection: null,
      bundleConflictPolicy: 'bump_version',
      bundleInstallTools: true,
      bundleSanitizeExport: true,
    };

    function makeDefaultWorkflowDef(workflowId) {
      return {
        schemaVersion: 1,
        workflowId: workflowId || 'custom.pipeline',
        name: 'Custom Pipeline',
        owner: 'platform',
        description: 'Structured multi-stage workflow',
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

    function renderWorkflowDagSvg(definition, stageStatusMap) {
      const wrap = kdkEl('div', { class: 'wf-dag-wrap' });
      const nodes = Array.isArray(definition && definition.nodes) ? definition.nodes : [];
      if (!nodes.length) {
        wrap.appendChild(kdkEl('div', { class: 'empty' }, 'No stages defined yet.'));
        return wrap;
      }

      // Compute topological depth layers safely (guarded against cycles)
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
      const colW = 210;
      const rowH = 84;
      const boxW = 168;
      const boxH = 54;
      const padX = 24;
      const padY = 20;
      const maxRows = Math.max(1, ...layerKeys.map((k) => layers.get(k).length));
      const svgW = Math.max(480, padX * 2 + layerKeys.length * colW);
      const svgH = Math.max(120, padY * 2 + maxRows * rowH);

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

      // Draw dependency edges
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
          svg.appendChild(kdkSvg('path', {
            d: 'M ' + x1 + ' ' + y1 + ' C ' + cx + ' ' + y1 + ', ' + cx + ' ' + y2 + ', ' + x2 + ' ' + y2,
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.6',
            opacity: '0.45',
            'marker-end': 'url(#wfArrow)',
          }));
        }
      }

      const kindStroke = {
        agent: '#3b82f6',
        worker_tool: '#10b981',
        human_approval: '#f59e0b',
        quality_gate: '#8b5cf6',
        subworkflow: '#06b6d4',
      };
      const statusStroke = {
        succeeded: '#10b981',
        running: '#3b82f6',
        waiting_approval: '#f59e0b',
        failed: '#ef4444',
        cancelled: '#94a3b8',
      };

      for (const n of nodes) {
        const p = pos.get(n.id);
        if (!p) continue;
        const st = stageStatusMap && stageStatusMap[n.id] ? stageStatusMap[n.id] : null;
        const stroke = (st && statusStroke[st]) || kindStroke[n.kind] || '#64748b';
        const g = kdkSvg('g', {});
        g.appendChild(kdkSvg('rect', {
          x: p.x,
          y: p.y,
          width: boxW,
          height: boxH,
          rx: 8,
          fill: 'var(--surface, #111827)',
          stroke: stroke,
          'stroke-width': st ? '2.4' : '1.6',
        }));
        g.appendChild(kdkSvg('text', {
          x: p.x + 10,
          y: p.y + 21,
          fill: 'currentColor',
          'font-size': '12',
          'font-weight': '600',
        }, String(n.id).slice(0, 20)));
        g.appendChild(kdkSvg('text', {
          x: p.x + 10,
          y: p.y + 39,
          fill: stroke,
          'font-size': '10.5',
        }, String(n.kind || 'stage') + (st ? ' · ' + st : (n.role ? ' · ' + String(n.role).slice(0, 14) : ''))));
        svg.appendChild(g);
      }

      wrap.appendChild(svg);
      return wrap;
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
        renderWorkflowsView();
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
        renderWorkflowsView();
      }
    }

    async function selectWorkflowInCatalog(workflowId) {
      wfState.selectedWorkflowId = workflowId;
      wfState.validationResult = null;
      wfState.banner = null;
      try {
        const data = await kdkFetch('/api/workflows/' + encodeURIComponent(workflowId) + '/versions');
        wfState.versions = (data && data.versions) || [];
        const latest = wfState.versions[0];
        if (latest) {
          wfState.selectedVersion = latest.version;
          wfState.draftWorkflowId = latest.workflowId;
          wfState.draftVersion = latest.version;
          wfState.draftJson = JSON.stringify(latest.definition || {}, null, 2);
        }
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
      }
      renderWorkflowsView();
    }

    async function selectWorkflowRun(runId) {
      wfState.selectedRunId = runId;
      wfState.artifactLineage = null;
      try {
        const [runRes, evRes, artRes] = await Promise.all([
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId)),
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/events?limit=100').catch(() => ({ events: [] })),
          kdkFetch('/api/workflow-runs/' + encodeURIComponent(runId) + '/artifacts').catch(() => ({ artifacts: [] })),
        ]);
        wfState.selectedRun = runRes.run;
        wfState.runEvents = (evRes && evRes.events) || [];
        wfState.runArtifacts = (artRes && artRes.artifacts) || [];
      } catch (err) {
        wfState.banner = { kind: 'err', text: String(err.message || err) };
      }
      renderWorkflowsView();
    }

    function renderWorkflowsView() {
      const body = document.getElementById('workflowsBody');
      if (!body) return;
      body.replaceChildren();

      body.appendChild(kdkRenderTabs([
        { id: 'catalog', label: state.lang === 'zh' ? '目录与编辑器 (SVG DAG)' : 'Catalog & Editor (SVG DAG)' },
        { id: 'runs', label: (state.lang === 'zh' ? '运行台与审批' : 'Runs & Approvals') + ' (' + wfState.runs.length + ')' },
        { id: 'templates', label: state.lang === 'zh' ? '模板与导入导出' : 'Templates & Import/Export' },
      ], wfState.subTab, (next) => {
        wfState.subTab = next;
        renderWorkflowsView();
      }, 'Workflow Studio Tabs'));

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
            renderWorkflowDagSvg(tpl.definition, null),
            kdkEl('div', { class: 'cp-actions' },
              kdkEl('button', {
                type: 'button',
                class: 'primary',
                onclick: () => {
                  wfState.draftWorkflowId = tpl.id;
                  wfState.draftVersion = tpl.version || '1.0.0';
                  wfState.draftJson = JSON.stringify(tpl.definition, null, 2);
                  wfState.subTab = 'catalog';
                  wfState.banner = { kind: 'info', text: 'Loaded template ' + tpl.id + ' into editor. Validate and Save Draft to persist.' };
                  renderWorkflowsView();
                },
              }, state.lang === 'zh' ? '载入编辑器' : 'Load into Editor'),
            ),
          ));
        }

        const importArea = kdkEl('textarea', { class: 'mono', rows: 8, placeholder: 'Paste sanitized WorkflowDefinitionV1 JSON here...' });
        const importCard = kdkEl('div', { class: 'cp-card', style: 'margin-top:12px;' },
          kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, state.lang === 'zh' ? '导入 / 导出 JSON 定义' : 'Import / Export Workflow JSON')),
          kdkEl('div', { class: 'cp-field' }, importArea),
          kdkEl('div', { class: 'cp-actions', style: 'margin-top:8px;' },
            kdkEl('button', {
              type: 'button',
              class: 'primary',
              onclick: () => {
                try {
                  const parsed = JSON.parse(importArea.value);
                  wfState.draftWorkflowId = parsed.workflowId || 'imported.workflow';
                  wfState.draftVersion = '1.0.0';
                  wfState.draftJson = JSON.stringify(parsed, null, 2);
                  wfState.subTab = 'catalog';
                  wfState.banner = { kind: 'ok', text: 'Imported workflow JSON into editor.' };
                  renderWorkflowsView();
                } catch (err) {
                  wfState.banner = { kind: 'err', text: 'Invalid JSON: ' + String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, state.lang === 'zh' ? '导入到编辑器' : 'Import JSON'),
            kdkEl('button', {
              type: 'button',
              onclick: () => {
                importArea.value = wfState.draftJson || '';
              },
            }, state.lang === 'zh' ? '导出当前草稿到框内' : 'Export Current Draft'),
          ),
        );
        body.appendChild(grid);
        body.appendChild(importCard);
        return;
      }

      if (wfState.subTab === 'runs') {
        const grid = kdkEl('div', { class: 'cp-grid-2' });
        // Left: Start Run + Run List
        const left = kdkEl('div', { class: 'cp-card' });
        left.appendChild(kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, state.lang === 'zh' ? '发起工作流运行' : 'Start Workflow Run')));
        const wfSel = kdkEl('select', { id: 'wfRunSelect' });
        for (const w of wfState.catalog) {
          const opt = kdkEl('option', { value: w.workflowId }, w.workflowId + (w.activeVersion ? ' @' + w.activeVersion : ' (draft)'));
          if (w.workflowId === wfState.selectedWorkflowId) opt.selected = true;
          wfSel.appendChild(opt);
        }
        const inputsInp = kdkEl('textarea', { id: 'wfRunInputs', class: 'mono', rows: 3 }, '{"brief":"Run from Dashboard"}');
        left.appendChild(kdkEl('div', { class: 'cp-form-stack', style: 'margin-bottom:14px;' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfRunSelect' }, 'Workflow'), wfSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfRunInputs' }, 'Inputs (JSON)'), inputsInp),
          kdkEl('div', { class: 'cp-actions' },
            kdkEl('button', {
              type: 'button',
              class: 'primary',
              disabled: wfState.catalog.length === 0,
              onclick: async () => {
                try {
                  const inputs = JSON.parse(inputsInp.value || '{}');
                  const res = await kdkFetch('/api/workflows/' + encodeURIComponent(wfSel.value) + '/runs', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ inputs }),
                  });
                  wfState.banner = { kind: 'ok', text: 'Started workflow run ' + (res.run && res.run.runId) };
                  await fetchWorkflowsAll();
                  if (res.run && res.run.runId) await selectWorkflowRun(res.run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, state.lang === 'zh' ? '▶ 运行工作流' : '▶ Run Workflow'),
          ),
        ));

        left.appendChild(kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, state.lang === 'zh' ? '最近运行记录' : 'Recent Workflow Runs')));
        const runList = kdkEl('div', { style: 'display:grid;gap:6px;' });
        if (!wfState.runs.length) {
          runList.appendChild(kdkEl('div', { class: 'empty' }, 'No workflow runs yet.'));
        } else {
          for (const r of wfState.runs) {
            runList.appendChild(kdkEl('div', {
              class: 'task-item' + (wfState.selectedRunId === r.runId ? ' active' : ''),
              onclick: () => selectWorkflowRun(r.runId),
            },
              kdkEl('div', { class: 'task-row' },
                kdkEl('strong', {}, r.workflowId + '@' + r.workflowVersion),
                kdkEl('span', { class: 'badge ' + (r.status === 'succeeded' ? 'ok' : (r.status === 'failed' ? 'err' : 'warn')) }, r.status),
              ),
              kdkEl('div', { class: 'task-meta' }, r.runId + ' · ' + (r.createdAt || '')),
            ));
          }
        }
        left.appendChild(runList);
        grid.appendChild(left);

        // Right: Selected Run DAG, Stages, Approvals, Events & Artifact Lineage
        const right = kdkEl('div', { class: 'cp-card' });
        if (!wfState.selectedRun) {
          right.appendChild(kdkEl('div', { class: 'empty' }, state.lang === 'zh' ? '选择左侧运行记录查看 DAG 状态、人工审批与产物血缘。' : 'Select a run to inspect live stage DAG, approvals, events, and artifact lineage.'));
        } else {
          const run = wfState.selectedRun;
          const stageMap = {};
          const stages = Array.isArray(run.stages) ? run.stages : Object.values(run.stageStates || {});
          for (const s of stages) {
            if (s && s.stageId) stageMap[s.stageId] = s.status;
            else if (s && s.id) stageMap[s.id] = s.status;
          }
          right.appendChild(kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, run.runId + ' (' + run.workflowId + '@' + run.workflowVersion + ')'),
            kdkEl('span', { class: 'badge accent' }, run.status),
          ));
          if (run.snapshot && run.snapshot.definition) {
            right.appendChild(renderWorkflowDagSvg(run.snapshot.definition, stageMap));
          }
          right.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-bottom:10px;' },
            kdkEl('button', {
              type: 'button',
              onclick: async () => {
                try {
                  await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/resume', { method: 'POST' });
                  wfState.banner = { kind: 'ok', text: 'Resumed ' + run.runId };
                  await selectWorkflowRun(run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, 'Resume'),
            kdkEl('button', {
              type: 'button',
              class: 'danger',
              onclick: async () => {
                try {
                  await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/cancel', { method: 'POST' });
                  wfState.banner = { kind: 'warn', text: 'Cancelled ' + run.runId };
                  await selectWorkflowRun(run.runId);
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                  renderWorkflowsView();
                }
              },
            }, 'Cancel'),
          ));

          // Stage approvals
          for (const s of stages) {
            const sid = s.stageId || s.id;
            const stCard = kdkEl('div', { class: 'wf-stage-card', style: 'margin-bottom:8px;' },
              kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
                kdkEl('span', {}, sid + (s.assignedNodeId ? ' @ ' + s.assignedNodeId : '')),
                kdkEl('span', { class: 'badge' }, s.status),
              ),
              s.status === 'waiting_approval'
                ? kdkEl('div', { class: 'cp-actions' },
                    kdkEl('button', {
                      type: 'button',
                      class: 'primary',
                      onclick: async () => {
                        const note = prompt('Approval note:', 'approved-in-dashboard') || '';
                        await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/stages/' + encodeURIComponent(sid) + '/approve', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'approved', note }),
                        });
                        wfState.banner = { kind: 'ok', text: 'Approved stage ' + sid };
                        await selectWorkflowRun(run.runId);
                      },
                    }, 'Approve Stage'),
                    kdkEl('button', {
                      type: 'button',
                      class: 'danger',
                      onclick: async () => {
                        const note = prompt('Rejection reason:', 'rejected-in-dashboard') || '';
                        await kdkFetch('/api/workflow-runs/' + encodeURIComponent(run.runId) + '/stages/' + encodeURIComponent(sid) + '/approve', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: 'rejected', note }),
                        });
                        wfState.banner = { kind: 'warn', text: 'Rejected stage ' + sid };
                        await selectWorkflowRun(run.runId);
                      },
                    }, 'Reject Stage'),
                  )
                : null,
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
              }, 'Artifact: ' + (a.name || a.artifactId)));
            }
            right.appendChild(artRow);
          }
          if (wfState.artifactLineage) {
            right.appendChild(kdkEl('pre', { class: 'session-transcript' }, JSON.stringify(wfState.artifactLineage, null, 2)));
          }
        }
        grid.appendChild(right);
        body.appendChild(grid);
        return;
      }

      // Default tab: Catalog & Editor (SVG DAG + Structured/JSON Editor + Validate + Draft/Publish/Rollback)
      const grid = kdkEl('div', { class: 'cp-grid-2' });

      // Left: Catalog list & versions
      const leftCard = kdkEl('div', { class: 'cp-card' });
      leftCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, state.lang === 'zh' ? '工作流目录 (' + wfState.catalog.length + ')' : 'Workflow Catalog (' + wfState.catalog.length + ')'),
      ));
      const catList = kdkEl('div', { style: 'display:grid;gap:6px;margin-bottom:12px;' });
      if (!wfState.catalog.length) {
        catList.appendChild(kdkEl('div', { class: 'empty' }, state.lang === 'zh' ? '暂无已注册工作流，可从右侧编辑器保存草稿或从模板载入。' : 'No workflows registered yet — save a draft or load a template.'));
      } else {
        for (const w of wfState.catalog) {
          catList.appendChild(kdkEl('div', {
            class: 'task-item' + (wfState.selectedWorkflowId === w.workflowId ? ' active' : ''),
            onclick: () => selectWorkflowInCatalog(w.workflowId),
          },
            kdkEl('div', { class: 'task-row' },
              kdkEl('strong', {}, w.workflowId),
              kdkEl('span', { class: 'badge ' + (w.activeVersion ? 'ok' : 'warn') }, w.activeVersion ? 'v' + w.activeVersion : 'draft'),
            ),
            kdkEl('div', { class: 'task-meta' }, (w.name || '') + ' · versions: ' + (w.versionCount || 1)),
          ));
        }
      }
      leftCard.appendChild(catList);

      if (wfState.versions.length) {
        leftCard.appendChild(kdkEl('div', { class: 'cp-card-title' }, kdkEl('span', {}, state.lang === 'zh' ? '版本历史与发布/回滚' : 'Versions & Publish/Rollback')));
        for (const v of wfState.versions) {
          leftCard.appendChild(kdkEl('div', { class: 'wf-stage-card', style: 'margin-bottom:6px;' },
            kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
              kdkEl('span', {}, v.version),
              kdkEl('span', { class: 'badge ' + (v.status === 'published' ? 'ok' : 'warn') }, v.status),
            ),
            kdkEl('div', { class: 'cp-actions' },
              v.status === 'draft' || v.status === 'validated'
                ? kdkEl('button', {
                    type: 'button',
                    class: 'primary',
                    onclick: async () => {
                      try {
                        if (v.status === 'draft') {
                          await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/validate', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          });
                        }
                        await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/publish', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ allow_breaking_upgrade: false }),
                        });
                        wfState.banner = { kind: 'ok', text: 'Published ' + v.workflowId + '@' + v.version };
                        await fetchWorkflowsAll();
                        await selectWorkflowInCatalog(v.workflowId);
                      } catch (err) {
                        wfState.banner = { kind: 'err', text: String(err.message || err) };
                        renderWorkflowsView();
                      }
                    },
                  }, v.status === 'draft' ? 'Validate & Publish' : 'Publish')
                : kdkEl('button', {
                    type: 'button',
                    onclick: async () => {
                      const reason = prompt('Rollback reason:', 'dashboard-rollback') || 'dashboard-rollback';
                      try {
                        await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/rollback', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ version: v.version, reason }),
                        });
                        wfState.banner = { kind: 'ok', text: 'Rolled back ' + v.workflowId + ' to ' + v.version };
                        await fetchWorkflowsAll();
                        await selectWorkflowInCatalog(v.workflowId);
                      } catch (err) {
                        wfState.banner = { kind: 'err', text: String(err.message || err) };
                        renderWorkflowsView();
                      }
                    },
                  }, 'Rollback'),
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  try {
                    const sanitize = wfState.bundleSanitizeExport !== false;
                    const res = await kdkFetch('/api/workflows/' + encodeURIComponent(v.workflowId) + '/versions/' + encodeURIComponent(v.version) + '/bundle?sanitize=' + (sanitize ? 'true' : 'false'));
                    if (!res || !res.ok || !res.bundle) {
                      wfState.banner = { kind: 'err', text: (res && res.error && res.error.message) ? res.error.message : 'Export blocked by sanitizer.' };
                      renderWorkflowsView();
                      return;
                    }
                    const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json;charset=utf-8' });
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = v.workflowId.replace(/[^a-zA-Z0-9._-]+/g, '_') + '_' + v.version + '.kdkwf.json';
                    a.click();
                    URL.revokeObjectURL(a.href);
                    wfState.banner = { kind: 'ok', text: (state.lang === 'zh' ? '已导出脱敏工作流包：' : 'Exported sanitized bundle: ') + v.workflowId + '@' + v.version };
                    renderWorkflowsView();
                  } catch (err) {
                    wfState.banner = { kind: 'err', text: String(err.message || err) };
                    renderWorkflowsView();
                  }
                },
              }, state.lang === 'zh' ? '导出包 (Bundle)' : 'Export Bundle'),
            ),
          ));
        }
      }
      grid.appendChild(leftCard);

      // Right: Live SVG DAG + Editor
      const rightCard = kdkEl('div', { class: 'cp-card' });
      const parsedDef = parseWorkflowDraftSafe();
      rightCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, state.lang === 'zh' ? 'DAG 拓扑预览与结构化配置' : 'Live SVG DAG Preview & Editor'),
      ));
      rightCard.appendChild(renderWorkflowDagSvg(parsedDef, null));

      const wfIdInp = kdkEl('input', { id: 'wfEdId', type: 'text', value: wfState.draftWorkflowId });
      const wfVerInp = kdkEl('input', { id: 'wfEdVer', type: 'text', value: wfState.draftVersion });
      const wfJsonArea = kdkEl('textarea', { id: 'wfEdJson', class: 'mono', rows: 12 }, wfState.draftJson);
      wfJsonArea.addEventListener('change', () => {
        wfState.draftJson = wfJsonArea.value;
      });

      rightCard.appendChild(kdkEl('div', { class: 'cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdId' }, 'Workflow ID'), wfIdInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdVer' }, 'Draft SemVer'), wfVerInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'wfEdJson' }, 'WorkflowDefinitionV1 (JSON)'), wfJsonArea),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            onclick: () => {
              wfState.draftJson = wfJsonArea.value;
              const def = parseWorkflowDraftSafe();
              if (!def) { wfState.banner = { kind: 'err', text: 'Invalid JSON syntax.' }; renderWorkflowsView(); return; }
              def.nodes = Array.isArray(def.nodes) ? def.nodes : [];
              const prevId = def.nodes.length ? def.nodes[def.nodes.length - 1].id : null;
              def.nodes.push({
                id: 'stage_' + (def.nodes.length + 1),
                kind: 'worker_tool',
                dependsOn: prevId ? [prevId] : [],
                toolName: 'shell_exec',
                toolArgs: { command: 'echo ok' },
              });
              wfState.draftJson = JSON.stringify(def, null, 2);
              renderWorkflowsView();
            },
          }, '+ Add Stage'),
          kdkEl('button', {
            type: 'button',
            onclick: async () => {
              wfState.draftJson = wfJsonArea.value;
              const def = parseWorkflowDraftSafe();
              if (!def) { wfState.banner = { kind: 'err', text: 'Invalid JSON syntax.' }; renderWorkflowsView(); return; }
              try {
                wfState.validationResult = await kdkFetch('/api/workflows/validate?resolve_placement=true', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ definition: def, resolve_placement: true }),
                });
                const ok = wfState.validationResult && wfState.validationResult.validation && wfState.validationResult.validation.ok;
                wfState.banner = { kind: ok ? 'ok' : 'err', text: ok ? 'Validation passed (schema + DAG + placement).' : 'Validation failed — inspect issues below.' };
              } catch (err) {
                wfState.banner = { kind: 'err', text: String(err.message || err) };
              }
              renderWorkflowsView();
            },
          }, state.lang === 'zh' ? '校验 (Validate)' : 'Validate'),
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            onclick: async () => {
              wfState.draftWorkflowId = wfIdInp.value.trim();
              wfState.draftVersion = wfVerInp.value.trim() || '1.0.0';
              wfState.draftJson = wfJsonArea.value;
              const def = parseWorkflowDraftSafe();
              if (!def || !wfState.draftWorkflowId) {
                wfState.banner = { kind: 'err', text: 'Valid Workflow ID and JSON definition are required.' };
                renderWorkflowsView();
                return;
              }
              try {
                await kdkFetch('/api/workflows/' + encodeURIComponent(wfState.draftWorkflowId) + '/drafts', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ version: wfState.draftVersion, definition: def }),
                });
                wfState.banner = { kind: 'ok', text: 'Created draft ' + wfState.draftWorkflowId + '@' + wfState.draftVersion };
                await fetchWorkflowsAll();
                await selectWorkflowInCatalog(wfState.draftWorkflowId);
              } catch (err) {
                wfState.banner = { kind: 'err', text: String(err.message || err) };
                renderWorkflowsView();
              }
            },
          }, state.lang === 'zh' ? '保存草稿 (Save Draft)' : 'Save Draft'),
        ),
      ));

      if (wfState.validationResult) {
        rightCard.appendChild(kdkEl('pre', { class: 'session-transcript' }, JSON.stringify(wfState.validationResult, null, 2)));
      }
      grid.appendChild(rightCard);

      if (wfState.bundleWizardOpen) {
        const wiz = kdkEl('div', { class: 'cp-card', style: 'margin-bottom:14px;border:1px solid var(--accent);' });
        wiz.appendChild(kdkEl('div', { class: 'cp-card-title' },
          kdkEl('span', {}, state.lang === 'zh' ? '导入共享工作流包 (.kdkwf) — 3 步安全审查向导' : 'Import Shared Workflow Bundle (.kdkwf) — 3-Step Quarantine Wizard'),
          kdkEl('button', { type: 'button', onclick: () => { wfState.bundleWizardOpen = false; renderWorkflowsView(); } }, state.lang === 'zh' ? '关闭' : 'Close'),
        ));
        const fileInp = kdkEl('input', { type: 'file', accept: '.json,.kdkwf,.kdkwf.json' });
        fileInp.addEventListener('change', async () => {
          const f = fileInp.files && fileInp.files[0];
          if (!f) return;
          wfState.bundleRawJson = await f.text();
          wfState.bundleInspection = null;
          renderWorkflowsView();
        });
        const rawArea = kdkEl('textarea', { class: 'mono', rows: 6, placeholder: 'Paste .kdkwf.json bundle or choose a file above...' }, wfState.bundleRawJson);
        rawArea.addEventListener('change', () => { wfState.bundleRawJson = rawArea.value; });

        const conflictSel = kdkEl('select', {},
          kdkEl('option', { value: 'bump_version', ...(wfState.bundleConflictPolicy === 'bump_version' ? { selected: 'selected' } : {}) }, 'bump_version'),
          kdkEl('option', { value: 'rename_id', ...(wfState.bundleConflictPolicy === 'rename_id' ? { selected: 'selected' } : {}) }, 'rename_id'),
          kdkEl('option', { value: 'skip', ...(wfState.bundleConflictPolicy === 'skip' ? { selected: 'selected' } : {}) }, 'skip'),
          kdkEl('option', { value: 'fail', ...(wfState.bundleConflictPolicy === 'fail' ? { selected: 'selected' } : {}) }, 'fail'),
        );
        conflictSel.addEventListener('change', () => { wfState.bundleConflictPolicy = conflictSel.value; });

        wiz.appendChild(kdkEl('div', { class: 'cp-form-stack' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, state.lang === 'zh' ? '步骤 1：选择或粘贴 .kdkwf.json 工作流包' : 'Step 1: Choose or paste .kdkwf.json bundle'), fileInp, rawArea),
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
                  wfState.banner = { kind: wfState.bundleInspection.ok ? 'ok' : 'err', text: wfState.bundleInspection.ok ? 'Bundle verified (read-only quarantine).' : 'Bundle failed quarantine checks.' };
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                }
                renderWorkflowsView();
              },
            }, state.lang === 'zh' ? '安全检视 & P13.7 预检 (Inspect)' : 'Quarantine Inspect & Preflight'),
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
                  wfState.banner = { kind: res.ok ? 'ok' : 'err', text: res.ok ? ('Imported draft ' + (res.version ? res.version.workflowId + '@' + res.version.version : '')) : 'Bundle import rejected.' };
                  if (res.ok) {
                    wfState.bundleWizardOpen = false;
                    await fetchWorkflowsAll();
                  }
                } catch (err) {
                  wfState.banner = { kind: 'err', text: String(err.message || err) };
                }
                renderWorkflowsView();
              },
            }, state.lang === 'zh' ? '步骤 3：确认导入为草稿 (Import Draft)' : 'Step 3: Import as Draft'),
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
    }

    document.getElementById('wfNewDraftBtn').addEventListener('click', () => {
      wfState.subTab = 'catalog';
      wfState.selectedWorkflowId = '';
      wfState.versions = [];
      wfState.draftWorkflowId = 'custom.pipeline-' + String(Date.now()).slice(-4);
      wfState.draftVersion = '1.0.0';
      wfState.draftJson = JSON.stringify(makeDefaultWorkflowDef(wfState.draftWorkflowId), null, 2);
      wfState.banner = { kind: 'info', text: 'Initialized new workflow draft.' };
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
