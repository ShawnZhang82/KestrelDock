import { useState } from 'preact/hooks';
import { api, type BackendSummary, type WorkerPresetSummary, type WorkerSummary } from '../../../lib/api';
import {
  applyWorkerInferenceModeChange,
  buildWorkerSavePayload,
  validateWorkerFormState,
  workerToFormState,
  type WorkerFormState,
  type WorkerInferenceModeChoice,
} from './worker-form-model';

interface WorkerEditorModalProps {
  zh: boolean;
  worker?: WorkerSummary | null;
  preset?: WorkerPresetSummary | null;
  backends: BackendSummary[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export function WorkerEditorModal({ zh, worker, preset, backends, onClose, onSaved }: WorkerEditorModalProps) {
  const isEdit = Boolean(worker?.id);
  const [form, setForm] = useState<WorkerFormState>(() => {
    if (worker) return workerToFormState(worker);
    if (preset) return { ...workerToFormState(null, preset.config), id: preset.id };
    return workerToFormState();
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function patch(p: Partial<WorkerFormState>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  function changeInferenceMode(mode: WorkerInferenceModeChoice) {
    setForm((prev) => applyWorkerInferenceModeChange(prev, mode));
  }

  async function save() {
    const msg = validateWorkerFormState(form, { isNew: !isEdit });
    if (msg) {
      setError(msg);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.saveWorker(form.id.trim(), buildWorkerSavePayload(form));
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const localBackends = backends.filter((b) => b.is_local === true);
  const selectedLocalBackend = localBackends.find((b) => b.name === form.backend);
  const modelOptions = Array.from(new Set([
    ...(selectedLocalBackend?.models ?? []).filter((m) => m.enabled !== false).map((m) => m.id),
    ...(selectedLocalBackend?.health?.models ?? []),
    ...(form.modelId ? [form.modelId] : []),
  ]));

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-worker-editor style={{ maxWidth: '940px', width: '95vw', maxHeight: '90vh', overflowY: 'auto' }}>
        <div class="inline-card-head">
          <strong>{isEdit ? (zh ? `编辑 Worker · ${worker?.id}` : `Edit Worker · ${worker?.id}`) : (zh ? '新增外部 Worker' : 'New External Worker')}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        {error && <div class="status-chip err" style={{ display: 'block', marginTop: '10px' }}>{error}</div>}

        <div class="field-stack" style={{ marginTop: '12px' }}>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">Worker ID（小写字母开头 [a-z0-9_-]，≤48）</span>
              <input class="field-input mono" value={form.id} disabled={isEdit} data-field="worker-id" placeholder="my_worker" onInput={(e) => patch({ id: (e.currentTarget as HTMLInputElement).value })} />
            </label>
            <label class="field-group">
              <span class="field-label">title</span>
              <input class="field-input" value={form.title} onInput={(e) => patch({ title: (e.currentTarget as HTMLInputElement).value })} placeholder="My CLI Worker" />
            </label>
          </div>

          <label class="field-group">
            <span class="field-label">description</span>
            <input class="field-input" value={form.description} onInput={(e) => patch({ description: (e.currentTarget as HTMLInputElement).value })} />
          </label>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">command</span>
              <input class="field-input mono" value={form.command} data-field="worker-command" placeholder="claude / codex / node" onInput={(e) => patch({ command: (e.currentTarget as HTMLInputElement).value })} />
            </label>
            <label class="field-group">
              <span class="field-label">timeout_seconds (10–3600)</span>
              <input type="number" min={10} max={3600} class="field-input mono" value={form.timeoutSeconds} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ timeoutSeconds: v === '' ? '' : Number(v) }); }} />
            </label>
          </div>

          <label class="field-group">
            <span class="field-label">{zh ? 'args（逗号或换行分隔；含逗号的参数请每行一个或用 JSON 数组）' : 'args (comma/newline separated, or JSON array)'}</span>
            <textarea class="field-textarea mono" rows={2} value={form.argsText} data-field="worker-args" placeholder="-p, {prompt}" onInput={(e) => patch({ argsText: (e.currentTarget as HTMLTextAreaElement).value })} />
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '占位符可用 {prompt}、{system_prompt}' : 'Placeholders: {prompt}, {system_prompt}'}</span>
          </label>

          <div class="inline-card" data-worker-inference-section>
            <strong style={{ fontSize: '13.5px' }}>{zh ? '推理模式 (inference_mode)' : 'Inference Mode'}</strong>
            <div class="agent-form-grid" style={{ marginTop: '8px' }}>
              <label class="field-group">
                <span class="field-label">{zh ? 'inference_mode（新建必选）' : 'inference_mode'}</span>
                <select class="field-select" value={form.inferenceMode} data-field="inference-mode" onChange={(e) => changeInferenceMode((e.currentTarget as HTMLSelectElement).value as WorkerInferenceModeChoice)}>
                  <option value="">{zh ? '请选择推理模式（必填）' : 'Select inference mode (required)'}</option>
                  <option value="kdk_backend">{zh ? 'kdk_backend — KDK 托管模型（本地或云端）' : 'kdk_backend — KDK-managed'}</option>
                  <option value="local_backend">{zh ? 'local_backend — CLI + 本地 Backend' : 'local_backend — local backend'}</option>
                  <option value="self_managed_cloud">{zh ? 'self_managed_cloud — CLI 自有云端订阅' : 'self_managed_cloud — CLI cloud'}</option>
                  {form.inferenceMode === 'unclassified_legacy' && <option value="unclassified_legacy">unclassified_legacy（保留兼容配置）</option>}
                </select>
              </label>
              <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: '6px' }}>
                {form.inferenceMode === 'kdk_backend' ? (
                  <label style={{ fontSize: '12px', display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={true} disabled />
                    <span>use_node_backend_proxy（kdk_backend 强制开启）</span>
                  </label>
                ) : form.inferenceMode !== 'local_backend' ? (
                  <label style={{ fontSize: '12px', display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={form.useNodeBackendProxy} onChange={(e) => patch({ useNodeBackendProxy: (e.currentTarget as HTMLInputElement).checked })} />
                    <span>use_node_backend_proxy</span>
                  </label>
                ) : null}
              </div>
            </div>

            {form.inferenceMode === 'local_backend' && (
              <div class="agent-form-grid" style={{ marginTop: '8px' }}>
                <label class="field-group">
                  <span class="field-label">{zh ? '本地 Backend (is_local=true)' : 'Local Backend'}</span>
                  <select class="field-select" value={form.backend} data-field="local-backend" onChange={(e) => patch({ backend: (e.currentTarget as HTMLSelectElement).value, modelId: '' })}>
                    <option value="">{zh ? '选择本地 Backend' : 'Select local backend'}</option>
                    {form.backend && !localBackends.some((b) => b.name === form.backend) && <option value={form.backend}>{form.backend}</option>}
                    {localBackends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">model_id</span>
                  <input class="field-input mono" list="worker-local-model-options" value={form.modelId} data-field="model-id" placeholder="model_id" onInput={(e) => patch({ modelId: (e.currentTarget as HTMLInputElement).value })} />
                  <datalist id="worker-local-model-options">{modelOptions.map((m) => <option key={m} value={m} />)}</datalist>
                </label>
              </div>
            )}

            <div class="agent-form-grid" style={{ marginTop: '8px' }}>
              <label class="field-group">
                <span class="field-label">network_policy（local_backend 强制 local_only；self_managed_cloud 强制 allow_egress）</span>
                <select class="field-select" value={form.networkPolicy} onChange={(e) => patch({ networkPolicy: (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'allow_egress' })}>
                  <option value="allow_egress">allow_egress</option>
                  <option value="local_only">local_only</option>
                </select>
              </label>
              <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'flex-end', paddingBottom: '8px', fontSize: '12px' }}>
                <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <input type="checkbox" checked={form.useOsSandbox} onChange={(e) => patch({ useOsSandbox: (e.currentTarget as HTMLInputElement).checked })} />
                  <span>use_os_sandbox</span>
                </label>
                <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <input type="checkbox" checked={form.fallbackToBuiltin} onChange={(e) => patch({ fallbackToBuiltin: (e.currentTarget as HTMLInputElement).checked })} />
                  <span>fallback_to_builtin</span>
                </label>
                <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <input type="checkbox" checked={form.fallbackOnError} onChange={(e) => patch({ fallbackOnError: (e.currentTarget as HTMLInputElement).checked })} />
                  <span>fallback_on_error</span>
                </label>
              </div>
            </div>
          </div>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">protocol</span>
              <select class="field-select" value={form.protocol} onChange={(e) => patch({ protocol: (e.currentTarget as HTMLSelectElement).value as 'cli' | 'acp' })}>
                <option value="cli">cli (headless args/stdin)</option>
                <option value="acp">acp (stdio JSON-RPC)</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">prompt_mode</span>
              <select class="field-select" value={form.promptMode} onChange={(e) => patch({ promptMode: (e.currentTarget as HTMLSelectElement).value as 'arg' | 'stdin' })}>
                <option value="arg">arg</option>
                <option value="stdin">stdin</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">output_mode</span>
              <select class="field-select" value={form.outputMode} onChange={(e) => patch({ outputMode: (e.currentTarget as HTMLSelectElement).value as WorkerFormState['outputMode'] })}>
                <option value="text">text</option>
                <option value="claude_json">claude_json</option>
                <option value="codex_jsonl">codex_jsonl</option>
              </select>
            </label>
          </div>

          <label class="field-group">
            <span class="field-label">env（每行 KEY=VALUE，支持 {'${ENV_VAR}'} 插值；全部清空保存会移除旧 env）</span>
            <textarea class="field-textarea mono" rows={3} value={form.envText} onInput={(e) => patch({ envText: (e.currentTarget as HTMLTextAreaElement).value })} />
          </label>

          <div class="inline-card" data-worker-auth-check>
            <strong style={{ fontSize: '13.5px' }}>{zh ? '认证探测 auth_check（可选；全部留空保存为 null）' : 'auth_check (optional)'}</strong>
            <div class="agent-form-grid" style={{ marginTop: '8px' }}>
              <label class="field-group">
                <span class="field-label">acp_args（逗号分隔）</span>
                <input class="field-input mono" value={form.acpArgsText} onInput={(e) => patch({ acpArgsText: (e.currentTarget as HTMLInputElement).value })} placeholder="acp" />
              </label>
              <label class="field-group">
                <span class="field-label">acp_timeout_ms（500–15000）</span>
                <input type="number" class="field-input mono" value={form.acpTimeoutMs} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ acpTimeoutMs: v === '' ? '' : Number(v) }); }} placeholder="5000" />
              </label>
              <label class="field-group">
                <span class="field-label">env_any（逗号分隔环境变量）</span>
                <input class="field-input mono" value={form.envAnyText} onInput={(e) => patch({ envAnyText: (e.currentTarget as HTMLInputElement).value })} placeholder="ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN" />
              </label>
              <label class="field-group">
                <span class="field-label">files_any（逗号分隔文件路径）</span>
                <input class="field-input mono" value={form.filesAnyText} onInput={(e) => patch({ filesAnyText: (e.currentTarget as HTMLInputElement).value })} placeholder="~/.claude/.credentials.json" />
              </label>
              <label class="field-group">
                <span class="field-label">status_command（逗号分隔参数）</span>
                <input class="field-input mono" value={form.statusCommandText} onInput={(e) => patch({ statusCommandText: (e.currentTarget as HTMLInputElement).value })} placeholder="auth, status" />
              </label>
              <label class="field-group">
                <span class="field-label">cache_ttl_ms（1000–900000）</span>
                <input type="number" class="field-input mono" value={form.cacheTtlMs} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ cacheTtlMs: v === '' ? '' : Number(v) }); }} placeholder="300000" />
              </label>
            </div>
            <label class="field-group" style={{ marginTop: '8px' }}>
              <span class="field-label">auth_hint（不含密钥的修复提示）</span>
              <input class="field-input" value={form.authHint} onInput={(e) => patch({ authHint: (e.currentTarget as HTMLInputElement).value })} placeholder="Run 'claude login' or set ANTHROPIC_API_KEY" />
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' }}>
              <input type="checkbox" checked={form.enabled} onChange={(e) => patch({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
              <span>enabled</span>
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" data-worker-save disabled={busy} onClick={() => void save()}>
                {busy ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存 Worker' : 'Save Worker')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
