import { useEffect, useState } from 'preact/hooks';
import { api, type AgentSummary } from '../../../lib/api';
import { PaginatedItems } from '../../../components/PaginationBar';

interface AgentCatalogSectionProps {
  zh: boolean;
  onShowRuns: (agentId: string) => void;
  onShowQuality: (agentId: string, reportUrl?: string) => void;
}

export function AgentCatalogSection({ zh, onShowRuns, onShowQuality }: AgentCatalogSectionProps) {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [tombstoned, setTombstoned] = useState<string[]>([]);
  const [generatedAt, setGeneratedAt] = useState('');
  const [verify, setVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [capModal, setCapModal] = useState<{ agentId: string; data: Record<string, unknown> | null; error: string | null } | null>(null);

  async function load(v: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.getAgentsCatalog(v);
      setAgents(res.agents ?? []);
      setTombstoned(res.tombstoned_agent_ids ?? []);
      setGeneratedAt(res.generated_at ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load(false);
  }, []);

  async function openCapabilities(agentId: string) {
    setCapModal({ agentId, data: null, error: null });
    try {
      const data = await api.getAgentCapabilities(agentId, { verify: true });
      setCapModal({ agentId, data, error: null });
    } catch (err) {
      setCapModal({ agentId, data: null, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const q = filterText.trim().toLowerCase();
  const filtered = q ? agents.filter((a) => a.id.toLowerCase().includes(q) || (a.role || '').toLowerCase().includes(q)) : agents;

  return (
    <div class="field-stack" data-agent-catalog-section style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? 'Agent 目录就绪度与能力画像' : 'Catalog Readiness'}</strong>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' }}>
              <input type="checkbox" checked={verify} disabled={busy} data-field="catalog-verify" onChange={(e) => { const next = (e.currentTarget as HTMLInputElement).checked; setVerify(next); void load(next); }} />
              <span>实时校验 (verify=true)</span>
            </label>
            <input type="search" class="field-input" style={{ maxWidth: '220px' }} value={filterText} placeholder={zh ? '按 ID / Role 过滤' : 'Filter'} onInput={(e) => setFilterText((e.currentTarget as HTMLInputElement).value)} />
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void load(verify)}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
        </div>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {busy ? (zh ? '实时校验中（探测 Worker/模型/MCP 可用性）…' : 'Verifying…') : `共 ${agents.length} 个 Agent · 生成时间 ${generatedAt || '—'}`}
        </div>
        {tombstoned.length > 0 && (
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
            已隐藏墓碑覆盖 ({tombstoned.length})：{tombstoned.join(', ')}
          </div>
        )}
      </div>

      {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}

      <div class="field-stack" style={{ gap: '8px' }}>
        <PaginatedItems items={filtered} resetKey={filterText} renderItem={(a) => (
          <div key={a.id} class="inline-card" data-catalog-row={a.id} style={{ gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <strong class="mono">{a.id}</strong>
                <span class="status-chip">{a.version || '—'}</span>
                <span class="status-chip accent">{a.role}</span>
                <span class={`status-chip ${a.effective_enabled ? 'ok' : 'warn'}`}>{a.effective_enabled ? '有效启用' : '未生效'}</span>
                {!a.compatible && <span class="status-chip err">不兼容{a.compatibility_reason ? `: ${a.compatibility_reason}` : ''}</span>}
                {a.deprecated && <span class="status-chip warn">已废弃</span>}
                {a.verified_runtime_readiness?.overall_status && (
                  <span class={`status-chip ${a.verified_runtime_readiness.overall_status === 'ready' ? 'ok' : 'accent'}`}>
                    verify: {a.verified_runtime_readiness.overall_status}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn" onClick={() => onShowRuns(a.id)}>查看 Runs</button>
                <button type="button" class="pill-btn" onClick={() => onShowQuality(a.id, a.links?.quality_report)}>质量报告</button>
                <button type="button" class="pill-btn" onClick={() => void openCapabilities(a.id)}>能力画像</button>
              </div>
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {a.description || '—'} · owner: {a.owner || '—'} · {a.versions_count ?? 1} 版本
              {a.declared_capability?.backend ? ` · 绑定: ${a.declared_capability.backend}${a.declared_capability.model_id ? ` :: ${a.declared_capability.model_id}` : ''}` : ''}
            </div>
          </div>
        )} />
      </div>

      {capModal && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setCapModal(null); }}>
          <div class="kdk-modal-card" data-capability-modal={capModal.agentId} style={{ maxWidth: '860px', width: '94vw', maxHeight: '86vh', overflowY: 'auto', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong class="mono">能力画像 · {capModal.agentId}</strong>
              <button type="button" class="pill-btn" onClick={() => setCapModal(null)}>✕</button>
            </div>
            {!capModal.data && !capModal.error && <div style={{ marginTop: '10px', color: 'var(--text-muted)' }}>实时校验加载中…</div>}
            {capModal.error && <div class="status-chip err" style={{ display: 'block', marginTop: '10px' }}>{capModal.error}</div>}
            {capModal.data && (
              <div class="field-stack" style={{ marginTop: '10px' }}>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <span class="status-chip ok">overall: {String(capModal.data['overall_status'] ?? '—')}</span>
                  {capModal.data['version'] && <span class="status-chip">{String(capModal.data['version'])}</span>}
                  <span class="status-chip">verify_requested: {String(capModal.data['verification_requested'] ?? false)}</span>
                </div>
                <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '8px', maxHeight: '55vh', overflowY: 'auto' }}>
                  {JSON.stringify(capModal.data, null, 2)}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
