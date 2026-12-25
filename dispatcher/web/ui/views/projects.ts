/**
 * Modular Dashboard View — Project Directories (managed & attached workspaces).
 */

export function renderProjectsViewMarkup(): string {
  return `
      <main id="projectsView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newProjectBtn" class="primary">+ Project</button>
            <button id="attachProjectBtn">+ Attach Dir</button>
            <button id="toggleArchivedProjectsBtn">Archived</button>
            <button id="refreshProjectsBtn">Refresh</button>
          </div>
          <div class="task-list" id="projectsList"><div class="empty">Loading projects...</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="projectEditorTitle">Project Directories</strong>
              <div class="run-id" id="projectEditorSub">Create managed projects in ~/.kestreldock/projects/ or attach existing directories, browse outputs, and delete/archive projects.</div>
            </div>
            <div id="projectEditorActions" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
          </div>
          <div class="detail-body" id="projectEditorBody">
            <div class="empty">Select a project on the left, or click "+ Project" / "+ Attach Dir".</div>
          </div>
        </section>
      </main>`;
}

export function renderProjectsClientScript(): string {
  return `
    async function fetchProjects() {
      const res = await fetch('/api/projects?all=1');
      if (res.ok) {
        state.projectsData = await res.json();
        updateNavCounts();
        renderProjectsList();
        if (state.selectedProjectId && state.projectFormMode === 'view') {
          await loadProjectDetail(state.selectedProjectId);
        } else {
          renderProjectEditor();
        }
      }
    }

    async function loadProjectDetail(projectId) {
      const res = await fetch('/api/projects/' + encodeURIComponent(projectId));
      if (res.ok) {
        const data = await res.json();
        state.selectedProjectDetail = data.project;
      } else {
        state.selectedProjectDetail = null;
      }
      renderProjectEditor();
    }

    function renderProjectsList() {
      const list = document.getElementById('projectsList');
      if (!list) return;
      list.replaceChildren();
      const allProjects = state.projectsData.projects || [];
      const visible = state.showArchivedProjects
        ? allProjects
        : allProjects.filter((p) => !p.archived);
      const toggleBtn = document.getElementById('toggleArchivedProjectsBtn');
      if (toggleBtn) {
        toggleBtn.textContent = state.showArchivedProjects ? t('hideArchivedBtn') : t('showArchivedBtn');
        toggleBtn.classList.toggle('active', state.showArchivedProjects);
      }

      if (visible.length === 0) {
        list.appendChild(el('div', { class: 'empty' }, t('projectsEmptyList')));
        return;
      }

      for (const p of visible) {
        const card = el('div', {
          class: 'task-item' + (p.id === state.selectedProjectId && state.projectFormMode === 'view' ? ' active' : ''),
          onclick: async () => {
            state.selectedProjectId = p.id;
            state.projectFormMode = 'view';
            state.projectBanner = null;
            renderProjectsList();
            await loadProjectDetail(p.id);
          },
        });
        const head = el('div', { class: 'task-head' });
        head.appendChild(el('strong', {}, p.title || p.id));
        const badges = el('div', { style: 'display:flex;gap:4px;align-items:center;flex-wrap:wrap;' });
        badges.appendChild(
          el('span', { class: 'badge ' + (p.mode === 'managed' ? 'accent' : 'purple') }, p.mode === 'managed' ? t('projModeManaged') : t('projModeAttached'))
        );
        if (p.archived) {
          badges.appendChild(el('span', { class: 'badge warn' }, t('projArchived')));
        }
        head.appendChild(badges);
        card.appendChild(head);
        card.appendChild(el('div', { class: 'run-id' }, p.id + ' · ' + t('projKvNode') + ': ' + p.node_id));
        card.appendChild(el('div', { class: 'task-summary' }, p.root_path));
        list.appendChild(card);
      }
    }

    function buildProjectNodeOptions(sel, selectedVal) {
      const localId = state.projectsData.local_node_id || 'local';
      sel.appendChild(el('option', { value: localId }, localId + ' (' + t('projLocalTag') + ')'));
      for (const n of state.nodesData.nodes || []) {
        if (n.enabled && n.id !== localId) {
          sel.appendChild(el('option', { value: n.id }, n.id + ' (' + (n.online ? t('statusOnline') : t('statusOffline')) + ')'));
        }
      }
      if (selectedVal) sel.value = selectedVal;
    }

    function renderProjectEditor() {
      const titleEl = document.getElementById('projectEditorTitle');
      const subEl = document.getElementById('projectEditorSub');
      const actionsEl = document.getElementById('projectEditorActions');
      const body = document.getElementById('projectEditorBody');
      if (!body) return;
      actionsEl.replaceChildren();
      body.replaceChildren();

      if (state.projectBanner) {
        body.appendChild(
          el('div', { class: 'banner ' + (state.projectBanner.ok ? 'ok' : 'err') }, state.projectBanner.text)
        );
      }

      const defaultDir = state.projectsData.projects_dir || '~/.kestreldock/projects';
      if (state.projectFormMode === 'none') {
        titleEl.textContent = t('projectsManagerTitle');
        subEl.textContent = t('projectsManagerSub', { dir: defaultDir });
        body.appendChild(el('div', { class: 'empty' }, t('projectsEmptyEditor')));
        return;
      }

      if (state.projectFormMode === 'new' || state.projectFormMode === 'attach') {
        const isAttach = state.projectFormMode === 'attach';
        titleEl.textContent = isAttach ? t('projectAttachTitle') : t('projectCreateTitle');
        subEl.textContent = t('projectsManagerSub', { dir: defaultDir });

        const sec = el('div', { class: 'form-section' });
        sec.appendChild(el('div', { class: 'form-section-title' }, t('secBasicInfo')));
        const grid = el('div', { class: 'form-grid' });
        const mkField = (label, node, fullWidth = false) => {
          const d = el('div', { class: 'field' + (fullWidth ? ' field-full' : '') });
          d.appendChild(el('label', {}, label));
          d.appendChild(node);
          grid.appendChild(d);
          return node;
        };

        const pathInp = mkField(
          isAttach ? t('lblProjAttachPath') : t('lblProjPath'),
          el('input', {
            type: 'text',
            placeholder: isAttach ? '/Volumes/Data/Workspace/my-project' : '',
          }),
          true
        );
        const titleInp = mkField(
          t('lblProjTitle'),
          el('input', { type: 'text', placeholder: isAttach ? t('projTitlePlaceholderAttach') : t('projTitlePlaceholderNew') })
        );
        const idInp = mkField(
          t('lblProjId'),
          el('input', { type: 'text', placeholder: 'spring-launch' })
        );
        const nodeSel = el('select', {});
        buildProjectNodeOptions(nodeSel);
        mkField(t('lblProjNode'), nodeSel);

        let gitSel = null;
        if (!isAttach) {
          gitSel = el('select', {});
          gitSel.appendChild(el('option', { value: 'false' }, t('boolNo')));
          gitSel.appendChild(el('option', { value: 'true' }, t('boolYes')));
          mkField(t('lblProjGitInit'), gitSel);
        }

        const descInp = mkField(
          t('lblDescription'),
          el('input', { type: 'text', placeholder: t('projDescPlaceholder') }),
          true
        );

        sec.appendChild(grid);
        body.appendChild(sec);

        actionsEl.appendChild(
          el('button', {
            class: 'primary',
            onclick: async () => {
              const payload = {
                action: isAttach ? 'attach' : 'create',
                id: idInp.value.trim() || undefined,
                title: titleInp.value.trim() || undefined,
                path: pathInp.value.trim() || undefined,
                description: descInp.value.trim(),
                node_id: nodeSel.value || undefined,
                ...(gitSel ? { git_init: gitSel.value === 'true' } : {}),
              };
              const res = await fetch('/api/projects', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json();
              if (!res.ok) {
                state.projectBanner = { ok: false, text: (data.error && data.error.message) || t('msgSaveFailed') };
                renderProjectEditor();
                return;
              }
              state.selectedProjectId = data.project.id;
              state.projectFormMode = 'view';
              state.projectBanner = {
                ok: true,
                text: isAttach
                  ? t('projAttachedMsg', { id: data.project.id })
                  : t('projCreatedMsg', { id: data.project.id }),
              };
              showToast(state.projectBanner.text, 'ok');
              await fetchProjects();
            },
          }, isAttach ? t('btnAttachProject') : t('btnCreateProject'))
        );
        return;
      }

      const proj = state.selectedProjectDetail;
      if (!proj) {
        body.appendChild(el('div', { class: 'empty' }, t('projectsEmptyEditor')));
        return;
      }

      titleEl.textContent = proj.title + ' (' + proj.id + ')';
      subEl.textContent = proj.root_path;

      const isLocal = !proj.node_id || proj.node_id === 'local' || proj.node_id === state.projectsData.local_node_id;
      const kv = el('div', { class: 'kv-grid' });
      const metaPairs = [
        [t('projKvMode'), proj.mode === 'managed' ? t('projModeManaged') : t('projModeAttached')],
        [t('projKvNode'), proj.node_id],
        [t('projKvStatus'), isLocal ? (proj.exists_locally ? t('projDirOk') : t('projDirMissing')) : t('projDirRemote')],
        [t('projKvCreated'), proj.created_at],
        [t('projKvActive'), proj.last_active_at],
      ];
      for (const [k, v] of metaPairs) {
        const box = el('div', { class: 'kv' });
        box.appendChild(el('div', { class: 'kv-label' }, k));
        box.appendChild(el('div', { class: 'kv-val' }, String(v || '-')));
        kv.appendChild(box);
      }
      body.appendChild(kv);

      const editGrid = el('div', { class: 'form-grid' });
      const titleField = el('div', { class: 'field' });
      titleField.appendChild(el('label', {}, t('lblProjTitle')));
      const editTitleInp = el('input', { type: 'text', value: proj.title || '' });
      titleField.appendChild(editTitleInp);
      editGrid.appendChild(titleField);

      const descField = el('div', { class: 'field' });
      descField.appendChild(el('label', {}, t('lblDescription')));
      const editDescInp = el('input', { type: 'text', value: proj.description || '' });
      descField.appendChild(editDescInp);
      editGrid.appendChild(descField);
      body.appendChild(editGrid);

      actionsEl.appendChild(
        el('button', {
          class: 'primary',
          onclick: async () => {
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title: editTitleInp.value.trim(),
                description: editDescInp.value.trim(),
              }),
            });
            const data = await res.json();
            if (!res.ok) {
              state.projectBanner = { ok: false, text: (data.error && data.error.message) || t('msgSaveFailed') };
              renderProjectEditor();
              return;
            }
            state.projectBanner = { ok: true, text: t('projUpdatedMsg', { id: proj.id }) };
            showToast(state.projectBanner.text, 'ok');
            await fetchProjects();
          },
        }, t('btnSaveProject'))
      );

      if (!proj.archived) {
        actionsEl.appendChild(
          el('button', {
            class: 'ok-btn',
            onclick: () => openDispatchDialog(proj.id),
          }, t('btnDispatchInProject'))
        );
      }

      actionsEl.appendChild(
        el('button', {
          onclick: async () => {
            const nextArchived = !proj.archived;
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ archived: nextArchived }),
            });
            if (res.ok) {
              const msg = nextArchived
                ? t('projArchivedMsg', { id: proj.id })
                : t('projRestoredMsg', { id: proj.id });
              state.projectBanner = { ok: true, text: msg };
              showToast(msg, 'ok');
              await fetchProjects();
            }
          },
        }, proj.archived ? t('btnUnarchiveProject') : t('btnArchiveProject'))
      );

      actionsEl.appendChild(
        el('button', {
          class: 'danger',
          onclick: async () => {
            if (!confirm(t('confirmUnregisterProj', { id: proj.id }))) return;
            const res = await fetch('/api/projects/' + encodeURIComponent(proj.id), { method: 'DELETE' });
            if (res.ok) {
              const msg = t('projRemovedMsg', { id: proj.id });
              state.selectedProjectId = null;
              state.selectedProjectDetail = null;
              state.projectFormMode = 'none';
              state.projectBanner = { ok: true, text: msg };
              showToast(msg, 'ok');
              await fetchProjects();
            }
          },
        }, proj.mode === 'managed' ? t('btnRemoveProject') : t('btnDetachProject'))
      );

      if (proj.mode === 'managed' && isLocal) {
        actionsEl.appendChild(
          el('button', {
            class: 'danger',
            onclick: async () => {
              if (!confirm(t('confirmDeleteProjFiles', { id: proj.id, path: proj.root_path }))) return;
              const res = await fetch('/api/projects/' + encodeURIComponent(proj.id) + '?delete_files=1', {
                method: 'DELETE',
              });
              if (res.ok) {
                const msg = t('projRemovedFilesMsg', { id: proj.id });
                state.selectedProjectId = null;
                state.selectedProjectDetail = null;
                state.projectFormMode = 'none';
                state.projectBanner = { ok: true, text: msg };
                showToast(msg, 'ok');
                await fetchProjects();
              }
            },
          }, t('btnDeleteProjectFiles'))
        );
      }

      // Outputs section
      const outputs = proj.output_files || [];
      const outBox = el('div', { class: 'mcp-bind-box' });
      outBox.appendChild(el('strong', {}, t('projOutputsTitle', { count: outputs.length })));
      if (outputs.length === 0) {
        outBox.appendChild(el('div', { class: 'run-id', style: 'margin-top:6px;' }, t('projNoOutputs')));
      } else {
        const grid = el('div', { class: 'mcp-tool-list' });
        for (const f of outputs) {
          const item = el('div', { class: 'mcp-tool-item' });
          item.appendChild(el('div', { class: 'mcp-tool-name' }, f.name));
          item.appendChild(el('div', { class: 'mcp-tool-desc' }, f.size + ' B · ' + f.mtime));
          grid.appendChild(item);
        }
        outBox.appendChild(grid);
      }
      body.appendChild(outBox);

      // PROJECT.md context section
      body.appendChild(el('strong', {}, t('projContextTitle')));
      body.appendChild(el('pre', {}, proj.context_markdown || t('projNoContext')));
    }`;
}
