/**
 * P38 — Web Dashboard Internal Agent Command Center, Collaborative Workgroups (Teams) & Multi-Team Arena.
 * Strict DOM construction via kdkEl/el/textContent (zero innerHTML with untrusted data).
 */

export function renderCommandCenterViewMarkup(): string {
  return `
      <main id="commandView" class="workspace-grid" style="display:none;grid-template-columns:300px 1fr;gap:14px;">
        <section class="panel" style="display:flex;flex-direction:column;min-height:0;">
          <div class="panel-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border);">
            <h2 id="commandSidebarTitle" style="margin:0;font-size:15px;">Agent Command Center</h2>
            <button id="refreshCommandBtn" type="button">↻</button>
          </div>
          <div id="commandModeTabs" style="display:flex;gap:4px;padding:8px;border-bottom:1px solid var(--border);flex-wrap:wrap;">
            <button id="cmdTabChat" type="button" class="tab active">💬 Chat</button>
            <button id="cmdTabTeams" type="button" class="tab">👥 Teams</button>
            <button id="cmdTabArena" type="button" class="tab">🏆 Arena</button>
          </div>
          <div id="commandSidebarBody" class="list-scroll" style="flex:1;overflow:auto;padding:8px;"></div>
        </section>

        <section class="panel" style="display:flex;flex-direction:column;min-height:0;overflow:hidden;">
          <div class="panel-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border);">
            <h2 id="commandMainTitle" style="margin:0;font-size:15px;">Agent &amp; Team Console</h2>
            <div id="commandMainActions" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
          </div>
          <div id="commandBanner" style="padding:0 12px;"></div>
          <div id="commandMainBody" style="flex:1;min-height:0;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:12px;"></div>
        </section>
      </main>
  `;
}

