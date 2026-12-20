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
        kdkEl('span', {}, state.lang === 'zh' ? '自定义 Agent 配置（热重载 + .bak 保护）' : 'Custom Agent Editor (Hot-Reload + .bak Safety)'),
        kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: () => selectAgentForStudio(null),
        }, state.lang === 'zh' ? '+ 新建 Agent' : '+ New Agent'),
      );
      leftCard.appendChild(head);

      const chipRow = kdkEl('div', { class: 'cp-chip-row', style: 'margin-bottom:10px;' });
      if (customAgents.length === 0) {
        chipRow.appendChild(kdkEl('span', { class: 'run-id' }, state.lang === 'zh' ? '暂无自定义 Agent，填写下方表单即可创建。' : 'No custom agents yet — create one below.'));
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
      const descInp = kdkEl('textarea', { id: 'agEdDesc', rows: 2, placeholder: 'Agent purpose and specialization...' }, draft.description);
      const platInp = kdkEl('input', { id: 'agEdPlatforms', type: 'text', value: draft.platforms, placeholder: 'linux,darwin (optional)' });
      const archInp = kdkEl('input', { id: 'agEdArch', type: 'text', value: draft.architectures, placeholder: 'x64,arm64 (optional)' });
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
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdId' }, 'Agent ID'), idInp),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdRole' }, 'Canonical Role'), roleSel),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdVersion' }, 'Version (SemVer)'), verInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdOwner' }, 'Owner'), ownerInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdDesc' }, 'Description'), descInp),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdPlatforms' }, 'Platforms'), platInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdArch' }, 'Architectures'), archInp),
        ),
        kdkEl('label', { style: 'display:flex;align-items:center;gap:8px;font-size:12px;' }, enabledChk, 'Enabled'),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            disabled: isBuiltin,
            onclick: async () => {
              const targetId = idInp.value.trim();
              if (!targetId) {
                agentStudioState.banner = { kind: 'err', text: 'Agent ID is required.' };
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
                agentStudioState.banner = { kind: 'ok', text: 'Saved agent ' + targetId + '@' + (res.agent && res.agent.version) };
                await fetchAgentsCatalog();
                await loadAgentVersionsForStudio(targetId);
                renderAgentStudioPanel();
              } catch (err) {
                agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                renderAgentStudioPanel();
              }
            },
          }, state.lang === 'zh' ? '保存 / 原地更新 (PUT)' : 'Save / Upsert Agent'),
          agentStudioState.selectedId && !isBuiltin
            ? kdkEl('button', {
                type: 'button',
                class: 'danger',
                onclick: async () => {
                  if (!confirm('Delete custom agent ' + agentStudioState.selectedId + '?')) return;
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId), { method: 'DELETE' });
                    agentStudioState.banner = { kind: 'ok', text: 'Deleted agent ' + agentStudioState.selectedId };
                    agentStudioState.selectedId = '';
                    await fetchAgentsCatalog();
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, state.lang === 'zh' ? '删除 Agent' : 'Delete Agent')
            : null,
        ),
      );
      leftCard.appendChild(form);
      layout.appendChild(leftCard);

      // Right column: P11.6 Version Lifecycle & Canary Rollout
      const rightCard = kdkEl('div', { class: 'cp-card' });
      rightCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, state.lang === 'zh' ? '版本生命周期与灰度发布 (P11.6)' : 'Version Lifecycle & Canary Rollout (P11.6)'),
      ));
      if (!agentStudioState.selectedId || isBuiltin) {
        rightCard.appendChild(kdkEl('div', { class: 'empty' }, state.lang === 'zh' ? '选择一个自定义 Agent 查看历史版本、发布新版本、灰度或回滚。' : 'Select a custom Agent to manage immutable versions, canary rollout, and rollback.'));
      } else {
        const verList = kdkEl('div', { style: 'display:grid;gap:8px;margin-bottom:12px;' });
        for (const v of agentStudioState.versions) {
          const row = kdkEl('div', { class: 'wf-stage-card' },
            kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:0;' },
              kdkEl('span', {}, v.version + ' · ' + v.role),
              kdkEl('span', { class: 'badge ' + (v.deprecated ? 'warn' : 'ok') }, v.deprecated ? 'deprecated' : (v.enabled ? 'enabled' : 'disabled')),
            ),
            kdkEl('div', { class: 'cp-actions' },
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  const reason = prompt('Activation reason:', 'dashboard-activate') || 'dashboard-activate';
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/activate', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ version: v.version, reason }),
                    });
                    agentStudioState.banner = { kind: 'ok', text: 'Activated ' + agentStudioState.selectedId + '@' + v.version };
                    await fetchAgentsCatalog();
                    await loadAgentVersionsForStudio(agentStudioState.selectedId);
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, 'Activate'),
              kdkEl('button', {
                type: 'button',
                onclick: async () => {
                  const reason = prompt('Rollback reason:', 'dashboard-rollback') || 'dashboard-rollback';
                  try {
                    await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/rollback', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ version: v.version, reason }),
                    });
                    agentStudioState.banner = { kind: 'ok', text: 'Rolled back to ' + v.version };
                    await fetchAgentsCatalog();
                    await loadAgentVersionsForStudio(agentStudioState.selectedId);
                    renderAgentStudioPanel();
                  } catch (err) {
                    agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                    renderAgentStudioPanel();
                  }
                },
              }, 'Rollback'),
            ),
          );
          verList.appendChild(row);
        }
        rightCard.appendChild(verList);

        // Register new immutable SemVer release
        const nextVerInp = kdkEl('input', { type: 'text', placeholder: 'e.g. 1.1.0' });
        rightCard.appendChild(kdkEl('div', { class: 'cp-actions' },
          nextVerInp,
          kdkEl('button', {
            type: 'button',
            onclick: async () => {
              const nv = nextVerInp.value.trim();
              if (!nv) return;
              try {
                await kdkFetch('/api/agents/' + encodeURIComponent(agentStudioState.selectedId) + '/versions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ ...buildPayload(), id: agentStudioState.selectedId, version: nv }),
                });
                agentStudioState.banner = { kind: 'ok', text: 'Registered immutable release ' + nv };
                await loadAgentVersionsForStudio(agentStudioState.selectedId);
                renderAgentStudioPanel();
              } catch (err) {
                agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                renderAgentStudioPanel();
              }
            },
          }, state.lang === 'zh' ? '注册新版本' : 'Register Release'),
        ));
      }
      layout.appendChild(rightCard);
      container.appendChild(layout);
    }

    function renderAgentRouteSimulatorPanel() {
      const container = document.getElementById('agentsBody');
      if (!container) return;
      container.replaceChildren();

      const card = kdkEl('div', { class: 'cp-card' });
      card.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, state.lang === 'zh' ? 'Agent 路由演练沙盒 (POST /api/agents/route)' : 'Agent Route Simulator (POST /api/agents/route)'),
      ));

      const roleInp = kdkEl('input', { id: 'simRole', type: 'text', placeholder: 'e.g. coding/reviewer (optional)' });
      const toolsInp = kdkEl('input', { id: 'simTools', type: 'text', placeholder: 'required tools: fs_read,git_diff (optional)' });
      const tierSel = kdkEl('select', { id: 'simTier' },
        kdkEl('option', { value: '' }, '(any max permission tier)'),
        kdkEl('option', { value: 'read' }, 'read'),
        kdkEl('option', { value: 'write' }, 'write'),
        kdkEl('option', { value: 'execute' }, 'execute'),
        kdkEl('option', { value: 'deploy' }, 'deploy'),
      );
      const outBox = kdkEl('pre', { class: 'session-transcript', style: 'min-height:120px;' },
        agentStudioState.routeResult ? JSON.stringify(agentStudioState.routeResult, null, 2) : 'Run a route simulation to inspect selected Agent, score breakdown, and rejected candidates.',
      );

      card.appendChild(kdkEl('div', { class: 'cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simRole' }, 'Target Role'), roleInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simTier' }, 'Max Permission Tier'), tierSel),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'simTools' }, 'Required Tools (comma-separated)'), toolsInp),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            onclick: async () => {
              const reqTools = toolsInp.value.split(',').map((s) => s.trim()).filter(Boolean);
              const payload = {
                ...(roleInp.value.trim() ? { role: roleInp.value.trim() } : {}),
                ...(tierSel.value ? { maxPermissionTier: tierSel.value } : {}),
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
          }, state.lang === 'zh' ? '执行路由演练' : 'Simulate Route'),
        ),
        outBox,
      ));
      container.appendChild(card);
    }
  `;
}
