/**
 * P35 — Web Dashboard View: Resident & Scheduled Agents + Persistent Memory Inspector.
 * Strict DOM construction via `el()` / `textContent` (no innerHTML with untrusted data).
 */

export function renderSchedulesViewMarkup(): string {
  return `
      <main id="schedulesView" class="workspace-grid" style="display:none;grid-template-columns:340px 1fr;gap:14px;">
        <section class="panel" style="display:flex;flex-direction:column;min-height:0;">
          <div class="panel-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border);">
            <h2 id="schedulesListTitle" style="margin:0;font-size:15px;">Resident &amp; Scheduled Agents</h2>
            <div style="display:flex;gap:6px;">
              <button id="newScheduleBtn" type="button" class="primary">+ New</button>
              <button id="refreshSchedulesBtn" type="button">↻</button>
            </div>
          </div>
          <div id="schedulesSummaryBar" style="padding:8px 12px;border-bottom:1px solid var(--border);font-size:12px;color:var(--muted);display:flex;gap:10px;align-items:center;flex-wrap:wrap;"></div>
          <div id="schedulesList" class="list-scroll" style="flex:1;overflow:auto;padding:8px;"></div>
        </section>

        <section class="panel" style="display:flex;flex-direction:column;min-height:0;overflow:auto;">
          <div class="panel-head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border);">
            <h2 id="scheduleDetailTitle" style="margin:0;font-size:15px;">Schedule Details</h2>
            <div id="scheduleDetailActions" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
          </div>
          <div id="scheduleBanner" style="padding:0 12px;"></div>
          <div id="scheduleDetailBody" style="padding:12px;display:flex;flex-direction:column;gap:14px;"></div>
        </section>
      </main>
  `;
}

