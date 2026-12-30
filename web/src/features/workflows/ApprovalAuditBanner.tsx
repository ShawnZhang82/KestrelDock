import type {
  DecisionTrailAttentionFlagView,
  DecisionTrailEntryView,
} from '../../lib/api';

interface ApprovalAuditBannerProps {
  zh: boolean;
  attentionFlags?: DecisionTrailAttentionFlagView[];
  decisionTrail?: DecisionTrailEntryView[];
}

export function ApprovalAuditBanner({
  zh,
  attentionFlags,
  decisionTrail,
}: ApprovalAuditBannerProps) {
  const flags = Array.isArray(attentionFlags) ? attentionFlags : [];
  const trail = Array.isArray(decisionTrail) ? decisionTrail : [];

  if (flags.length === 0 && trail.length === 0) return null;

  return (
    <div class="field-stack" data-approval-audit-banner style={{ gap: '6px', margin: '6px 0' }}>
      {flags.length > 0 && (
        <div
          class="inline-card"
          data-approval-attention-flags
          style={{
            borderColor: flags.some((f) => f.severity === 'high') ? 'var(--err)' : 'rgba(234,88,12,0.5)',
            background: 'var(--bg-canvas)',
            padding: '8px 10px',
          }}
        >
          <div style={{ fontSize: '12px', fontWeight: 700, color: flags.some((f) => f.severity === 'high') ? 'var(--err)' : 'var(--warn, #d97706)' }}>
            {zh ? `⚠️ Attention 审计风险提示（${flags.length}）` : `⚠️ Attention Audit Flags (${flags.length})`}
          </div>
          <div class="field-stack" style={{ gap: '4px', marginTop: '4px' }}>
            {flags.map((f, idx) => (
              <div key={`${f.code}_${idx}`} style={{ fontSize: '11.5px', display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span class={`status-chip ${f.severity === 'high' ? 'err' : 'warn'}`}>{f.severity}</span>
                <span class="mono" style={{ fontSize: '11px' }}>[{f.phase}] {f.code}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{f.message}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {trail.length > 0 && (
        <details data-approval-decision-trail>
          <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>
            {zh ? `决策轨迹 Decision Trail（${trail.length} 条）` : `Decision Trail (${trail.length} entries)`}
          </summary>
          <div style={{ overflowX: 'auto', marginTop: '6px' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-subtle)' }}>
                  <th style={{ padding: '4px 6px' }}>{zh ? '阶段' : 'Phase'}</th>
                  <th style={{ padding: '4px 6px' }}>{zh ? '决策 / 动作' : 'Decision'}</th>
                  <th style={{ padding: '4px 6px' }}>{zh ? '证据引用' : 'Evidence'}</th>
                  <th style={{ padding: '4px 6px' }}>{zh ? '结果' : 'Result'}</th>
                </tr>
              </thead>
              <tbody>
                {trail.map((row, idx) => (
                  <tr key={`${row.phase}_${idx}`} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                    <td class="mono" style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>{row.phase}</td>
                    <td style={{ padding: '4px 6px' }}>{row.decision}</td>
                    <td class="mono" style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>{row.evidenceRef || '—'}</td>
                    <td style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>
                      <span class={`status-chip ${row.result === 'succeeded' ? 'ok' : row.result === 'failed' ? 'err' : 'accent'}`}>
                        {row.result}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
