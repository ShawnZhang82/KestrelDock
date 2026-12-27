import { useState } from 'preact/hooks';
import { api, type McpServerSummary } from '../../lib/api';

interface McpServerFormModalProps {
  zh: boolean;
  serverId?: string;
  mcpServers: McpServerSummary[];
  onClose: () => void;
  onSaved: () => void;
}

function kvToObj(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function objToKv(obj: Record<string, string> | undefined): string {
  if (!obj) return '';
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n');
}

export function McpServerFormModal({ zh, serverId, mcpServers, onClose, onSaved }: McpServerFormModalProps) {
  const existing = serverId ? mcpServers.find((s) => s.id === serverId) : undefined;
  const [id, setId] = useState(existing?.id ?? '');
  const [transport, setTransport] = useState<'stdio' | 'streamable_http'>(existing?.transport === 'streamable_http' ? 'streamable_http' : 'stdio');
  const [command, setCommand] = useState(existing?.command ?? '');
  const [args, setArgs] = useState((existing?.args ?? []).join(' '));
  const [url, setUrl] = useState(existing?.url ?? '');
  const [networkPolicy, setNetworkPolicy] = useState(existing?.network_policy === 'allow_egress' ? 'allow_egress' : 'local_only');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [envText, setEnvText] = useState(objToKv(existing?.env));
  const [headersText, setHeadersText] = useState(objToKv(existing?.headers));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);

  async function persist() {
    const serverIdTrim = id.trim();
    await api.saveMcpServer(serverIdTrim, {
      enabled,
      transport,
      description: description.trim(),
      command: transport === 'stdio' ? command.trim() : undefined,
      args: transport === 'stdio' ? args.split(/[\s\n]+/).filter(Boolean) : undefined,
      url: transport === 'streamable_http' ? url.trim() : undefined,
      env: transport === 'stdio' ? kvToObj(envText) : undefined,
      headers: transport === 'streamable_http' ? kvToObj(headersText) : undefined,
      network_policy: networkPolicy,
    });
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
      const res = await api.testMcpServer(id.trim()) as Record<string, unknown>;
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
    if (!id.trim() || !window.confirm(zh ? `确定删除 MCP Server ${id}？` : `Delete MCP server ${id}?`)) return;
    setBusy(true);
    try {
      await api.deleteMcpServer(id.trim());
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card">
        <div class="inline-card-head">
          <strong>{serverId ? (zh ? `配置 MCP Server · ${serverId}` : `MCP Server · ${serverId}`) : (zh ? '新增 MCP Server' : 'New MCP Server')}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        {error && <div class="status-chip" style={{ color: 'var(--err)', margin: '8px 0' }}>{error}</div>}
        {testResult && <div class="status-chip accent" style={{ margin: '8px 0', display: 'block' }}>{testResult}</div>}
        <div class="field-stack" style={{ marginTop: '10px' }}>
          <label class="field-group">
            <span class="field-label">Server ID</span>
            <input class="field-input mono" value={id} disabled={Boolean(serverId)} onInput={(e) => setId((e.currentTarget as HTMLInputElement).value)} placeholder="my_mcp" />
          </label>
          <div style={{ display: 'flex', gap: '8px' }}>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">Transport</span>
              <select class="field-select" value={transport} onChange={(e) => setTransport((e.currentTarget as HTMLSelectElement).value as 'stdio' | 'streamable_http')}>
                <option value="stdio">stdio</option>
                <option value="streamable_http">streamable_http</option>
              </select>
            </label>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">network_policy</span>
              <select class="field-select" value={networkPolicy} onChange={(e) => setNetworkPolicy((e.currentTarget as HTMLSelectElement).value)}>
                <option value="local_only">local_only（本地无出网）</option>
                <option value="allow_egress">allow_egress（可访问外网）</option>
              </select>
            </label>
          </div>
          {transport === 'stdio' ? (
            <>
              <label class="field-group">
                <span class="field-label">Command</span>
                <input class="field-input mono" value={command} onInput={(e) => setCommand((e.currentTarget as HTMLInputElement).value)} placeholder="node" />
              </label>
              <label class="field-group">
                <span class="field-label">Args（空格或换行分隔）</span>
                <input class="field-input mono" value={args} onInput={(e) => setArgs((e.currentTarget as HTMLInputElement).value)} placeholder="-y package-name" />
              </label>
              <label class="field-group">
                <span class="field-label">Env（每行 KEY=VALUE，敏感信息）</span>
                <textarea class="field-textarea mono" rows={3} value={envText} onInput={(e) => setEnvText((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
            </>
          ) : (
            <>
              <label class="field-group">
                <span class="field-label">URL</span>
                <input class="field-input mono" value={url} onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)} placeholder="https://example.com/mcp" />
              </label>
              <label class="field-group">
                <span class="field-label">Headers（每行 KEY=VALUE）</span>
                <textarea class="field-textarea mono" rows={3} value={headersText} onInput={(e) => setHeadersText((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
            </>
          )}
          <label class="field-group">
            <span class="field-label">{zh ? '描述' : 'Description'}</span>
            <input class="field-input" value={description} onInput={(e) => setDescription((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)} />
            <span>enabled</span>
          </label>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {serverId && (
              <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy} onClick={() => void remove()}>
                {zh ? '删除' : 'Delete'}
              </button>
            )}
            <button type="button" class="pill-btn" disabled={busy || !id.trim()} onClick={() => void runTest()}>{zh ? '测试连接' : 'Test'}</button>
            <button type="button" class="pill-btn primary" disabled={busy || !id.trim()} onClick={() => void save()}>{zh ? '保存' : 'Save'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