export function renderCommandCenterClientScript(): string {
  return `
    const cmdState = {
      subMode: 'chat', // 'chat' | 'teams' | 'arena'
      teams: [],
      teamRuns: [],
      threads: [],
      activeThreadId: null,
      activeMessages: [],
      selectedTeamId: null,
      teamFormMode: 'edit', // 'new' | 'edit'
      teamDraft: null,
      selectedArenaRunId: null,
      chatTargetKind: 'agent', // 'agent' | 'team' | 'arena'
      chatTargetId: '',
      chatArenaTeamIds: [],
      chatJudgeRoleId: 'coding/reviewer',
      chatTargetNode: 'auto',
      chatAllowDelegation: false,
      chatSending: false,
      arenaSelectedTeamIds: [],
      arenaJudgeRoleId: 'coding/reviewer',
      arenaRubricText: 'Correctness & completeness\\nDepth & edge-case coverage\\nClarity & actionability',
      arenaRunning: false,
      banner: null,
    };

    function openCommandCenterWithTarget(kind, targetId) {
      cmdState.subMode = 'chat';
      cmdState.activeThreadId = null;
      cmdState.activeMessages = [];
      cmdState.chatTargetKind = kind || 'agent';
      if (kind === 'arena' && Array.isArray(targetId)) {
        cmdState.chatArenaTeamIds = [...targetId];
      } else {
        cmdState.chatTargetId = targetId || '';
      }
      cmdState.banner = null;
      switchView('command');
    }

    function collectCommandAgentOptions() {
      const opts = [];
      const seen = new Set();
      const custom = (state.agentsCatalog || []).filter(
        (a) => a && a.id && !String(a.id).startsWith('builtin:') && !String(a.id).startsWith('role:'),
      );
      for (const a of custom) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        const styleTag = a.reasoning_style ? (' [' + a.reasoning_style + ']') : '';
        opts.push({ value: a.id, label: 'Agent: ' + a.id + ' (' + (a.role || '') + ')' + styleTag });
      }
      const groups = (state.groupsData && state.groupsData.groups) || [];
      for (const g of groups) {
        for (const r of (g.roles || [])) {
          const rid = r.id || r.name;
          if (!rid || seen.has(rid)) continue;
          seen.add(rid);
          opts.push({ value: rid, label: 'Role: ' + rid });
        }
      }
      for (const a of (state.agentsCatalog || [])) {
        const rid = a && a.role;
        if (!rid || !String(rid).includes('/') || seen.has(rid)) continue;
        seen.add(rid);
        opts.push({ value: rid, label: 'Role: ' + rid });
      }
      if (opts.length === 0) {
        opts.push({ value: 'coding/reviewer', label: 'Role: coding/reviewer' });
        opts.push({ value: 'copywriting/drafter', label: 'Role: copywriting/drafter' });
        opts.push({ value: 'general/researcher', label: 'Role: general/researcher' });
      }
      return opts;
    }

    async function fetchCommandCenterAll() {
      try {
        const [teamsRes, threadsRes, runsRes] = await Promise.all([
          kdkFetch('/api/teams').catch(() => ({ teams: [] })),
          kdkFetch('/api/agent-chat/threads').catch(() => ({ threads: [] })),
          kdkFetch('/api/team-runs?limit=30').catch(() => ({ runs: [] })),
        ]);
        cmdState.teams = Array.isArray(teamsRes.teams) ? teamsRes.teams : [];
        cmdState.threads = Array.isArray(threadsRes.threads) ? threadsRes.threads : [];
        cmdState.teamRuns = Array.isArray(runsRes.runs) ? runsRes.runs : [];
        const cntEl = document.getElementById('cntCommand');
        if (cntEl) cntEl.textContent = String(cmdState.teams.length);
        if (!cmdState.chatTargetId) {
          const agentOpts = collectCommandAgentOptions();
          if (agentOpts.length > 0) cmdState.chatTargetId = agentOpts[0].value;
        }
        if (cmdState.activeThreadId) {
          await fetchCommandThreadMessages(cmdState.activeThreadId);
        }
        renderCommandCenterView();
      } catch (err) {
        cmdState.banner = { kind: 'err', text: String(err && err.message || err) };
        renderCommandCenterView();
      }
    }

    async function fetchCommandThreadMessages(threadId) {
      if (!threadId) {
        cmdState.activeMessages = [];
        return;
      }
      try {
        const data = await kdkFetch('/api/agent-chat/threads/' + encodeURIComponent(threadId));
        cmdState.activeMessages = Array.isArray(data.messages) ? data.messages : [];
      } catch {
        cmdState.activeMessages = [];
      }
    }

    function createEmptyTeamDraft() {
      const agentOpts = collectCommandAgentOptions();
      const firstVal = agentOpts[0] ? agentOpts[0].value : 'coding/reviewer';
      const secondVal = agentOpts[1] ? agentOpts[1].value : 'copywriting/drafter';
      return {
        teamId: '',
        name: '',
        description: '',
        coordinationMode: 'collaborative',
        leadRoleId: 'coding/reviewer',
        sharedInstructions: '',
        members: [
          { memberId: 'm1', agentId: '', roleId: firstVal, label: 'Member 1', responsibility: 'Primary analysis & draft', personaHint: '' },
          { memberId: 'm2', agentId: '', roleId: secondVal, label: 'Member 2', responsibility: 'Verification & refinement', personaHint: '' },
        ],
      };
    }

    function renderArenaComparisonBlock(teamRun, onUpdated) {
      const zh = state.lang === 'zh';
      const wrap = kdkEl('div', { style: 'display:flex;flex-direction:column;gap:10px;margin-top:8px;' });
      const verdict = teamRun.judgeVerdict || null;
      const winnerId = teamRun.humanWinnerTeamId || (verdict && verdict.winnerTeamId) || null;

      if (verdict) {
        const badgeText = verdict.judgedBy === 'human_operator'
          ? (zh ? '人工裁定胜出' : 'Human Pick')
          : verdict.judgedBy === 'judge_agent'
            ? (zh ? '裁判 Agent 裁定' : 'Judge Agent')
            : (zh ? '综合评分领先' : 'Auto Score');
        wrap.appendChild(kdkEl('div', {
          class: 'wf-stage-card',
          style: 'border-color:var(--accent);background:var(--surface-alt, rgba(37,99,235,0.06));',
        },
          kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:4px;' },
            kdkEl('strong', {}, '🏆 ' + (verdict.winnerTeamName || verdict.winnerTeamId || 'Winner')),
            kdkEl('span', { class: 'badge ok' }, badgeText),
          ),
          kdkEl('div', { style: 'font-size:12px;color:var(--muted);white-space:pre-wrap;' }, verdict.rationale || ''),
        ));
      }

      const grid = kdkEl('div', {
        style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;',
      });

      const teamIds = Array.isArray(teamRun.teamIds) ? teamRun.teamIds : Object.keys(teamRun.results || {});
      for (const tid of teamIds) {
        const outcome = teamRun.results && teamRun.results[tid];
        if (!outcome) continue;
        const isWinner = winnerId === tid;
        const score = verdict && verdict.scoresByTeamId && verdict.scoresByTeamId[tid] !== undefined
          ? verdict.scoresByTeamId[tid]
          : null;

        const card = kdkEl('div', {
          class: 'wf-stage-card',
          style: isWinner ? 'border:2px solid var(--accent);' : '',
        });
        card.appendChild(kdkEl('div', { class: 'cp-card-title', style: 'margin-bottom:4px;' },
          kdkEl('strong', {}, (isWinner ? '🏆 ' : '') + (outcome.teamName || tid)),
          kdkEl('div', { style: 'display:flex;gap:4px;align-items:center;' },
            score !== null ? kdkEl('span', { class: 'badge accent' }, score + '/100') : null,
            kdkEl('span', { class: 'badge ' + (outcome.status === 'succeeded' ? 'ok' : outcome.status === 'partial' ? 'warn' : 'err') }, outcome.status),
          ),
        ));
        card.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-bottom:6px;' },
          outcome.coordinationMode + ' · ' + Math.round((outcome.durationMs || 0) / 100) / 10 + 's · ' + ((outcome.memberResults || []).length) + (zh ? ' 名成员' : ' members'),
        ));
        card.appendChild(kdkEl('pre', {
          class: 'session-transcript',
          style: 'max-height:220px;margin:0 0 8px 0;white-space:pre-wrap;font-size:12px;',
        }, outcome.finalSummary || ''));

        if (Array.isArray(outcome.memberResults) && outcome.memberResults.length > 0) {
          const det = kdkEl('details', { style: 'margin-bottom:8px;font-size:12px;' },
            kdkEl('summary', { style: 'cursor:pointer;color:var(--muted);' }, zh ? ('展开团队成员协作明细 (' + outcome.memberResults.length + ')') : ('Member traces (' + outcome.memberResults.length + ')')),
          );
          for (const m of outcome.memberResults) {
            det.appendChild(kdkEl('div', { style: 'padding:6px 0;border-top:1px solid var(--border);' },
              kdkEl('div', { style: 'font-weight:600;' }, (m.label || m.roleId) + ' [' + m.status + ']'),
              kdkEl('div', { style: 'color:var(--muted);white-space:pre-wrap;margin-top:2px;' }, String(m.summary || '').slice(0, 500)),
            ));
          }
          card.appendChild(det);
        }

        if (teamRun.teamRunId) {
          card.appendChild(kdkEl('button', {
            type: 'button',
            class: isWinner ? 'primary' : '',
            onclick: async () => {
              try {
                const note = prompt(zh ? '可选：填写选择该团队获胜的原因：' : 'Optional note for picking this team:', '') || '';
                await kdkFetch('/api/team-runs/' + encodeURIComponent(teamRun.teamRunId) + '/pick-winner', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ winner_team_id: tid, note }),
                });
                cmdState.banner = { kind: 'ok', text: (zh ? '已选定获胜团队：' : 'Selected winner: ') + (outcome.teamName || tid) };
                if (typeof onUpdated === 'function') await onUpdated();
              } catch (err) {
                cmdState.banner = { kind: 'err', text: String(err && err.message || err) };
                renderCommandCenterView();
              }
            },
          }, isWinner ? (zh ? '🏆 当前最佳团队' : '🏆 Current Winner') : (zh ? '选为最佳团队' : 'Pick as Winner')));
        }
        grid.appendChild(card);
      }

      wrap.appendChild(grid);
      return wrap;
    }

    function renderCommandCenterView() {
      const zh = state.lang === 'zh';
      const sideTitle = document.getElementById('commandSidebarTitle');
      const mainTitle = document.getElementById('commandMainTitle');
      const mainActions = document.getElementById('commandMainActions');
      const sideBody = document.getElementById('commandSidebarBody');
      const mainBody = document.getElementById('commandMainBody');
      const bannerEl = document.getElementById('commandBanner');
      if (!sideBody || !mainBody || !mainActions || !bannerEl) return;

      if (sideTitle) sideTitle.textContent = zh ? 'Agent 指挥台' : 'Agent Command Center';
      const tChat = document.getElementById('cmdTabChat');
      const tTeams = document.getElementById('cmdTabTeams');
      const tArena = document.getElementById('cmdTabArena');
      if (tChat) { tChat.textContent = zh ? '💬 对话控制台' : '💬 Chat'; tChat.classList.toggle('active', cmdState.subMode === 'chat'); }
      if (tTeams) { tTeams.textContent = zh ? '👥 工作组' : '👥 Teams'; tTeams.classList.toggle('active', cmdState.subMode === 'teams'); }
      if (tArena) { tArena.textContent = zh ? '🏆 团队 PK' : '🏆 Arena'; tArena.classList.toggle('active', cmdState.subMode === 'arena'); }

      bannerEl.replaceChildren();
      if (cmdState.banner) {
        bannerEl.appendChild(kdkBanner(cmdState.banner.kind, cmdState.banner.text));
      }

      sideBody.replaceChildren();
      mainActions.replaceChildren();
      mainBody.replaceChildren();

      if (cmdState.subMode === 'chat') {
        renderCommandChatPanel(sideBody, mainTitle, mainActions, mainBody, zh);
      } else if (cmdState.subMode === 'teams') {
        renderCommandTeamsPanel(sideBody, mainTitle, mainActions, mainBody, zh);
      } else {
        renderCommandArenaPanel(sideBody, mainTitle, mainActions, mainBody, zh);
      }
    }

    function renderCommandChatPanel(sideBody, mainTitle, mainActions, mainBody, zh) {
      if (mainTitle) mainTitle.textContent = zh ? '与 Agent / 工作组对话并派发任务' : 'Chat & Task Console (Agent / Team / Arena)';

      // Sidebar: New Chat + Thread list
      sideBody.appendChild(kdkEl('button', {
        type: 'button',
        class: 'primary',
        style: 'width:100%;margin-bottom:8px;',
        onclick: () => {
          cmdState.activeThreadId = null;
          cmdState.activeMessages = [];
          cmdState.banner = null;
          renderCommandCenterView();
        },
      }, zh ? '+ 新建对话' : '+ New Conversation'));

      if (cmdState.threads.length === 0) {
        sideBody.appendChild(kdkEl('div', { class: 'run-id', style: 'padding:10px;' }, zh ? '暂无对话记录，在右侧选择 Agent 或工作组即可开始对话。' : 'No chat threads yet. Pick an Agent or Team on the right to start.'));
      } else {
        for (const th of cmdState.threads) {
          const active = th.threadId === cmdState.activeThreadId;
          const item = kdkEl('div', {
            class: 'list-item' + (active ? ' active' : ''),
            style: 'padding:8px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;cursor:pointer;',
            onclick: async () => {
              cmdState.activeThreadId = th.threadId;
              cmdState.chatTargetKind = th.targetKind;
              if (th.targetKind === 'arena') {
                cmdState.chatArenaTeamIds = String(th.targetId || '').split(',').filter(Boolean);
              } else {
                cmdState.chatTargetId = th.targetId;
              }
              await fetchCommandThreadMessages(th.threadId);
              renderCommandCenterView();
            },
          });
          const head = kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:4px;' },
            kdkEl('strong', { style: 'font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, th.title),
            kdkEl('span', { class: 'badge accent' }, th.targetKind),
          );
          item.appendChild(head);
          item.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, th.lastMessagePreview || th.targetId));
          sideBody.appendChild(item);
        }
      }

      // Main Actions
      mainActions.appendChild(kdkEl('button', {
        type: 'button',
        onclick: () => {
          state.agentsSubView = 'studio';
          switchView('agents');
        },
      }, zh ? '⚙️ 创建/编辑 Agent' : '⚙️ Edit Agents'));
      mainActions.appendChild(kdkEl('button', {
        type: 'button',
        onclick: () => {
          cmdState.subMode = 'teams';
          renderCommandCenterView();
        },
      }, zh ? '👥 管理工作组' : '👥 Manage Teams'));
      if (cmdState.activeThreadId) {
        mainActions.appendChild(kdkEl('button', {
          type: 'button',
          class: 'danger',
          onclick: async () => {
            await kdkFetch('/api/agent-chat/threads/' + encodeURIComponent(cmdState.activeThreadId), { method: 'DELETE' });
            cmdState.activeThreadId = null;
            cmdState.activeMessages = [];
            await fetchCommandCenterAll();
          },
        }, zh ? '删除对话' : 'Delete Thread'));
      }

      // Target selector bar
      const bar = kdkEl('div', {
        class: 'cp-card',
        style: 'padding:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;',
      });

      const kindSel = kdkEl('select', { style: 'width:auto;' },
        kdkEl('option', { value: 'agent' }, zh ? '🤖 单个 Agent / 角色' : '🤖 Single Agent / Role'),
        kdkEl('option', { value: 'team' }, zh ? '👥 协同工作组' : '👥 Workgroup Team'),
        kdkEl('option', { value: 'arena' }, zh ? '🏆 多团队赛马 PK' : '🏆 Multi-Team Arena'),
      );
      kindSel.value = cmdState.chatTargetKind;
      kindSel.addEventListener('change', () => {
        cmdState.chatTargetKind = kindSel.value;
        if (cmdState.chatTargetKind === 'team' && cmdState.teams.length > 0 && !cmdState.teams.some((t) => t.teamId === cmdState.chatTargetId)) {
          cmdState.chatTargetId = cmdState.teams[0].teamId;
        } else if (cmdState.chatTargetKind === 'agent') {
          const opts = collectCommandAgentOptions();
          if (opts.length > 0 && !opts.some((o) => o.value === cmdState.chatTargetId)) {
            cmdState.chatTargetId = opts[0].value;
          }
        }
        renderCommandCenterView();
      });
      bar.appendChild(kindSel);

      if (cmdState.chatTargetKind === 'agent') {
        const agentOpts = collectCommandAgentOptions();
        const targetSel = kdkEl('select', { style: 'min-width:220px;flex:1;' });
        for (const o of agentOpts) {
          const opt = kdkEl('option', { value: o.value }, o.label);
          if (o.value === cmdState.chatTargetId) opt.selected = true;
          targetSel.appendChild(opt);
        }
        targetSel.addEventListener('change', () => { cmdState.chatTargetId = targetSel.value; });
        bar.appendChild(targetSel);

        const delChk = kdkEl('input', { type: 'checkbox', checked: cmdState.chatAllowDelegation });
        delChk.addEventListener('change', () => { cmdState.chatAllowDelegation = delChk.checked; });
        bar.appendChild(kdkEl('label', { class: 'tool-check', style: 'margin:0;' }, delChk, zh ? '允许动态委派子任务' : 'Allow delegation'));
      } else if (cmdState.chatTargetKind === 'team') {
        if (cmdState.teams.length === 0) {
          bar.appendChild(kdkEl('span', { class: 'run-id' }, zh ? '尚无工作组，请先点「管理工作组」创建一个。' : 'No teams yet — create one in Teams tab.'));
        } else {
          const teamSel = kdkEl('select', { style: 'min-width:220px;flex:1;' });
          for (const tm of cmdState.teams) {
            const opt = kdkEl('option', { value: tm.teamId }, tm.name + ' (' + tm.coordinationMode + ' · ' + tm.members.length + (zh ? '人)' : ' members)'));
            if (tm.teamId === cmdState.chatTargetId) opt.selected = true;
            teamSel.appendChild(opt);
          }
          if (!cmdState.chatTargetId && cmdState.teams[0]) cmdState.chatTargetId = cmdState.teams[0].teamId;
          teamSel.addEventListener('change', () => { cmdState.chatTargetId = teamSel.value; });
          bar.appendChild(teamSel);
        }
      } else {
        // Arena multi-team picker
        if (cmdState.teams.length < 2) {
          bar.appendChild(kdkEl('span', { class: 'run-id' }, zh ? '多团队 PK 至少需要 2 个工作组，请先在「工作组」中创建。' : 'Create at least 2 teams first to run an Arena.'));
        } else {
          const chipWrap = kdkEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;flex:1;' });
          for (const tm of cmdState.teams) {
            const checked = cmdState.chatArenaTeamIds.includes(tm.teamId);
            const chk = kdkEl('input', { type: 'checkbox', checked });
            chk.addEventListener('change', () => {
              if (chk.checked) {
                if (!cmdState.chatArenaTeamIds.includes(tm.teamId)) cmdState.chatArenaTeamIds.push(tm.teamId);
              } else {
                cmdState.chatArenaTeamIds = cmdState.chatArenaTeamIds.filter((id) => id !== tm.teamId);
              }
            });
            chipWrap.appendChild(kdkEl('label', { class: 'tool-check', style: 'margin:0;' }, chk, tm.name));
          }
          bar.appendChild(chipWrap);
        }
      }

      // Compute node picker
      const nodeSel = kdkEl('select', { style: 'width:auto;' },
        kdkEl('option', { value: 'local' }, 'local'),
        kdkEl('option', { value: 'auto' }, 'auto'),
      );
      const nodes = (state.nodesList || []);
      for (const n of nodes) {
        if (n && n.id) nodeSel.appendChild(kdkEl('option', { value: n.id }, n.id));
      }
      nodeSel.value = cmdState.chatTargetNode || 'local';
      nodeSel.addEventListener('change', () => { cmdState.chatTargetNode = nodeSel.value; });
      bar.appendChild(nodeSel);
      mainBody.appendChild(bar);

      // Message stream
      const feed = kdkEl('div', {
        id: 'commandChatFeed',
        style: 'flex:1;min-height:240px;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:6px 2px;',
      });

      if (cmdState.activeMessages.length === 0) {
        feed.appendChild(kdkEl('div', { class: 'empty', style: 'padding:28px;' },
          zh
            ? '在此直接输入任务或对话内容。支持：① 向单个 Agent 连续对话与派发任务；② 让整个工作组协同完成复杂目标；③ 同时派发给多个团队 PK 并对比结果。'
            : 'Send a message or task below to chat with an Agent, orchestrate a collaborative Workgroup Team, or run a head-to-head Multi-Team Arena.',
        ));
      } else {
        for (const msg of cmdState.activeMessages) {
          const isUser = msg.senderRole === 'user';
          const bubble = kdkEl('div', {
            style: isUser
              ? 'align-self:flex-end;max-width:82%;padding:10px 14px;border-radius:12px;background:var(--accent);color:#fff;'
              : 'align-self:flex-start;width:100%;max-width:96%;padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--surface);',
          });
          const headRow = kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;font-size:11px;opacity:0.85;' },
            kdkEl('strong', {}, msg.senderLabel || msg.senderRole),
            kdkEl('span', {}, msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString() : ''),
          );
          bubble.appendChild(headRow);
          bubble.appendChild(kdkEl('div', { style: 'white-space:pre-wrap;font-size:13px;line-height:1.5;' }, msg.content));

          const meta = msg.metadata || {};
          if (!isUser && meta.taskRunId) {
            bubble.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:6px;' }, 'Task: ' + meta.taskRunId + ' · ' + (meta.status || '')));
          }
          if (!isUser && Array.isArray(meta.linkedWorkflows) && meta.linkedWorkflows.length > 0) {
            for (const lwf of meta.linkedWorkflows) {
              const wfCard = kdkEl('div', {
                style: 'margin-top:8px;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-soft);',
              });
              const statusText = String(lwf.status || 'running');
              const isAwaiting = statusText === 'awaiting_approval' && lwf.awaitingApprovalStage;
              wfCard.appendChild(kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' },
                kdkEl('div', { style: 'font-weight:600;font-size:12px;' },
                  '🔀 ' + (lwf.workflowId || 'workflow') + ' · ' + (lwf.runId || '')),
                kdkEl('span', { class: isAwaiting ? 'badge warn' : statusText === 'succeeded' ? 'badge ok' : 'badge' }, statusText),
              ));
              if (lwf.summary) {
                wfCard.appendChild(kdkEl('div', { class: 'muted', style: 'font-size:12px;margin-top:4px;white-space:pre-wrap;' }, String(lwf.summary).slice(0, 360)));
              }
              if (isAwaiting) {
                const apprSummary = (lwf.approvalContext && (lwf.approvalContext.summary || lwf.approvalContext.prompt)) || '';
                if (apprSummary) {
                  wfCard.appendChild(kdkEl('div', { style: 'font-size:12px;margin-top:6px;padding:6px 8px;border-radius:6px;background:var(--surface);border:1px solid var(--border);white-space:pre-wrap;' },
                    String(apprSummary).slice(0, 500)));
                }
                const actRow = kdkEl('div', { style: 'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;' });
                const runAction = async (decision) => {
                  try {
                    await kdkFetch('/api/workflow-runs/' + encodeURIComponent(lwf.runId) + '/stages/' + encodeURIComponent(lwf.awaitingApprovalStage) + '/approve', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ status: decision, approver_id: 'command-center-operator', note: decision === 'approved' ? 'Approved inline from Command Center' : 'Rejected inline from Command Center' }),
                    });
                    lwf.status = decision === 'approved' ? 'running' : 'cancelled';
                    cmdState.banner = { kind: 'ok', text: (zh ? '已提交审批决定：' : 'Submitted approval decision: ') + decision + ' (' + lwf.runId + ')' };
                    renderCommandCenterView();
                  } catch (err) {
                    cmdState.banner = { kind: 'err', text: String(err.message || err) };
                    renderCommandCenterView();
                  }
                };
                actRow.appendChild(kdkEl('button', { type: 'button', class: 'primary', onclick: () => runAction('approved') }, zh ? '✅ 通过审批' : '✅ Approve'));
                actRow.appendChild(kdkEl('button', { type: 'button', class: 'danger', onclick: () => runAction('rejected') }, zh ? '❌ 驳回' : '❌ Reject'));
                wfCard.appendChild(actRow);
              }
              const refreshRow = kdkEl('div', { style: 'margin-top:6px;' },
                kdkEl('button', {
                  type: 'button',
                  style: 'font-size:11px;padding:3px 8px;',
                  onclick: async () => {
                    try {
                      const r = await kdkFetch('/api/workflow-runs/' + encodeURIComponent(lwf.runId));
                      const live = r.run || r;
                      if (live && live.status) {
                        lwf.status = live.status;
                        const aw = Object.values(live.stages || {}).find((s) => s && s.status === 'awaiting_approval');
                        lwf.awaitingApprovalStage = aw ? aw.nodeId : null;
                        renderCommandCenterView();
                      }
                    } catch (err) {
                      cmdState.banner = { kind: 'err', text: String(err.message || err) };
                      renderCommandCenterView();
                    }
                  },
                }, zh ? '↻ 刷新工作流状态' : '↻ Refresh Workflow'),
              );
              wfCard.appendChild(refreshRow);
              bubble.appendChild(wfCard);
            }
          }
          if (!isUser && meta.teamOutcome && Array.isArray(meta.teamOutcome.memberResults)) {
            const det = kdkEl('details', { style: 'margin-top:8px;font-size:12px;' },
              kdkEl('summary', { style: 'cursor:pointer;color:var(--muted);' },
                zh ? ('查看工作组协同过程 (' + meta.teamOutcome.memberResults.length + ' 步)') : ('View team collaboration steps (' + meta.teamOutcome.memberResults.length + ')'),
              ),
            );
            for (const m of meta.teamOutcome.memberResults) {
              det.appendChild(kdkEl('div', { style: 'padding:6px 0;border-top:1px solid var(--border);' },
                kdkEl('div', { style: 'font-weight:600;' }, (m.label || m.roleId) + ' [' + m.status + '] · ' + Math.round((m.durationMs || 0) / 100) / 10 + 's'),
                kdkEl('div', { style: 'color:var(--muted);white-space:pre-wrap;margin-top:2px;' }, String(m.summary || '').slice(0, 800)),
              ));
            }
            bubble.appendChild(det);
          }
          if (!isUser && meta.mode === 'arena' && meta.results) {
            const liveRun = cmdState.teamRuns.find((r) => r.teamRunId === meta.teamRunId) || {
              teamRunId: meta.teamRunId,
              teamIds: Object.keys(meta.results),
              results: meta.results,
              judgeVerdict: meta.judgeVerdict || null,
            };
            bubble.appendChild(renderArenaComparisonBlock(liveRun, () => fetchCommandCenterAll()));
          }

          feed.appendChild(bubble);
        }
      }
      if (cmdState.chatSending) {
        feed.appendChild(kdkEl('div', { class: 'badge accent', style: 'align-self:flex-start;padding:8px 12px;' },
          zh ? '⏳ Agent / 团队正在协同执行任务，请稍候...' : '⏳ Agent / Team is executing your request...',
        ));
      }
      mainBody.appendChild(feed);

      // Composer
      const composer = kdkEl('div', { style: 'display:flex;gap:8px;align-items:flex-end;border-top:1px solid var(--border);padding-top:10px;' });
      const msgInp = kdkEl('textarea', {
        id: 'commandChatInput',
        rows: 3,
        style: 'flex:1;resize:vertical;',
        placeholder: zh ? '输入给 Agent 或工作组的任务指令 / 对话消息（Ctrl+Enter 发送）...' : 'Type instructions or a message for the Agent / Team (Ctrl+Enter to send)...',
      });
      const doSend = async () => {
        const text = msgInp.value.trim();
        if (!text || cmdState.chatSending) return;
        if (cmdState.chatTargetKind === 'arena' && cmdState.chatArenaTeamIds.length < 2) {
          cmdState.banner = { kind: 'err', text: zh ? '请至少勾选 2 个工作组参与 PK。' : 'Select at least 2 teams for Arena mode.' };
          renderCommandCenterView();
          return;
        }
        cmdState.chatSending = true;
        cmdState.banner = null;
        renderCommandCenterView();
        try {
          const res = await kdkFetch('/api/agent-chat/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              thread_id: cmdState.activeThreadId || undefined,
              target_kind: cmdState.chatTargetKind,
              target_id: cmdState.chatTargetKind === 'arena' ? undefined : cmdState.chatTargetId,
              team_ids: cmdState.chatTargetKind === 'arena' ? cmdState.chatArenaTeamIds : undefined,
              judge_role_id: cmdState.chatTargetKind === 'arena' ? cmdState.chatJudgeRoleId : undefined,
              target_node: cmdState.chatTargetNode,
              allow_runtime_delegation: cmdState.chatAllowDelegation,
              message: text,
            }),
          });
          cmdState.activeThreadId = res.threadId;
          cmdState.chatSending = false;
          await fetchCommandCenterAll();
        } catch (err) {
          cmdState.chatSending = false;
          cmdState.banner = { kind: 'err', text: String(err && err.message || err) };
          renderCommandCenterView();
        }
      };
      msgInp.addEventListener('keydown', (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
          ev.preventDefault();
          doSend();
        }
      });
      composer.appendChild(msgInp);
      composer.appendChild(kdkEl('button', {
        type: 'button',
        class: 'primary',
        disabled: cmdState.chatSending,
        style: 'height:42px;padding:0 18px;',
        onclick: doSend,
      }, cmdState.chatSending ? (zh ? '执行中...' : 'Running...') : (zh ? '发送 / 派发' : 'Send')));
      mainBody.appendChild(composer);
    }

    function renderCommandTeamsPanel(sideBody, mainTitle, mainActions, mainBody, zh) {
      if (mainTitle) mainTitle.textContent = zh ? '协同工作组编排 (Agent Teams)' : 'Collaborative Workgroups (Agent Teams)';

      sideBody.appendChild(kdkEl('button', {
        type: 'button',
        class: 'primary',
        style: 'width:100%;margin-bottom:8px;',
        onclick: () => {
          cmdState.selectedTeamId = null;
          cmdState.teamFormMode = 'new';
          cmdState.teamDraft = createEmptyTeamDraft();
          cmdState.banner = null;
          renderCommandCenterView();
        },
      }, zh ? '+ 新建工作组' : '+ New Workgroup Team'));

      if (cmdState.teams.length === 0) {
        sideBody.appendChild(kdkEl('div', { class: 'run-id', style: 'padding:10px;' }, zh ? '暂无工作组。点击上方按钮组合多个 Agent 协同工作。' : 'No teams yet. Click above to assemble a multi-Agent team.'));
      } else {
        for (const tm of cmdState.teams) {
          const active = cmdState.teamFormMode === 'edit' && cmdState.selectedTeamId === tm.teamId;
          const card = kdkEl('div', {
            class: 'list-item' + (active ? ' active' : ''),
            style: 'padding:8px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;cursor:pointer;',
            onclick: () => {
              cmdState.selectedTeamId = tm.teamId;
              cmdState.teamFormMode = 'edit';
              cmdState.teamDraft = JSON.parse(JSON.stringify(tm));
              cmdState.banner = null;
              renderCommandCenterView();
            },
          });
          card.appendChild(kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;' },
            kdkEl('strong', { style: 'font-size:13px;' }, tm.name),
            kdkEl('span', { class: 'badge accent' }, tm.coordinationMode),
          ));
          card.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:3px;' },
            tm.members.length + (zh ? ' 名成员：' : ' members: ') + tm.members.map((m) => m.label || m.agentId || m.roleId).join(', '),
          ));
          sideBody.appendChild(card);
        }
      }

      if (!cmdState.teamDraft) {
        if (cmdState.teams.length > 0) {
          cmdState.selectedTeamId = cmdState.teams[0].teamId;
          cmdState.teamFormMode = 'edit';
          cmdState.teamDraft = JSON.parse(JSON.stringify(cmdState.teams[0]));
        } else {
          cmdState.teamFormMode = 'new';
          cmdState.teamDraft = createEmptyTeamDraft();
        }
      }

      const draft = cmdState.teamDraft;
      const agentOpts = collectCommandAgentOptions();
      const isEdit = cmdState.teamFormMode === 'edit' && Boolean(draft.teamId);

      if (isEdit) {
        mainActions.appendChild(kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: () => openCommandCenterWithTarget('team', draft.teamId),
        }, zh ? '💬 与该工作组对话' : '💬 Chat with Team'));
        mainActions.appendChild(kdkEl('button', {
          type: 'button',
          class: 'danger',
          onclick: async () => {
            if (!confirm(zh ? ('确认删除工作组「' + draft.name + '」？') : ('Delete team ' + draft.name + '?'))) return;
            await kdkFetch('/api/teams/' + encodeURIComponent(draft.teamId), { method: 'DELETE' });
            cmdState.selectedTeamId = null;
            cmdState.teamDraft = null;
            cmdState.banner = { kind: 'ok', text: zh ? '已删除工作组。' : 'Team deleted.' };
            await fetchCommandCenterAll();
          },
        }, zh ? '删除工作组' : 'Delete Team'));
      }

      const nameInp = kdkEl('input', { type: 'text', value: draft.name || '', placeholder: zh ? '例如：架构评审战队 / 爆款内容小组' : 'e.g. Architecture Squad' });
      nameInp.addEventListener('input', () => { draft.name = nameInp.value; });

      const modeSel = kdkEl('select', {},
        kdkEl('option', { value: 'collaborative' }, zh ? '协同并行 + 组长综合 (collaborative)' : 'Collaborative Parallel + Lead Synthesis'),
        kdkEl('option', { value: 'pipeline' }, zh ? '流水线顺序接力 (pipeline)' : 'Sequential Pipeline'),
        kdkEl('option', { value: 'debate' }, zh ? '正反红蓝辩论 (debate)' : 'Adversarial Red-Blue Debate'),
        kdkEl('option', { value: 'supervisor' }, zh ? '主管动态拆解委派 (supervisor)' : 'Supervisor Dynamic Delegation'),
      );
      modeSel.value = draft.coordinationMode || 'collaborative';
      modeSel.addEventListener('change', () => { draft.coordinationMode = modeSel.value; });

      const leadSel = kdkEl('select', {},
        kdkEl('option', { value: '' }, zh ? '（无单独组长 / 自动汇总）' : '(No dedicated lead)'),
        ...agentOpts.map((o) => {
          const opt = kdkEl('option', { value: o.value }, o.label);
          if (o.value === (draft.leadAgentId || draft.leadRoleId || '')) opt.selected = true;
          return opt;
        }),
      );
      leadSel.addEventListener('change', () => {
        const v = leadSel.value;
        const isCustomAgent = (state.agentsCatalog || []).some((a) => a.id === v && !String(a.id).startsWith('builtin:'));
        draft.leadAgentId = isCustomAgent ? v : null;
        draft.leadRoleId = isCustomAgent ? null : (v || null);
      });

      const descInp = kdkEl('input', { type: 'text', value: draft.description || '', placeholder: zh ? '团队定位与擅长场景...' : 'Team purpose...' });
      descInp.addEventListener('input', () => { draft.description = descInp.value; });

      const instrInp = kdkEl('textarea', { rows: 2, placeholder: zh ? '全体成员共享的协作规则、输出格式或质量底线...' : 'Shared instructions for all team members...' }, draft.sharedInstructions || '');
      instrInp.addEventListener('input', () => { draft.sharedInstructions = instrInp.value; });

      const formCard = kdkEl('div', { class: 'cp-card cp-form-stack' },
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '工作组名称 *' : 'Team Name *'), nameInp),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '协同工作模式' : 'Coordination Mode'), modeSel),
        ),
        kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '组长 / 综合者 (Lead)' : 'Lead / Synthesizer'), leadSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '简介' : 'Description'), descInp),
        ),
        kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '团队共享规范 (Shared Instructions)' : 'Shared Instructions'), instrInp),
      );
      mainBody.appendChild(formCard);

      // Members roster editor
      const rosterCard = kdkEl('div', { class: 'cp-card' });
      rosterCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, (zh ? '团队成员编排 (' : 'Team Members (') + (draft.members || []).length + ')'),
        kdkEl('button', {
          type: 'button',
          onclick: () => {
            const nextIdx = (draft.members || []).length + 1;
            const fallbackVal = agentOpts[0] ? agentOpts[0].value : 'general/researcher';
            draft.members.push({
              memberId: 'm' + nextIdx,
              agentId: '',
              roleId: fallbackVal,
              label: 'Member ' + nextIdx,
              responsibility: '',
              personaHint: '',
            });
            renderCommandCenterView();
          },
        }, zh ? '+ 添加成员' : '+ Add Member'),
      ));

      (draft.members || []).forEach((m, idx) => {
        const currentTarget = m.agentId || m.roleId || (agentOpts[0] ? agentOpts[0].value : 'coding/reviewer');
        const memSel = kdkEl('select', {});
        for (const o of agentOpts) {
          const opt = kdkEl('option', { value: o.value }, o.label);
          if (o.value === currentTarget) opt.selected = true;
          memSel.appendChild(opt);
        }
        memSel.addEventListener('change', () => {
          const v = memSel.value;
          const customMatch = (state.agentsCatalog || []).find((a) => a.id === v && !String(a.id).startsWith('builtin:'));
          if (customMatch) {
            m.agentId = customMatch.id;
            m.roleId = customMatch.role || 'general/researcher';
          } else {
            m.agentId = null;
            m.roleId = v;
          }
        });

        const lblInp = kdkEl('input', { type: 'text', value: m.label || '', placeholder: zh ? '成员代号，如 安全审查官' : 'Label, e.g. Security Auditor' });
        lblInp.addEventListener('input', () => { m.label = lblInp.value; });
        const respInp = kdkEl('input', { type: 'text', value: m.responsibility || '', placeholder: zh ? '负责的子任务与产出要求...' : 'Responsibility...' });
        respInp.addEventListener('input', () => { m.responsibility = respInp.value; });
        const hintInp = kdkEl('input', { type: 'text', value: m.personaHint || '', placeholder: zh ? '附加视角/挑刺重点（可选）' : 'Persona hint (optional)' });
        hintInp.addEventListener('input', () => { m.personaHint = hintInp.value; });

        const row = kdkEl('div', { class: 'wf-stage-card', style: 'margin-bottom:8px;' },
          kdkEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;' },
            kdkEl('strong', {}, '#' + (idx + 1) + ' ' + (m.label || currentTarget)),
            kdkEl('div', { style: 'display:flex;gap:4px;' },
              idx > 0
                ? kdkEl('button', {
                    type: 'button',
                    onclick: () => {
                      const tmp = draft.members[idx - 1];
                      draft.members[idx - 1] = draft.members[idx];
                      draft.members[idx] = tmp;
                      renderCommandCenterView();
                    },
                  }, '↑')
                : null,
              draft.members.length > 1
                ? kdkEl('button', {
                    type: 'button',
                    class: 'danger',
                    onclick: () => {
                      draft.members.splice(idx, 1);
                      renderCommandCenterView();
                    },
                  }, '✕')
                : null,
            ),
          ),
          kdkEl('div', { class: 'cp-grid-2' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? 'Agent / Role' : 'Agent / Role'), memSel),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '成员称呼' : 'Display Label'), lblInp),
          ),
          kdkEl('div', { class: 'cp-grid-2', style: 'margin-top:6px;' },
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '分工职责' : 'Responsibility'), respInp),
            kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '视角提示' : 'Persona Hint'), hintInp),
          ),
        );
        rosterCard.appendChild(row);
      });

      rosterCard.appendChild(kdkEl('div', { class: 'cp-actions', style: 'margin-top:8px;' },
        kdkEl('button', {
          type: 'button',
          class: 'primary',
          onclick: async () => {
            if (!draft.name || !draft.name.trim()) {
              cmdState.banner = { kind: 'err', text: zh ? '请填写工作组名称。' : 'Team name is required.' };
              renderCommandCenterView();
              return;
            }
            const payload = {
              name: draft.name.trim(),
              description: draft.description || null,
              coordination_mode: draft.coordinationMode || 'collaborative',
              lead_agent_id: draft.leadAgentId || null,
              lead_role_id: draft.leadRoleId || null,
              shared_instructions: draft.sharedInstructions || null,
              members: (draft.members || []).map((m, i) => ({
                memberId: m.memberId || ('m' + (i + 1)),
                agentId: m.agentId || null,
                roleId: m.roleId || 'general/researcher',
                label: m.label || null,
                responsibility: m.responsibility || null,
                personaHint: m.personaHint || null,
              })),
            };
            try {
              const res = isEdit
                ? await kdkFetch('/api/teams/' + encodeURIComponent(draft.teamId), {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  })
                : await kdkFetch('/api/teams', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  });
              if (res.team) {
                cmdState.selectedTeamId = res.team.teamId;
                cmdState.teamFormMode = 'edit';
                cmdState.teamDraft = JSON.parse(JSON.stringify(res.team));
              }
              cmdState.banner = { kind: 'ok', text: zh ? '工作组已保存。' : 'Team saved.' };
              await fetchCommandCenterAll();
            } catch (err) {
              cmdState.banner = { kind: 'err', text: String(err && err.message || err) };
              renderCommandCenterView();
            }
          },
        }, isEdit ? (zh ? '保存修改' : 'Save Team') : (zh ? '创建工作组' : 'Create Team')),
      ));
      mainBody.appendChild(rosterCard);
    }

    function renderCommandArenaPanel(sideBody, mainTitle, mainActions, mainBody, zh) {
      if (mainTitle) mainTitle.textContent = zh ? '多团队赛马 PK 场 (Multi-Team Arena)' : 'Multi-Team Competition Arena';

      const arenaRuns = cmdState.teamRuns.filter((r) => r.mode === 'arena');
      sideBody.appendChild(kdkEl('button', {
        type: 'button',
        class: 'primary',
        style: 'width:100%;margin-bottom:8px;',
        onclick: () => {
          cmdState.selectedArenaRunId = null;
          renderCommandCenterView();
        },
      }, zh ? '+ 发起新 PK' : '+ New Arena Race'));

      if (arenaRuns.length === 0) {
        sideBody.appendChild(kdkEl('div', { class: 'run-id', style: 'padding:10px;' }, zh ? '暂无赛马记录。选择 2~4 个团队执行同一任务进行横向对比。' : 'No arena runs yet. Select 2-4 teams to race on the same task.'));
      } else {
        for (const r of arenaRuns) {
          const active = r.teamRunId === cmdState.selectedArenaRunId;
          const card = kdkEl('div', {
            class: 'list-item' + (active ? ' active' : ''),
            style: 'padding:8px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;cursor:pointer;',
            onclick: () => {
              cmdState.selectedArenaRunId = r.teamRunId;
              renderCommandCenterView();
            },
          });
          card.appendChild(kdkEl('div', { style: 'display:flex;justify-content:space-between;gap:4px;' },
            kdkEl('strong', { style: 'font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, r.prompt.slice(0, 42)),
            kdkEl('span', { class: 'badge ' + (r.status === 'succeeded' ? 'ok' : 'warn') }, r.status),
          ));
          const winName = r.judgeVerdict && (r.judgeVerdict.winnerTeamName || r.judgeVerdict.winnerTeamId);
          card.appendChild(kdkEl('div', { class: 'run-id', style: 'margin-top:3px;' },
            r.teamIds.length + (zh ? ' 支团队' : ' teams') + (winName ? (' · 🏆 ' + winName) : ''),
          ));
          sideBody.appendChild(card);
        }
      }

      const selectedRun = cmdState.selectedArenaRunId
        ? arenaRuns.find((r) => r.teamRunId === cmdState.selectedArenaRunId) || null
        : null;

      if (selectedRun) {
        mainActions.appendChild(kdkEl('button', {
          type: 'button',
          onclick: () => { cmdState.selectedArenaRunId = null; renderCommandCenterView(); },
        }, zh ? '← 返回发起新 PK' : '← New Arena'));
        mainBody.appendChild(kdkEl('div', { class: 'cp-card' },
          kdkEl('div', { class: 'cp-card-title' },
            kdkEl('span', {}, zh ? 'PK 任务目标' : 'Arena Prompt'),
            kdkEl('span', { class: 'run-id' }, selectedRun.teamRunId),
          ),
          kdkEl('div', { style: 'white-space:pre-wrap;font-size:13px;' }, selectedRun.prompt),
        ));
        mainBody.appendChild(renderArenaComparisonBlock(selectedRun, () => fetchCommandCenterAll()));
        return;
      }

      // Launcher form
      const launchCard = kdkEl('div', { class: 'cp-card cp-form-stack' });
      launchCard.appendChild(kdkEl('div', { class: 'cp-card-title' },
        kdkEl('span', {}, zh ? '选择参赛团队（2~4 支团队并行完成同一任务）' : 'Select Competing Teams (2-4 teams run in parallel)'),
      ));

      if (cmdState.teams.length < 2) {
        launchCard.appendChild(kdkEl('div', { class: 'empty' },
          zh ? '当前工作组少于 2 个。请先切换到「👥 工作组」创建至少 2 个不同配置的团队（如不同 Agent/模型/协作模式）。' : 'Create at least 2 teams in the Teams tab first to compare them head-to-head.',
        ));
      } else {
        const teamChecks = kdkEl('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;' });
        for (const tm of cmdState.teams) {
          const checked = cmdState.arenaSelectedTeamIds.includes(tm.teamId);
          const chk = kdkEl('input', { type: 'checkbox', checked });
          chk.addEventListener('change', () => {
            if (chk.checked) {
              if (!cmdState.arenaSelectedTeamIds.includes(tm.teamId)) cmdState.arenaSelectedTeamIds.push(tm.teamId);
            } else {
              cmdState.arenaSelectedTeamIds = cmdState.arenaSelectedTeamIds.filter((id) => id !== tm.teamId);
            }
          });
          teamChecks.appendChild(kdkEl('label', { class: 'tool-check', style: 'border:1px solid var(--border);padding:6px 10px;border-radius:8px;' },
            chk,
            tm.name + ' (' + tm.coordinationMode + ' · ' + tm.members.length + (zh ? '人)' : ' members)'),
          ));
        }
        launchCard.appendChild(teamChecks);

        const judgeOpts = collectCommandAgentOptions();
        const judgeSel = kdkEl('select', {},
          kdkEl('option', { value: '' }, zh ? '（自动综合打分 + 人工裁定）' : '(Deterministic score + human pick)'),
          ...judgeOpts.map((o) => {
            const opt = kdkEl('option', { value: o.value }, o.label);
            if (o.value === cmdState.arenaJudgeRoleId) opt.selected = true;
            return opt;
          }),
        );
        judgeSel.addEventListener('change', () => { cmdState.arenaJudgeRoleId = judgeSel.value; });

        const rubricInp = kdkEl('textarea', { rows: 3 }, cmdState.arenaRubricText);
        rubricInp.addEventListener('input', () => { cmdState.arenaRubricText = rubricInp.value; });

        const promptInp = kdkEl('textarea', { rows: 4, placeholder: zh ? '输入要让多支团队同时竞标/比拼的任务目标...' : 'Enter the shared task prompt for all competing teams...' });

        launchCard.appendChild(kdkEl('div', { class: 'cp-grid-2' },
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '裁判 Agent / Role（可选）' : 'Judge Agent / Role (optional)'), judgeSel),
          kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '评分标准（每行一条）' : 'Evaluation Rubric (one per line)'), rubricInp),
        ));
        launchCard.appendChild(kdkEl('div', { class: 'cp-field' }, kdkEl('label', {}, zh ? '竞标任务描述 *' : 'Shared Task Prompt *'), promptInp));
        launchCard.appendChild(kdkEl('div', { class: 'cp-actions' },
          kdkEl('button', {
            type: 'button',
            class: 'primary',
            disabled: cmdState.arenaRunning,
            onclick: async () => {
              const p = promptInp.value.trim();
              if (!p) {
                cmdState.banner = { kind: 'err', text: zh ? '请填写任务描述。' : 'Task prompt is required.' };
                renderCommandCenterView();
                return;
              }
              if (cmdState.arenaSelectedTeamIds.length < 2 || cmdState.arenaSelectedTeamIds.length > 4) {
                cmdState.banner = { kind: 'err', text: zh ? '请勾选 2~4 个团队参与 PK。' : 'Select between 2 and 4 teams.' };
                renderCommandCenterView();
                return;
              }
              cmdState.arenaRunning = true;
              cmdState.banner = { kind: 'ok', text: zh ? '⚔️ 正在并行调度多支团队执行任务并评测，请稍候...' : '⚔️ Running competing teams in parallel...' };
              renderCommandCenterView();
              try {
                const judgeVal = cmdState.arenaJudgeRoleId;
                const isCustomJudge = (state.agentsCatalog || []).some((a) => a.id === judgeVal && !String(a.id).startsWith('builtin:'));
                const res = await kdkFetch('/api/team-runs/arena', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    team_ids: cmdState.arenaSelectedTeamIds,
                    prompt: p,
                    rubric: cmdState.arenaRubricText.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean),
                    judge_agent_id: isCustomJudge ? judgeVal : null,
                    judge_role_id: isCustomJudge ? null : (judgeVal || null),
                  }),
                });
                cmdState.arenaRunning = false;
                if (res.teamRun) {
                  cmdState.selectedArenaRunId = res.teamRun.teamRunId;
                  cmdState.banner = { kind: 'ok', text: zh ? '🏆 多团队 PK 完成！请在下方对比各团队结果。' : '🏆 Arena completed! Review side-by-side results below.' };
                }
                await fetchCommandCenterAll();
              } catch (err) {
                cmdState.arenaRunning = false;
                cmdState.banner = { kind: 'err', text: String(err && err.message || err) };
                renderCommandCenterView();
              }
            },
          }, cmdState.arenaRunning ? (zh ? 'PK 执行中...' : 'Racing...') : (zh ? '⚔️ 启动多团队并行 PK' : '⚔️ Launch Multi-Team Arena')),
        ));
      }
      mainBody.appendChild(launchCard);
    }

    const cmdTabChatBtn = document.getElementById('cmdTabChat');
    if (cmdTabChatBtn) cmdTabChatBtn.addEventListener('click', () => { cmdState.subMode = 'chat'; cmdState.banner = null; renderCommandCenterView(); });
    const cmdTabTeamsBtn = document.getElementById('cmdTabTeams');
    if (cmdTabTeamsBtn) cmdTabTeamsBtn.addEventListener('click', () => { cmdState.subMode = 'teams'; cmdState.banner = null; renderCommandCenterView(); });
    const cmdTabArenaBtn = document.getElementById('cmdTabArena');
    if (cmdTabArenaBtn) cmdTabArenaBtn.addEventListener('click', () => { cmdState.subMode = 'arena'; cmdState.banner = null; renderCommandCenterView(); });
    const refreshCmdBtn = document.getElementById('refreshCommandBtn');
    if (refreshCmdBtn) refreshCmdBtn.addEventListener('click', () => { fetchCommandCenterAll(); });
  `;
}
