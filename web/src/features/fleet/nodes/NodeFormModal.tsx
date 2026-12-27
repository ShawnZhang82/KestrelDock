import { useState } from 'preact/hooks';
import { api, type NodeSummary } from '../../../lib/api';
import { buildNodeSaveBody, nodeToFormState, type NodeFormState } from '../fleet-models';

export function NodeFormModal({ zh, node, onClose, onSaved }: {
  zh: boolean;
  node?: NodeSummary | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const isEdit = Boolean(node?.id);
  const [form, setForm] = useState<NodeFormState>(() => nodeToFormState(node));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function patch(p: Partial<NodeFormState>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  async function save() {
    const built = buildNodeSaveBody(form, isEdit);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.saveNode(form.id.trim(), built.body);
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-node-form-modal style={{ maxWidth: '780px', width: '95vw', maxHeight: '88vh', overflowY: 'auto', background: 'var(--bg-surface)' }}>
        <div class="inline-card-head">
          <strong>{isEdit ? `编辑算力节点 · ${node?.id}` : '新增算力节点'}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        {error && <div class="status-chip err" data-node-form-error style={{ display: 'block', marginTop: '10px' }}>{error}</div>}

        <div class="field-stack" style={{ marginTop: '12px' }}>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">id（小写字母开头 [a-z0-9_-]，不可为 local/auto）</span>
              <input class="field-input mono" data-field="node-id" value={form.id} disabled={isEdit} onInput={(e) => patch({ id: (e.currentTarget as HTMLInputElement).value })} placeholder="my_node" />
            </label>
            <label class="field-group">
              <span class="field-label">title</span>
              <input class="field-input" value={form.title} onInput={(e) => patch({ title: (e.currentTarget as HTMLInputElement).value })} placeholder="显示名称" />
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">url（http(s)://，尾部斜杠由后端规范化）</span>
            <input class="field-input mono" data-field="node-url" value={form.url} onInput={(e) => patch({ url: (e.currentTarget as HTMLInputElement).value })} placeholder="http://192.168.1.20:8790" />
          </label>

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">trust_zone</span>
              <select class="field-select" value={form.trustZone} onChange={(e) => patch({ trustZone: (e.currentTarget as HTMLSelectElement).value })}>
                <option value="private_lan">private_lan</option>
                <option value="public_cloud">public_cloud</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">priority（-100 到 100 整数）</span>
              <input type="number" min={-100} max={100} class="field-input mono" value={form.priority} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ priority: v === '' ? '' : Number(v) }); }} />
            </label>
            <label class="field-group">
              <span class="field-label">allow_private_http（内网 http 放行）</span>
              <select class="field-select" value={form.allowPrivateHttp} onChange={(e) => patch({ allowPrivateHttp: (e.currentTarget as HTMLSelectElement).value as NodeFormState['allowPrivateHttp'] })}>
                <option value="keep">保持现状 (keep，不修改)</option>
                <option value="no">禁止 (no / false)</option>
                <option value="yes">允许 (yes / true)</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">timeout_seconds（留空保持原值，5–3600）</span>
              <input type="number" min={5} max={3600} class="field-input mono" value={form.timeoutSeconds} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ timeoutSeconds: v === '' ? '' : Number(v) }); }} placeholder="300" />
            </label>
          </div>

          <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input type="checkbox" checked={form.enabled} onChange={(e) => patch({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
              <span>enabled 启用节点</span>
            </label>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input type="checkbox" checked={form.readonlyOnly} onChange={(e) => patch({ readonlyOnly: (e.currentTarget as HTMLInputElement).checked })} />
              <span>readonly_only（只读节点，不派写任务）</span>
            </label>
          </div>

          <label class="field-group">
            <span class="field-label">default_workspace（留空保持现有值）</span>
            <input class="field-input mono" value={form.defaultWorkspace} onInput={(e) => patch({ defaultWorkspace: (e.currentTarget as HTMLInputElement).value })} placeholder="/path/to/workspace" />
          </label>
          <label class="field-group">
            <span class="field-label">tags（逗号分隔）</span>
            <input class="field-input mono" value={form.tagsText} onInput={(e) => patch({ tagsText: (e.currentTarget as HTMLInputElement).value })} placeholder="gpu, linux, dev" />
          </label>
          <label class="field-group">
            <span class="field-label">description（留空保持原值）</span>
            <input class="field-input" value={form.description} onInput={(e) => patch({ description: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">token（写入型密码框：留空保留现有 token，绝不发送空串清除）</span>
            <input type="password" autoComplete="new-password" class="field-input mono" data-field="node-token" value={form.token} onInput={(e) => patch({ token: (e.currentTarget as HTMLInputElement).value })} placeholder="留空保留现有 token" />
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
            <button type="button" class="pill-btn primary" data-save-node disabled={busy} onClick={() => void save()}>
              {busy ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存节点' : 'Save Node')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
