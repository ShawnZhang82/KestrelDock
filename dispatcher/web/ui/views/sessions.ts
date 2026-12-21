/**
 * Phase 3 — First-Class Session & Conversation Management Hub UI module.
 * Provides Pinned / Daily / Project / Archived session lists, search & client filters,
 * conversational timeline with sanitized Markdown transcripts & artifacts,
 * in-session quick follow-up dispatch, and one-click Promote to Project.
 */

export function renderSessionsViewMarkup(): string {
  return `
      <main id="sessionsView" style="display:none;">
        <section class="sidebar">
          <div class="filters">
            <button id="newSessionBtn" type="button" class="primary">+ Session</button>
            <button id="refreshSessionsBtn" type="button">Refresh</button>
          </div>
          <div class="filters" style="padding-top:0;">
            <input id="sessionSearchInput" type="search" placeholder="Search sessions..." aria-label="Search sessions" />
            <select id="sessionFilterMode" aria-label="Session filter">
              <option value="active">Active</option>
              <option value="pinned">Pinned</option>
              <option value="session">Daily Sessions</option>
              <option value="project">Project Sessions</option>
              <option value="archived">Archived</option>
            </select>
          </div>
          <div class="task-list" id="sessionsList"><div class="empty">Open Sessions to load conversations.</div></div>
        </section>

        <section class="detail">
          <div class="detail-header">
            <div>
              <strong id="sessionDetailTitle">Session &amp; Conversation Hub</strong>
              <div class="run-id" id="sessionDetailSub">Manage daily sessions and project conversations, inspect transcripts &amp; outputs, continue tasks, or promote to a Project.</div>
            </div>
            <div id="sessionDetailActions" class="cp-actions"></div>
          </div>
          <div class="detail-body" id="sessionDetailBody">
            <div class="empty">Select a session on the left or create a new session.</div>
          </div>
        </section>
      </main>`;
}

