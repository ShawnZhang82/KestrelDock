/**
 * Phase 1 + P33.4 + P36 + P39 — Full-Stack Agent Studio UI module:
 * - Soul overlay editor + read-only base Role SOUL.md preview
 * - Agent-scoped shared Skill picker with required_tools compatibility & Markdown preview
 * - Granular tighten-only MCP subset picker (inherit / subset / none)
 * - Inline Persistent Memory Inspector (semantic / cursor / episodic CRUD)
 * - Version Lifecycle / Rollback & Route Simulator
 * Composed into agentsView using strict safe DOM APIs (kdkEl/kdkFetch).
 */
export function renderAgentStudioClientScript(): string {
  return `
    // ---- Agent Studio (Full Soul / Skills / MCP Subset / Persistent Memory / Versions / Route Simulator) ----
    const agentStudioState = {
      selectedId: '',
      banner: null,
      versions: [],
      versionEvents: [],
      routeResult: null,
      governanceExpanded: false,
      showImplicitAliases: false,
      sharedSkills: [],
      sharedSkillsLoaded: false,
      publishedWorkflows: [],
      publishedWorkflowsLoaded: false,
      skillPreview: null, // { id, name, content }
      memoryEntries: [],
      memoryLoading: false,
      memoryNamespaceLoaded: '',
      draft: {
        id: '',
        role: '',
        version: '1.0.0',
        owner: 'local',
        enabled: true,
        description: '',
        platforms: 'linux,darwin',
        architectures: '',
        preferred_worker: '',
        network_scope: '',
        reasoning_style: '',
        model_tier: '',
        focus_bias: '',
        persona_overlay: '',
        memory_namespace: '',
        skills: [],
        allowed_workflows: [],
        mcp_mode: 'inherit', // 'inherit' | 'subset' | 'none'
        mcp_subset: {}, // { [server]: { enabled: boolean, allowText: string } }
      },
    };

    function collectCanonicalRolesForAgentStudio() {
      const roles = [];
      const groups = (state.groupsData && state.groupsData.groups) || [];
      for (const g of groups) {
        for (const r of (g.roles || [])) {
          if (r && (r.id || r.name)) roles.push(r.id || r.name);
        }
      }
      for (const a of (state.agentsCatalog || [])) {
        if (a && a.role && String(a.role).includes('/')) {
          roles.push(a.role);
        }
      }
      return Array.from(new Set(roles)).sort();
    }

    function findRoleMetaForAgentStudio(roleId) {
      const groups = (state.groupsData && state.groupsData.groups) || [];
      for (const g of groups) {
        for (const r of (g.roles || [])) {
          if (r && (r.id === roleId || r.name === roleId)) return r;
        }
      }
      return null;
    }

    async function ensureSharedSkillsLoadedForAgentStudio() {
      if (agentStudioState.sharedSkillsLoaded) return;
      try {
        const res = await kdkFetch('/api/skills');
        agentStudioState.sharedSkills = Array.isArray(res.skills) ? res.skills : [];
        agentStudioState.sharedSkillsLoaded = true;
      } catch {
        agentStudioState.sharedSkills = [];
      }
    }

    async function ensurePublishedWorkflowsLoadedForAgentStudio() {
      if (agentStudioState.publishedWorkflowsLoaded) return;
      try {
        const res = await kdkFetch('/api/workflows');
        const list = Array.isArray(res.workflows) ? res.workflows : [];
        agentStudioState.publishedWorkflows = list
          .filter((w) => w && (w.workflowId || w.id))
          .map((w) => ({
            id: w.workflowId || w.id,
            name: w.name || w.title || w.workflowId || w.id,
            publishedVersion: w.publishedVersion || w.latestPublishedVersion || w.version || '',
          }));
        agentStudioState.publishedWorkflowsLoaded = true;
      } catch {
        agentStudioState.publishedWorkflows = [];
      }
    }

    async function loadAgentMemoryForStudio(namespace) {
      const ns = String(namespace || '').trim();
      agentStudioState.memoryNamespaceLoaded = ns;
      if (!ns) {
        agentStudioState.memoryEntries = [];
        return;
      }
      agentStudioState.memoryLoading = true;
      try {
        const res = await kdkFetch('/api/agent-memory/' + encodeURIComponent(ns) + '?limit=50');
        agentStudioState.memoryEntries = Array.isArray(res.entries) ? res.entries : [];
      } catch {
        agentStudioState.memoryEntries = [];
      } finally {
        agentStudioState.memoryLoading = false;
      }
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

    function buildMcpDraftFromAgent(agent, roleMeta) {
      const roleBindings = Array.isArray(roleMeta && roleMeta.mcp_tools) ? roleMeta.mcp_tools : [];
      const subsetMap = {};
      for (const b of roleBindings) {
        subsetMap[b.server] = {
          enabled: true,
          allowText: Array.isArray(b.allow) ? b.allow.join(', ') : '*',
        };
      }
      if (!agent || agent.mcp_tools === undefined) {
        return { mcp_mode: 'inherit', mcp_subset: subsetMap };
      }
      if (Array.isArray(agent.mcp_tools) && agent.mcp_tools.length === 0) {
        return { mcp_mode: 'none', mcp_subset: subsetMap };
      }
      // Subset configured on agent
      for (const srv of Object.keys(subsetMap)) {
        subsetMap[srv].enabled = false;
      }
      for (const b of (agent.mcp_tools || [])) {
        subsetMap[b.server] = {
          enabled: true,
          allowText: Array.isArray(b.allow) ? b.allow.join(', ') : '*',
        };
      }
      return { mcp_mode: 'subset', mcp_subset: subsetMap };
    }

    function selectAgentForStudio(agent) {
      agentStudioState.selectedId = agent ? agent.id : '';
      agentStudioState.banner = null;
      agentStudioState.skillPreview = null;
      if (agent) {
        const roleMeta = findRoleMetaForAgentStudio(agent.role);
        const mcpDraft = buildMcpDraftFromAgent(agent, roleMeta);
        agentStudioState.draft = {
          id: agent.id || '',
          role: agent.role || '',
          version: agent.version || '1.0.0',
          owner: agent.owner || 'local',
          enabled: agent.enabled !== false,
          description: agent.description || '',
          platforms: (agent.compatibility && Array.isArray(agent.compatibility.platforms) ? agent.compatibility.platforms.join(',') : ''),
          architectures: (agent.compatibility && Array.isArray(agent.compatibility.architectures) ? agent.compatibility.architectures.join(',') : ''),
          preferred_worker: agent.preferred_worker || '',
          network_scope: agent.network_scope || '',
          reasoning_style: agent.reasoning_style || '',
          model_tier: agent.model_tier || '',
          focus_bias: Array.isArray(agent.focus_bias) ? agent.focus_bias.join(', ') : '',
          persona_overlay: agent.persona_overlay || '',
          memory_namespace: agent.memory_namespace || '',
          skills: Array.isArray(agent.skills) ? [...agent.skills] : [],
          allowed_workflows: Array.isArray(agent.allowed_workflows) ? [...agent.allowed_workflows] : [],
          mcp_mode: mcpDraft.mcp_mode,
          mcp_subset: mcpDraft.mcp_subset,
        };
      } else {
        const allRoles = collectCanonicalRolesForAgentStudio();
        const defaultRole = allRoles[0] || 'general/tool_runner';
        const roleMeta = findRoleMetaForAgentStudio(defaultRole);
        const mcpDraft = buildMcpDraftFromAgent(null, roleMeta);
        agentStudioState.draft = {
          id: '',
          role: defaultRole,
          version: '1.0.0',
          owner: 'local',
          enabled: true,
          description: '',
          platforms: '',
          architectures: '',
          preferred_worker: '',
          network_scope: '',
          reasoning_style: '',
          model_tier: '',
          focus_bias: '',
          persona_overlay: '',
          memory_namespace: '',
          skills: [],
          allowed_workflows: [],
          mcp_mode: mcpDraft.mcp_mode,
          mcp_subset: mcpDraft.mcp_subset,
        };
      }
      Promise.all([
        ensureSharedSkillsLoadedForAgentStudio(),
        ensurePublishedWorkflowsLoadedForAgentStudio(),
        loadAgentVersionsForStudio(agentStudioState.selectedId),
        loadAgentMemoryForStudio(agentStudioState.draft.memory_namespace),
      ]).then(() => renderAgentStudioPanel());
    }

    function renderAgentStudioPanel() {
      const container = document.getElementById('agentsBody');
      if (!container) return;

      if (!agentStudioState.sharedSkillsLoaded || !agentStudioState.publishedWorkflowsLoaded) {
        Promise.all([
          ensureSharedSkillsLoadedForAgentStudio(),
          ensurePublishedWorkflowsLoadedForAgentStudio(),
        ]).then(() => {
          if (state.viewMode === 'agents' && state.agentsSubView === 'studio') {
            renderAgentStudioPanel();
          }
        });
      }

      container.replaceChildren();
      const zh = state.lang === 'zh';

      const customAgents = (state.agentsCatalog || []).filter((a) => !String(a.id || '').startsWith('builtin:') && !String(a.id || '').startsWith('role:'));
      const allRoles = collectCanonicalRolesForAgentStudio();
      const draft = agentStudioState.draft;
      if (!draft.role && allRoles.length > 0) draft.role = allRoles[0];
      const isBuiltin = String(draft.id || '').startsWith('builtin:') || String(draft.id || '').startsWith('role:');
      const boundRoleMeta = findRoleMetaForAgentStudio(draft.role);
      const roleToolsSet = new Set((boundRoleMeta && Array.isArray(boundRoleMeta.tools)) ? boundRoleMeta.tools : []);
      const roleInheritedSkills = new Set((boundRoleMeta && Array.isArray(boundRoleMeta.skills)) ? boundRoleMeta.skills : []);
      const roleMcpBindings = Array.isArray(boundRoleMeta && boundRoleMeta.mcp_tools) ? boundRoleMeta.mcp_tools : [];

      if (agentStudioState.banner) {
        container.appendChild(kdkBanner(agentStudioState.banner.kind, agentStudioState.banner.text));
      }

      const layout = kdkEl('div', { class: 'cp-grid-2', style: 'align-items:start;' });

      // ---- Left Column: Full-Stack Agent Editor (Soul + Skills + MCP Subset + Cognitive Profile) ----
      const leftCard = kdkEl('div', { class: 'cp-card' });
      const head = kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? 'Agent 配置台（Soul · Skills · MCP · 记忆）' : 'Agent Studio (Soul · Skills · MCP · Memory)'),
        kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: () => selectAgentForStudio(null),
        }, zh ? '+ 新建 Agent' : '+ New Agent'),
      );
      leftCard.appendChild(head);

      // Promote Role -> Agent quick bar
      const promoteSel = kdkEl('select', { id: 'agPromoteRole', style: 'max-width:240px;' });
      for (const r of (allRoles.length ? allRoles : ['general/tool_runner', 'coding/scout', 'coding/reviewer'])) {
        promoteSel.appendChild(kdkEl('option', { value: r }, r));
      }
      leftCard.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-bottom:10px;align-items:center;' },
        kdkEl('span', { class: 'run-id' }, zh ? '从 Role 晋升为受治理 Agent：' : 'Promote Role to Governed Agent:'),
        promoteSel,
        kdkEl('button', {
          type: 'button',
          onclick: () => {
            const roleId = promoteSel.value || 'coding/scout';
            const slug = roleId.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').toLowerCase() + '_managed';
            const rm = findRoleMetaForAgentStudio(roleId);
            const mcpDraft = buildMcpDraftFromAgent(null, rm);
            agentStudioState.selectedId = '';
            agentStudioState.draft = {
              ...agentStudioState.draft,
              id: slug.slice(0, 48),
              role: roleId,
              version: '1.0.0',
              owner: 'local',
              enabled: true,
              description: (zh ? '由 Role 晋升的受治理 Agent：' : 'Governed Agent promoted from role ') + roleId,
              memory_namespace: 'agent:' + slug.slice(0, 48),
              skills: [],
              mcp_mode: mcpDraft.mcp_mode,
              mcp_subset: mcpDraft.mcp_subset,
            };
            agentStudioState.banner = { kind: 'ok', text: (zh ? '已预填晋升配置，点击「保存配置」完成创建：' : 'Pre-filled promotion draft; click Save Agent: ') + slug };
            renderAgentStudioPanel();
          },
        }, zh ? '晋升 Role → Agent' : 'Promote Role → Agent'),
      ));

      // Existing custom agents chip list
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

      // Core identity inputs
      const idInp = kdkEl('input', { id: 'agEdId', type: 'text', value: draft.id, placeholder: 'custom_code_reviewer' });
      idInp.addEventListener('input', () => { draft.id = idInp.value; });

      const roleSel = kdkEl('select', { id: 'agEdRole' });
      for (const r of (allRoles.length ? allRoles : ['general/tool_runner', 'coding/scout', 'coding/reviewer'])) {
        const opt = kdkEl('option', { value: r }, r);
        if (r === draft.role) opt.selected = true;
        roleSel.appendChild(opt);
      }
      roleSel.addEventListener('change', () => {
        draft.role = roleSel.value;
        const nextRoleMeta = findRoleMetaForAgentStudio(draft.role);
        const mcpDraft = buildMcpDraftFromAgent(null, nextRoleMeta);
        if (draft.mcp_mode === 'subset') {
          draft.mcp_subset = mcpDraft.mcp_subset;
        }
        renderAgentStudioPanel();
      });

      const verInp = kdkEl('input', { id: 'agEdVersion', type: 'text', value: draft.version, placeholder: '1.0.0' });
      verInp.addEventListener('input', () => { draft.version = verInp.value; });
      const ownerInp = kdkEl('input', { id: 'agEdOwner', type: 'text', value: draft.owner, placeholder: 'local' });
      ownerInp.addEventListener('input', () => { draft.owner = ownerInp.value; });
      const descInp = kdkEl('textarea', { id: 'agEdDesc', rows: 2, placeholder: zh ? '说明该 Agent 的职责与专长...' : 'Agent purpose and specialization...' }, draft.description);
      descInp.addEventListener('input', () => { draft.description = descInp.value; });

      // Soul & Cognitive Profile controls
      const styleSel = kdkEl('select', { id: 'agEdStyle' },
        kdkEl('option', { value: '' }, zh ? '默认（balanced）' : 'Default (balanced)'),
        kdkEl('option', { value: 'balanced' }, zh ? '均衡严谨 (balanced)' : 'Balanced'),
        kdkEl('option', { value: 'exploratory' }, zh ? '广度探索 (exploratory)' : 'Exploratory'),
        kdkEl('option', { value: 'conservative' }, zh ? '保守稳健 (conservative)' : 'Conservative'),
        kdkEl('option', { value: 'adversarial' }, zh ? '红队挑刺 (adversarial)' : 'Adversarial (Red-Team)'),
      );
      styleSel.value = draft.reasoning_style || '';
      styleSel.addEventListener('change', () => { draft.reasoning_style = styleSel.value; });

      const tierSel = kdkEl('select', { id: 'agEdTier' },
        kdkEl('option', { value: '' }, zh ? '继承默认层级' : 'Inherit default tier'),
        kdkEl('option', { value: 'fast' }, zh ? '快速低成本 (fast)' : 'Fast'),
        kdkEl('option', { value: 'balanced' }, zh ? '均衡 (balanced)' : 'Balanced'),
        kdkEl('option', { value: 'deep_reasoning' }, zh ? '深度推理 (deep_reasoning)' : 'Deep Reasoning'),
      );
      tierSel.value = draft.model_tier || '';
      tierSel.addEventListener('change', () => { draft.model_tier = tierSel.value; });

      const focusInp = kdkEl('input', { id: 'agEdFocus', type: 'text', value: draft.focus_bias || '', placeholder: zh ? 'security, concurrency, edge_cases（逗号分隔）' : 'security, concurrency, edge_cases' });
      focusInp.addEventListener('input', () => { draft.focus_bias = focusInp.value; });

      const memNsInp = kdkEl('input', { id: 'agEdMemNs', type: 'text', value: draft.memory_namespace || '', placeholder: zh ? 'agent:my-specialist（自动启用跨会话持久记忆）' : 'agent:my-specialist (enables persistent memory)' });
      memNsInp.addEventListener('input', () => { draft.memory_namespace = memNsInp.value; });

      const personaInp = kdkEl('textarea', {
        id: 'agEdPersona',
        rows: 4,
        placeholder: zh ? '编写该 Agent 专属的 Soul 人设、输出规范、思考方法与红线约束（叠加在 Role SOUL.md 之上，绝不越权）...' : 'Author this Agent\\'s Soul overlay, rubric, and reasoning rules (layered on top of Role SOUL.md; tighten-only)...',
      }, draft.persona_overlay || '');
      personaInp.addEventListener('input', () => { draft.persona_overlay = personaInp.value; });

      // Base Role SOUL.md read-only preview
      const baseSoulBox = kdkEl('details', { style: 'border:1px solid var(--border);border-radius:8px;padding:8px 10px;' },
        kdkEl('summary', { style: 'cursor:pointer;font-size:12px;font-weight:600;color:var(--muted);' },
          zh ? ('📖 查看所继承 Role (' + draft.role + ') 的基础 SOUL.md（只读）') : ('📖 View Inherited Base Role (' + draft.role + ') SOUL.md (Read-Only)'),
        ),
        kdkEl('pre', { class: 'session-transcript', style: 'max-height:180px;margin-top:8px;white-space:pre-wrap;font-size:12px;' },
          (boundRoleMeta && boundRoleMeta.soulContent)
            ? boundRoleMeta.soulContent
            : (zh ? '（正在加载 Role SOUL.md，或当前 Role 无内联 Soul 预览）' : '(Role SOUL.md loading or unavailable)'),
        ),
      );

      // P39.1: Agent-Scoped Shared Skills Picker
      const skillsBox = kdkEl('div', { style: 'border:1px solid var(--border);border-radius:8px;padding:10px;' });
      skillsBox.appendChild(kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;' },
        kdkEl('strong', { style: 'font-size:12px;' }, zh ? '🧩 Agent 专属技能叠加（Shared Skills · P39.1）' : '🧩 Agent-Scoped Shared Skills (P39.1)'),
        kdkEl('span', { class: 'run-id' }, (draft.skills || []).length + (zh ? ' 项已选' : ' selected')),
      ));
      if (agentStudioState.sharedSkills.length === 0) {
        skillsBox.appendChild(kdkEl('div', { class: 'run-id' }, zh ? '未发现共享技能库条目。' : 'No shared skills available.'));
      } else {
        const skGrid = kdkEl('div', { style: 'display:flex;flex-direction:column;gap:6px;' });
        for (const sk of agentStudioState.sharedSkills) {
          const isInherited = roleInheritedSkills.has(sk.id);
          const missingTools = (sk.required_tools || []).filter((t) => boundRoleMeta && !roleToolsSet.has(t));
          const incompatible = missingTools.length > 0;
          const checked = isInherited || (draft.skills || []).includes(sk.id);

          const chk = kdkEl('input', {
            type: 'checkbox',
            checked,
            disabled: isInherited || incompatible,
          });
          chk.addEventListener('change', () => {
            const set = new Set(draft.skills || []);
            if (chk.checked) set.add(sk.id);
            else set.delete(sk.id);
            draft.skills = Array.from(set);
            renderAgentStudioPanel();
          });

          const row = kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;background:var(--surface-alt, rgba(127,127,127,0.05));' },
            kdkEl('label', { class: 'tool-check', style: 'margin:0;flex:1;opacity:' + (incompatible ? '0.55' : '1') + ';' },
              chk,
              kdkEl('span', { style: 'font-size:12px;' },
                sk.id + (sk.name ? (' · ' + sk.name) : '') +
                (isInherited ? (zh ? ' [Role 已继承]' : ' [inherited]') : '') +
                (incompatible ? (zh ? (' [缺工具: ' + missingTools.join(',') + ']') : (' [missing tools: ' + missingTools.join(',') + ']')) : ''),
              ),
            ),
            kdkEl('button', {
              type: 'button',
              style: 'font-size:11px;padding:2px 8px;',
              onclick: async () => {
                try {
                  const parts = sk.id.split('/');
                  const p = await kdkFetch('/api/skills/' + encodeURIComponent(parts[0]) + '/' + encodeURIComponent(parts[1]));
                  agentStudioState.skillPreview = p.skill || { id: sk.id, content: '' };
                  renderAgentStudioPanel();
                } catch {}
              },
            }, zh ? '预览' : 'Preview'),
          );
          skGrid.appendChild(row);
        }
        skillsBox.appendChild(skGrid);
      }
      if (agentStudioState.skillPreview) {
        const pv = agentStudioState.skillPreview;
        skillsBox.appendChild(kdkEl('div', { style: 'margin-top:8px;padding:8px;border:1px solid var(--border);border-radius:6px;' },
          kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;' },
            kdkEl('strong', { style: 'font-size:12px;' }, 'SKILL.md: ' + pv.id),
            kdkEl('button', { type: 'button', style: 'font-size:11px;', onclick: () => { agentStudioState.skillPreview = null; renderAgentStudioPanel(); } }, '✕'),
          ),
          kdkEl('pre', { class: 'session-transcript', style: 'max-height:150px;margin:0;white-space:pre-wrap;font-size:11px;' }, pv.content || ''),
        ));
      }

      // P33.4 / P39.2: Granular MCP Subset Picker (inherit / subset / none)
      const mcpBox = kdkEl('div', { style: 'border:1px solid var(--border);border-radius:8px;padding:10px;' });
      mcpBox.appendChild(kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;' },
        kdkEl('strong', { style: 'font-size:12px;' }, zh ? '🔌 MCP 工具范围控制（仅收紧 · P33.4/P39.2）' : '🔌 MCP Tool Scoping (Tighten-Only · P33.4/P39.2)'),
        kdkEl('span', { class: 'run-id' }, roleMcpBindings.length > 0 ? (roleMcpBindings.length + ' Role MCP server(s)') : (zh ? '当前 Role 未绑定外部 MCP' : 'Role has no external MCP')),
      ));
      const mcpModeSel = kdkEl('select', { id: 'agEdMcpMode' },
        kdkEl('option', { value: 'inherit' }, zh ? '继承 Role 默认全部已授权 MCP 工具' : 'Inherit all Role-authorized MCP tools'),
        kdkEl('option', { value: 'subset' }, zh ? '精细收紧子集（仅开放选中的 Server / Tool）' : 'Tighten-only subset (select specific Servers/Tools)'),
        kdkEl('option', { value: 'none' }, zh ? '全部禁用外部 MCP（轻快路径 mcp_tools=[]）' : 'Disable all external MCP (mcp_tools=[])'),
      );
      mcpModeSel.value = draft.mcp_mode || 'inherit';
      mcpModeSel.addEventListener('change', () => {
        draft.mcp_mode = mcpModeSel.value;
        if (draft.mcp_mode === 'subset' && Object.keys(draft.mcp_subset || {}).length === 0) {
          draft.mcp_subset = buildMcpDraftFromAgent(null, boundRoleMeta).mcp_subset;
        }
        renderAgentStudioPanel();
      });
      mcpBox.appendChild(mcpModeSel);

      if (draft.mcp_mode === 'subset') {
        if (roleMcpBindings.length === 0) {
          mcpBox.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:6px;' },
            zh ? '该 Role 未声明任何 MCP 服务器；Agent 不能越过 Role 放权，请先在「角色与分组」中为 Role 授权 MCP。' : 'Bound Role declares no MCP servers; Agent cannot widen beyond Role.',
          ));
        } else {
          const list = kdkEl('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:8px;' });
          for (const rb of roleMcpBindings) {
            if (!draft.mcp_subset[rb.server]) {
              draft.mcp_subset[rb.server] = { enabled: true, allowText: (rb.allow || ['*']).join(', ') };
            }
            const cur = draft.mcp_subset[rb.server];
            const sChk = kdkEl('input', { type: 'checkbox', checked: Boolean(cur.enabled) });
            sChk.addEventListener('change', () => { cur.enabled = sChk.checked; });
            const allowInp = kdkEl('input', {
              type: 'text',
              value: cur.allowText || '*',
              placeholder: (rb.allow || ['*']).join(', '),
              style: 'flex:1;font-size:12px;',
            });
            allowInp.addEventListener('input', () => { cur.allowText = allowInp.value; });
            list.appendChild(kdkEl('div', { style: 'display:flex;gap:8px;align-items:center;' },
              kdkEl('label', { class: 'tool-check', style: 'margin:0;min-width:130px;' }, sChk, rb.server),
              allowInp,
            ));
          }
          mcpBox.appendChild(list);
        }
      }

      // Worker, Network, Compatibility
      const workerInp = kdkEl('input', { id: 'agEdWorker', type: 'text', value: draft.preferred_worker || '', placeholder: zh ? '可选，如 claude_code / generic_agent' : 'optional, e.g. claude_code / generic_agent' });
      workerInp.addEventListener('input', () => { draft.preferred_worker = workerInp.value; });
      const netScopeSel = kdkEl('select', { id: 'agEdNetScope' },
        kdkEl('option', { value: '' }, zh ? '继承 Role 默认网络策略' : 'Inherit Role network policy'),
        kdkEl('option', { value: 'local_only' }, 'local_only (仅本地隐私)'),
        kdkEl('option', { value: 'any' }, 'any'),
      );
      netScopeSel.value = draft.network_scope || '';
      netScopeSel.addEventListener('change', () => { draft.network_scope = netScopeSel.value; });

      const platInp = kdkEl('input', { id: 'agEdPlatforms', type: 'text', value: draft.platforms, placeholder: zh ? 'linux,darwin（可选）' : 'linux,darwin (optional)' });
      platInp.addEventListener('input', () => { draft.platforms = platInp.value; });
      const archInp = kdkEl('input', { id: 'agEdArch', type: 'text', value: draft.architectures, placeholder: zh ? 'x64,arm64（可选）' : 'x64,arm64 (optional)' });
      archInp.addEventListener('input', () => { draft.architectures = archInp.value; });
      const enabledChk = kdkEl('input', { id: 'agEdEnabled', type: 'checkbox', checked: draft.enabled });
      enabledChk.addEventListener('change', () => { draft.enabled = enabledChk.checked; });

      const buildPayload = () => {
        const platforms = platInp.value.split(',').map((s) => s.trim()).filter((s) => s === 'linux' || s === 'darwin' || s === 'win32');
        const architectures = archInp.value.split(',').map((s) => s.trim()).filter(Boolean);
        const focusBias = focusInp.value.split(',').map((s) => s.trim()).filter(Boolean);

        let mcpToolsPayload = null;
        if (draft.mcp_mode === 'none') {
          mcpToolsPayload = [];
        } else if (draft.mcp_mode === 'subset') {
          mcpToolsPayload = [];
          for (const rb of roleMcpBindings) {
            const cfg = draft.mcp_subset && draft.mcp_subset[rb.server];
            if (cfg && cfg.enabled) {
              const allow = String(cfg.allowText || '*').split(',').map((t) => t.trim()).filter(Boolean);
              if (allow.length > 0) mcpToolsPayload.push({ server: rb.server, allow });
            }
          }
        } else {
          mcpToolsPayload = null; // inherit Role default
        }

        return {
          role: roleSel.value,
          version: verInp.value.trim() || '1.0.0',
          owner: ownerInp.value.trim() || 'local',
          enabled: enabledChk.checked,
          description: descInp.value.trim(),
          preferred_worker: workerInp.value.trim(),
          network_scope: netScopeSel.value || null,
          reasoning_style: styleSel.value || null,
          model_tier: tierSel.value || null,
          focus_bias: focusBias,
          persona_overlay: personaInp.value.trim(),
          memory_namespace: memNsInp.value.trim(),
          skills: Array.isArray(draft.skills) ? draft.skills : [],
          allowed_workflows: Array.isArray(draft.allowed_workflows) && draft.allowed_workflows.length > 0
            ? draft.allowed_workflows
            : null,
          mcp_tools: mcpToolsPayload,
          compatibility: {
            ...(platforms.length ? { platforms } : {}),
            ...(architectures.length ? { architectures } : {}),
          },
        };
      };

      // P40.4: Allowlisted Workflows picker (Agent -> Workflow controlled invocation)
      const selectedWfSet = new Set(Array.isArray(draft.allowed_workflows) ? draft.allowed_workflows : []);
      const wfPickerBox = kdkEl('div', {
        style: 'border:1px solid var(--border);border-radius:8px;padding:10px;background:var(--bg-soft);',
      },
        kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;' },
          kdkEl('span', { style: 'font-weight:600;font-size:12px;' },
            zh ? '🔀 允许触发的已发布工作流 (allowed_workflows · P40.2)' : '🔀 Allowed Workflows (invoke_workflow · P40.2)'),
          kdkEl('span', { class: 'muted', style: 'font-size:11px;' },
            selectedWfSet.size + (zh ? ' 项已授权' : ' authorized')),
        ),
        kdkEl('div', { class: 'muted', style: 'font-size:11px;margin-bottom:6px;' },
          zh
            ? '默认禁用（fail-closed）。勾选后，该 Agent 可在对话或任务中主动发起对应已发布 Workflow，并在审批节点将审批卡片带回指挥台。'
            : 'Disabled by default (fail-closed). Checked workflows can be launched by this Agent with inline approval cards in Command Center.'),
      );
      if (agentStudioState.publishedWorkflows.length === 0) {
        wfPickerBox.appendChild(kdkEl('div', { class: 'muted', style: 'font-size:12px;' },
          zh ? '暂无已发布工作流。' : 'No published workflows available.'));
      } else {
        const wfListEl = kdkEl('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;' });
        for (const wf of agentStudioState.publishedWorkflows) {
          const chk = kdkEl('input', {
            type: 'checkbox',
            id: 'agWf_' + wf.id.replace(/[^a-zA-Z0-9_-]/g, '_'),
            checked: selectedWfSet.has(wf.id),
            disabled: isBuiltin,
          });
          chk.addEventListener('change', () => {
            const next = new Set(Array.isArray(draft.allowed_workflows) ? draft.allowed_workflows : []);
            if (chk.checked) next.add(wf.id);
            else next.delete(wf.id);
            draft.allowed_workflows = Array.from(next);
            renderAgentStudioPanel();
          });
          wfListEl.appendChild(kdkEl('label', {
            class: 'tool-check',
            style: 'font-size:12px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;background:var(--surface);',
          }, chk, ' ' + wf.id));
        }
        wfPickerBox.appendChild(wfListEl);
      }

      const form = kdkEl('div', { class: 'cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdId' }, 'Agent ID'), idInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdRole' }, zh ? '绑定角色 (Role)' : 'Canonical Role'), roleSel),
        ),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdVersion' }, zh ? '版本号 (SemVer)' : 'Version (SemVer)'), verInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdOwner' }, zh ? '负责人' : 'Owner'), ownerInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdDesc' }, zh ? '职责描述' : 'Description'), descInp),
        baseSoulBox,
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdPersona' }, zh ? 'Agent 专属 Soul / 人设指令叠加 (persona_overlay)' : 'Agent Soul & Persona Overlay (tighten-only)'), personaInp),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdStyle' }, zh ? '认知/推理风格' : 'Reasoning Style'), styleSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdTier' }, zh ? '模型档位偏好' : 'Model Tier'), tierSel),
        ),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdFocus' }, zh ? '关注焦点标签 (focus_bias)' : 'Focus Bias Tags'), focusInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdMemNs' }, zh ? '持久记忆命名空间 (memory_namespace)' : 'Memory Namespace'), memNsInp),
        ),
        skillsBox,
        mcpBox,
        wfPickerBox,
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdWorker' }, zh ? '首选 Worker（可选）' : 'Preferred Worker (optional)'), workerInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'agEdNetScope' }, zh ? '网络边界收紧' : 'Network Scope (tighten-only)'), netScopeSel),
        ),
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
                if (res && res.agent) {
                  selectAgentForStudio(res.agent);
                }
                agentStudioState.banner = { kind: 'ok', text: (zh ? '已保存 Agent：' : 'Saved agent ') + targetId + '@' + (res.agent && res.agent.version) };
                await fetchAgentsCatalog();
                await loadAgentVersionsForStudio(targetId);
                await loadAgentMemoryForStudio(memNsInp.value.trim());
                renderAgentStudioPanel();
              } catch (err) {
                agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                renderAgentStudioPanel();
              }
            },
          }, zh ? '保存配置' : 'Save Agent'),
          agentStudioState.selectedId
            ? kdkEl('button', {
                type: 'button',
                onclick: () => {
                  if (typeof openCommandCenterWithTarget === 'function') {
                    openCommandCenterWithTarget('agent', agentStudioState.selectedId);
                  } else {
                    switchView('command');
                  }
                },
              }, zh ? '💬 去对话 / 安排任务' : '💬 Chat / Assign Task')
            : null,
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

      // ---- Right Column: Inline Persistent Memory Inspector (P39.3) + Governance Panel ----
      const rightCol = kdkEl('div', { style: 'display:flex;flex-direction:column;gap:12px;' });

      // 1. Inline Persistent Memory Manager
      const activeNs = (draft.memory_namespace || '').trim() || (draft.id && !isBuiltin ? ('agent:' + draft.id.trim()) : '');
      const memCard = kdkEl('div', { class: 'cp-card' });
      memCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? '🧠 Agent 持久记忆管理 (P39.3)' : '🧠 Persistent Memory Manager (P39.3)'),
        kdkEl('div', { style: 'display:flex;gap:4px;' },
          activeNs
            ? kdkEl('button', {
                type: 'button',
                style: 'font-size:11px;',
                onclick: async () => {
                  await loadAgentMemoryForStudio(activeNs);
                  renderAgentStudioPanel();
                },
              }, '↻')
            : null,
          activeNs && agentStudioState.memoryEntries.length > 0
            ? kdkEl('button', {
                type: 'button',
                class: 'danger',
                style: 'font-size:11px;',
                onclick: async () => {
                  if (!confirm(zh ? ('清空命名空间「' + activeNs + '」的全部记忆？') : ('Clear all memory in ' + activeNs + '?'))) return;
                  await kdkFetch('/api/agent-memory/' + encodeURIComponent(activeNs), { method: 'DELETE' });
                  await loadAgentMemoryForStudio(activeNs);
                  renderAgentStudioPanel();
                },
              }, zh ? '清空' : 'Clear')
            : null,
        ),
      ));

      if (!activeNs) {
        memCard.appendChild(kdkEl('div', { class: 'empty' },
          zh ? '在左侧填写 Agent ID 或持久记忆命名空间（如 agent:my_bot）即可在线管理该 Agent 的长期记忆与游标。' : 'Set an Agent ID or Memory Namespace on the left to inspect and edit persistent memory.',
        ));
      } else {
        if (agentStudioState.memoryNamespaceLoaded !== activeNs && !agentStudioState.memoryLoading) {
          loadAgentMemoryForStudio(activeNs).then(() => {
            if (state.viewMode === 'agents' && state.agentsSubView === 'studio') renderAgentStudioPanel();
          });
        }
        memCard.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-bottom:8px;' },
          (zh ? '当前命名空间：' : 'Namespace: ') + activeNs + (draft.memory_namespace ? '' : (zh ? '（保存时请填入左侧命名空间框以自动注入）' : ' (set Memory Namespace on left to auto-inject)')),
        ));

        // Quick Add Memory inline form
        const memKindSel = kdkEl('select', { id: 'agMemKind', style: 'width:auto;' },
          kdkEl('option', { value: 'semantic' }, zh ? '长期规则 (semantic)' : 'Semantic Rule'),
          kdkEl('option', { value: 'cursor' }, zh ? '游标水印 (cursor)' : 'Cursor / Watermark'),
          kdkEl('option', { value: 'episodic' }, zh ? '情景摘要 (episodic)' : 'Episodic Note'),
        );
        const memKeyInp = kdkEl('input', { id: 'agMemKey', type: 'text', placeholder: zh ? '记忆键，如 coding_style' : 'Key, e.g. coding_style', style: 'flex:1;' });
        const memValInp = kdkEl('textarea', { id: 'agMemVal', rows: 2, placeholder: zh ? '记忆内容（纯文本或 JSON）...' : 'Memory value (text or JSON)...' });

        memCard.appendChild(kdkEl('div', { style: 'display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--border);border-radius:8px;margin-bottom:10px;' },
          kdkEl('div', { style: 'display:flex;gap:6px;' }, memKindSel, memKeyInp),
          memValInp,
          kdkEl('div', { style: 'display:flex;justify-content:flex-end;' },
            kdkEl('button', {
              id: 'agMemAddBtn',
              type: 'button',
              class: 'primary',
              onclick: async () => {
                const k = memKeyInp.value.trim();
                const rawV = memValInp.value.trim();
                if (!k || !rawV) return;
                let parsedV = rawV;
                try { parsedV = JSON.parse(rawV); } catch {}
                try {
                  await kdkFetch('/api/agent-memory/' + encodeURIComponent(activeNs) + '/' + encodeURIComponent(k), {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ kind: memKindSel.value, value: parsedV }),
                  });
                  if (!draft.memory_namespace) {
                    draft.memory_namespace = activeNs;
                    const nsEl = document.getElementById('agEdMemNs');
                    if (nsEl) nsEl.value = activeNs;
                  }
                  await loadAgentMemoryForStudio(activeNs);
                  renderAgentStudioPanel();
                } catch (err) {
                  agentStudioState.banner = { kind: 'err', text: String(err.message || err) };
                  renderAgentStudioPanel();
                }
              },
            }, zh ? '+ 写入记忆' : '+ Save Memory'),
          ),
        ));

        if (agentStudioState.memoryEntries.length === 0) {
          memCard.appendChild(kdkEl('div', { class: 'run-id', style: 'padding:6px 0;' },
            zh ? '该命名空间暂无记忆条目。对话完成或定时唤醒后会自动沉淀情景记忆，也可在上方手动写入长期规则。' : 'No memory entries yet. Chats and scheduled runs auto-consolidate here, or add semantic rules above.',
          ));
        } else {
          const memList = kdkEl('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:300px;overflow:auto;' });
          for (const m of agentStudioState.memoryEntries) {
            const valText = typeof m.value === 'string' ? m.value : JSON.stringify(m.value);
            memList.appendChild(kdkEl('div', { class: 'wf-stage-card', style: 'padding:8px;' },
              kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px;' },
                kdkEl('div', { style: 'display:flex;gap:6px;align-items:center;min-width:0;' },
                  kdkEl('span', { class: 'badge ' + (m.kind === 'semantic' ? 'ok' : m.kind === 'cursor' ? 'accent' : '') }, m.kind),
                  kdkEl('strong', { style: 'font-size:12px;word-break:break-all;' }, m.entryKey),
                ),
                kdkEl('button', {
                  type: 'button',
                  style: 'font-size:11px;padding:1px 6px;',
                  onclick: async () => {
                    await kdkFetch('/api/agent-memory/' + encodeURIComponent(activeNs) + '/' + encodeURIComponent(m.entryKey), { method: 'DELETE' });
                    await loadAgentMemoryForStudio(activeNs);
                    renderAgentStudioPanel();
                  },
                }, '✕'),
              ),
              kdkEl('div', { class: 'run-id', style: 'margin-top:4px;white-space:pre-wrap;word-break:break-all;' }, (m.summary || valText).slice(0, 280)),
            ));
          }
          memCard.appendChild(memList);
        }
      }
      rightCol.appendChild(memCard);

      // 2. Collapsible Governance Panel (P11.6 Version Lifecycle & Canary Rollout)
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
      rightCol.appendChild(govDetails);

      layout.appendChild(rightCol);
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