export function renderSchedulesClientScript(): string {
  return `
    let schedulesCache = [];
    let schedulesRunning = false;
    let selectedScheduleId = null;
    let scheduleFormMode = 'view'; // 'view' | 'new' | 'edit'
    let scheduleRunsCache = [];
    let scheduleMemoryCache = [];
    let scheduleBannerMsg = null;

    async function fetchSchedulesList() {
      try {
        const res = await fetch('/api/schedules');
        if (!res.ok) return;
        const data = await res.json();
        schedulesCache = Array.isArray(data.schedules) ? data.schedules : [];
        schedulesRunning = Boolean(data.schedulerRunning);
        const cntEl = document.getElementById('cntSchedules');
        if (cntEl) cntEl.textContent = String(schedulesCache.length);
        if (!selectedScheduleId && schedulesCache.length > 0 && scheduleFormMode === 'view') {
          selectedScheduleId = schedulesCache[0].scheduleId;
        }
        renderSchedulesView();
        if (selectedScheduleId && scheduleFormMode === 'view') {
          await fetchScheduleDetail(selectedScheduleId);
        }
      } catch (err) {
        scheduleBannerMsg = { kind: 'err', text: String(err && err.message || err) };
        renderSchedulesView();
      }
    }

    async function fetchScheduleDetail(scheduleId) {
      if (!scheduleId) return;
      try {
        const res = await fetch('/api/schedules/' + encodeURIComponent(scheduleId));
        if (!res.ok) return;
        const data = await res.json();
        scheduleRunsCache = Array.isArray(data.runs) ? data.runs : [];
        if (data.schedule) {
          const idx = schedulesCache.findIndex((s) => s.scheduleId === scheduleId);
          if (idx >= 0) schedulesCache[idx] = data.schedule;
          if (data.schedule.memoryNamespace) {
            const memRes = await fetch('/api/agent-memory/' + encodeURIComponent(data.schedule.memoryNamespace));
            if (memRes.ok) {
              const memData = await memRes.json();
              scheduleMemoryCache = Array.isArray(memData.entries) ? memData.entries : [];
            }
          }
        }
        renderSchedulesDetail();
      } catch {}
    }

    function renderSchedulesView() {
      const listEl = document.getElementById('schedulesList');
      const sumBar = document.getElementById('schedulesSummaryBar');
      if (!listEl || !sumBar) return;

      const enabledCount = schedulesCache.filter((s) => s.enabled).length;
      const openCircuits = schedulesCache.filter((s) => s.circuitState === 'open').length;
      sumBar.replaceChildren(
        el('span', { class: 'badge ' + (schedulesRunning ? 'ok' : 'warn') }, schedulesRunning ? 'Scheduler Active' : 'Scheduler Paused'),
        el('span', {}, 'Enabled: ' + enabledCount + '/' + schedulesCache.length),
        ...(openCircuits > 0 ? [el('span', { class: 'badge err' }, 'Circuit Open: ' + openCircuits)] : []),
      );

      listEl.replaceChildren();
      if (schedulesCache.length === 0) {
        listEl.appendChild(
          el('div', { style: 'padding:16px;color:var(--muted);font-size:13px;' }, 'No resident or scheduled agents configured yet. Click "+ New" to add one.'),
        );
      } else {
        for (const s of schedulesCache) {
          const isSel = scheduleFormMode !== 'new' && s.scheduleId === selectedScheduleId;
          const card = el('div', {
            class: 'list-item' + (isSel ? ' active' : ''),
            style: 'padding:10px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;cursor:pointer;',
            onclick: () => {
              selectedScheduleId = s.scheduleId;
              scheduleFormMode = 'view';
              scheduleBannerMsg = null;
              renderSchedulesView();
              fetchScheduleDetail(s.scheduleId);
            },
          });
          const head = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px;' });
          head.appendChild(el('strong', { style: 'font-size:13px;' }, s.name));
          const statusBadgeClass = s.circuitState === 'open' ? 'err' : !s.enabled ? 'warn' : s.inFlight ? 'accent' : 'ok';
          const statusText = s.circuitState === 'open' ? 'circuit_open' : !s.enabled ? 'paused' : s.inFlight ? 'running' : 'sleeping';
          head.appendChild(el('span', { class: 'badge ' + statusBadgeClass }, statusText));
          card.appendChild(head);

          const triggerDesc = s.triggerKind === 'cron'
            ? ('cron: ' + (s.cronExpr || ''))
            : s.triggerKind === 'interval'
              ? ('every ' + (s.intervalSeconds || 0) + 's')
              : ('event: ' + (s.eventType || ''));
          card.appendChild(el('div', { style: 'font-size:12px;color:var(--muted);margin-top:4px;' }, s.targetKind + ' -> ' + s.targetId + ' · ' + triggerDesc));
          const skipPct = s.stats ? Math.round((s.stats.preflightSkipRate || 0) * 100) : 0;
          const nextTxt = s.nextRunAt ? ('Next: ' + new Date(s.nextRunAt).toLocaleString()) : (s.triggerKind === 'event' ? 'Event-driven' : '—');
          card.appendChild(el('div', { style: 'font-size:11px;color:var(--muted);margin-top:3px;' }, nextTxt + (s.preflightTool ? (' · Preflight skip: ' + skipPct + '%') : '')));
          listEl.appendChild(card);
        }
      }
      renderSchedulesDetail();
    }

    function renderSchedulesDetail() {
      const titleEl = document.getElementById('scheduleDetailTitle');
      const actionsEl = document.getElementById('scheduleDetailActions');
      const bannerEl = document.getElementById('scheduleBanner');
      const bodyEl = document.getElementById('scheduleDetailBody');
      if (!titleEl || !actionsEl || !bannerEl || !bodyEl) return;

      bannerEl.replaceChildren();
      if (scheduleBannerMsg) {
        bannerEl.appendChild(el('div', {
          class: 'badge ' + (scheduleBannerMsg.kind === 'err' ? 'err' : 'ok'),
          style: 'display:block;padding:8px 10px;margin-top:8px;',
        }, scheduleBannerMsg.text));
      }

      actionsEl.replaceChildren();
      bodyEl.replaceChildren();

      if (scheduleFormMode === 'new' || scheduleFormMode === 'edit') {
        const editing = scheduleFormMode === 'edit'
          ? schedulesCache.find((s) => s.scheduleId === selectedScheduleId) || null
          : null;
        titleEl.textContent = editing ? ('Edit Schedule: ' + editing.name) : 'Create Resident / Scheduled Agent';
        renderScheduleForm(bodyEl, editing);
        return;
      }

      const current = schedulesCache.find((s) => s.scheduleId === selectedScheduleId) || null;
      if (!current) {
        titleEl.textContent = 'Schedule Details';
        bodyEl.appendChild(el('div', { style: 'color:var(--muted);font-size:13px;' }, 'Select a schedule on the left or create a new one.'));
        return;
      }

      titleEl.textContent = current.name;

      actionsEl.appendChild(el('button', {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          scheduleBannerMsg = { kind: 'ok', text: 'Waking schedule...' };
          renderSchedulesDetail();
          const res = await fetch('/api/schedules/' + encodeURIComponent(current.scheduleId) + '/trigger', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            scheduleBannerMsg = { kind: 'ok', text: 'Wake finished: ' + (data.run && data.run.status || 'ok') + (data.run && data.run.summary ? ' — ' + data.run.summary : '') };
          } else {
            scheduleBannerMsg = { kind: 'err', text: (data.error && data.error.message) || 'Wake failed' };
          }
          await fetchSchedulesList();
        },
      }, '▶ Wake Now'));

      actionsEl.appendChild(el('button', {
        type: 'button',
        onclick: async () => {
          await fetch('/api/schedules/' + encodeURIComponent(current.scheduleId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: !current.enabled }),
          });
          await fetchSchedulesList();
        },
      }, current.enabled ? 'Pause' : 'Enable'));

      if (current.circuitState === 'open') {
        actionsEl.appendChild(el('button', {
          type: 'button',
          class: 'warn',
          onclick: async () => {
            await fetch('/api/schedules/' + encodeURIComponent(current.scheduleId) + '/reset-circuit', { method: 'POST' });
            scheduleBannerMsg = { kind: 'ok', text: 'Circuit breaker reset.' };
            await fetchSchedulesList();
          },
        }, 'Reset Circuit'));
      }

      actionsEl.appendChild(el('button', {
        type: 'button',
        onclick: () => {
          scheduleFormMode = 'edit';
          renderSchedulesDetail();
        },
      }, 'Edit'));

      actionsEl.appendChild(el('button', {
        type: 'button',
        onclick: async () => {
          if (!confirm('Delete schedule "' + current.name + '"?')) return;
          await fetch('/api/schedules/' + encodeURIComponent(current.scheduleId), { method: 'DELETE' });
          selectedScheduleId = null;
          scheduleBannerMsg = { kind: 'ok', text: 'Schedule deleted.' };
          await fetchSchedulesList();
        },
      }, 'Delete'));

      // Metadata grid
      const meta = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;padding:10px;border:1px solid var(--border);border-radius:8px;' });
      const addMeta = (label, value) => {
        const box = el('div', {});
        box.appendChild(el('div', { style: 'font-size:11px;color:var(--muted);' }, label));
        box.appendChild(el('div', { style: 'font-size:13px;font-weight:600;word-break:break-all;' }, value));
        meta.appendChild(box);
      };
      addMeta('Target', current.targetKind + ': ' + current.targetId + (current.targetVersion ? '@' + current.targetVersion : ''));
      addMeta('Trigger', current.triggerKind === 'cron' ? (current.cronExpr + ' (' + current.timezone + ')') : current.triggerKind === 'interval' ? ('Every ' + current.intervalSeconds + 's') : ('Event: ' + current.eventType));
      addMeta('Preflight Gate ($0)', current.preflightTool || 'None (direct wake)');
      addMeta('Memory Namespace', current.memoryNamespace);
      addMeta('Daily Budget', current.maxDailyRuns + ' runs/day' + (current.dailyTokenBudget ? (' · ' + current.dailyTokenBudget + ' tok') : ''));
      addMeta('7d Stats', (current.stats ? (current.stats.succeeded7d + ' ok / ' + current.stats.failed7d + ' fail / ' + current.stats.preflightSkipped7d + ' $0 skips') : '—'));
      bodyEl.appendChild(meta);

      if (current.taskPrompt) {
        const pCard = el('div', { style: 'padding:10px;border:1px solid var(--border);border-radius:8px;' });
        pCard.appendChild(el('div', { style: 'font-size:12px;color:var(--muted);margin-bottom:4px;' }, 'Task Prompt'));
        pCard.appendChild(el('pre', { style: 'margin:0;white-space:pre-wrap;font-size:12px;' }, current.taskPrompt));
        bodyEl.appendChild(pCard);
      }

      // Recent runs table
      const runsCard = el('div', { style: 'padding:10px;border:1px solid var(--border);border-radius:8px;' });
      runsCard.appendChild(el('strong', { style: 'font-size:13px;' }, 'Recent Wake History (' + scheduleRunsCache.length + ')'));
      if (scheduleRunsCache.length === 0) {
        runsCard.appendChild(el('div', { style: 'color:var(--muted);font-size:12px;margin-top:6px;' }, 'No wake attempts recorded yet.'));
      } else {
        for (const r of scheduleRunsCache.slice(0, 15)) {
          const row = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);font-size:12px;' });
          const left = el('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' });
          const cls = r.status === 'succeeded' ? 'ok' : r.status === 'preflight_skipped' ? 'accent' : (r.status === 'failed' || r.status === 'circuit_open' || r.status === 'budget_blocked') ? 'err' : 'warn';
          left.appendChild(el('span', { class: 'badge ' + cls }, r.status));
          left.appendChild(el('span', { style: 'color:var(--muted);' }, r.triggerReason));
          if (r.dispatchedRunId) left.appendChild(el('code', {}, r.dispatchedRunId));
          left.appendChild(el('span', {}, r.summary || ''));
          row.appendChild(left);
          row.appendChild(el('span', { style: 'color:var(--muted);white-space:nowrap;' }, new Date(r.startedAt).toLocaleString()));
          runsCard.appendChild(row);
        }
      }
      bodyEl.appendChild(runsCard);

      // Persistent memory inspector
      const memCard = el('div', { style: 'padding:10px;border:1px solid var(--border);border-radius:8px;' });
      const memHead = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' });
      memHead.appendChild(el('strong', { style: 'font-size:13px;' }, 'Persistent Memory & Cursors (' + scheduleMemoryCache.length + ')'));
      memHead.appendChild(el('button', {
        type: 'button',
        onclick: async () => {
          const key = prompt('Memory key (e.g. last_commit_sha):');
          if (!key || !key.trim()) return;
          const kind = prompt('Kind (cursor | semantic | episodic):', 'cursor') || 'cursor';
          const rawVal = prompt('Value (string or JSON):', '');
          if (rawVal === null) return;
          let parsedVal = rawVal;
          try { parsedVal = JSON.parse(rawVal); } catch {}
          await fetch('/api/agent-memory/' + encodeURIComponent(current.memoryNamespace) + '/' + encodeURIComponent(key.trim()), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: kind.trim(), value: parsedVal }),
          });
          await fetchScheduleDetail(current.scheduleId);
        },
      }, '+ Add Memory'));
      memCard.appendChild(memHead);
      if (scheduleMemoryCache.length === 0) {
        memCard.appendChild(el('div', { style: 'color:var(--muted);font-size:12px;' }, 'No memory entries stored in this namespace yet.'));
      } else {
        for (const m of scheduleMemoryCache) {
          const mRow = el('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);font-size:12px;' });
          const info = el('div', { style: 'flex:1;min-width:0;' });
          info.appendChild(el('span', { class: 'badge accent', style: 'margin-right:6px;' }, m.kind));
          info.appendChild(el('strong', {}, m.entryKey));
          const valStr = typeof m.value === 'string' ? m.value : JSON.stringify(m.value);
          info.appendChild(el('div', { style: 'color:var(--muted);word-break:break-all;margin-top:2px;' }, valStr.slice(0, 300)));
          mRow.appendChild(info);
          mRow.appendChild(el('button', {
            type: 'button',
            onclick: async () => {
              await fetch('/api/agent-memory/' + encodeURIComponent(current.memoryNamespace) + '/' + encodeURIComponent(m.entryKey), { method: 'DELETE' });
              await fetchScheduleDetail(current.scheduleId);
            },
          }, '✕'));
          memCard.appendChild(mRow);
        }
      }
      bodyEl.appendChild(memCard);
    }

    function renderScheduleForm(container, existing) {
      const form = el('div', { class: 'form-grid' });
      const field = (labelText, inputEl) => {
        const wrap = el('div', { class: 'field' });
        wrap.appendChild(el('label', {}, labelText));
        wrap.appendChild(inputEl);
        form.appendChild(wrap);
        return inputEl;
      };

      const nameIn = field('Name *', el('input', { type: 'text', value: existing ? existing.name : '', placeholder: 'e.g. Nightly Code Auditor' }));
      const targetKindIn = field('Target Kind', (() => {
        const s = el('select', {});
        s.appendChild(el('option', { value: 'agent' }, 'Agent / Role'));
        s.appendChild(el('option', { value: 'workflow' }, 'Workflow'));
        s.value = existing ? existing.targetKind : 'agent';
        return s;
      })());
      const targetIdIn = field('Target ID (Role / Agent / Workflow ID) *', el('input', { type: 'text', value: existing ? existing.targetId : '', placeholder: 'e.g. coding/reviewer or topic-to-narrated-video' }));
      const triggerKindIn = field('Trigger Kind', (() => {
        const s = el('select', {});
        s.appendChild(el('option', { value: 'cron' }, 'Cron'));
        s.appendChild(el('option', { value: 'interval' }, 'Interval (seconds)'));
        s.appendChild(el('option', { value: 'event' }, 'Event-driven'));
        s.value = existing ? existing.triggerKind : 'cron';
        return s;
      })());
      const cronIn = field('Cron Expression (5-field)', el('input', { type: 'text', value: existing && existing.cronExpr ? existing.cronExpr : '0 9 * * *', placeholder: '0 9 * * * or */30 * * * *' }));
      const intervalIn = field('Interval Seconds (min 30)', el('input', { type: 'number', value: existing && existing.intervalSeconds ? String(existing.intervalSeconds) : '900' }));
      const eventIn = field('Event Type (for event trigger)', el('input', { type: 'text', value: existing && existing.eventType ? existing.eventType : '', placeholder: 'e.g. node.degraded' }));
      const tzIn = field('Timezone (IANA)', el('input', { type: 'text', value: existing ? existing.timezone : 'UTC' }));
      const preflightIn = field('Zero-Token Preflight Tool (optional)', el('input', { type: 'text', value: existing && existing.preflightTool ? existing.preflightTool : '', placeholder: 'e.g. custom:check_git_delta' }));
      const memNsIn = field('Memory Namespace (optional)', el('input', { type: 'text', value: existing ? existing.memoryNamespace : '', placeholder: 'auto: schedule:<id>' }));
      const dailyRunsIn = field('Max Daily Runs', el('input', { type: 'number', value: existing ? String(existing.maxDailyRuns) : '24' }));
      const failCapIn = field('Circuit Breaker Failures', el('input', { type: 'number', value: existing ? String(existing.maxConsecutiveFailures) : '3' }));

      container.appendChild(form);

      const promptWrap = el('div', { class: 'field' });
      promptWrap.appendChild(el('label', {}, 'Task Prompt (for Agent/Role target)'));
      const promptIn = el('textarea', { rows: '4', placeholder: 'Instructions given when the resident agent wakes...' });
      promptIn.value = existing && existing.taskPrompt ? existing.taskPrompt : '';
      promptWrap.appendChild(promptIn);
      container.appendChild(promptWrap);

      const btnRow = el('div', { style: 'display:flex;gap:8px;' });
      btnRow.appendChild(el('button', {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          const payload = {
            name: nameIn.value.trim(),
            target_kind: targetKindIn.value,
            target_id: targetIdIn.value.trim(),
            trigger_kind: triggerKindIn.value,
            cron_expr: triggerKindIn.value === 'cron' ? cronIn.value.trim() : null,
            interval_seconds: triggerKindIn.value === 'interval' ? Number(intervalIn.value) : null,
            event_type: triggerKindIn.value === 'event' ? eventIn.value.trim() : null,
            timezone: tzIn.value.trim() || 'UTC',
            preflight_tool: preflightIn.value.trim() || null,
            ...(memNsIn.value.trim() ? { memory_namespace: memNsIn.value.trim() } : {}),
            max_daily_runs: Number(dailyRunsIn.value) || 24,
            max_consecutive_failures: Number(failCapIn.value) || 3,
            task_prompt: promptIn.value.trim() || null,
          };
          const url = existing ? ('/api/schedules/' + encodeURIComponent(existing.scheduleId)) : '/api/schedules';
          const method = existing ? 'PATCH' : 'POST';
          const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            scheduleBannerMsg = { kind: 'err', text: (data.error && data.error.message) || 'Save failed' };
            renderSchedulesDetail();
            return;
          }
          selectedScheduleId = data.schedule ? data.schedule.scheduleId : selectedScheduleId;
          scheduleFormMode = 'view';
          scheduleBannerMsg = { kind: 'ok', text: existing ? 'Schedule updated.' : 'Schedule created.' };
          await fetchSchedulesList();
        },
      }, existing ? 'Save Changes' : 'Create Schedule'));
      btnRow.appendChild(el('button', {
        type: 'button',
        onclick: () => {
          scheduleFormMode = 'view';
          renderSchedulesDetail();
        },
      }, 'Cancel'));
      container.appendChild(btnRow);
    }

    const newScheduleBtnEl = document.getElementById('newScheduleBtn');
    if (newScheduleBtnEl) {
      newScheduleBtnEl.addEventListener('click', () => {
        scheduleFormMode = 'new';
        scheduleBannerMsg = null;
        renderSchedulesDetail();
      });
    }
    const refreshSchedulesBtnEl = document.getElementById('refreshSchedulesBtn');
    if (refreshSchedulesBtnEl) {
      refreshSchedulesBtnEl.addEventListener('click', () => { fetchSchedulesList(); });
    }
  `;
}
