/**
 * Modular Dashboard View — Roles & Groups Manager.
 */

export function renderRolesViewMarkup(): string {
  return `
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
      </main>`;
}

export function renderRolesClientScript(): string {
  return `
    async function fetchGroups() {
      const [res, mcpRes, wrkRes, sklRes] = await Promise.all([
        fetch('/api/groups'),
        fetch('/api/mcp-servers'),
        fetch('/api/workers'),
        fetch('/api/skills'),
      ]);
      if (mcpRes.ok) state.mcpData = await mcpRes.json();
      if (wrkRes.ok) state.workersData = await wrkRes.json();
      if (sklRes && sklRes.ok) state.skillsData = await sklRes.json();
      if (res.ok) {
        state.groupsData = await res.json();
        populateRoleFilter();
        renderGroupList();
        renderRoleEditor();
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
        const sec = el('div', { class: 'form-section' });
        sec.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const grid = el('div', { class: 'form-grid' });

        const fId = el('div', { class: 'field' });
        fId.appendChild(el('label', {}, t('lblGroupId')));
        const inpId = el('input', { type: 'text', id: 'ngId', placeholder: 'marketing' });
        fId.appendChild(inpId);

        const fTitle = el('div', { class: 'field' });
        fTitle.appendChild(el('label', {}, t('lblDisplayTitle')));
        const inpTitle = el('input', { type: 'text', id: 'ngTitle', placeholder: state.lang === 'zh' ? '市场营销 (Marketing)' : 'Marketing' });
        fTitle.appendChild(inpTitle);

        const fDesc = el('div', { class: 'field field-full' });
        fDesc.appendChild(el('label', {}, t('lblDescription')));
        const inpDesc = el('input', { type: 'text', id: 'ngDesc', placeholder: state.lang === 'zh' ? '描述该分组的业务范围与用途' : 'Campaign ideas, positioning & messaging' });
        fDesc.appendChild(inpDesc);

        grid.appendChild(fId);
        grid.appendChild(fTitle);
        grid.appendChild(fDesc);
        sec.appendChild(grid);
        body.appendChild(sec);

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

        const mkRoleField = (parentGrid, label, inputNode, fullWidth = false) => {
          const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
          d.appendChild(el('label', {}, label));
          d.appendChild(inputNode);
          parentGrid.appendChild(d);
          return inputNode;
        };

        const secBasic = el('div', { class: 'form-section' });
        secBasic.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const basicGrid = el('div', { class: 'form-grid' });

        const groupSel = el('select', {});
        for (const g of state.groupsData.groups || []) {
          groupSel.appendChild(el('option', { value: g.id }, g.id + ' (' + g.title + ')'));
        }
        if (role) {
          groupSel.value = role.group;
          groupSel.disabled = true;
        }
        mkRoleField(basicGrid, t('lblGroup'), groupSel);

        const nameInp = el('input', { type: 'text', value: role ? role.name : '', placeholder: 'script_writer' });
        if (role) nameInp.disabled = true;
        mkRoleField(basicGrid, t('lblRoleName'), nameInp);

        const descInp = el('input', { type: 'text', value: role ? role.description : '', placeholder: state.lang === 'zh' ? '描述该角色的核心职责' : 'What this role does' });
        mkRoleField(basicGrid, t('lblDescription'), descInp, true);
        secBasic.appendChild(basicGrid);
        body.appendChild(secBasic);

        const secExec = el('div', { class: 'form-section' });
        secExec.appendChild(el('div', { class: 'form-section-title' }, t('secExecutionRuntime')));
        const execGrid = el('div', { class: 'form-grid' });

        const adapterSel = el('select', {});
        for (const a of ['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage']) {
          adapterSel.appendChild(el('option', { value: a }, a));
        }
        adapterSel.value = role ? role.adapter : 'pi_worker';
        mkRoleField(execGrid, t('lblAdapter'), adapterSel);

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
        execGrid.appendChild(workerIdField);
        const syncWorkerFieldVis = () => {
          workerIdField.style.display = adapterSel.value === 'cli_worker' ? 'flex' : 'none';
        };
        adapterSel.addEventListener('change', syncWorkerFieldVis);
        syncWorkerFieldVis();

        const capSel = el('select', {});
        capSel.appendChild(el('option', { value: '' }, t('capNone')));
        const capBindings = (backendsData && backendsData.capability_bindings) || {};
        for (const c of state.groupsData.capabilities || ['general_research', 'coding_fast', 'coding_deep', 'vision_inspect']) {
          const bnd = capBindings[c];
          const suffix = bnd && bnd.backend && bnd.model_id ? ('  [' + bnd.backend + ' · ' + bnd.model_id + ']') : '';
          capSel.appendChild(el('option', { value: c }, c + suffix));
        }
        capSel.value = role && role.capability ? role.capability : (isNew ? 'general_research' : '');
        const capField = el('div', { class: 'field' });
        const capLabelRow = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;' });
        capLabelRow.appendChild(el('label', {}, t('lblCapability')));
        capLabelRow.appendChild(
          el('button', {
            type: 'button',
            class: 'wf-mini-btn',
            onclick: () => {
              backendsSubMode = 'bindings';
              switchView('backends');
            },
          }, t('roleOpenBindingsBtn'))
        );
        capField.appendChild(capLabelRow);
        capField.appendChild(capSel);
        execGrid.appendChild(capField);

        const timeoutInp = el('input', { type: 'number', value: String(role ? role.timeout_seconds : 240) });
        mkRoleField(execGrid, t('lblTimeout'), timeoutInp);

        const turnsInp = el('input', { type: 'number', value: String(role ? role.max_turns : 4) });
        mkRoleField(execGrid, t('lblMaxTurns'), turnsInp);

        const queuePriorityInp = el('input', {
          type: 'number', min: '-10', max: '10', step: '1',
          value: String(role ? (role.queue_priority ?? 0) : 0),
        });
        mkRoleField(execGrid, t('lblQueuePriority'), queuePriorityInp);

        const maxConcurrentInp = el('input', {
          type: 'number', min: '1', max: '64', step: '1',
          value: role && role.max_concurrent_tasks != null ? String(role.max_concurrent_tasks) : '',
          placeholder: '—',
        });
        mkRoleField(execGrid, t('lblMaxConcurrentTasks'), maxConcurrentInp);
        secExec.appendChild(execGrid);
        body.appendChild(secExec);

        const secSec = el('div', { class: 'form-section' });
        secSec.appendChild(el('div', { class: 'form-section-title' }, t('secSecurityPolicy')));
        const secGrid = el('div', { class: 'form-grid' });

        const policySel = el('select', {});
        policySel.appendChild(el('option', { value: 'local_only' }, 'local_only'));
        policySel.appendChild(el('option', { value: 'cloud_allowed' }, 'cloud_allowed'));
        policySel.value = role ? role.data_policy : 'local_only';
        mkRoleField(secGrid, t('lblDataPolicy'), policySel);

        const sbSel = el('select', {});
        for (const s of ['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net']) {
          sbSel.appendChild(el('option', { value: s }, s));
        }
        sbSel.value = role ? role.sandbox_profile : 'readonly_local_only';
        mkRoleField(secGrid, t('lblSandboxProfile'), sbSel);

        const waSel = el('select', {});
        for (const w of ['none', 'artifacts_only', 'workspace_direct', 'isolated_worktree']) {
          waSel.appendChild(el('option', { value: w }, w));
        }
        waSel.value = role ? role.write_access : 'artifacts_only';
        mkRoleField(secGrid, t('lblWriteAccess'), waSel);

        const permissionSel = el('select', {});
        for (const p of ['read', 'write', 'execute', 'deploy', 'admin']) {
          permissionSel.appendChild(el('option', { value: p }, p));
        }
        permissionSel.value = role ? (role.permission_tier || 'read') : 'read';
        mkRoleField(secGrid, t('lblPermissionTier'), permissionSel);

        const toolsInp = el('input', { type: 'text', value: role ? (role.tools || []).join(', ') : 'read' });
        mkRoleField(secGrid, t('lblTools'), toolsInp, true);
        secSec.appendChild(secGrid);
        body.appendChild(secSec);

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

        // Shared Role Skills Picker & Preview
        const skillsBox = el('div', { class: 'mcp-bind-box' });
        skillsBox.appendChild(el('strong', {}, t('roleSkillsSectionTitle')));
        skillsBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:3px;' }, t('roleSkillsSectionHint')));

        const catalogSkills = (state.skillsData && state.skillsData.skills) || [];
        const catalogIds = new Set(catalogSkills.map((sk) => sk.id));
        const boundSkillSet = new Set((role && role.skills) || []);
        const skillCheckboxes = [];

        if (catalogSkills.length === 0) {
          skillsBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:8px;' }, t('roleSkillsNoneFound')));
        } else {
          for (const sk of catalogSkills) {
            const card = el('div', { class: 'mcp-bind-card' });
            const head = el('div', { class: 'mcp-bind-head' });
            const left = el('label', { class: 'tool-check', style: 'margin:0;' });
            const cb = el('input', { type: 'checkbox' });
            cb.checked = boundSkillSet.has(sk.id);
            left.appendChild(cb);
            left.appendChild(el('strong', {}, sk.name));
            left.appendChild(el('span', { class: 'badge accent' }, sk.ref || (sk.id + '@' + sk.version)));
            left.appendChild(el('span', { class: 'badge' }, '~' + (sk.estimated_tokens || 0) + ' tok'));
            if (sk.source === 'user_shared') {
              left.appendChild(el('span', { class: 'badge warn' }, 'user'));
            }
            head.appendChild(left);

            const previewBtn = el('button', { type: 'button', class: 'wf-mini-btn' }, t('roleSkillsPreview'));
            head.appendChild(previewBtn);
            card.appendChild(head);

            if (sk.description) {
              card.appendChild(el('div', { class: 'run-id', style: 'margin-top:4px;' }, sk.description));
            }
            if (sk.required_tools && sk.required_tools.length > 0) {
              card.appendChild(el('div', { class: 'run-id', style: 'margin-top:2px;' }, 'required_tools: ' + sk.required_tools.join(', ')));
            }

            const previewPre = el('pre', {
              style: 'display:none;margin-top:8px;max-height:220px;overflow:auto;white-space:pre-wrap;font-size:12px;',
            }, '');
            previewBtn.addEventListener('click', async () => {
              if (previewPre.style.display === 'block') {
                previewPre.style.display = 'none';
                previewBtn.textContent = t('roleSkillsPreview');
                return;
              }
              if (!previewPre.textContent) {
                const parts = sk.id.split('/');
                const sRes = await fetch('/api/skills/' + encodeURIComponent(parts[0]) + '/' + encodeURIComponent(parts[1]));
                if (sRes.ok) {
                  const sData = await sRes.json();
                  previewPre.textContent = (sData.skill && sData.skill.content) || '';
                } else {
                  previewPre.textContent = t('msgFailed');
                }
              }
              previewPre.style.display = 'block';
              previewBtn.textContent = t('roleSkillsHidePreview');
            });
            card.appendChild(previewPre);
            skillsBox.appendChild(card);
            skillCheckboxes.push({ id: sk.id, cb });
          }
        }

        const legacySkills = Array.from(boundSkillSet).filter((s) => !catalogIds.has(s));
        const legacySkillsInp = el('input', {
          type: 'text',
          value: legacySkills.join(', '),
          style: legacySkills.length > 0 ? 'margin-top:6px;' : 'display:none;',
          placeholder: 'skills/custom-check',
        });
        if (legacySkills.length > 0) {
          skillsBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:8px;' }, t('roleSkillsLegacyLabel')));
        }
        skillsBox.appendChild(legacySkillsInp);
        body.appendChild(skillsBox);

        const soulSec = el('div', { class: 'form-section' });
        soulSec.appendChild(el('div', { class: 'form-section-title' }, t('lblSoul')));
        const soulTa = el('textarea', { class: 'soul-editor' });
        soulTa.value = role
          ? role.soulContent
          : '# Role: Custom Worker\\n\\nYou are a focused local sub-agent inside KestrelDock.\\n\\n## Responsibilities\\n- Complete the requested task concisely and accurately.\\n\\n## Output Expectations\\nProvide a clear Markdown report with Summary, Sections, and Notes.';
        soulSec.appendChild(soulTa);
        body.appendChild(soulSec);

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
                permission_tier: permissionSel.value,
                tools: toolsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                mcp_tools: mcpToolsPayload,
                skills: Array.from(new Set([
                  ...skillCheckboxes.filter((item) => item.cb.checked).map((item) => item.id),
                  ...legacySkillsInp.value.split(',').map((s) => s.trim()).filter(Boolean),
                ])),
                timeout_seconds: Number.parseInt(timeoutInp.value, 10) || 240,
                max_turns: Number.parseInt(turnsInp.value, 10) || 4,
                queue_priority: Number.parseInt(queuePriorityInp.value, 10) || 0,
                max_concurrent_tasks: maxConcurrentInp.value.trim() === ''
                  ? null : Number.parseInt(maxConcurrentInp.value, 10),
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
    }`;
}