export function renderSessionsClientScript(): string {
  return `
    // ---- Phase 3: First-Class Session & Conversation Hub ----
    const sessState = {
      sessions: [],
      selectedId: '',
      timeline: null,
      filterMode: 'active',
      query: '',
      banner: null,
    };

    async function fetchSessionsList() {
      try {
        const params = new URLSearchParams();
        if (sessState.filterMode === 'archived') params.set('archived', 'true');
        else params.set('archived', 'false');
        if (sessState.filterMode === 'pinned') params.set('pinned', 'true');
        if (sessState.filterMode === 'session' || sessState.filterMode === 'project') {
          params.set('work_mode', sessState.filterMode);
        }
        if (sessState.query.trim()) params.set('q', sessState.query.trim());
        const data = await kdkFetch('/api/sessions?' + params.toString());
        sessState.sessions = (data && data.sessions) || [];
        const cntEl = document.getElementById('cntSessions');
        if (cntEl) cntEl.textContent = String(sessState.sessions.length);
        renderSessionsList();
        if (sessState.selectedId) {
          const exists = sessState.sessions.some((s) => s.sessionId === sessState.selectedId);
          if (exists) await fetchSessionTimeline(sessState.selectedId);
          else {
            sessState.selectedId = '';
            sessState.timeline = null;
            renderSessionDetail();
          }
        } else {
          renderSessionDetail();
        }
      } catch (err) {
        sessState.banner = { kind: 'err', text: String(err.message || err) };
        renderSessionsList();
        renderSessionDetail();
      }
    }

    async function fetchSessionTimeline(sessionId) {
      sessState.selectedId = sessionId;
      try {
        sessState.timeline = await kdkFetch('/api/sessions/' + encodeURIComponent(sessionId) + '/timeline');
      } catch (err) {
        sessState.banner = { kind: 'err', text: String(err.message || err) };
        sessState.timeline = null;
      }
      renderSessionsList();
      renderSessionDetail();
    }

    function applySessionsStaticI18n() {
      const zh = state.lang === 'zh';
      const setT = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };
      setT('newSessionBtn', zh ? '+ 新建会话' : '+ Session');
      setT('refreshSessionsBtn', t('refresh'));
      const searchInp = document.getElementById('sessionSearchInput');
      if (searchInp) searchInp.placeholder = zh ? '搜索会话标题或 ID...' : 'Search sessions...';
      const filterSel = document.getElementById('sessionFilterMode');
      if (filterSel) {
        const prev = filterSel.value || sessState.filterMode;
        const labels = zh
          ? { active: '活跃会话', pinned: '已置顶', session: '日常会话', project: '项目会话', archived: '已归档' }
          : { active: 'Active', pinned: 'Pinned', session: 'Daily Sessions', project: 'Project Sessions', archived: 'Archived' };
        filterSel.replaceChildren(
          ...Object.entries(labels).map(([v, l]) => kdkEl('option', { value: v }, l))
        );
        filterSel.value = prev;
      }
      if (!sessState.timeline || !sessState.timeline.session) {
        setT('sessionDetailTitle', zh ? '会话与对话中心' : 'Session & Conversation Hub');
        setT('sessionDetailSub', zh ? '管理日常会话与项目对话，查看脱敏记录、产出物，并在会话内直接续跑或一键升级为项目。' : 'Manage daily sessions and project conversations, inspect transcripts & outputs, continue tasks, or promote to a Project.');
      }
    }

    function renderSessionsList() {
      const list = document.getElementById('sessionsList');
      if (!list) return;
      const zh = state.lang === 'zh';
      list.replaceChildren();
      if (!sessState.sessions.length) {
        list.appendChild(kdkEl('div', { class: 'empty' }, zh ? '暂无匹配会话，点击「+ 新建会话」开始。' : 'No matching sessions. Click + Session to start one.'));
        return;
      }
      for (const s of sessState.sessions) {
        const modeLabel = s.workMode === 'project' ? (zh ? '项目' : 'project') : (zh ? '日常' : 'session');
        const card = kdkEl('div', {
          class: 'task-item' + (sessState.selectedId === s.sessionId ? ' active' : ''),
          onclick: () => fetchSessionTimeline(s.sessionId),
        },
          kdkEl('div', { class: 'task-row' },
            kdkEl('strong', {}, (s.pinned ? '★ ' : '') + s.title),
            kdkEl('span', { class: 'badge ' + (s.workMode === 'project' ? 'accent' : '') }, modeLabel),
          ),
          kdkEl('div', { class: 'task-meta' },
            (s.clientId || 'web') + (zh ? ' · 轮次 ' : ' · turns: ') + s.taskCount + (s.projectId ? (zh ? ' · 项目 ' : ' · project: ') + s.projectId : ''),
          ),
        );
        list.appendChild(card);
      }
    }

    function renderSessionDetail() {
      const titleEl = document.getElementById('sessionDetailTitle');
      const subEl = document.getElementById('sessionDetailSub');
      const actionsEl = document.getElementById('sessionDetailActions');
      const bodyEl = document.getElementById('sessionDetailBody');
      if (!bodyEl || !actionsEl) return;
      const zh = state.lang === 'zh';
      actionsEl.replaceChildren();
      bodyEl.replaceChildren();

      if (sessState.banner) {
        bodyEl.appendChild(kdkBanner(sessState.banner.kind, sessState.banner.text));
      }

      if (!sessState.timeline || !sessState.timeline.session) {
        if (titleEl) titleEl.textContent = zh ? '会话与对话中心' : 'Session & Conversation Hub';
        if (subEl) subEl.textContent = zh ? '管理日常会话与项目对话，查看脱敏记录、产出物，并在会话内直接续跑或一键升级为项目。' : 'Manage daily sessions and project conversations, inspect transcripts & outputs, continue tasks, or promote to a Project.';
        bodyEl.appendChild(kdkEl('div', { class: 'empty' }, zh ? '请从左侧选择一个会话，或点击「+ 新建会话」创建。' : 'Select a session on the left or create a new session.'));
        return;
      }

      const s = sessState.timeline.session;
      const turns = sessState.timeline.turns || [];
      const modeLabel = s.workMode === 'project' ? (zh ? '项目' : 'project') : (zh ? '日常' : 'session');
      if (titleEl) titleEl.textContent = (s.pinned ? '★ ' : '') + s.title;
      if (subEl) {
        subEl.textContent = s.sessionId
          + (zh ? ' · 模式：' : ' · mode=') + modeLabel
          + (s.projectId ? (zh ? ' · 项目：' : ' · project=') + s.projectId : '')
          + (s.defaultNodeId ? (zh ? ' · 节点：' : ' · node=') + s.defaultNodeId : '');
      }

      actionsEl.appendChild(kdkEl('button', {
        type: 'button',
        onclick: async () => {
          const nextTitle = prompt(zh ? '重命名会话：' : 'Rename session:', s.title);
          if (!nextTitle || !nextTitle.trim()) return;
          await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: nextTitle.trim() }),
          });
          sessState.banner = { kind: 'ok', text: zh ? '已重命名会话。' : 'Renamed session.' };
          await fetchSessionsList();
        },
      }, zh ? '重命名' : 'Rename'));

      actionsEl.appendChild(kdkEl('button', {
        type: 'button',
        onclick: async () => {
          await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pinned: !s.pinned }),
          });
          await fetchSessionsList();
        },
      }, s.pinned ? (zh ? '取消置顶' : 'Unpin') : (zh ? '置顶' : 'Pin')));

      if (s.workMode !== 'project') {
        actionsEl.appendChild(kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: async () => {
            const projTitle = prompt(zh ? '升级为项目 — 请输入项目标题：' : 'Promote to Project — title:', s.title);
            if (!projTitle || !projTitle.trim()) return;
            try {
              const out = await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId) + '/promote', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: projTitle.trim() }),
              });
              sessState.banner = { kind: 'ok', text: (zh ? '已升级为项目：' : 'Promoted to project ') + (out.project && out.project.id) };
              await fetchSessionsList();
            } catch (err) {
              sessState.banner = { kind: 'err', text: String(err.message || err) };
              renderSessionDetail();
            }
          },
        }, zh ? '升级为项目' : 'Promote to Project'));
      }

      actionsEl.appendChild(kdkEl('button', {
        type: 'button',
        onclick: async () => {
          await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ archived: !s.archived }),
          });
          sessState.banner = { kind: 'info', text: s.archived ? (zh ? '已恢复会话。' : 'Restored session.') : (zh ? '已归档会话。' : 'Archived session.') };
          await fetchSessionsList();
        },
      }, s.archived ? (zh ? '恢复' : 'Unarchive') : (zh ? '归档' : 'Archive')));

      actionsEl.appendChild(kdkEl('button', {
        type: 'button',
        class: 'danger',
        onclick: async () => {
          const msg = zh
            ? ('确认删除会话索引「' + s.title + '」？（任务审计历史仍会保留）')
            : ('Delete session index "' + s.title + '"? (Task audit history is preserved.)');
          if (!confirm(msg)) return;
          await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId), { method: 'DELETE' });
          sessState.selectedId = '';
          sessState.timeline = null;
          sessState.banner = { kind: 'ok', text: zh ? '已删除会话。' : 'Deleted session.' };
          await fetchSessionsList();
        },
      }, zh ? '删除' : 'Delete'));

      if (!turns.length) {
        bodyEl.appendChild(kdkEl('div', { class: 'empty', style: 'margin-bottom:12px;' }, zh ? '此会话尚无任务轮次，可在下方直接派发第一条任务。' : 'No task turns in this session yet. Dispatch one below.'));
      } else {
        for (const turn of turns) {
          const msg = kdkEl('div', { class: 'session-msg' },
            kdkEl('div', { class: 'session-msg-head' },
              kdkEl('strong', {}, turn.role + ' · ' + turn.runId),
              kdkEl('span', { class: 'badge ' + (turn.status === 'succeeded' ? 'ok' : (turn.status === 'failed' ? 'err' : 'warn')) }, tMap('statusLabels', turn.status)),
            ),
            kdkEl('div', { style: 'font-size:13px;line-height:1.5;' }, turn.task),
          );
          if (Array.isArray(turn.artifacts) && turn.artifacts.length) {
            const chips = kdkEl('div', { class: 'cp-chip-row' });
            for (const a of turn.artifacts) {
              const name = (a && a.name) || 'artifact';
              chips.appendChild(kdkEl('a', {
                class: 'cp-chip',
                href: '/api/tasks/' + encodeURIComponent(turn.runId) + '/artifacts/' + encodeURIComponent(name) + '/download',
                target: '_blank',
                rel: 'noopener',
              }, '📎 ' + name));
            }
            msg.appendChild(chips);
          }
          if (turn.transcript) {
            const det = kdkEl('details', { style: 'margin-top:8px;' },
              kdkEl('summary', { style: 'cursor:pointer;font-size:12px;color:var(--muted);' }, zh ? '查看脱敏对话记录 (Markdown)' : 'View sanitized transcript (Markdown)'),
              kdkEl('pre', { class: 'session-transcript' }, turn.transcript),
            );
            msg.appendChild(det);
          }
          bodyEl.appendChild(msg);
        }
      }

      const roleSel = kdkEl('select', { id: 'sessDispRole' });
      const allRoles = collectCanonicalRolesForAgentStudio();
      for (const r of (allRoles.length ? allRoles : ['general/tool_runner', 'coding/scout'])) {
        roleSel.appendChild(kdkEl('option', { value: r }, r));
      }
      const nodeInp = kdkEl('input', { id: 'sessDispNode', type: 'text', value: s.defaultNodeId || 'local', placeholder: 'local / auto / node_id' });
      const taskInp = kdkEl('textarea', { id: 'sessDispTask', rows: 3, placeholder: zh ? '在此会话中继续派发新任务...' : 'Continue with a follow-up task in this session...' });
      bodyEl.appendChild(kdkEl('div', { class: 'session-compose' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'sessDispRole' }, zh ? '执行角色' : 'Role'), roleSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'sessDispNode' }, zh ? '目标算力节点' : 'Target Node'), nodeInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', { for: 'sessDispTask' }, zh ? '续跑任务指令' : 'Follow-up Task'), taskInp),
        kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            onclick: async () => {
              const text = taskInp.value.trim();
              if (!text) return;
              try {
                const out = await kdkFetch('/api/sessions/' + encodeURIComponent(s.sessionId) + '/dispatch', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    role: roleSel.value,
                    task: text,
                    target_node: nodeInp.value.trim() || 'local',
                  }),
                });
                sessState.banner = { kind: 'ok', text: (zh ? '已在会话内派发任务：' : 'Dispatched inside session: ') + (out.task && out.task.run_id) };
                await fetchSessionTimeline(s.sessionId);
              } catch (err) {
                sessState.banner = { kind: 'err', text: String(err.message || err) };
                renderSessionDetail();
              }
            },
          }, zh ? '▶ 在会话内派发任务' : '▶ Dispatch in Session'),
        ),
      ));
    }

    document.getElementById('newSessionBtn').addEventListener('click', async () => {
      const zh = state.lang === 'zh';
      const defaultTitle = (zh ? '日常会话 ' : 'Daily Session ') + new Date().toISOString().slice(0, 10);
      const title = prompt(zh ? '新建会话标题：' : 'New session title:', defaultTitle);
      if (!title || !title.trim()) return;
      try {
        const res = await kdkFetch('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: title.trim(), work_mode: 'session', client_id: 'web' }),
        });
        sessState.banner = { kind: 'ok', text: (zh ? '已创建会话：' : 'Created session ') + res.session.sessionId };
        await fetchSessionsList();
        await fetchSessionTimeline(res.session.sessionId);
      } catch (err) {
        sessState.banner = { kind: 'err', text: String(err.message || err) };
        renderSessionDetail();
      }
    });
    document.getElementById('refreshSessionsBtn').addEventListener('click', fetchSessionsList);
    document.getElementById('sessionFilterMode').addEventListener('change', (ev) => {
      sessState.filterMode = ev.target.value;
      fetchSessionsList();
    });
    document.getElementById('sessionSearchInput').addEventListener('input', (ev) => {
      sessState.query = ev.target.value;
      fetchSessionsList();
    });
  `;
}
