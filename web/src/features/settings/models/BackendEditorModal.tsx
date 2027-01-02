import { useState } from 'preact/hooks';
import { api, type BackendSummary, type BackendTestResult } from '../../../lib/api';
import {
  backendToFormState,
  buildBackendSavePayload,
  validateBackendFormState,
  type BackendFormState,
  type BackendPreset,
} from './backend-form-model';

interface BackendEditorModalProps {
  zh: boolean;
  backend?: BackendSummary | null;
  preset?: BackendPreset | null;
  drivers: string[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export function BackendEditorModal({ zh, backend, preset, drivers, onClose, onSaved }: BackendEditorModalProps) {
  const isEdit = Boolean(backend?.name);
  const [form, setForm] = useState<BackendFormState>(() => backendToFormState(backend, preset));
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  function patch(p: Partial<BackendFormState>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  function patchKeyRow(idx: number, p: Partial<BackendFormState['apiKeys'][number]>) {
    setForm((prev) => ({
      ...prev,
      apiKeys: prev.apiKeys.map((r, i) => (i === idx ? { ...r, ...p } : r)),
    }));
  }

  function addKeyRow() {
    setForm((prev) => {
      let n = prev.apiKeys.length + 1;
      const existingIds = new Set(prev.apiKeys.map((r) => r.id));
      while (existingIds.has(`key${n}`)) n += 1;
      return {
        ...prev,
        apiKeys: [...prev.apiKeys, { id: `key${n}`, label: '', enabled: true, apiKey: '', apiKeyEnv: '', clearApiKey: false, existingMask: '' }],
      };
    });
  }

  function removeKeyRow(idx: number) {
    setForm((prev) => ({ ...prev, apiKeys: prev.apiKeys.filter((_, i) => i !== idx) }));
  }

  async function runDraftTest() {
    setBusy('test');
    setError(null);
    setTestResult(null);
    try {
      const res: BackendTestResult = await api.testBackendDraft({
        name: form.name.trim() || 'draft',
        driver: form.driver,
        base_url: form.baseUrl.trim(),
        health_check: form.healthCheck.trim() || '/v1/models',
        api_key: form.apiKey.trim() ? form.apiKey.trim() : undefined,
        api_key_env: form.apiKeyEnv.trim(),
        clear_api_key: form.clearApiKey,
        is_local: form.isLocal,
      });
      const ok = res.ok === true;
      const models = Array.isArray(res.models) ? res.models : [];
      const text = ok
        ? `${zh ? '连接成功' : 'Connected'} · ${res.latencyMs ?? 0}ms · ${zh ? '发现模型' : 'models'} ${models.length}${models.length ? `：${models.slice(0, 5).join(', ')}${models.length > 5 ? ' …' : ''}` : ''}`
        : `${zh ? '连接失败' : 'Test failed'}: ${res.error || (zh ? '未知错误' : 'unknown error')}`;
      setTestResult({ ok, text });
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    const validationError = validateBackendFormState(form);
    if (validationError) {
      setError(validationError);
      return;
    }
    setBusy('save');
    setError(null);
    try {
      const body = buildBackendSavePayload(form);
      if (isEdit) {
        await api.saveBackend(form.name.trim(), body);
      } else {
        await api.createBackend(body);
      }
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const driverOptions = drivers.includes(form.driver) || !form.driver ? drivers : [form.driver, ...drivers];

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-backend-editor style={{ maxWidth: '920px', width: '95vw', maxHeight: '90vh', overflowY: 'auto' }}>
        <div class="inline-card-head">
          <strong>
            {isEdit
              ? (zh ? `编辑模型后端 · ${backend?.name}` : `Edit Backend · ${backend?.name}`)
              : (zh ? '新增模型后端' : 'New Model Backend')}
          </strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>

        {error && <div class="status-chip err" style={{ display: 'block', marginTop: '10px' }}>{error}</div>}
        {testResult && (
          <div class={`status-chip ${testResult.ok ? 'ok' : 'err'}`} style={{ display: 'block', marginTop: '10px' }}>
            {testResult.text}
          </div>
        )}

        <div class="field-stack" style={{ marginTop: '12px' }}>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '后端名称（字母开头，如 deepseek / my_openai）' : 'Backend Name'}</span>
              <input
                class="field-input mono"
                value={form.name}
                disabled={isEdit}
                data-field="name"
                onInput={(e) => patch({ name: (e.currentTarget as HTMLInputElement).value })}
                placeholder="my_backend"
              />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? 'API 地址 (base_url)' : 'API Base URL'}</span>
              <input class="field-input mono" value={form.baseUrl} data-field="base-url" onInput={(e) => patch({ baseUrl: (e.currentTarget as HTMLInputElement).value })} placeholder="https://api.example.com/v1" />
            </label>
          </div>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? 'API Key（本地模型可留空；密码框绝不预填掩码）' : 'API Key (optional for local runtimes)'}</span>
              <input
                type="password"
                class="field-input mono"
                value={form.apiKey}
                data-field="api-key"
                autoComplete="new-password"
                placeholder={form.existingKeyMask ? (zh ? `留空保留当前密钥 (${form.existingKeyMask})` : `Blank keeps (${form.existingKeyMask})`) : (zh ? '输入 API Key（可选）' : 'Enter API key (optional)')}
                onInput={(e) => patch({ apiKey: (e.currentTarget as HTMLInputElement).value })}
              />
            </label>
            <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: '6px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
                <input type="checkbox" checked={form.isLocal} data-field="is-local" onChange={(e) => patch({ isLocal: (e.currentTarget as HTMLInputElement).checked })} />
                <span>{zh ? '这是本机/内网本地推理服务 (is_local)' : 'Local inference backend (is_local)'}</span>
              </label>
            </div>
          </div>

          <details
            class="advanced-config-disclosure inline-card"
            data-backend-editor-advanced
            open={isEdit && (form.apiKeys.length > 0 || form.probeEnabled || Boolean(form.apiKeyEnv))}
            style={{ padding: '10px 12px', background: 'var(--bg-surface-2)' }}
          >
            <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600 }}>
              ⚙ {zh ? '高级选项（驱动类型 / 环境变量名 / 多 Key 池 / 自动探活参数）' : 'Advanced Options (Driver / Env Var / Multi-Key Pool / Probe & Compat)'}
            </summary>
            <div class="field-stack" style={{ marginTop: '10px', gap: '10px' }}>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">driver</span>
                  <select class="field-select" value={form.driver} onChange={(e) => patch({ driver: (e.currentTarget as HTMLSelectElement).value })}>
                    {driverOptions.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">health_check</span>
                  <input class="field-input mono" value={form.healthCheck} onInput={(e) => patch({ healthCheck: (e.currentTarget as HTMLInputElement).value })} placeholder="/v1/models" />
                </label>
              </div>

              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">{zh ? 'api_key_env（环境变量名，清空保存即移除 env 绑定）' : 'api_key_env'}</span>
                  <input class="field-input mono" value={form.apiKeyEnv} data-field="api-key-env" onInput={(e) => patch({ apiKeyEnv: (e.currentTarget as HTMLInputElement).value })} placeholder="OPENAI_API_KEY" />
                </label>
                <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: '6px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
                    <input type="checkbox" checked={form.clearApiKey} onChange={(e) => patch({ clearApiKey: (e.currentTarget as HTMLInputElement).checked })} />
                    <span>{zh ? 'clear_api_key（保存时清除已存密钥）' : 'clear_api_key'}</span>
                  </label>
                </div>
              </div>

          <div class="inline-card" data-key-pool>
            <div class="inline-card-head">
              <strong style={{ fontSize: '13.5px' }}>{zh ? '多 Key 池 api_keys' : 'Multi-key pool'}</strong>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <label style={{ fontSize: '12px', display: 'flex', gap: '6px', alignItems: 'center' }}>
                  key_strategy
                  <select class="field-select" style={{ width: 'auto' }} value={form.keyStrategy} onChange={(e) => patch({ keyStrategy: (e.currentTarget as HTMLSelectElement).value as 'round_robin' | 'failover' })}>
                    <option value="round_robin">round_robin</option>
                    <option value="failover">failover</option>
                  </select>
                </label>
                <button type="button" class="pill-btn" onClick={addKeyRow}>+ {zh ? '添加 Key' : 'Add Key'}</button>
              </div>
            </div>
            {form.apiKeys.length === 0 && (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>
                {zh ? '未配置多 Key 池（保存时若原本无池则继续使用单 api_key / api_key_env；移除全部行并保存会清空已有池）。' : 'No pooled keys configured.'}
              </div>
            )}
            <div class="field-stack" style={{ marginTop: '8px', gap: '8px' }}>
              {form.apiKeys.map((row, idx) => (
                <div key={idx} data-key-row={idx} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', padding: '8px', border: '1px solid var(--border-default)', borderRadius: '8px' }}>
                  <input class="field-input mono" style={{ flex: '1 1 110px', minWidth: '100px' }} value={row.id} placeholder="key id" title="Key ID" onInput={(e) => patchKeyRow(idx, { id: (e.currentTarget as HTMLInputElement).value })} />
                  <input class="field-input" style={{ flex: '1 1 110px', minWidth: '100px' }} value={row.label} placeholder={zh ? '标签 label' : 'Label'} onInput={(e) => patchKeyRow(idx, { label: (e.currentTarget as HTMLInputElement).value })} />
                  <input type="password" class="field-input mono" autoComplete="new-password" style={{ flex: '1 1 160px', minWidth: '140px' }} value={row.apiKey} placeholder={row.existingMask ? (zh ? `留空保留 (${row.existingMask})` : `Keep (${row.existingMask})`) : (zh ? 'API Key（明文或留空）' : 'API Key')} onInput={(e) => patchKeyRow(idx, { apiKey: (e.currentTarget as HTMLInputElement).value })} />
                  <input class="field-input mono" style={{ flex: '1 1 130px', minWidth: '110px' }} value={row.apiKeyEnv} placeholder="api_key_env" onInput={(e) => patchKeyRow(idx, { apiKeyEnv: (e.currentTarget as HTMLInputElement).value })} />
                  <label style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }} title="enabled">
                    <input type="checkbox" checked={row.enabled} onChange={(e) => patchKeyRow(idx, { enabled: (e.currentTarget as HTMLInputElement).checked })} />
                    <span>启用</span>
                  </label>
                  <label style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }} title="clear_api_key">
                    <input type="checkbox" checked={row.clearApiKey} onChange={(e) => patchKeyRow(idx, { clearApiKey: (e.currentTarget as HTMLInputElement).checked })} />
                    <span>{zh ? '清密钥' : 'Clear'}</span>
                  </label>
                  <button type="button" class="pill-btn" onClick={() => removeKeyRow(idx)}>✕</button>
                </div>
              ))}
            </div>
          </div>

          <div class="inline-card" data-backend-probe-config>
            <div class="inline-card-head">
              <strong style={{ fontSize: '13.5px' }}>Probe & Compat</strong>
            </div>
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12.5px', marginTop: '6px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input type="checkbox" checked={form.probeEnabled} onChange={(e) => patch({ probeEnabled: (e.currentTarget as HTMLInputElement).checked })} />
                <span>probe.enabled</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input type="checkbox" checked={form.probeCheckToolCalling} onChange={(e) => patch({ probeCheckToolCalling: (e.currentTarget as HTMLInputElement).checked })} />
                <span>probe.check_tool_calling</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input type="checkbox" checked={form.sendChatTemplateKwargs} onChange={(e) => patch({ sendChatTemplateKwargs: (e.currentTarget as HTMLInputElement).checked })} />
                <span>compat.send_chat_template_kwargs</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input type="checkbox" checked={form.sendResponseFormat} onChange={(e) => patch({ sendResponseFormat: (e.currentTarget as HTMLInputElement).checked })} />
                <span>compat.send_response_format</span>
              </label>
            </div>
            <div class="agent-form-grid" style={{ marginTop: '8px' }}>
              <label class="field-group">
                <span class="field-label">probe.interval_seconds</span>
                <input type="number" min={1} class="field-input mono" value={form.probeIntervalSeconds} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ probeIntervalSeconds: v === '' ? '' : Number(v) }); }} />
              </label>
              <label class="field-group">
                <span class="field-label">probe.skip_if_recently_used_sec</span>
                <input type="number" min={0} class="field-input mono" value={form.probeSkipRecentlyUsedSec} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ probeSkipRecentlyUsedSec: v === '' ? '' : Number(v) }); }} />
              </label>
              <label class="field-group">
                <span class="field-label">probe.timeout_ms</span>
                <input type="number" min={100} class="field-input mono" value={form.probeTimeoutMs} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ probeTimeoutMs: v === '' ? '' : Number(v) }); }} />
              </label>
            </div>
          </div>
            </div>
          </details>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busy !== null} onClick={() => void runDraftTest()}>
              {busy === 'test' ? (zh ? '测试中…' : 'Testing…') : (zh ? '测试草稿' : 'Test Draft')}
            </button>
            <button type="button" class="pill-btn primary" data-backend-save disabled={busy !== null} onClick={() => void save()}>
              {busy === 'save' ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存后端' : 'Save Backend')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
