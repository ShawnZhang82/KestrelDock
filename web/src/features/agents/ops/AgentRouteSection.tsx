import { useEffect, useState } from 'preact/hooks';
import { PaginatedItems } from '../../../components/PaginationBar';
import { api, type BackendSummary, type RoleGroupSummary } from '../../../lib/api';
import { buildRouteSimulatorBody } from './ops-model';

interface AgentRouteSectionProps {
  zh: boolean;
  roleGroups: RoleGroupSummary[];
}

interface RoutePlanView {
  task_class?: string;
  status?: string;
  selected_agent_id?: string | null;
  selected_agent_version?: string | null;
  selected_role?: string | null;
  fallback_used?: boolean;
  allow_partial?: boolean;
  required_backend?: string;
  required_model_id?: string;
  candidates?: Array<{
    agent_id: string;
    agent_version: string;
    role_id: string;
    status: string;
    score: number;
    matched: string[];
    missing: string[];
    reasons: string[];
  }>;
  candidates_truncated?: boolean;
}

export function AgentRouteSection({ zh, roleGroups }: AgentRouteSectionProps) {
  const [taskClass, setTaskClass] = useState('');
  const [toolsText, setToolsText] = useState('');
  const [backend, setBackend] = useState('');
  const [modelId, setModelId] = useState('');
  const [minContext, setMinContext] = useState<number | ''>('');
  const [minOutput, setMinOutput] = useState<number | ''>('');
  const [requiresVision, setRequiresVision] = useState(false);
  const [allowPartial, setAllowPartial] = useState(false);
  const [verify, setVerify] = useState(false);
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [plan, setPlan] = useState<RoutePlanView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.getBackends(false).then((r) => setBackends(r.backends ?? [])).catch(() => {});
  }, []);

  async function runSim() {
    const built = buildRouteSimulatorBody({
      task_class: taskClass,
      requiredToolsText: toolsText,
      backend,
      model_id: modelId,
      min_context_tokens: minContext,
      min_output_tokens: minOutput,
      requires_vision: requiresVision,
      allow_partial: allowPartial,
      verify,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.planAgentRoute(built.body);
      setPlan(res as unknown as RoutePlanView);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const classOptions = Array.from(new Set([
    ...roleGroups.map((g) => g.id),
    ...roleGroups.flatMap((g) => (g.roles ?? []).map((r) => r.id)),
  ])).sort();
  const selectedBackend = backends.find((b) => b.name === backend);
  const modelOptions = Array.from(new Set([
    ...(selectedBackend?.models ?? []).filter((m) => m.enabled !== false).map((m) => m.id),
    ...(modelId ? [modelId] : []),
  ]));

  const statusTone = plan?.status === 'exact' ? 'ok' : plan?.status === 'partial' ? 'accent' : 'err';

  return (
    <div class="field-stack" style={{ gap: '12px' }}>
      <div class="inline-card" data-route-simulator>
        <div class="inline-card-head">
          <div>
            <strong>{zh ? '路由模拟器 (Route Simulator)' : 'Route Simulator'}</strong>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              请求参数对齐后端 AgentRoutingRequirementsSchema：<span class="mono">task_class</span> 填角色组（如 coding）或角色 ID（如 coding/reviewer）。
            </div>
          </div>
          <button type="button" class="pill-btn primary" data-run-route-sim disabled={busy} onClick={() => void runSim()}>
            {busy ? (zh ? '模拟中…' : 'Simulating…') : (zh ? '模拟路由' : 'Simulate Route')}
          </button>
        </div>

        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">task_class（角色组或 group/role，必填）</span>
            <input class="field-input mono" list="route-task-class-options" data-field="sim-task-class" value={taskClass} placeholder="例如 coding 或 coding/reviewer" onInput={(e) => setTaskClass((e.currentTarget as HTMLInputElement).value)} />
            <datalist id="route-task-class-options">{classOptions.map((c) => <option key={c} value={c} />)}</datalist>
          </label>
          <label class="field-group">
            <span class="field-label">required_tools（逗号分隔）</span>
            <input class="field-input mono" data-field="sim-tools" value={toolsText} placeholder="fs_read, git_diff（可选）" onInput={(e) => setToolsText((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">backend（可选）</span>
            <select class="field-select" data-field="sim-backend" value={backend} onChange={(e) => { setBackend((e.currentTarget as HTMLSelectElement).value); setModelId(''); }}>
              <option value="">不限 backend</option>
              {backends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">model_id（可选）</span>
            <input class="field-input mono" list="route-model-options" value={modelId} placeholder="可选模型 ID" onInput={(e) => setModelId((e.currentTarget as HTMLInputElement).value)} />
            <datalist id="route-model-options">{modelOptions.map((m) => <option key={m} value={m} />)}</datalist>
          </label>
          <label class="field-group">
            <span class="field-label">min_context_tokens</span>
            <input type="number" min={1} class="field-input mono" value={minContext} placeholder="可选" onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setMinContext(v === '' ? '' : Number(v)); }} />
          </label>
          <label class="field-group">
            <span class="field-label">min_output_tokens</span>
            <input type="number" min={1} class="field-input mono" value={minOutput} placeholder="可选" onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setMinOutput(v === '' ? '' : Number(v)); }} />
          </label>
        </div>
        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginTop: '8px', fontSize: '12px' }}>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input type="checkbox" checked={requiresVision} onChange={(e) => setRequiresVision((e.currentTarget as HTMLInputElement).checked)} />
            <span>requires_vision</span>
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input type="checkbox" checked={allowPartial} onChange={(e) => setAllowPartial((e.currentTarget as HTMLInputElement).checked)} />
            <span>允许部分能力降级匹配 (allow_partial)</span>
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input type="checkbox" checked={verify} onChange={(e) => setVerify((e.currentTarget as HTMLInputElement).checked)} />
            <span>执行实时能力探测 (verify)</span>
          </label>
        </div>
      </div>

      {error && <div class="status-chip err" data-route-error style={{ whiteSpace: 'normal' }}>{error}</div>}

      {plan && (
        <div class="field-stack" data-route-result style={{ gap: '10px' }}>
          <div class="inline-card">
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class={`status-chip ${statusTone}`}>{plan.status || '—'}</span>
              {plan.selected_agent_id ? (
                <span class="status-chip ok">选中: {plan.selected_agent_id}{plan.selected_agent_version ? `@${plan.selected_agent_version}` : ''}</span>
              ) : (
                <span class="status-chip warn">未选中 Agent</span>
              )}
              {plan.selected_role && <span class="status-chip">role: {plan.selected_role}</span>}
              {plan.fallback_used && <span class="status-chip accent">fallback_used</span>}
              {plan.required_backend && <span class="status-chip">backend: {plan.required_backend}</span>}
              {plan.required_model_id && <span class="status-chip">model: {plan.required_model_id}</span>}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '6px' }}>
              候选数：{plan.candidates?.length ?? 0}{plan.candidates_truncated ? '（已截断）' : ''}
            </div>
          </div>

          <PaginatedItems items={plan.candidates ?? []} renderItem={(c) => (
            <div key={`${c.agent_id}@${c.agent_version}`} class="inline-card" data-route-candidate style={{ gap: '6px' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <strong class="mono">{c.agent_id}@{c.agent_version}</strong>
                <span class="status-chip">{c.role_id}</span>
                <span class={`status-chip ${c.status === 'exact' ? 'ok' : c.status === 'incompatible' || c.status === 'unavailable' ? 'err' : 'accent'}`}>{c.status}</span>
                <span class="status-chip">score: {c.score}</span>
              </div>
              {c.matched?.length > 0 && <div style={{ fontSize: '11.5px' }}>matched: <span style={{ color: 'var(--ok)' }}>{c.matched.join(', ')}</span></div>}
              {c.missing?.length > 0 && <div style={{ fontSize: '11.5px' }}>missing: <span style={{ color: 'var(--warn)' }}>{c.missing.join(', ')}</span></div>}
              {c.reasons?.length > 0 && <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{c.reasons.join(' · ')}</div>}
            </div>
          )} />

          <details>
            <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '原始路由计划 JSON' : 'Raw route plan JSON'}</summary>
            <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '8px', maxHeight: '400px', overflowY: 'auto' }}>
              {JSON.stringify(plan, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}
