import { useEffect, useRef, useState } from 'preact/hooks';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import {
  api,
  type AgentSummary,
  type ScheduleSummary,
  type TaskSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { agentDisplayName, isAgentOptionAvailable } from '../../lib/domain-normalizers';
import { formatExecutionFallbackLabel, statusLabel, statusTone } from '../../lib/labels';
import { MemoryPanel } from './MemoryPanel';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
import { JsonViewer } from '../../components/JsonViewer';
import {
  formatScheduleRunDuration,
  formatScheduleTime,
  normalizeScheduleRun,
  pickPolledScheduleRun,
  scheduleRunPresentation,
  type ManualRunTrackerState,
  type ScheduleRunView,
} from './schedule-run-result';
import {
  buildScheduleBody,
  emptyScheduleFormValues,
  formatScheduleRunErrorSummary,
  scheduleToFormValues,
  type ScheduleFormValues,
} from './schedule-form-model';

const CRON_PRESETS: Array<{ labelZh: string; labelEn: string; expr: string }> = [
  { labelZh: '每 15 分钟', labelEn: 'Every 15m', expr: '*/15 * * * *' },
  { labelZh: '每小时整点', labelEn: 'Hourly', expr: '0 * * * *' },
  { labelZh: '每天 09:00', labelEn: 'Daily 09:00', expr: '0 9 * * *' },
  { labelZh: '工作日 09:00', labelEn: 'Weekdays 09:00', expr: '0 9 * * 1-5' },
  { labelZh: '每周一 08:00', labelEn: 'Mon 08:00', expr: '0 8 * * 1' },
];

interface SchedulesPanelProps {
  zh: boolean;
  agents: AgentSummary[];
  workflows: WorkflowCatalogSummary[];
  schedules: ScheduleSummary[];
  onRefresh: () => void;
  onOpenWorkflowRunDetail?: (runId: string) => void;
}

export function SchedulesPanel({ zh, agents, workflows, schedules, onRefresh, onOpenWorkflowRunDetail }: SchedulesPanelProps) {
  const [form, setForm] = useState<{ editId?: string; values: ScheduleFormValues } | null>(null);
  const [detail, setDetail] = useState<{ schedule: ScheduleSummary; runs: Array<Record<string, unknown>>; showMemory: boolean } | null>(null);
  const [cronCheck, setCronCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [eventPayloadText, setEventPayloadText] = useState('{}');
  const [eventTypeDraft, setEventTypeDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [manualRuns, setManualRuns] = useState<Record<string, ManualRunTrackerState>>({});
  const manualRunsRef = useRef(manualRuns);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const hasRunningManual = Object.values(manualRuns).some((e) => e.phase === 'running');

  function updateManualRuns(fn: (prev: Record<string, ManualRunTrackerState>) => Record<string, ManualRunTrackerState>) {
    const next = fn(manualRunsRef.current);
    manualRunsRef.current = next;
    setManualRuns(next);
  }

  async function refreshDetailSilent(scheduleId: string) {
    try {
      const res = await api.getSchedule(scheduleId);
      if (!res.schedule) return;
      const schedule = res.schedule;
      setDetail((prev) => (prev && prev.schedule.scheduleId === scheduleId ? { ...prev, schedule, runs: res.runs ?? [] } : prev));
    } catch {
      // transient refresh errors ignored
    }
  }

  useEffect(() => {
    if (!hasRunningManual) return;
    const clockTimer = setInterval(() => setClockNow(Date.now()), 1000);
    const pollTimer = setInterval(() => {
      const activeIds = Object.entries(manualRunsRef.current)
        .filter(([, entry]) => entry.phase === 'running')
        .map(([id]) => id);
      if (!activeIds.length) return;
      void (async () => {
        let anyFinished = false;
        for (const scheduleId of activeIds) {
          try {
            const res = await api.getSchedule(scheduleId);
            if (res.schedule) {
              const schedule = res.schedule;
              setDetail((prev) => (prev && prev.schedule.scheduleId === scheduleId ? { ...prev, schedule, runs: res.runs ?? [] } : prev));
            }
            const runs = (res.runs ?? [])
              .map((r) => normalizeScheduleRun(r))
              .filter((r): r is ScheduleRunView => Boolean(r));
            updateManualRuns((prev) => {
              const cur = prev[scheduleId];
              if (!cur || cur.phase !== 'running') return prev;
              const candidate = pickPolledScheduleRun(runs, { runSeqId: cur.runSeqId, startedAtMs: cur.startedAtMs });
              if (!candidate) {
                if (cur.fetchError && Date.now() - cur.startedAtMs > 15_000) {
                  return { ...prev, [scheduleId]: { ...cur, phase: 'finished' } };
                }
                return prev;
              }
              const shouldFinish = Boolean(candidate.finishedAt) && (Boolean(cur.httpSettled) || Boolean(cur.fetchError));
              if (shouldFinish) anyFinished = true;
              return {
                ...prev,
                [scheduleId]: {
                  ...cur,
                  run: candidate,
                  runSeqId: candidate.runSeqId ?? cur.runSeqId,
                  ...(shouldFinish
                    ? {
                        phase: 'finished' as const,
                        ...(cur.fetchError
                          ? { note: zh ? '长连接响应中断，以下结果通过后端运行记录轮询确认' : 'Connection dropped; result confirmed via backend run record polling' }
                          : {}),
                      }
                    : {}),
                },
              };
            });
          } catch {
            // ignore transient poll failures
          }
        }
        if (anyFinished) onRefreshRef.current();
      })();
    }, 2500);
    return () => {
      clearInterval(clockTimer);
      clearInterval(pollTimer);
    };
  }, [hasRunningManual, zh]);

  async function handleManualTrigger(sc: ScheduleSummary) {
    updateManualRuns((prev) => ({
      ...prev,
      [sc.scheduleId]: { phase: 'running', startedAtMs: Date.now() },
    }));
    setNotice(null);
    try {
      const res = await api.triggerSchedule(sc.scheduleId);
      const run = normalizeScheduleRun(res.run ?? null);
      const stillActive = Boolean(run && !run.finishedAt && scheduleRunPresentation(run.status, false).isActive);
      let alive = false;
      updateManualRuns((prev) => {
        const cur = prev[sc.scheduleId];
        if (!cur) return prev;
        alive = true;
        return {
          ...prev,
          [sc.scheduleId]: {
            ...cur,
            phase: stillActive ? 'running' : 'finished',
            httpSettled: true,
            run: run ?? cur.run,
            runSeqId: run?.runSeqId ?? cur.runSeqId,
          },
        };
      });
      if (alive) {
        onRefreshRef.current();
        void refreshDetailSilent(sc.scheduleId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateManualRuns((prev) => (
        prev[sc.scheduleId] ? { ...prev, [sc.scheduleId]: { ...prev[sc.scheduleId]!, fetchError: msg } } : prev
      ));
    }
  }

  function dismissManualRun(scheduleId: string) {
    updateManualRuns((prev) => {
      if (!prev[scheduleId]) return prev;
      const next = { ...prev };
      delete next[scheduleId];
      return next;
    });
  }

  function renderManualRunPanel(scheduleId: string, targetKind: 'agent' | 'workflow') {
    const entry = manualRuns[scheduleId];
    if (!entry) return null;
    return (
      <ManualRunResultPanel
        scheduleId={scheduleId}
        entry={entry}
        zh={zh}
        targetKind={targetKind}
        clockNow={clockNow}
        onDismiss={() => dismissManualRun(scheduleId)}
        onOpenWorkflowRunDetail={onOpenWorkflowRunDetail}
      />
    );
  }

  function defaultTargetId(kind: 'agent' | 'workflow'): string {
    if (kind === 'agent') return agents.find(isAgentOptionAvailable)?.id ?? '';
    return workflows[0]?.workflowId ?? '';
  }

  function openCreate() {
    const v = emptyScheduleFormValues();
    v.targetId = defaultTargetId(v.targetKind);
    setForm({ values: v });
    setCronCheck(null);
  }

  async function openEdit(sc: ScheduleSummary) {
    setBusy(true);
    try {
      const res = await api.getSchedule(sc.scheduleId);
      setForm({ editId: sc.scheduleId, values: scheduleToFormValues(res.schedule ?? sc) });
      setCronCheck(null);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Load schedule failed' });
    } finally {
      setBusy(false);
    }
  }

  async function openDetail(sc: ScheduleSummary) {
    try {
      const res = await api.getSchedule(sc.scheduleId);
      const schedule = res.schedule ?? sc;
      setDetail({ schedule, runs: res.runs ?? [], showMemory: false });
      setEventTypeDraft(schedule.eventType ?? '');
      setEventPayloadText('{}');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Load detail failed' });
    }
  }

  async function handleSaveSchedule() {
    if (!form) return;
    let body: Record<string, unknown>;
    try {
      body = buildScheduleBody(form.values);
      if (!form.values.name.trim()) throw new Error(zh ? '请填写任务名称' : 'Schedule name is required');
      if (!form.values.targetId.trim()) throw new Error(zh ? '请选择执行目标' : 'Target is required');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      if (form.editId) await api.updateSchedule(form.editId, body);
      else await api.createSchedule(body);
      setForm(null);
      setNotice({ tone: 'ok', text: zh ? '已保存定时任务' : 'Schedule saved' });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Save failed' });
    } finally {
      setBusy(false);
    }
  }

  async function runAction(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      setNotice({ tone: 'ok', text: label });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  function patchValues(p: Partial<ScheduleFormValues>) {
    setForm((prev) => prev ? { ...prev, values: { ...prev.values, ...p } } : prev);
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      <div class="inline-card-head">
        <span style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
          {zh ? '支持 Cron / 间隔 / 事件三种触发方式、重叠与错过策略、预算上限与熔断重置。' : 'Cron, interval and event schedules with policies, budgets and circuit reset.'}
        </span>
        <button type="button" class="pill-btn primary" onClick={openCreate}>+ {zh ? '新建定时任务' : 'New Schedule'}</button>
      </div>

      {form && (
        <ModalDialog
          size="lg"
          testId="schedule-form-modal"
          title={form.editId ? (zh ? '编辑定时任务' : 'Edit Schedule') : (zh ? '新建定时任务' : 'New Schedule')}
          onClose={() => setForm(null)}
          footer={(
            <>
              <button type="button" class="pill-btn" onClick={() => setForm(null)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSaveSchedule()}>{busy ? '…' : (zh ? '保存定时任务' : 'Save')}</button>
            </>
          )}
        >
          <div class="field-stack" data-schedule-form="1">
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '任务名称' : 'Name'}</span>
              <input class="field-input" value={form.values.name} onInput={(e) => patchValues({ name: (e.currentTarget as HTMLInputElement).value })} placeholder={zh ? '如：每日早报巡检' : 'Schedule name'} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '目标类型 target_kind' : 'Target kind'}</span>
              <select class="field-select" value={form.values.targetKind} onChange={(e) => {
                const k = (e.currentTarget as HTMLSelectElement).value as 'agent' | 'workflow';
                patchValues({ targetKind: k, targetId: defaultTargetId(k) });
              }}>
                <option value="agent">Agent</option>
                <option value="workflow">Workflow</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">target_id</span>
              <select class="field-select" value={form.values.targetId} onChange={(e) => patchValues({ targetId: (e.currentTarget as HTMLSelectElement).value })}>
                {form.values.targetKind === 'agent'
                  ? Array.from(new Set([...(form.values.targetId ? [form.values.targetId] : []), ...agents.map((a) => a.id)])).map((id) => {
                    const ag = agents.find((a) => a.id === id);
                    return <option key={id} value={id} disabled={ag ? !isAgentOptionAvailable(ag) : false}>{ag ? agentDisplayName(ag) : id}{ag && !isAgentOptionAvailable(ag) ? '（已禁用）' : ''}</option>;
                  })
                  : Array.from(new Set([...(form.values.targetId ? [form.values.targetId] : []), ...workflows.map((wf) => wf.workflowId)])).map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
            {form.values.targetKind === 'workflow' && (
              <label class="field-group">
                <span class="field-label">target_version（{zh ? '可选' : 'optional'}）</span>
                <input class="field-input mono" value={form.values.targetVersion} onInput={(e) => patchValues({ targetVersion: (e.currentTarget as HTMLInputElement).value })} />
              </label>
            )}
          </div>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">trigger_kind</span>
              <select class="field-select" value={form.values.triggerKind} onChange={(e) => patchValues({ triggerKind: (e.currentTarget as HTMLSelectElement).value as ScheduleFormValues['triggerKind'] })}>
                <option value="cron">cron</option>
                <option value="interval">interval</option>
                <option value="event">event</option>
              </select>
            </label>
            {form.values.triggerKind === 'cron' && (
              <label class="field-group">
                <span class="field-label">cron_expr</span>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input class="field-input mono" value={form.values.cronExpr} onInput={(e) => patchValues({ cronExpr: (e.currentTarget as HTMLInputElement).value })} />
                  <button
                    type="button"
                    class="pill-btn"
                    onClick={async () => {
                      try {
                        const res = await api.validateScheduleCron(form.values.cronExpr, form.values.timezone);
                        setCronCheck({ ok: true, text: `Cron 合法 · 下次触发 ${res.nextRunAt ?? ''}` });
                      } catch (err) {
                        setCronCheck({ ok: false, text: err instanceof Error ? err.message : String(err) });
                      }
                    }}
                  >
                    {zh ? '校验' : 'Check'}
                  </button>
                </div>
              </label>
            )}
            {form.values.triggerKind === 'interval' && (
              <label class="field-group">
                <span class="field-label">interval_seconds</span>
                <input class="field-input mono" type="number" min={1} value={form.values.intervalSeconds} onInput={(e) => patchValues({ intervalSeconds: (e.currentTarget as HTMLInputElement).value })} />
              </label>
            )}
            {form.values.triggerKind === 'event' && (
              <label class="field-group">
                <span class="field-label">event_type</span>
                <input class="field-input mono" value={form.values.eventType} onInput={(e) => patchValues({ eventType: (e.currentTarget as HTMLInputElement).value })} placeholder="git_commit" />
              </label>
            )}
            <label class="field-group">
              <span class="field-label">timezone</span>
              <input class="field-input mono" value={form.values.timezone} onInput={(e) => patchValues({ timezone: (e.currentTarget as HTMLInputElement).value })} />
            </label>
          </div>

          {form.values.triggerKind === 'cron' && (
            <div class="arena-team-chips">
              {CRON_PRESETS.map((p) => (
                <button key={p.expr} type="button" class={`team-chip ${form.values.cronExpr === p.expr ? 'selected' : ''}`} onClick={() => patchValues({ cronExpr: p.expr })}>
                  {zh ? p.labelZh : p.labelEn} ({p.expr})
                </button>
              ))}
            </div>
          )}
          {cronCheck && <div class={`status-chip ${cronCheck.ok ? 'ok' : 'err'}`}>{cronCheck.text}</div>}

          <label class="field-group">
            <span class="field-label">task_prompt</span>
            <textarea class="field-textarea" rows={2} value={form.values.taskPrompt} onInput={(e) => patchValues({ taskPrompt: (e.currentTarget as HTMLTextAreaElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">inputs（JSON 对象）</span>
            <textarea class="field-textarea mono" rows={3} value={form.values.inputsText} onInput={(e) => patchValues({ inputsText: (e.currentTarget as HTMLTextAreaElement).value })} />
          </label>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">overlap_policy</span>
              <select class="field-select" value={form.values.overlapPolicy} onChange={(e) => patchValues({ overlapPolicy: (e.currentTarget as HTMLSelectElement).value as ScheduleFormValues['overlapPolicy'] })}>
                <option value="skip">skip</option>
                <option value="allow">allow</option>
                <option value="cancel_previous">cancel_previous</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">misfire_policy</span>
              <select class="field-select" value={form.values.misfirePolicy} onChange={(e) => patchValues({ misfirePolicy: (e.currentTarget as HTMLSelectElement).value as ScheduleFormValues['misfirePolicy'] })}>
                <option value="skip_stale">skip_stale</option>
                <option value="run_once">run_once</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">memory_namespace</span>
              <input class="field-input mono" value={form.values.memoryNamespace} onInput={(e) => patchValues({ memoryNamespace: (e.currentTarget as HTMLInputElement).value })} />
            </label>
          </div>
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '预算数值与记忆空间留空表示不修改原值（后端 PATCH 限制）' : 'Blank budgets/memory namespace preserve existing values on PATCH.'}</div>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">max_daily_runs（≤1000）</span>
              <input class="field-input mono" value={form.values.maxDailyRuns} onInput={(e) => patchValues({ maxDailyRuns: (e.currentTarget as HTMLInputElement).value })} />
            </label>
            <label class="field-group">
              <span class="field-label">daily_token_budget</span>
              <input class="field-input mono" value={form.values.dailyTokenBudget} onInput={(e) => patchValues({ dailyTokenBudget: (e.currentTarget as HTMLInputElement).value })} />
            </label>
            <label class="field-group">
              <span class="field-label">max_consecutive_failures（≤20）</span>
              <input class="field-input mono" value={form.values.maxConsecutiveFailures} onInput={(e) => patchValues({ maxConsecutiveFailures: (e.currentTarget as HTMLInputElement).value })} />
            </label>
          </div>

          <details>
            <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '前置检查工具 preflight（可选）' : 'Preflight tool (optional)'}</summary>
            <div class="field-stack" style={{ marginTop: '6px' }}>
              <input class="field-input mono" placeholder="preflight_tool" value={form.values.preflightTool} onInput={(e) => patchValues({ preflightTool: (e.currentTarget as HTMLInputElement).value })} />
              <textarea class="field-textarea mono" rows={2} placeholder="preflight_args JSON" value={form.values.preflightArgsText} onInput={(e) => patchValues({ preflightArgsText: (e.currentTarget as HTMLTextAreaElement).value })} />
            </div>
          </details>

          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input type="checkbox" checked={form.values.enabled} onChange={(e) => patchValues({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
            <span>enabled</span>
          </label>

          </div>
        </ModalDialog>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <PaginatedItems items={schedules} renderItem={(sc) => (
          <div key={sc.scheduleId} class="inline-card" style={{ padding: '12px 14px' }} data-schedule-id={sc.scheduleId}>
            <div class="node-health-row">
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span class={`dot ${sc.enabled ? 'ok' : ''}`} />
                  <strong>{sc.name}</strong>
                  {sc.targetKind === 'workflow' && sc.targetId.startsWith('ops.') && (
                    <span class="status-chip accent">{zh ? '运维内置' : 'Ops Built-in'}</span>
                  )}
                  <span class="status-chip">{sc.targetKind}:{sc.targetId}</span>
                  <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    {sc.triggerKind === 'event' ? `event:${sc.eventType ?? ''}` : sc.triggerKind === 'interval' ? `${sc.intervalSeconds ?? ''}s` : sc.cronExpr || ''} · {sc.enabled ? (zh ? '启用' : 'enabled') : (zh ? '暂停' : 'paused')} · {zh ? '下次' : 'next'}: {sc.nextRunAt || '-'} · {zh ? '最近' : 'last'}: {sc.lastStatus || '-'}
                    {sc.consecutiveFailures ? ` · 连败 ${sc.consecutiveFailures}` : ''}
                  </span>
                </div>
                {sc.taskPrompt && <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '3px' }}>{sc.taskPrompt}</div>}
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn" disabled={busy} onClick={() => void openEdit(sc)}>{zh ? '编辑' : 'Edit'}</button>
                <button type="button" class="pill-btn" onClick={() => void openDetail(sc)}>{zh ? '详情' : 'Detail'}</button>
                <button
                  type="button"
                  class="pill-btn primary"
                  disabled={manualRuns[sc.scheduleId]?.phase === 'running'}
                  data-schedule-run-now={sc.scheduleId}
                  onClick={() => void handleManualTrigger(sc)}
                >
                  {manualRuns[sc.scheduleId]?.phase === 'running' ? (zh ? '执行中…' : 'Running…') : `▶ ${zh ? '立即执行' : 'Run Now'}`}
                </button>
                <button type="button" class="pill-btn" disabled={busy} onClick={() => void runAction(`已重置熔断 ${sc.name}`, () => api.resetScheduleCircuit(sc.scheduleId))}>{zh ? '重置熔断' : 'Reset Circuit'}</button>
                <button type="button" class="pill-btn" disabled={busy} onClick={() => void runAction(sc.enabled ? '已暂停' : '已启用', () => api.updateSchedule(sc.scheduleId, { enabled: !sc.enabled }))}>
                  {sc.enabled ? (zh ? '暂停' : 'Pause') : (zh ? '启用' : 'Enable')}
                </button>
                <button
                  type="button"
                  class="pill-btn"
                  style={{ color: 'var(--err)' }}
                  onClick={async () => {
                    if (!(await confirmAction({
                      title: zh ? '删除定时任务' : 'Delete schedule',
                      message: zh ? `确定删除定时任务 ${sc.name}？` : `Delete schedule ${sc.name}?`,
                      confirmText: zh ? '删除' : 'Delete',
                      cancelText: zh ? '取消' : 'Cancel',
                    }))) return;
                    void runAction('已删除定时任务', () => api.deleteSchedule(sc.scheduleId));
                    if (detail?.schedule.scheduleId === sc.scheduleId) setDetail(null);
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
            {renderManualRunPanel(sc.scheduleId, sc.targetKind)}
          </div>
        )} />
      </div>

      {detail && (
        <ModalDialog
          size="lg"
          testId="schedule-detail-modal"
          title={`${zh ? '定时任务详情' : 'Schedule detail'} · ${detail.schedule.name}`}
          onClose={() => setDetail(null)}
          headerRight={(
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <button
                type="button"
                class="pill-btn primary"
                disabled={manualRuns[detail.schedule.scheduleId]?.phase === 'running'}
                data-schedule-detail-run-now
                onClick={() => void handleManualTrigger(detail.schedule)}
              >
                {manualRuns[detail.schedule.scheduleId]?.phase === 'running' ? (zh ? '执行中…' : 'Running…') : `▶ ${zh ? '立即执行' : 'Run Now'}`}
              </button>
              <button type="button" class="pill-btn" onClick={() => void refreshDetailSilent(detail.schedule.scheduleId)}>{zh ? '刷新' : 'Refresh'}</button>
            </div>
          )}
          footer={(
            <button type="button" class="pill-btn" onClick={() => setDetail(null)}>{zh ? '关闭' : 'Close'}</button>
          )}
        >
          <div class="field-stack" data-schedule-detail={detail.schedule.scheduleId}>
          <div style={{ fontSize: '12px' }}>ID: <span class="mono">{detail.schedule.scheduleId}</span> · memory_namespace: <span class="mono">{detail.schedule.memoryNamespace || '-'}</span></div>
          <div>
            <button type="button" class="pill-btn" onClick={() => setDetail((p) => p ? { ...p, showMemory: !p.showMemory } : p)}>
              {detail.showMemory ? (zh ? '收起记忆' : 'Hide memory') : (zh ? '查看记忆 Memory' : 'View memory')}
            </button>
          </div>
          {detail.showMemory && detail.schedule.memoryNamespace && (
            <MemoryPanel namespace={detail.schedule.memoryNamespace} zh={zh} onNotice={(tone, text) => setNotice({ tone, text })} />
          )}
          {detail.showMemory && !detail.schedule.memoryNamespace && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '未配置 memory_namespace' : 'No memory_namespace configured'}</div>}
          {detail.schedule.triggerKind === 'event' && (
            <div class="inline-card" style={{ background: 'var(--bg-canvas)' }}>
              <div class="field-label">{zh ? '发送测试事件' : 'Emit test event'}</div>
              <div style={{ display: 'flex', gap: '6px', marginTop: '4px', flexWrap: 'wrap' }}>
                <input class="field-input mono" value={eventTypeDraft} onInput={(e) => setEventTypeDraft((e.currentTarget as HTMLInputElement).value)} placeholder="event_type" />
                <input class="field-input mono" style={{ flex: 1, minWidth: '200px' }} value={eventPayloadText} onInput={(e) => setEventPayloadText((e.currentTarget as HTMLInputElement).value)} placeholder="payload JSON {}" />
                <button
                  type="button"
                  class="pill-btn primary"
                  onClick={async () => {
                    try {
                      const payload = JSON.parse(eventPayloadText || '{}') as Record<string, unknown>;
                      const res = await api.emitScheduleEvent(eventTypeDraft.trim(), payload);
                      setNotice({ tone: 'ok', text: `事件已发送 · 触发 ${res.triggeredCount ?? 0} 个任务` });
                      void refreshDetailSilent(detail.schedule.scheduleId);
                    } catch (err) {
                      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
                    }
                  }}
                >
                  {zh ? '发送事件' : 'Emit'}
                </button>
              </div>
            </div>
          )}
          {renderManualRunPanel(detail.schedule.scheduleId, detail.schedule.targetKind)}

          <div>
            <strong style={{ fontSize: '12.5px' }}>{zh ? `最近运行记录（${detail.runs.length}）` : `Recent runs (${detail.runs.length})`}</strong>
            <div class="field-stack" style={{ gap: '6px', marginTop: '6px' }}>
              {detail.runs.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无运行记录' : 'No runs yet'}</div>}
              <PaginatedItems items={detail.runs} resetKey={detail.schedule.scheduleId} renderItem={(r, i) => {
                const status = String(r['status'] ?? '');
                const summaryText = formatScheduleRunErrorSummary(r);
                const run = normalizeScheduleRun(r);
                const startedRaw = (typeof r['startedAt'] === 'string' ? r['startedAt'] : null) ?? (typeof r['createdAt'] === 'string' ? r['createdAt'] : null);
                return (
                  <div key={run?.runSeqId ?? i} class="entity-card" style={{ fontSize: '12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span class={`status-chip ${statusTone(status)}`}>{statusLabel(status, zh)}</span>
                        <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                          {r['triggerReason'] === 'manual' ? (zh ? '手动触发' : 'Manual') : r['triggerReason'] === 'event' ? (zh ? '事件触发' : 'Event') : (zh ? '定时触发' : 'Scheduled')}
                        </span>
                        {run?.tokensUsed ? <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Token: {run.tokensUsed}</span> : null}
                      </span>
                      <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                        {formatScheduleTime(startedRaw)}
                        {run?.startedAt ? ` · ${zh ? '耗时' : 'duration'} ${formatScheduleRunDuration(run.startedAt, run.finishedAt)}` : ''}
                      </span>
                    </div>
                    {summaryText && (
                      <div style={{ marginTop: '6px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.55, color: status === 'failed' ? 'var(--err)' : 'var(--text-secondary)' }}>
                        {summaryText}
                      </div>
                    )}
                    {run?.dispatchedRunId && detail.schedule.targetKind === 'workflow' && onOpenWorkflowRunDetail && (
                      <div style={{ marginTop: '6px' }}>
                        <button type="button" class="pill-btn" onClick={() => onOpenWorkflowRunDetail(run.dispatchedRunId!)}>{zh ? '查看工作流运行详情' : 'View workflow run'}</button>
                      </div>
                    )}
                  </div>
                );
              }} />
            </div>
          </div>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}

function ManualRunResultPanel({
  scheduleId,
  entry,
  zh,
  targetKind,
  clockNow,
  onDismiss,
  onOpenWorkflowRunDetail,
}: {
  scheduleId: string;
  entry: ManualRunTrackerState;
  zh: boolean;
  targetKind: 'agent' | 'workflow';
  clockNow: number;
  onDismiss: () => void;
  onOpenWorkflowRunDetail?: (runId: string) => void;
}) {
  const run = entry.run;
  const status = run?.status ?? 'dispatched';
  const pres = scheduleRunPresentation(status, entry.phase === 'finished');
  const active = entry.phase === 'running' || Boolean(run && !run.finishedAt && pres.isActive);
  const duration = formatScheduleRunDuration(run?.startedAt ?? entry.startedAtMs, run?.finishedAt ?? (active ? clockNow : null), clockNow);
  const borderColor = pres.tone === 'err' ? 'var(--err)' : pres.tone === 'accent' || active ? 'var(--accent)' : pres.tone === 'ok' ? 'var(--accent)' : 'var(--border-subtle)';

  return (
    <div
      data-schedule-run-result={scheduleId}
      style={{ marginTop: '10px', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--border-subtle)', borderLeft: `3px solid ${borderColor}`, background: 'var(--bg-canvas)' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '12.5px' }}>{zh ? '手动触发结果' : 'Manual Run Result'}</strong>
          {run || active ? (
            <span class={`status-chip ${active && !run ? 'accent' : statusTone(status)}`}>{run ? statusLabel(status, zh) : (zh ? '执行中' : 'Running')}</span>
          ) : (
            <span class="status-chip err">{zh ? '触发失败' : 'Trigger failed'}</span>
          )}
          <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
            {active ? (zh ? `已等待 ${duration}` : `Elapsed ${duration}`) : (zh ? `耗时 ${duration}` : `Duration ${duration}`)}
          </span>
        </div>
        <button type="button" class="icon-btn" aria-label={zh ? '关闭结果面板' : 'Close result panel'} onClick={onDismiss}>✕</button>
      </div>

      {active && (
        <div style={{ fontSize: '12px', color: 'var(--accent)', marginTop: '6px' }}>
          {entry.fetchError
            ? (zh ? '长连接响应中断（可能被网关超时截断），正在后台通过运行记录持续跟踪执行状态…' : 'Connection dropped; tracking run status via backend polling…')
            : (zh ? '任务正在执行，完成后此处会自动显示结果，无需刷新或去别处查找。' : 'Task is running; results will appear here automatically on completion.')}
        </div>
      )}

      {run?.summary && (
        <div style={{ marginTop: '8px', fontSize: '12.5px', lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: status === 'failed' ? 'var(--err)' : 'var(--text-primary)' }}>
          {run.summary}
        </div>
      )}

      {!active && run && pres.headlineZh && status !== 'succeeded' && (
        <div style={{ marginTop: '6px', fontSize: '12px', color: status === 'failed' ? 'var(--err)' : 'var(--text-secondary)' }}>
          {zh ? pres.headlineZh : pres.headlineEn}
        </div>
      )}

      {entry.phase === 'finished' && !run && entry.fetchError && (
        <div style={{ marginTop: '8px', fontSize: '12.5px', color: 'var(--err)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{entry.fetchError}</div>
      )}

      {entry.note && <div style={{ marginTop: '6px', fontSize: '11.5px', color: 'var(--text-muted)' }}>{entry.note}</div>}

      {run && (
        <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
          <span>{zh ? '开始' : 'Start'}: {formatScheduleTime(run.startedAt)}</span>
          {run.finishedAt && <span>{zh ? '完成' : 'End'}: {formatScheduleTime(run.finishedAt)}</span>}
          {run.tokensUsed > 0 && <span>Token: {run.tokensUsed}</span>}
          {run.dispatchedRunId && <span>Run ID: {run.dispatchedRunId}</span>}
        </div>
      )}

      {run && !active && run.dispatchedRunId && targetKind === 'workflow' && onOpenWorkflowRunDetail && (
        <div style={{ marginTop: '8px' }}>
          <button type="button" class="pill-btn primary" onClick={() => onOpenWorkflowRunDetail(run.dispatchedRunId!)}>
            {zh ? '查看工作流运行详情（DAG / 产物 / 审批）' : 'Open Workflow Run Detail (DAG / Artifacts / Approvals)'}
          </button>
        </div>
      )}

      {run && !active && run.dispatchedRunId && targetKind === 'agent' && (
        <ScheduleTaskOutputPanel runId={run.dispatchedRunId} zh={zh} />
      )}

      {run?.preflightResult && Object.keys(run.preflightResult).length > 0 && (
        <details style={{ marginTop: '8px' }}>
          <summary style={{ cursor: 'pointer', fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '前置检查原始返回 preflightResult' : 'Preflight raw output'}</summary>
          <JsonViewer value={run.preflightResult} zh={zh} maxHeight={200} compact />
        </details>
      )}
    </div>
  );
}

function ScheduleTaskOutputPanel({ runId, zh }: { runId: string; zh: boolean }) {
  const [task, setTask] = useState<TaskSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeArtifact, setActiveArtifact] = useState<string | null>(null);
  const [artifactText, setArtifactText] = useState('');
  const [artifactLoading, setArtifactLoading] = useState(false);
  const artifactReqSeqRef = useRef(0);

  useEffect(() => {
    let alive = true;
    artifactReqSeqRef.current += 1;
    setTask(null);
    setError(null);
    setActiveArtifact(null);
    setArtifactText('');
    setArtifactLoading(false);
    setLoading(true);
    api.getTaskDetail(runId)
      .then((res) => { if (alive) { setTask(res.task ?? null); setLoading(false); } })
      .catch((err) => { if (alive) { setError(err instanceof Error ? err.message : String(err)); setLoading(false); } });
    return () => { alive = false; artifactReqSeqRef.current += 1; };
  }, [runId]);

  async function loadArtifact(name: string) {
    if (activeArtifact === name) {
      artifactReqSeqRef.current += 1;
      setActiveArtifact(null);
      setArtifactLoading(false);
      return;
    }
    const seq = ++artifactReqSeqRef.current;
    setActiveArtifact(name);
    setArtifactLoading(true);
    setArtifactText('');
    try {
      const res = await api.getTaskArtifactText(runId, name);
      if (seq !== artifactReqSeqRef.current) return;
      setArtifactText(res.content ?? res.text ?? '');
    } catch (err) {
      if (seq !== artifactReqSeqRef.current) return;
      setArtifactText(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === artifactReqSeqRef.current) setArtifactLoading(false);
    }
  }

  if (loading) return <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '正在加载 Agent 任务完整输出…' : 'Loading task output…'}</div>;
  if (error) return <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--err)' }}>{error}</div>;
  if (!task) return null;

  const hasResult = task.result !== null && task.result !== undefined && !(typeof task.result === 'object' && Object.keys(task.result as object).length === 0);

  return (
    <div style={{ marginTop: '8px', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--border-subtle)' }} data-schedule-task-output={runId}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: hasResult ? '6px' : '0', flexWrap: 'wrap' }}>
        <span class="field-label" style={{ marginBottom: 0 }}>{zh ? 'Agent 任务完整输出' : 'Agent Task Output'}</span>
        <span class={`status-chip ${statusTone(task.status)}`}>{statusLabel(task.status, zh)}</span>
        {formatExecutionFallbackLabel(
          task.metrics && typeof task.metrics['effectiveAdapter'] === 'string' ? task.metrics['effectiveAdapter'] as string : null,
          task.metrics && typeof task.metrics['fallbackReason'] === 'string' ? task.metrics['fallbackReason'] as string : null,
          zh,
        ) && (
          <span class="status-chip warn" data-adapter-fallback-badge style={{ fontSize: '11px' }}>
            {formatExecutionFallbackLabel(
              task.metrics && typeof task.metrics['effectiveAdapter'] === 'string' ? task.metrics['effectiveAdapter'] as string : null,
              task.metrics && typeof task.metrics['fallbackReason'] === 'string' ? task.metrics['fallbackReason'] as string : null,
              zh,
            )}
          </span>
        )}
      </div>
      {hasResult && <JsonViewer value={task.result} zh={zh} maxHeight={260} compact />}
      {task.artifacts && task.artifacts.length > 0 && (
        <div style={{ marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '产物文件：' : 'Artifacts:'}</span>
          {task.artifacts.map((a) => (
            <button key={a.name} type="button" class={`pill-btn ${activeArtifact === a.name ? 'primary' : ''}`} onClick={() => void loadArtifact(a.name)}>
              {a.name}
            </button>
          ))}
        </div>
      )}
      {activeArtifact && (
        <pre class="mono" style={{ marginTop: '6px', maxHeight: '240px', overflow: 'auto', fontSize: '11.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '8px', background: 'var(--bg-surface)', borderRadius: '6px' }}>
          {artifactLoading ? (zh ? '加载产物内容中…' : 'Loading artifact…') : artifactText}
        </pre>
      )}
    </div>
  );
}
