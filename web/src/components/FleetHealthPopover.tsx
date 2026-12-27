import type { NodeSummary, StatusSnapshot } from '../lib/api';
import { type Lang, t } from '../lib/i18n';

interface FleetHealthPopoverProps {
  open: boolean;
  lang: Lang;
  status: StatusSnapshot | null;
  nodes: NodeSummary[];
  sseConnected: boolean;
  onOpenFleet: () => void;
  onClose: () => void;
}

function tierDotClass(st?: string): string {
  if (!st) return '';
  const low = st.toLowerCase();
  if (low === 'ready' || low === 'verified' || low === 'ok') return 'ok';
  if (low === 'degraded' || low === 'busy' || low === 'unverified') return 'warn';
  if (low === 'unavailable' || low === 'offline' || low === 'failed') return 'err';
  return '';
}

export function FleetHealthPopover({
  open,
  lang,
  status,
  nodes,
  sseConnected,
  onOpenFleet,
  onClose,
}: FleetHealthPopoverProps) {
  if (!open) return null;
  const sched = status?.scheduler;

  return (
    <div class="fleet-popover" role="region" aria-label={t(lang, 'fleetNodes')}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <strong style={{ fontSize: '13px' }}>{t(lang, 'fleetNodes')}</strong>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span class={`status-chip ${sseConnected ? 'ok' : 'warn'}`}>
            <span class={`dot ${sseConnected ? 'ok' : 'warn'}`} />
            SSE
          </span>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
      </div>

      <div class="fleet-stat-row">
        <div class="fleet-stat">
          <div class="fleet-stat-lbl">{t(lang, 'modelWorkers')}</div>
          <div class="fleet-stat-val tabular">
            {sched?.activeModelWorkers ?? 0}/{sched?.effectiveModelLimit ?? '-'}
          </div>
        </div>
        <div class="fleet-stat">
          <div class="fleet-stat-lbl">{t(lang, 'toolWorkers')}</div>
          <div class="fleet-stat-val tabular">
            {sched?.activeToolWorkers ?? 0}/{sched?.maxToolWorkers ?? '-'}
          </div>
        </div>
        <div class="fleet-stat">
          <div class="fleet-stat-lbl">{t(lang, 'queued')}</div>
          <div class="fleet-stat-val tabular">{sched?.queuedTotal ?? 0}</div>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        {nodes.map((node) => {
          const layers = node.readiness_layers;
          return (
            <div key={node.id} class="node-health-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <span class={`dot ${node.online === false ? 'err' : 'ok'}`} />
                <span class="mono" style={{ fontWeight: 600 }}>{node.id}</span>
                {node.version && <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>v{node.version}</span>}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', color: 'var(--text-muted)' }}>
                <span title="Node Ready"><span class={`dot ${tierDotClass(layers?.node?.status ?? (node.online === false ? 'offline' : 'ready'))}`} style={{ display: 'inline-block', marginRight: '3px' }} />N</span>
                <span title="Tool Ready"><span class={`dot ${tierDotClass(layers?.tool?.status)}`} style={{ display: 'inline-block', marginRight: '3px' }} />T</span>
                <span title="Worker Ready"><span class={`dot ${tierDotClass(layers?.worker?.status)}`} style={{ display: 'inline-block', marginRight: '3px' }} />W</span>
              </div>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        class="pill-btn"
        style={{ justifyContent: 'center' }}
        onClick={() => {
          onClose();
          onOpenFleet();
        }}
      >
        {t(lang, 'wbFleet')} →
      </button>
    </div>
  );
}
