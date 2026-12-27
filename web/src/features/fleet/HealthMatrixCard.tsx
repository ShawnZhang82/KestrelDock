import type { NodeSummary } from '../../lib/api';
import { PaginationControls, usePagination } from '../../components/PaginationBar';

function tierTone(st?: string): string {
  if (!st) return '';
  const l = st.toLowerCase();
  if (l === 'ready' || l === 'verified' || l === 'ok') return 'ok';
  if (l === 'degraded' || l === 'busy' || l === 'unverified') return 'warn';
  if (l === 'unavailable' || l === 'offline' || l === 'failed') return 'err';
  return '';
}

export function HealthMatrixCard({ zh, nodes, busyKey, onProbe, onResetCircuit }: {
  zh: boolean;
  nodes: NodeSummary[];
  busyKey: string | null;
  onProbe: (node: NodeSummary) => void;
  onResetCircuit: (node: NodeSummary) => void;
}) {
  const pg = usePagination(nodes, 10);
  return (
    <div class="fleet-matrix-wrap" data-health-matrix>
      <table class="fleet-matrix">
        <thead>
          <tr>
            <th>{zh ? '节点' : 'Node'}</th>
            <th>Node</th>
            <th>Tool</th>
            <th>Worker</th>
            <th>{zh ? '硬件 / 模式' : 'Hardware'}</th>
            <th>{zh ? '模型槽位' : 'Slots'}</th>
            <th>{zh ? '操作' : 'Actions'}</th>
          </tr>
        </thead>
        <tbody>
          {pg.rows.map((node) => {
            const layers = node.readiness_layers;
            const nSt = layers?.node?.status ?? (node.online === false ? 'offline' : 'ready');
            const tSt = layers?.tool?.status ?? '-';
            const wSt = layers?.worker?.status ?? '-';
            const active = node.active_model_workers ?? 0;
            const limit = node.effective_model_limit ?? 2;
            const pct = Math.min(100, Math.round((active / Math.max(1, limit)) * 100));
            const dev = node.device;
            return (
              <tr key={node.id}>
                <td>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span class={`dot ${node.online === false ? 'err' : 'ok'}`} />
                    <div>
                      <strong class="mono">{node.id}</strong>
                      <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {node.version ? `v${node.version}` : '—'}
                        {node.deployment_runtime?.managed ? ' · managed' : ''}
                      </div>
                    </div>
                  </div>
                </td>
                <td><span class={`status-chip ${tierTone(nSt)}`}>{nSt}</span></td>
                <td><span class={`status-chip ${tierTone(tSt)}`}>{tSt}</span></td>
                <td><span class={`status-chip ${tierTone(wSt)}`}>{wSt}</span></td>
                <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                  {dev ? `${dev.cpu_cores ?? '?'}C · ${dev.memory_total_gb ?? '?'}GB${dev.gpu_hint && !dev.gpu_hint.includes('CPU') ? ' · GPU' : ''}` : (node.tags?.slice(0, 3).join(', ') || '—')}
                </td>
                <td class="tabular" style={{ fontSize: '12px' }}>
                  <span class="slot-bar"><span class="slot-bar-fill" style={{ inlineSize: `${pct}%` }} /></span>
                  {active}/{limit}
                </td>
                <td>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button type="button" class="pill-btn" disabled={busyKey === `test:${node.id}`} onClick={() => onProbe(node)}>
                      {busyKey === `test:${node.id}` ? '…' : (zh ? '探活' : 'Probe')}
                    </button>
                    {!node.local && (
                      <button type="button" class="pill-btn" disabled={busyKey === `reset:${node.id}`} onClick={() => onResetCircuit(node)}>
                        {zh ? '复位熔断' : 'Reset'}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <PaginationControls p={pg} />
    </div>
  );
}
