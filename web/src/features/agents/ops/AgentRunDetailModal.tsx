import { useEffect, useState } from 'preact/hooks';
import { api, artifactDownloadUrl, type AgentRunDetailData } from '../../../lib/api';
import { JsonViewer } from '../../../components/JsonViewer';
import { formatExecutionFallbackLabel } from '../../../lib/labels';

interface AgentRunDetailModalProps {
  zh: boolean;
  runId: string;
  onClose: () => void;
  onNavigateRun: (runId: string) => void;
}


function statusTone(status?: string): string {
  if (status === 'succeeded') return 'ok';
  if (status === 'failed' || status === 'timed_out' || status === 'cancelled') return 'err';
  return 'accent';
}

export function AgentRunDetailModal({ zh, runId, onClose, onNavigateRun }: AgentRunDetailModalProps) {
  const [detail, setDetail] = useState<AgentRunDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [navNotice, setNavNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setDetail(null);
    setNavNotice(null);
    api.getAgentRunDetail(runId)
      .then((res) => {
        if (!alive) return;
        setDetail(res.detail ?? null);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [runId]);

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        class="kdk-modal-card"
        data-agent-run-detail={runId}
        style={{ maxWidth: '980px', width: '95vw', maxHeight: '88vh', overflowY: 'auto', background: 'var(--bg-surface)' }}
      >
        <div class="inline-card-head">
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <strong>{zh ? 'Agent 运行详情' : 'Agent Run Detail'}</strong>
            {detail?.parent_run_id && (
              <button
                type="button"
                class="pill-btn"
                data-back-parent
                onClick={() => {
                  const pid = detail.parent_run_id!;
                  setNavNotice(null);
                  void api.getAgentRunDetail(pid)
                    .then(() => onNavigateRun(pid))
                    .catch(() => setNavNotice(zh ? `父运行不在 Agent 运行库中（可能是工作流运行 ID），保留当前详情：${pid}` : `Parent run not in agent run store: ${pid}`));
                }}
              >
                ← {zh ? `返回父运行 ${detail.parent_run_id}` : 'Back to parent'}
              </button>
            )}
          </div>
          <button type="button" class="pill-btn" data-close-run-detail onClick={onClose}>✕</button>
        </div>
        <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>{runId}</div>

        {loading && <div style={{ marginTop: '12px', color: 'var(--text-muted)' }}>{zh ? '加载运行详情…' : 'Loading run detail…'}</div>}
        {error && <div class="status-chip err" style={{ display: 'block', marginTop: '12px' }}>{error}</div>}
        {navNotice && <div class="status-chip accent" data-parent-nav-notice style={{ display: 'block', marginTop: '10px' }}>{navNotice}</div>}

        {detail && !loading && (
          <div class="field-stack" style={{ marginTop: '10px', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class={`status-chip ${statusTone(detail.status)}`}>{detail.status || '—'}</span>
              <span class="status-chip">{detail.agent_id || '—'}{detail.agent_version ? `@${detail.agent_version}` : ''}</span>
              <span class="status-chip">{detail.role || '—'}</span>
              <span class="status-chip">node: {detail.node_id || '—'}</span>
              {detail.stop_reason && <span class="status-chip">stop: {detail.stop_reason}</span>}
              {(() => {
                const m = (detail.run && typeof detail.run === 'object' && detail.run['metrics'] && typeof detail.run['metrics'] === 'object')
                  ? detail.run['metrics'] as Record<string, unknown> : null;
                const eff = m && typeof m['effectiveAdapter'] === 'string' ? m['effectiveAdapter'] : null;
                const fb = m && typeof m['fallbackReason'] === 'string' ? m['fallbackReason'] : null;
                const bridgeTools = m && typeof m['mcpBridgeTools'] === 'number' ? m['mcpBridgeTools'] : 0;
                const fbLabel = formatExecutionFallbackLabel(eff, fb, zh);
                return (
                  <>
                    {eff && !fb && <span class="status-chip accent" data-actual-adapter>{zh ? '执行器' : 'Executor'}: {eff}{bridgeTools ? ` (MCP bridge ×${bridgeTools})` : ''}</span>}
                    {fbLabel && <span class="status-chip warn" data-adapter-fallback-badge title={fbLabel}>{fbLabel}</span>}
                  </>
                );
              })()}
            </div>
            {detail.trace_id && <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>trace_id: {detail.trace_id}</div>}

            {detail.contract_summary && (
              <div class="inline-card">
                <strong style={{ fontSize: '13px' }}>{zh ? '任务契约摘要' : 'Task Contract'}</strong>
                {detail.contract_summary.objective && <div style={{ fontSize: '12.5px', marginTop: '4px' }}>{detail.contract_summary.objective}</div>}
                {Array.isArray(detail.contract_summary.acceptance_criteria) && detail.contract_summary.acceptance_criteria.length > 0 && (
                  <ul style={{ margin: '6px 0 0 18px', padding: 0, fontSize: '12px' }}>
                    {detail.contract_summary.acceptance_criteria.map((c, i) => <li key={i}>{c}</li>)}
                  </ul>
                )}
                <details style={{ marginTop: '6px' }}>
                  <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? '预算与权限范围' : 'Budget & permission scope'}</summary>
                  <JsonViewer value={{ budget: detail.contract_summary.budget, permission_scope: detail.contract_summary.permission_scope }} zh={zh} />
                </details>
              </div>
            )}

            {detail.plan_summary && (
              <div class="inline-card">
                <strong style={{ fontSize: '13px' }}>{zh ? '执行计划' : 'Plan Summary'}</strong>
                <JsonViewer value={detail.plan_summary} zh={zh} />
              </div>
            )}

            {detail.checkpoint && (
              <div class="inline-card">
                <strong style={{ fontSize: '13px' }}>{zh ? '检查点与预算用量' : 'Checkpoint & Budgets'}</strong>
                <JsonViewer value={detail.checkpoint} zh={zh} />
              </div>
            )}

            <div class="inline-card">
              <strong style={{ fontSize: '13px' }}>{zh ? `子运行 (${detail.child_runs?.length ?? 0})` : `Child Runs`}</strong>
              {(detail.child_runs ?? []).length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>{zh ? '无子运行' : 'No child runs'}</div>
              ) : (
                <div class="field-stack" style={{ marginTop: '6px', gap: '4px' }}>
                  {detail.child_runs!.map((c) => (
                    <div key={c.run_id} data-child-run={c.run_id} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12px' }}>
                      <span class="mono">{c.agent_id || c.role}{c.agent_version ? `@${c.agent_version}` : ''} <span class={`status-chip ${statusTone(c.status)}`}>{c.status}</span> {c.stop_reason ? `· ${c.stop_reason}` : ''}</span>
                      <button type="button" class="pill-btn" onClick={() => onNavigateRun(c.run_id)}>{zh ? '查看子运行' : 'Open Child'}</button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div class="inline-card">
              <strong style={{ fontSize: '13px' }}>{zh ? `产物 (${detail.artifacts?.length ?? 0})` : `Artifacts`}</strong>
              {(detail.artifacts ?? []).length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>{zh ? '无产物文件' : 'No artifacts'}</div>
              ) : (
                <div class="field-stack" style={{ marginTop: '6px', gap: '4px' }}>
                  {detail.artifacts!.map((a) => (
                    <div key={a.name} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', fontSize: '12px', flexWrap: 'wrap' }}>
                      <span class="mono">{a.name}{typeof a.sizeBytes === 'number' ? ` (${(a.sizeBytes / 1024).toFixed(1)} KB)` : ''}</span>
                      <a class="pill-btn" data-artifact-download={a.name} href={artifactDownloadUrl(runId, a.name)} download={a.name}>{zh ? '下载' : 'Download'}</a>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {detail.verification_result && (
              <div class="inline-card">
                <strong style={{ fontSize: '13px' }}>{zh ? '验证证据' : 'Verification Result'}</strong>
                <JsonViewer value={detail.verification_result} zh={zh} />
              </div>
            )}

            {detail.recovery_plan && (
              <div class="inline-card">
                <strong style={{ fontSize: '13px' }}>{zh ? '恢复计划' : 'Recovery Plan'}</strong>
                <JsonViewer value={detail.recovery_plan} zh={zh} />
              </div>
            )}

            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '原始 run 与关联链接' : 'Raw run & links'}</summary>
              <JsonViewer value={{ links: detail.links, run: detail.run }} zh={zh} />
            </details>
          </div>
        )}
      </div>
    </div>
  );
}
