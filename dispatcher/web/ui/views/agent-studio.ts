/**
 * Phase 1 — Agent Studio UI module (Config Editor, Version Lifecycle/Canary Rollout, Route Simulator).
 * Composed into agentsView using strict safe DOM APIs (kdkEl/kdkFetch).
 */
export function renderAgentStudioClientScript(): string {
  return `
    // ---- Phase 1: Agent Studio (Config, Versions/Rollout, Route Simulator) ----
    const agentStudioState = {
      selectedId: '',
      banner: null,
      versions: [],
      versionEvents: [],
      routeResult: null,
      governanceExpanded: false,
      showImplicitAliases: false,
      draft: {
        id: '',
        role: '',
        version: '1.0.0',
        owner: 'local',
        enabled: true,
        description: '',
        platforms: 'linux,darwin',
        architectures: '',
      },
    };

    function collectCanonicalRolesForAgentStudio() {
      const roles = [];
      const groups = (state.groupsData && state.groupsData.groups) || [];
      for (const g of groups) {
        for (const r of (g.roles || [])) {
          roles.push(r.id || r.name);
        }
      }
      return Array.from(new Set(roles)).sort();
    }

    async function loadAgentVersionsForStudio(agentId) {
      agentStudioState.versions = [];
      agentStudioState.versionEvents = [];
      if (!agentId || agentId.startsWith('builtin:') || agentId.startsWith('role:')) return;
      try {
        const [vData, evData] = await Promise.all([
          kdkFetch('/api/agents/' + encodeURIComponent(agentId) + '/versions'),
          kdkFetch('/api/agents/' + encodeURIComponent(agentId) + '/version-events?limit=30').catch(() => ({ events: [] })),
        ]);
        agentStudioState.versions = (vData && vData.versions) || [];
        agentStudioState.versionEvents = (evData && evData.events) || [];
      } catch {
        agentStudioState.versions = [];
        agentStudioState.versionEvents = [];
      }
    }

    function selectAgentForStudio(agent) {
      agentStudioState.selectedId = agent ? agent.id : '';
      agentStudioState.banner = null;
      if (agent) {
        agentStudioState.draft = {
          id: agent.id || '',
          role: agent.role || '',
          version: agent.version || '1.0.0',
          owner: agent.owner || 'local',
          enabled: agent.enabled !== false,
          description: agent.description || '',
          platforms: (agent.compatibility && Array.isArray(agent.compatibility.platforms) ? agent.compatibility.platforms.join(',') : ''),
          architectures: (agent.compatibility && Array.isArray(agent.compatibility.architectures) ? agent.compatibility.architectures.join(',') : ''),
        };
      } else {
        const allRoles = collectCanonicalRolesForAgentStudio();
        agentStudioState.draft = {
          id: '',
          role: allRoles[0] || 'general/tool_runner',
          version: '1.0.0',
          owner: 'local',
          enabled: true,
          description: '',
          platforms: '',
          architectures: '',
        };
      }
      loadAgentVersionsForStudio(agentStudioState.selectedId).then(() => renderAgentStudioPanel());
    }

    function renderAgentStudioPanel() {
      const container = document.getElementById('agentsBody');
      if (!container) return;
      container.replaceChildren();
      const zh = state.lang === 'zh';

      const customAgents = (state.agentsCatalog || []).filter((a) => !String(a.id || '').startsWith('builtin:') && !String(a.id || '').startsWith('role:'));
      const allRoles = collectCanonicalRolesForAgentStudio();
      const draft = agentStudioState.draft;
      const isBuiltin = String(draft.id || '').startsWith('builtin:') || String(draft.id || '').startsWith('role:');

      if (agentStudioState.banner) {
        container.appendChild(kdkBanner(agentStudioState.banner.kind, agentStudioState.banner.text));
      }

      const layout = kdkEl('div', { class: 'cp-grid-2' });

      // Left column: Custom Agent selector + Create/Edit form
      const leftCard = kdkEl('div', { class: 'cp-card' });
      const head = kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? '自定义 Agent 配置（Role 优先 · 按需晋升）' : 'Custom Agent Editor (Role-First · Promote on Demand)'),
        kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: () => selectAgentForStudio(null),
        }, zh ? '+ 新建 Agent' : '+ New Agent'),
      );
      leftCard.appendChild(head);

      // P28.1: Promote Role -> Agent quick bar
      const promoteSel = kdkEl('select', { id: 'agPromoteRole', style: 'max-width:240px;' });
      for (const r of (allRoles.length ? allRoles : ['general/tool_runner', 'coding/scout', 'coding/reviewer'])) {
        promoteSel.appendChild(kdkEl('option', { value: r }, r));
      }
      const promoteRow = kdkEl('div', { class: 'cp-actions', style: 'margin-bottom:10px;align-items:center;' },
        kdkEl('span', { class: 'run-id' }, zh ? '从 Role 晋升为受治理 Agent：' : 'Promote Role to Governed Agent:'),
        promoteSel,
        kdkEl('button', {
          type: 'button',
          onclick: () => {
            const roleId = promoteSel.value || 'coding/scout';
            const slug = roleId.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase() + '_managed';
            agentStudioState.selectedId = '';
            agentStudioState.draft = {
              id: slug.slice(0, 48),
              role: roleId,
              version: '1.0.0',
              owner: 'local',
              enabled: true,
              description: (zh ? '由 Role 晋升的受治理 Agent：' : 'Governed Agent promoted from role ') + roleId,
              platforms: '',
              architectures: '',
            };
            agentStudioState.banner = { kind: 'ok', text: (zh ? '已预填晋升配置，点击「保存配置」完成创建：' : 'Pre-filled promotion draft; click Save Agent to register: ') + slug };
            renderAgentStudioPanel();
          },
        }, zh ? '晋升 Role → Agent' : 'Promote Role → Agent'),
      );
      leftCard.appendChild(promoteRow);

      const chipRow = kdkEl('div', { class: 'cp-chip-row', style: 'margin-bottom:12px;' });
      if (customAgents.length === 0) {
        chipRow.appendChild(kdkEl('span', { class: 'run-id' }, zh ? '暂无自定义 Agent，填写下方表单即可创建。' : 'No custom agents yet — create one below.'));
      } else {
        for (const a of customAgents) {
          chipRow.appendChild(kdkEl('button', {
            type: 'button',
            class: 'cp-chip' + (agentStudioState.selectedId === a.id ? ' active' : ''),
            style: agentStudioState.selectedId === a.id ? 'border-color:var(--accent);color:var(--accent);font-weight:600;' : '',
            onclick: () => selectAgentForStudio(a),
          }, a.id + ' @' + (a.version || '1.0.0')));
        }
      }
      leftCard.appendChild(chipRow);

      const idInp = kdkEl('input', { id: 'agEdId', type: 'text', value: draft.id, placeholder: 'custom_code_reviewer' });
      const roleSel = kdkEl('select', { id: 'agEdRole' });
      for (const r of (allRoles.length ? allRoles : ['general/tool_runner', 'coding/scout', 'coding/reviewer'])) {
        const opt = kdkEl('option', { value: r }, r);
        if (r === draft.role) opt.selected = true;
        roleSel.appendChild(opt);
      }
      const verInp = kdkEl('input', { id: 'agEdVersion', type: 'text', value: draft.version, placeholder: '1.0.0' });
      const ownerInp = kdkEl('input', { id: 'agEdOwner', type: 'text', value: draft.owner, placeholder: 'local' });
      const descInp = kdkEl('textarea', { id: 'agEdDesc', rows: 2, placeholder: zh ? '说明该 Agent 的职责与专长...' : 'Agent purpose and specialization...' }, draft.description);
      const platInp = kdkEl('input', { id: 'agEdPlatforms', type: 'text', value: draft.platforms, placeholder: zh ? 'linux,darwin（可选）' : 'linux,darwin (optional)' });
      const archInp = kdkEl('input', { id: 'agEdArch', type: 'text', value: draft.architectures, placeholder: zh ? 'x64,arm64（可选）' : 'x64,arm64 (optional)' });
      const enabledChk = kdkEl('input', { id: 'agEdEnabled', type: 'checkbox', checked: draft.enabled });

      const buildPayload = () => {
        const platforms = platInp.value.split(',').map((s) => s.trim()).filter((s) => s === 'linux' || s === 'darwin' || s === 'win32');
        const architectures = archInp.value.split(',').map((s) => s.trim()).filter(Boolean);
        return {
          role: roleSel.value,
          version: verInp.value.trim() || '1.0.0',
          owner: ownerInp.value.trim() || 'local',
          enabled: enabledChk.checked,
          description: descInp.value.trim(),
          compatibility: {
            ...(platforms.length ? { platforms } : {}),
            ...(architectures.length ? { architectures } : {}),
          },
        };
      };

      const form = kdkEl('div', { class: 'cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdId' }, 'Agent ID'), idInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdRole' }, zh ? '绑定角色' : 'Canonical Role'), roleSel),
        ),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdVersion' }, zh ? '版本号 (SemVer)' : 'Version (SemVer)'), verInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdOwner' }, zh ? '负责人' : 'Owner'), ownerInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdDesc' }, zh ? '职责描述' : 'Description'), descInp),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdPlatforms' }, zh ? '适用平台' : 'Platforms'), platInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdArch' }, zh ? 'CPU 架构' : 'Architectures'), archInp),
        ),
        kdkEl('label', { class: 'tool-check', style: 'width:fit-content;' }, enabledChk, zh ? '启用此 Agent' : 'Enabled'),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            disabled: isBuiltin,
            onclick: async () => {
              const targetId = idInp.value.trim();
              if (!targetId) {
                agentStudioState.banner = { kind: 'err', text: zh ? 'Agent ID 不能为空。' : 'Agent ID is required.' };
                renderAgentStudioPanel();
                return;
              }
              try {
                const res = await kdkFetch('/api/agents/' + encodeURIComponent(targetId), {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(buildPayload()),
                });
                agentStudioState.selectedId = targetId;
                agentStudioState.banner = { kind: 'ok', text: (zh ? '已保存 Agent：' : 'Saved agent ') + targetId + '@' + (res.agent && res.agent.version) };
                await fetchAgentsCatalog();
                await loadAgentVersionsForStudio(targetId);
                renderAgentStudioPanel();
              } catch (err) {
                agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                renderAgentStudioPanel();
              }
            },
          }, zh ? '保存配置' : 'Save Agent'),
          agentStudioState.selectedId && !isBuiltin
            ? kdkEl('button', {
                type: 'button',
                class: 'danger',
                onclick: async () => {
                  if (!confirm(zh ? ('确认删除自定义 Agent「' + agentStudioState.selectedId + '」？') : ('Delete custom agent ' + agentStudioState.selectedId + '?'))) return;
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId), { method: 'DELETE' });
                    agentStudioState.banner = { kind: 'ok', text: (zh ? '已删除 Agent：' : 'Deleted agent ') + agentStudioState.selectedId };
                    agentStudioState.selectedId = '';
                    await fetchAgentsCatalog();
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, zh ? '删除 Agent' : 'Delete Agent')
            : null,
        ),
      );
      leftCard.appendChild(form);
      layout.appendChild(leftCard);

      // Right column: P28.1 Collapsible Governance Panel (P11.6 Version Lifecycle & Canary Rollout)
      const govDetails = kdkEl('details', {
        class: 'cp-card',
        open: agentStudioState.governanceExpanded || agentStudioState.versions.length > 1 ? 'open' : null,
      });
      const govSummary = kdkEl('summary', {
        class: 'cp-card-title',
        style: 'cursor:pointer;list-style:none;',
        onclick: () => { agentStudioState.governanceExpanded = !agentStudioState.governanceExpanded; },
      },
        kdkEl('span', {}, zh ? '治理中心：版本生命周期与灰度发布（点击展开/收起）' : 'Governance: Version Lifecycle & Canary Rollout (click to toggle)'),
        kdkEl('span', { class: 'badge' }, String(agentStudioState.versions.length) + 'v'),
      );
      govDetails.appendChild(govSummary);
      const rightCard = kdkEl('div', { style: 'margin-top:10px;' });
      if (!agentStudioState.selectedId || isBuiltin) {
        rightCard.appendChild(kdkEl('div', { class: 'empty' }, zh ? '选择一个自定义 Agent 查看历史版本、发布新版本、灰度或回滚。' : 'Select a custom Agent to manage immutable versions, canary rollout, and rollback.'));
      } else {
        const verList = kdkEl('div', { style: 'display:grid;gap:8px;margin-bottom:12px;' });
        for (const v of agentStudioState.versions) {
          const stateLabel = v.deprecated
            ? (zh ? '已弃用' : 'deprecated')
            : (v.enabled ? (zh ? '已启用' : 'enabled') : (zh ? '已停用' : 'disabled'));
          const row = kdkEl('div', { class: 'wf-stage-card' },
            kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
              kdkEl('span', {}, v.version + ' · ' + v.role),
              kdkEl('span', { class: 'badge ' + (v.deprecated ? 'warn' : (v.enabled ? 'ok' : 'err')) }, stateLabel),
            ),
            kdkEl('div', { class: 'cp-actions' },
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  const reason = prompt(zh ? '请输入激活原因：' : 'Activation reason:', 'dashboard-activate') || 'dashboard-activate';
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/activate', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ version: v.version, reason }),
                    });
                    agentStudioState.banner = { kind: 'ok', text: (zh ? '已激活 ' : 'Activated ') + agentStudioState.selectedId + '@' + v.version };
                    await fetchAgentsCatalog();
                    await loadAgentVersionsForStudio(agentStudioState.selectedId);
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, zh ? '激活版本' : 'Activate'),
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  const reason = prompt(zh ? '请输入回滚原因：' : 'Rollback reason:', 'dashboard-rollback') || 'dashboard-rollback';
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/rollback', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ version: v.version, reason }),
                    });
                    agentStudioState.banner = { kind: 'ok', text: (zh ? '已回滚至版本 ' : 'Rolled back to ') + v.version };
                    await fetchAgentsCatalog();
                    await loadAgentVersionsForStudio(agentStudioState.selectedId);
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, zh ? '回滚到此版' : 'Rollback'),
            ),
          );
          verList.appendChild(row);
        }
        rightCard.appendChild(verList);

        // Register new immutable SemVer release
        const nextVerInp = kdkEl('input', { type: 'text', class: 'cp-inline-input', placeholder: zh ? '新版本号，如 1.1.0' : 'e.g. 1.1.0' });
        rightCard.appendChild(kdkEl('div', { class: 'cp-actions' },
          nextVerInp,
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            onclick: async () => {
              const nv = nextVerInp.value.trim();
              if (!nv) return;
              try {
                await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/versions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ ...buildPayload(), id: agentStudioState.selectedId, version: nv }),
                });
                agentStudioState.banner = { kind: 'ok', text: (zh ? '已注册新版本 ' : 'Registered immutable release ') + nv };
                await loadAgentVersionsForStudio(agentStudioState.selectedId);
                renderAgentStudioPanel();
              } catch (err) {
                agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                renderAgentStudioPanel();
              }
            },
          }, zh ? '注册新版本' : 'Register Release'),
        ));
      }
      govDetails.appendChild(rightCard);
      layout.appendChild(govDetails);
      container.appendChild(layout);
    }

    function renderAgentRouteSimulatorPanel() {
      const container = document.getElementById('agentsBody');
      if (!container) return;
      container.replaceChildren();
      const zh = state.lang === 'zh';

      const card = kdkEl('div', { class: 'cp-card' });
      card.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? 'Agent 路由演练沙盒' : 'Agent Route Simulator'),
        kdkEl('span', { class: 'run-id' }, 'POST /api/agents/route'),
      ));

      const roleInp = kdkEl('input', { id: 'simRole', type: 'text', placeholder: zh ? '例如 coding/reviewer（可选）' : 'e.g. coding/reviewer (optional)' });
      const toolsInp = kdkEl('input', { id: 'simTools', type: 'text', placeholder: zh ? '所需工具：fs_read, git_diff（可选）' : 'required tools: fs_read, git_diff (optional)' });
      const tierSel = kdkEl('select', { id: 'simTier' },
        kdkEl('option', { value: '' }, zh ? '（不限最高权限等级）' : '(any max permission tier)'),
        kdkEl('option', { value: 'read' }, 'read'),
        kdkEl('option', { value: 'write' }, 'write'),
        kdkEl('option', { value: 'execute' }, 'execute'),
        kdkEl('option', { value: 'deploy' }, 'deploy'),
      );

      const backendList = (typeof backendsData !== 'undefined' && backendsData && Array.isArray(backendsData.backends))
        ? backendsData.backends
        : [];
      const backendSel = kdkEl('select', { id: 'simBackend' },
        kdkEl('option', { value: '' }, zh ? '（不限后端）' : '(any backend)'),
        ...backendList.map((b) => kdkEl('option', { value: b.name }, b.name + (b.is_local ? ' (local)' : ' (cloud)'))),
      );
      const modelSet = new Set();
      if (typeof backendModelsCache !== 'undefined') {
        for (const list of Object.values(backendModelsCache)) {
          for (const m of (list || [])) modelSet.add(m);
        }
      }
      if (typeof backendsData !== 'undefined' && backendsData && backendsData.capability_bindings) {
        for (const cb of Object.values(backendsData.capability_bindings)) {
          if (cb && cb.model_id) modelSet.add(cb.model_id);
        }
      }
      const modelSel = kdkEl('select', { id: 'simModel' },
        kdkEl('option', { value: '' }, zh ? '（不限模型）' : '(any model)'),
        ...Array.from(modelSet).sort().map((m) => kdkEl('option', { value: m }, m)),
      );
      backendSel.addEventListener('change', () => {
        const chosen = backendSel.value;
        const pool = chosen && typeof backendModelsCache !== 'undefined' && backendModelsCache[chosen]
          ? backendModelsCache[chosen]
          : Array.from(modelSet).sort();
        const prev = modelSel.value;
        modelSel.replaceChildren(
          kdkEl('option', { value: '' }, zh ? '（不限模型）' : '(any model)'),
          ...pool.map((m) => kdkEl('option', { value: m }, m)),
        );
        if (pool.includes(prev)) modelSel.value = prev;
      });

      const outBox = kdkEl('pre', { class: 'session-transcript', style: 'min-height:140px;' },
        agentStudioState.routeResult
          ? JSON.stringify(agentStudioState.routeResult, null, 2)
          : (zh ? '点击「执行路由演练」查看选中的 Agent、评分拆解以及被排除的候选列表。' : 'Run a route simulation to inspect selected Agent, score breakdown, and rejected candidates.'),
      );

      card.appendChild(kdkEl('div', { class: 'cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simRole' }, zh ? '目标角色' : 'Target Role'), roleInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simTier' }, zh ? '最高权限等级' : 'Max Permission Tier'), tierSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simBackend' }, zh ? '目标模型后端（可选）' : 'Backend (optional)'), backendSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simModel' }, zh ? '目标模型（可选）' : 'Model ID (optional)'), modelSel),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simTools' }, zh ? '必需工具（逗号分隔）' : 'Required Tools (comma-separated)'), toolsInp),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            onclick: async () => {
              const reqTools = toolsInp.value.split(',').map((s) => s.trim()).filter(Boolean);
              const payload = {
                ...(roleInp.value.trim() ? { role: roleInp.value.trim() } : {}),
                ...(tierSel.value ? { maxPermissionTier: tierSel.value } : {}),
                ...(backendSel.value ? { backend: backendSel.value } : {}),
                ...(modelSel.value ? { model_id: modelSel.value } : {}),
                ...(reqTools.length ? { requiredTools: reqTools } : {}),
              };
              try {
                agentStudioState.routeResult = await kdkFetch('/api/agents/route', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(payload),
                });
              } catch (err) {
                agentStudioState.routeResult = { error: String(err.message || err) };
              }
              outBox.textContent = JSON.stringify(agentStudioState.routeResult, null, 2);
            },
          }, zh ? '执行路由演练' : 'Simulate Route'),
        ),
        outBox,
      ));
      container.appendChild(card);
    }
  `;
}
