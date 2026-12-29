import { useState } from 'preact/hooks';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import {
  api,
  type AgentSummary,
  type ScheduleSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { agentDisplayName, isAgentOptionAvailable } from '../../lib/domain-normalizers';
import { MemoryPanel } from './MemoryPanel';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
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
}

export function SchedulesPanel({ zh, agents, workflows, schedules, onRefresh }: SchedulesPanelProps) {
  const [form, setForm] = useState<{ editId?: string; values: ScheduleFormValues } | null>(null);
  const [detail, setDetail] = useState<{ schedule: ScheduleSummary; runs: Array<Record<string, unknown>>; showMemory: boolean } | null>(null);
  const [cronCheck, setCronCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [eventPayloadText, setEventPayloadText] = useState('{}');
  const [eventTypeDraft, setEventTypeDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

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
                <button type="button" class="pill-btn" disabled={busy} onClick={() => void runAction(`已手动触发 ${sc.name}`, () => api.triggerSchedule(sc.scheduleId))}>▶ {zh ? '立即执行' : 'Run Now'}</button>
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
            <button type="button" class="pill-btn" onClick={() => void openDetail(detail.schedule)}>{zh ? '刷新' : 'Refresh'}</button>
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
                      void openDetail(detail.schedule);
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
          <div>
            <strong style={{ fontSize: '12.5px' }}>{zh ? `最近运行记录（${detail.runs.length}）` : `Recent runs (${detail.runs.length})`}</strong>
            <div class="field-stack" style={{ gap: '4px', marginTop: '6px' }}>
              {detail.runs.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无运行记录' : 'No runs yet'}</div>}
              <PaginatedItems items={detail.runs} resetKey={detail.schedule.scheduleId} renderItem={(r, i) => {
                const errText = formatScheduleRunErrorSummary(r);
                return (
                  <div key={i} class="node-health-row" style={{ fontSize: '12px' }}>
                    <span class="mono">{String(r['status'] ?? '-')}</span>
                    <span class="mono">{String(r['startedAt'] ?? r['createdAt'] ?? '')}</span>
                    {errText ? <span style={{ color: r['status'] === 'failed' ? 'var(--err)' : 'var(--text-muted)' }}>{errText.slice(0, 300)}</span> : <span />}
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
