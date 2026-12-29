import { useState } from 'preact/hooks';
import { api, type McpServerSummary } from '../../lib/api';
import { buildMcpServerSaveBody, mcpFormStateFromPreset, mcpServerToFormState, type McpPresetLike } from './mcp-server-form-model';
import { ModalDialog } from '../../components/ModalDialog';
import { confirmAction } from '../../components/GlobalFeedbackHost';

interface McpServerFormModalProps {
  zh: boolean;
  serverId?: string;
  preset?: McpPresetLike | null;
  mcpServers: McpServerSummary[];
  onClose: () => void;
  onSaved: () => void;
}

export function McpServerFormModal({ zh, serverId, preset, mcpServers, onClose, onSaved }: McpServerFormModalProps) {
  const existing = serverId ? mcpServers.find((s) => s.id === serverId) : undefined;
  const [form, setForm] = useState(() => (serverId ? mcpServerToFormState(existing) : preset ? mcpFormStateFromPreset(preset) : mcpServerToFormState()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);

  function patch(p: Partial<typeof form>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  async function persist() {
    const serverIdTrim = form.id.trim();
    if (!serverIdTrim) throw new Error(zh ? '请填写 Server ID' : 'Server ID is required');
    await api.saveMcpServer(serverIdTrim, buildMcpServerSaveBody({ ...form, id: serverIdTrim }));
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await persist();
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    setBusy(true);
    setTestResult(null);
    setError(null);
    try {
      await persist();
      onSaved();
      const res = await api.testMcpServer(form.id.trim()) as Record<string, unknown>;
      const ok = res['ok'] === true;
      const tools = Array.isArray(res['tools']) ? (res['tools'] as unknown[]).length : 0;
      setTestResult(ok ? `${zh ? '连接成功' : 'Connected'} · tools=${tools} · ${res['latencyMs'] ?? '?'}ms` : `❌ ${String(res['error'] ?? 'failed')}`);
    } catch (err) {
      setTestResult(`❌ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!form.id.trim()) return;
    if (!(await confirmAction({
      title: zh ? '删除 MCP Server' : 'Delete MCP Server',
      message: zh ? `确定删除 MCP Server ${form.id}？` : `Delete MCP server ${form.id}?`,
      confirmText: zh ? '删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    try {
      await api.deleteMcpServer(form.id.trim());
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      size="md"
      testId="mcp-server-form-modal"
      title={serverId ? (zh ? `配置 MCP Server · ${serverId}` : `MCP Server · ${serverId}`) : (preset ? (zh ? `新增 MCP Server（预设 ${preset.title || preset.id}）` : `New MCP Server (${preset.title || preset.id})`) : (zh ? '新增 MCP Server' : 'New MCP Server'))}
      onClose={onClose}
      footer={(
        <>
          {serverId && (
            <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy} onClick={() => void remove()}>
              {zh ? '删除' : 'Delete'}
            </button>
          )}
          <button type="button" class="pill-btn" onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
          <button type="button" class="pill-btn" disabled={busy || !form.id.trim()} onClick={() => void runTest()}>{zh ? '测试连接' : 'Test'}</button>
          <button type="button" class="pill-btn primary" disabled={busy || !form.id.trim()} onClick={() => void save()}>{zh ? '保存' : 'Save'}</button>
        </>
      )}
    >
      <div class="field-stack" data-mcp-form>
        {error && <div class="status-chip" style={{ color: 'var(--err)', margin: '8px 0' }}>{error}</div>}
        {testResult && <div class="status-chip accent" style={{ margin: '8px 0', display: 'block' }}>{testResult}</div>}
        {preset?.envHints && preset.envHints.length > 0 && (
          <div class="status-chip accent" data-preset-env-hints style={{ display: 'block', marginTop: '8px', whiteSpace: 'pre-wrap' }}>
            {zh ? '密钥提示：' : 'Key hints: '}{preset.envHints.join('\n')}
          </div>
        )}

          <label class="field-group">
            <span class="field-label">Server ID</span>
            <input class="field-input mono" value={form.id} disabled={Boolean(serverId)} onInput={(e) => patch({ id: (e.currentTarget as HTMLInputElement).value })} placeholder="my_mcp" />
          </label>
          <div style={{ display: 'flex', gap: '8px' }}>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">Transport</span>
              <select class="field-select" value={form.transport} onChange={(e) => patch({ transport: (e.currentTarget as HTMLSelectElement).value as 'stdio' | 'streamable_http' })}>
                <option value="stdio">stdio</option>
                <option value="streamable_http">streamable_http</option>
              </select>
            </label>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">network_policy</span>
              <select class="field-select" value={form.networkPolicy} onChange={(e) => patch({ networkPolicy: (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'allow_egress' })}>
                <option value="local_only">local_only（本地无出网）</option>
                <option value="allow_egress">allow_egress（可访问外网）</option>
              </select>
            </label>
          </div>
          {form.transport === 'stdio' ? (
            <>
              <label class="field-group">
                <span class="field-label">Command</span>
                <input class="field-input mono" value={form.command} onInput={(e) => patch({ command: (e.currentTarget as HTMLInputElement).value })} placeholder="node" />
              </label>
              <label class="field-group">
                <span class="field-label">Args（{zh ? '逗号或换行分隔，参数内的空格会保留；含逗号参数可每行一个' : 'comma/newline-separated; spaces inside an arg are preserved'}）</span>
                <input class="field-input mono" value={form.argsText} onInput={(e) => patch({ argsText: (e.currentTarget as HTMLInputElement).value })} placeholder="-y, my-mcp-package" />
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '工作目录 cwd（可选）' : 'Working directory cwd (optional)'}</span>
                <input class="field-input mono" value={form.cwd} onInput={(e) => patch({ cwd: (e.currentTarget as HTMLInputElement).value })} placeholder="/path/to/server" />
              </label>
              <label class="field-group">
                <span class="field-label">Env（每行 KEY=VALUE，敏感信息）</span>
                <textarea class="field-textarea mono" rows={3} value={form.envText} onInput={(e) => patch({ envText: (e.currentTarget as HTMLTextAreaElement).value })} />
              </label>
            </>
          ) : (
            <>
              <label class="field-group">
                <span class="field-label">URL</span>
                <input class="field-input mono" value={form.url} onInput={(e) => patch({ url: (e.currentTarget as HTMLInputElement).value })} placeholder="https://example.com/mcp" />
              </label>
              <label class="field-group">
                <span class="field-label">Headers（每行 KEY=VALUE）</span>
                <textarea class="field-textarea mono" rows={3} value={form.headersText} onInput={(e) => patch({ headersText: (e.currentTarget as HTMLTextAreaElement).value })} />
              </label>
            </>
          )}
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">max_concurrency (1–32)</span>
              <input type="number" min={1} max={32} class="field-input mono" value={form.maxConcurrency} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ maxConcurrency: v === '' ? '' : Number(v) }); }} />
            </label>
            <label class="field-group">
              <span class="field-label">tool_timeout_seconds (5–3600)</span>
              <input type="number" min={5} max={3600} class="field-input mono" value={form.toolTimeoutSeconds} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ toolTimeoutSeconds: v === '' ? '' : Number(v) }); }} />
            </label>
            <label class="field-group">
              <span class="field-label">idle_ttl_seconds (10–86400，清空为 600)</span>
              <input type="number" min={10} max={86400} class="field-input mono" value={form.idleTtlSeconds} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; patch({ idleTtlSeconds: v === '' ? '' : Number(v) }); }} />
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">{zh ? '描述' : 'Description'}</span>
            <input class="field-input" value={form.description} onInput={(e) => patch({ description: (e.currentTarget as HTMLInputElement).value })} />
          </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <input type="checkbox" checked={form.enabled} onChange={(e) => patch({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
          <span>enabled</span>
        </label>
      </div>
    </ModalDialog>
  );
}
