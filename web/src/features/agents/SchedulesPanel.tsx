import { useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type ScheduleSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { agentDisplayName, isAgentOptionAvailable } from '../../lib/domain-normalizers';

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
  const [schedName, setSchedName] = useState('');
  const [schedTargetKind, setSchedTargetKind] = useState<'agent' | 'workflow'>('agent');
  const [schedTargetId, setSchedTargetId] = useState('');
  const [schedCron, setSchedCron] = useState('0 9 * * *');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  async function handleCreateSchedule() {
    const requestedAgent = agents.find((agent) => agent.id === schedTargetId && isAgentOptionAvailable(agent));
    const tid = schedTargetKind === 'agent'
      ? (requestedAgent?.id ?? agents.find(isAgentOptionAvailable)?.id ?? '')
      : (workflows.some((wf) => wf.workflowId === schedTargetId) ? schedTargetId : workflows[0]?.workflowId ?? '');
    if (!schedName.trim() || !tid) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.createSchedule({
        name: schedName.trim(),
        enabled: true,
        target_kind: schedTargetKind,
        target_id: tid,
        trigger_kind: 'cron',
        cron_expr: schedCron.trim() || '0 9 * * *',
        task_prompt: schedPrompt.trim() || null,
      });
      setSchedName('');
      setSchedPrompt('');
      setNotice({ tone: 'ok', text: zh ? '已创建常驻定时任务' : 'Created resident schedule' });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Create schedule failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>⏰ {zh ? '新建常驻定时任务（可视化 Cron）' : 'New Resident Schedule (Visual Cron)'}</strong>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' }}>
          <input class="field-input" value={schedName} onInput={(e) => setSchedName((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '任务名称（如：每日早报巡检）' : 'Schedule name'} />
          <select class="field-select" value={schedTargetKind} onChange={(e) => setSchedTargetKind((e.currentTarget as HTMLSelectElement).value as 'agent' | 'workflow')}>
            <option value="agent">Agent</option>
            <option value="workflow">Workflow</option>
          </select>
          <select class="field-select" value={schedTargetId} onChange={(e) => setSchedTargetId((e.currentTarget as HTMLSelectElement).value)}>
            {schedTargetKind === 'agent'
              ? agents.map((agent) => (
                <option key={agent.id} value={agent.id} disabled={!isAgentOptionAvailable(agent)}>
                  {agentDisplayName(agent)}{!isAgentOptionAvailable(agent) ? (zh ? '（已禁用）' : ' (disabled)') : ''}
                </option>
              ))
              : workflows.map((wf) => <option key={wf.workflowId} value={wf.workflowId}>{wf.workflowId}</option>)}
          </select>
          <input class="field-input mono" value={schedCron} onInput={(e) => setSchedCron((e.currentTarget as HTMLInputElement).value)} placeholder="0 9 * * *" />
        </div>
        <div class="arena-team-chips">
          {CRON_PRESETS.map((p) => (
            <button key={p.expr} type="button" class={`team-chip ${schedCron === p.expr ? 'selected' : ''}`} onClick={() => setSchedCron(p.expr)}>
              {zh ? p.labelZh : p.labelEn} ({p.expr})
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <input class="field-input" value={schedPrompt} onInput={(e) => setSchedPrompt((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '定时触发时发送的指令…' : 'Prompt sent on each trigger…'} />
          <button type="button" class="pill-btn primary" disabled={busy || !schedName.trim()} onClick={() => void handleCreateSchedule()}>
            + {zh ? '创建定时' : 'Create'}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {schedules.map((sc) => (
          <div key={sc.scheduleId} class="node-health-row" style={{ padding: '12px 14px' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span class={`dot ${sc.enabled ? 'ok' : ''}`} />
                <strong>{sc.name}</strong>
                <span class="status-chip">{sc.targetKind}:{sc.targetId}</span>
                <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {sc.cronExpr || `${sc.intervalSeconds}s`} · {sc.enabled ? (zh ? '启用' : 'enabled') : (zh ? '暂停' : 'paused')} · {zh ? '下次' : 'next'}: {sc.nextRunAt || '-'} · {zh ? '最近' : 'last'}: {sc.lastStatus || '-'}
                </span>
              </div>
              {sc.taskPrompt && <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '3px' }}>{sc.taskPrompt}</div>}
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                class="pill-btn"
                onClick={async () => {
                  await api.triggerSchedule(sc.scheduleId);
                  setNotice({ tone: 'ok', text: zh ? `已手动触发 ${sc.name}` : `Triggered ${sc.name}` });
                  onRefresh();
                }}
              >
                ▶ {zh ? '立即执行' : 'Run Now'}
              </button>
              <button type="button" class="pill-btn" onClick={async () => { await api.updateSchedule(sc.scheduleId, { enabled: !sc.enabled }); onRefresh(); }}>
                {sc.enabled ? (zh ? '暂停' : 'Pause') : (zh ? '启用' : 'Enable')}
              </button>
              <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={async () => { await api.deleteSchedule(sc.scheduleId); onRefresh(); }}>
                ✕
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
