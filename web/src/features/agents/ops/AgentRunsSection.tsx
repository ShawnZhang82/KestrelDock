import { useEffect, useState } from 'preact/hooks';
import { formatExecutionFallbackLabel, statusLabel } from '../../../lib/labels';
import { api, type AgentRunSummaryItem } from '../../../lib/api';
import { RUN_STATUS_OPTIONS, buildAgentRunsQuery, fmtMs, normalizeAgentRunSummary } from './ops-model';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';

export interface AgentRunsFilterState {
  agent_id: string;
  agent_version: string;
  status: string;
  node_id: string;
  since: string;
  limit: number | '';
}

export const DEFAULT_RUNS_FILTER: AgentRunsFilterState = {
  agent_id: '',
  agent_version: '',
  status: '',
  node_id: '',
  since: '',
  limit: 50,
};

interface AgentRunsSectionProps {
  zh: boolean;
  filter: AgentRunsFilterState;
  onFilterChange: (f: AgentRunsFilterState) => void;
  queryNonce: number;
  onOpenRun: (runId: string) => void;
}

function statusTone(s: string): string {
  if (s === 'succeeded') return 'ok';
  if (s === 'failed' || s === 'timed_out' || s === 'cancelled') return 'err';
  return 'accent';
}

export function AgentRunsSection({ zh, filter, onFilterChange, queryNonce, onOpenRun }: AgentRunsSectionProps) {
  const [runs, setRuns] = useState<AgentRunSummaryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runQuery(f: AgentRunsFilterState = filter) {
    const built = buildAgentRunsQuery(f);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.getAgentRuns(built.query);
      setRuns(res.runs ?? []);
      setTotal(res.total ?? (res.runs ?? []).length);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void runQuery();
  }, [queryNonce]);

  const normalized = runs.map(normalizeAgentRunSummary);
  const runsPg = usePagination(normalized, 10, [queryNonce]);

  return (
    <div class="field-stack" data-agent-runs-section style={{ gap: '12px' }}>
      <div class="inline-card" data-runs-filter>
        <div class="inline-card-head">
          <strong>{zh ? '筛选运行记录' : 'Filter Runs'}</strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>共 {total} 条</span>
            <button type="button" class="pill-btn primary" data-run-query disabled={busy} onClick={() => void runQuery()}>
              {busy ? (zh ? '查询中…' : 'Loading…') : (zh ? '查询 / 刷新' : 'Query / Refresh')}
            </button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '智能体 ID' : 'Agent ID'}</span>
            <input class="field-input mono" data-field="filter-agent-id" value={filter.agent_id} placeholder={zh ? '可选，精确匹配 ID' : 'Exact agent ID (optional)'} onInput={(e) => onFilterChange({ ...filter, agent_id: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '版本号' : 'Version'}</span>
            <input class="field-input mono" value={filter.agent_version} placeholder={zh ? '例如 1.0.0' : 'e.g. 1.0.0'} onInput={(e) => onFilterChange({ ...filter, agent_version: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '状态' : 'Status'}</span>
            <select class="field-select" value={filter.status} onChange={(e) => onFilterChange({ ...filter, status: (e.currentTarget as HTMLSelectElement).value })}>
              <option value="">{zh ? '全部状态' : 'All statuses'}</option>
              {RUN_STATUS_OPTIONS.map((s) => <option key={s} value={s}>{statusLabel(s, zh)}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '节点 ID' : 'Node ID'}</span>
            <input class="field-input mono" value={filter.node_id} placeholder={zh ? '例如 mac-m5' : 'e.g. mac-m5'} onInput={(e) => onFilterChange({ ...filter, node_id: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '起始时间' : 'Since'}</span>
            <input type="datetime-local" class="field-input mono" value={filter.since} onInput={(e) => onFilterChange({ ...filter, since: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '返回条数（1–200）' : 'Limit (1–200)'}</span>
            <input type="number" min={1} max={200} class="field-input mono" value={filter.limit} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; onFilterChange({ ...filter, limit: v === '' ? '' : Number(v) }); }} />
          </label>
        </div>
      </div>

      {error && <div class="status-chip err" data-runs-error style={{ whiteSpace: 'normal' }}>{error}</div>}

      <div class="inline-card" style={{ padding: '0', overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
            <thead>
              <tr style={{ textAlign: 'left', background: 'var(--bg-surface-2)' }}>
                {(zh ? ['任务 ID', '智能体 / 版本', '角色', '状态', '节点', '开始时间', '耗时', '子任务 / 产物', '操作'] : ['Run ID', 'Agent / Version', 'Role', 'Status', 'Node', 'Started', 'Duration', 'Sub / Artifacts', 'Actions']).map((h) => (
                  <th key={h} style={{ padding: '8px 10px', borderBottom: '1px solid var(--border-subtle)', whiteSpace: 'nowrap' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {runsPg.total === 0 && (
                <tr><td colSpan={9} style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>{busy ? '加载中…' : (zh ? '当前筛选条件下无 Agent 运行记录' : 'No agent runs match')}</td></tr>
              )}
              {runsPg.rows.map((r) => (
                <tr key={r.runId} data-run-row={r.runId} style={{ cursor: 'pointer' }} onClick={() => onOpenRun(r.runId)}>
                  <td class="mono" style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)', whiteSpace: 'nowrap' }}>{r.runId}</td>
                  <td class="mono" style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)', whiteSpace: 'nowrap' }}>{r.agentId}{r.agentVersion !== '—' ? `@${r.agentVersion}` : ''}</td>
                  <td class="mono" style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>
                    <div>{r.role}</div>
                    {formatExecutionFallbackLabel(r.effectiveAdapter, r.fallbackReason, zh) && (
                      <span class="status-chip warn" data-adapter-fallback-badge={r.runId} style={{ marginTop: '4px', whiteSpace: 'normal', fontSize: '10.5px' }} title={formatExecutionFallbackLabel(r.effectiveAdapter, r.fallbackReason, zh)!}>
                        {zh ? `回退至 ${r.effectiveAdapter ?? 'generic_agent'}` : `Fell back to ${r.effectiveAdapter ?? 'generic_agent'}`}
                      </span>
                    )}
                  </td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}><span class={`status-chip ${statusTone(r.status)}`}>{statusLabel(r.status, zh)}</span></td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>{r.nodeId}</td>
                  <td class="mono" style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)', fontSize: '11px', whiteSpace: 'nowrap' }}>{r.createdAt}</td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>{fmtMs(r.durationMs)}</td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)', whiteSpace: 'nowrap' }}>{r.childRunsCount}/{r.artifactsCount}</td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>
                    <button type="button" class="pill-btn" onClick={(e) => { e.stopPropagation(); onOpenRun(r.runId); }}>{zh ? '详情' : 'Detail'}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <PaginationControls p={runsPg} />
      </div>
    </div>
  );
}
