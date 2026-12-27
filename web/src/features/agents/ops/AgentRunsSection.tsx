import { useEffect, useState } from 'preact/hooks';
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
          <strong>{zh ? 'Agent 运行记录筛选' : 'Agent Runs Filter'}</strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>共 {total} 条</span>
            <button type="button" class="pill-btn primary" data-run-query disabled={busy} onClick={() => void runQuery()}>
              {busy ? (zh ? '查询中…' : 'Loading…') : (zh ? '查询 / 刷新' : 'Query / Refresh')}
            </button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">agent_id</span>
            <input class="field-input mono" data-field="filter-agent-id" value={filter.agent_id} placeholder="可选，精确 Agent ID" onInput={(e) => onFilterChange({ ...filter, agent_id: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">agent_version</span>
            <input class="field-input mono" value={filter.agent_version} placeholder="例如 1.0.0" onInput={(e) => onFilterChange({ ...filter, agent_version: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">status</span>
            <select class="field-select" value={filter.status} onChange={(e) => onFilterChange({ ...filter, status: (e.currentTarget as HTMLSelectElement).value })}>
              <option value="">全部状态</option>
              {RUN_STATUS_OPTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">node_id</span>
            <input class="field-input mono" value={filter.node_id} placeholder="例如 mac-m5" onInput={(e) => onFilterChange({ ...filter, node_id: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">since（起始时间）</span>
            <input type="datetime-local" class="field-input mono" value={filter.since} onInput={(e) => onFilterChange({ ...filter, since: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">limit（1–200）</span>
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
                {['Run ID', 'Agent@版本', 'Role', '状态', '节点', '开始时间', '耗时', '子/产', ''].map((h) => (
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
                  <td class="mono" style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}>{r.role}</td>
                  <td style={{ padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)' }}><span class={`status-chip ${statusTone(r.status)}`}>{r.status}</span></td>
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
