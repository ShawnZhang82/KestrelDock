import { useState } from 'preact/hooks';
import { api } from '../../../lib/api';
import { CAPABILITY_OPERATORS, EVIDENCE_STATES, buildCapabilityMatchBody, resolveCapabilityKeyMeta } from '../fleet-models';
import { PaginatedItems } from '../../../components/PaginationBar';
import { JsonViewer } from '../../../components/JsonViewer';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v !== undefined && v !== null ? String(v) : fallback;
}

const SUGGESTED_KEYS = [
  'node.trust_zone', 'platform.os', 'cpu.logical_cores', 'gpu.present',
  'memory.available_bytes', 'worker.slots.model.limit', 'binary.git.available',
];

export function CapabilityMatchCard({ zh }: { zh: boolean }) {
  const [key, setKey] = useState('node.trust_zone');
  const [operator, setOperator] = useState('equals');
  const [valueText, setValueText] = useState('private_lan');
  const [evidenceState, setEvidenceState] = useState('declared');
  const [weight, setWeight] = useState<number | ''>('');
  const [limit, setLimit] = useState<number | ''>(25);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);

  const meta = resolveCapabilityKeyMeta(key.trim());

  async function runMatch() {
    const built = buildCapabilityMatchBody({ key, operator, valueText, minimumEvidenceState: evidenceState, weight, limit });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.previewCapabilityMatch(built.body);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      setBusy(false);
    }
  }

  const candidates = arr(result?.['candidates']);
  const selection = result && result['selection'] ? rec(result['selection']) : null;

  return (
    <div class="inline-card" data-capability-match-form style={{ gap: '10px' }}>
      <div class="inline-card-head">
        <div>
          <strong>{zh ? '能力匹配诊断 (Placement Matcher)' : 'Placement Matcher Diagnostics'}</strong>
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
            {zh ? '发送真实后端契约 { requirement_set, limit }，自动匹配 canonical 单位与值类型。' : 'Sends canonical { requirement_set, limit } payload with auto unit/type inference.'}
          </div>
        </div>
        <button type="button" class="pill-btn primary" data-run-capability-match disabled={busy} onClick={() => void runMatch()}>
          {busy ? (zh ? '匹配中…' : 'Matching…') : (zh ? '执行节点匹配诊断' : 'Run Placement Match')}
        </button>
      </div>

      <div class="agent-form-grid">
        <label class="field-group">
          <span class="field-label">{zh ? '能力键名 (key)' : 'Capability key'}</span>
          <input class="field-input mono" list="match-cap-keys" data-field="match-key" value={key} onInput={(e) => setKey((e.currentTarget as HTMLInputElement).value)} />
          <datalist id="match-cap-keys">{SUGGESTED_KEYS.map((k) => <option key={k} value={k} />)}</datalist>
          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
            {meta ? `unit: ${meta.unit} · valueType: ${meta.valueType}` : (zh ? '未知键（输入如 node.trust_zone）' : 'Unknown key (e.g. node.trust_zone)')}
          </span>
        </label>
        <label class="field-group">
          <span class="field-label">{zh ? '匹配运算符 (operator)' : 'Operator'}</span>
          <select class="field-select" data-field="match-operator" value={operator} onChange={(e) => setOperator((e.currentTarget as HTMLSelectElement).value)}>
            {CAPABILITY_OPERATORS.map((op) => <option key={op} value={op}>{op}</option>)}
          </select>
        </label>
        <label class="field-group">
          <span class="field-label">{zh ? '期望值 value' : 'Expected value'}</span>
          <input class="field-input mono" data-field="match-value" disabled={operator === 'exists'} value={valueText} onInput={(e) => setValueText((e.currentTarget as HTMLInputElement).value)} placeholder={meta?.valueType === 'boolean' ? 'true / false' : meta?.valueType === 'string_list' ? (zh ? '包含于列表时填单个字符串' : 'Single item for list check') : (zh ? '期望值' : 'Value')} />
        </label>
        <label class="field-group">
          <span class="field-label">{zh ? '最低证据等级 (minimumEvidenceState)' : 'Minimum evidence state'}</span>
          <select class="field-select" value={evidenceState} onChange={(e) => setEvidenceState((e.currentTarget as HTMLSelectElement).value)}>
            {EVIDENCE_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label class="field-group">
          <span class="field-label">{zh ? '软偏好权重 weight（1–100，留空为硬性要求）' : 'Soft weight (1–100, blank = hard requirement)'}</span>
          <input type="number" min={1} max={100} class="field-input mono" value={weight} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setWeight(v === '' ? '' : Number(v)); }} placeholder={zh ? '留空 = hardRequirement' : 'Blank = hardRequirement'} />
        </label>
        <label class="field-group">
          <span class="field-label">limit（1–25）</span>
          <input type="number" min={1} max={25} class="field-input mono" value={limit} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setLimit(v === '' ? '' : Number(v)); }} />
        </label>
      </div>

      {error && <div class="status-chip err" data-capability-match-error style={{ whiteSpace: 'normal' }}>{error}</div>}

      {result && (
        <div class="field-stack" data-capability-match-result style={{ gap: '8px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span class={`status-chip ${result['validationStatus'] === 'valid' ? 'ok' : 'err'}`}>{str(result['validationStatus'])}</span>
            {selection ? (
              <span class="status-chip accent">最优节点: {str(selection['nodeId'])} ({String(selection['scorePercent'] ?? 0)}%)</span>
            ) : (
              <span class="status-chip warn">无可选最优节点</span>
            )}
            {result['reasonCode'] ? <span class="status-chip">{str(result['reasonCode'])}</span> : null}
          </div>
          <div style={{ fontSize: '12px' }}>
            合格 ({arr(result['eligibleNodeIds']).length}): {Array.isArray(result['eligibleNodeIds']) ? (result['eligibleNodeIds'] as unknown[]).map(String).join(', ') || '无' : '—'}
            {' '}· 拒绝 ({arr(result['rejectedNodeIds']).length}): {Array.isArray(result['rejectedNodeIds']) ? (result['rejectedNodeIds'] as unknown[]).slice(0, 10).map(String).join(', ') : ''}
          </div>
          <div class="field-stack" style={{ gap: '4px' }}>
            <PaginatedItems items={candidates} renderItem={(c, i) => (
              <div key={i} data-match-candidate style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12px', padding: '5px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                <span class="mono" style={{ fontWeight: 600 }}>{str(c['nodeId'])}</span>
                <span class={`status-chip ${c['status'] === 'eligible' ? 'ok' : 'err'}`}>{str(c['status'])}</span>
                {c['selectionRank'] !== undefined && <span class="status-chip">rank #{String(c['selectionRank'])}</span>}
                <span class="mono">soft: {String(c['softPreferenceScorePercent'] ?? 0)}%</span>
                {Array.isArray(c['reasonCodes']) && (c['reasonCodes'] as unknown[]).length > 0 && (
                  <span style={{ color: 'var(--text-muted)' }}>{(c['reasonCodes'] as unknown[]).map(String).join(', ')}</span>
                )}
              </div>
            )} />
          </div>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: '12px' }}>原始匹配 JSON</summary>
            <JsonViewer value={result} zh={zh} maxHeight={300} />
          </details>
        </div>
      )}
    </div>
  );
}
