import { useEffect, useState } from 'preact/hooks';
import { api, type AgentQualityReportData } from '../../../lib/api';
import { DIFFICULTY_BANDS, buildQualityQuery, fmtMs, fmtPct } from './ops-model';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';

interface AgentQualitySectionProps {
  zh: boolean;
  presetAgentId?: string;
  presetReportUrl?: string;
  queryNonce?: number;
}

interface QualityFormState {
  agent_id: string;
  days: number | '';
  min_sample_size: number | '';
  limit: number | '';
  task_class: string;
  difficulty_band: string;
}

export function AgentQualitySection({ zh, presetAgentId = '', presetReportUrl = '', queryNonce = 0 }: AgentQualitySectionProps) {
  const [form, setForm] = useState<QualityFormState>(() => ({
    agent_id: presetAgentId,
    days: '',
    min_sample_size: '',
    limit: '',
    task_class: '',
    difficulty_band: '',
  }));
  const [report, setReport] = useState<AgentQualityReportData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usedUrl, setUsedUrl] = useState('');
  const cohortPg = usePagination(report?.cohorts ?? [], 10, [usedUrl]);

  async function executeQuery(pathOrQuery: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.getAgentQualityReport(pathOrQuery);
      setReport(res);
      setUsedUrl(pathOrQuery || '/api/agents/quality');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function manualQuery() {
    const built = buildQualityQuery(form);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    await executeQuery(built.query);
  }

  useEffect(() => {
    setForm({ agent_id: presetAgentId, days: '', min_sample_size: '', limit: '', task_class: '', difficulty_band: '' });
    const initialBuilt = buildQualityQuery({ agent_id: presetAgentId });
    void executeQuery(presetReportUrl || (initialBuilt.ok ? initialBuilt.query : ''));
  }, [presetAgentId, presetReportUrl, queryNonce]);

  function patch(p: Partial<QualityFormState>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  return (
    <div class="field-stack" data-agent-quality-section style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? 'Agent 质量报告筛选' : 'Agent Quality Report'}</strong>
          <button type="button" class="pill-btn primary" data-run-quality disabled={busy} onClick={() => void manualQuery()}>
            {busy ? (zh ? '查询中…' : 'Loading…') : (zh ? '查询质量报告' : 'Query Report')}
          </button>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">agent_id（可选）</span>
            <input class="field-input mono" data-field="quality-agent-id" value={form.agent_id} onInput={(e) => patch({ agent_id: (e.currentTarget as HTMLInputElement).value })} placeholder="留空统计全部 Agent" />
          </label>
          <label class="field-group">
            <span class="field-label">days（1–365）</span>
            <input type="number" min={1} max={365} class="field-input mono" value={form.days} placeholder="默认 30" onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ days: v === '' ? '' : Number(v) }); }} />
          </label>
          <label class="field-group">
            <span class="field-label">min_sample_size（5–100）</span>
            <input type="number" min={5} max={100} class="field-input mono" value={form.min_sample_size} placeholder="默认 10" onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ min_sample_size: v === '' ? '' : Number(v) }); }} />
          </label>
          <label class="field-group">
            <span class="field-label">limit（100–5000）</span>
            <input type="number" min={100} max={5000} class="field-input mono" value={form.limit} placeholder="默认 2000" onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ limit: v === '' ? '' : Number(v) }); }} />
          </label>
          <label class="field-group">
            <span class="field-label">task_class（可选）</span>
            <input class="field-input mono" value={form.task_class} onInput={(e) => patch({ task_class: (e.currentTarget as HTMLInputElement).value })} placeholder="例如 coding 或 coding/reviewer" />
          </label>
          <label class="field-group">
            <span class="field-label">difficulty_band</span>
            <select class="field-select" value={form.difficulty_band} onChange={(e) => patch({ difficulty_band: (e.currentTarget as HTMLSelectElement).value })}>
              <option value="">全部难度</option>
              {DIFFICULTY_BANDS.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
        </div>
        <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '6px' }}>{usedUrl || '/api/agents/quality'}</div>
      </div>

      {error && <div class="status-chip err" data-quality-error style={{ whiteSpace: 'normal' }}>{error}</div>}

      {report && (
        <>
          <div class="grid-cards">
            <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>统计窗口 (days)</div><strong style={{ fontSize: '20px' }}>{report.window?.days ?? '—'}</strong></div>
            <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>扫描任务数</div><strong style={{ fontSize: '20px' }}>{report.scanned_agent_tasks ?? 0}</strong></div>
            <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>纳入终态任务数</div><strong style={{ fontSize: '20px' }}>{report.included_terminal_tasks ?? 0}</strong></div>
            <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>最小样本门槛</div><strong style={{ fontSize: '20px' }}>{report.minimum_sample_size ?? '—'}</strong></div>
          </div>
          {report.samples_truncated && <div class="status-chip warn">样本量达到本次 limit 上限，统计结果被截断（samples_truncated=true）</div>}
          {(report.limitations ?? []).length > 0 && (
            <div class="inline-card" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              <strong style={{ color: 'var(--text-primary)' }}>统计口径限制说明</strong>
              <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>{report.limitations!.map((l, i) => <li key={i}>{l}</li>)}</ul>
            </div>
          )}
          <div class="inline-card">
            <strong>{zh ? `分队列质量统计 (${report.cohorts?.length ?? 0})` : 'Cohorts'}</strong>
            {(report.cohorts ?? []).length === 0 ? (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>
                当前筛选条件下暂无进入统计的分队列（终态样本不足最小样本门槛时不进入成功率统计，属防误判保护；可降低 days 筛选或查看原始报告确认扫描数）。
              </div>
            ) : (
              <div style={{ overflowX: 'auto', marginTop: '8px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                  <thead>
                    <tr style={{ textAlign: 'left', background: 'var(--bg-surface-2)' }}>
                      {['Agent@版本', 'Role / 难度', '样本', '成功/失败/超时/取消', '成功率', '总耗时 p50 / p95'].map((h) => <th key={h} style={{ padding: '6px 8px' }}>{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {cohortPg.rows.map((c, i) => (
                      <tr key={`${c.cohort.agent_id}-${c.cohort.agent_version}-${i}`} data-quality-cohort style={{ borderTop: '1px solid var(--border-subtle)' }}>
                        <td class="mono" style={{ padding: '6px 8px' }}>{c.cohort.agent_id}@{c.cohort.agent_version}</td>
                        <td class="mono" style={{ padding: '6px 8px' }}>{c.cohort.role_id} / {c.cohort.difficulty_band}</td>
                        <td style={{ padding: '6px 8px' }}>{c.sample_size}</td>
                        <td style={{ padding: '6px 8px' }}>{c.status_counts.succeeded} / {c.status_counts.failed} / {c.status_counts.timed_out} / {c.status_counts.cancelled}</td>
                        <td style={{ padding: '6px 8px' }}>{fmtPct(c.success_rate)}</td>
                        <td style={{ padding: '6px 8px' }}>{fmtMs(c.latency_ms?.total_p50)} / {fmtMs(c.latency_ms?.total_p95)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <PaginationControls p={cohortPg} />
              </div>
            )}
          </div>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '原始报告 JSON' : 'Raw report JSON'}</summary>
            <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '8px', maxHeight: '400px', overflowY: 'auto' }}>
              {JSON.stringify(report, null, 2)}
            </pre>
          </details>
        </>
      )}
    </div>
  );
}
