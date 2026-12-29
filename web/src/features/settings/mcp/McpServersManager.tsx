import { useEffect, useState } from 'preact/hooks';
import { api, type McpServerPresetSummary, type McpServerSummary } from '../../../lib/api';
import type { Lang } from '../../../lib/i18n';
import { McpServerFormModal } from '../../agents/McpServerFormModal';
import { PaginatedItems } from '../../../components/PaginationBar';
import { confirmAction, showToast } from '../../../components/GlobalFeedbackHost';

interface McpServersManagerProps {
  lang: Lang;
  onRefresh: () => void;
}

export function McpServersManager({ lang, onRefresh }: McpServersManagerProps) {
  const zh = lang === 'zh';
  const [servers, setServers] = useState<McpServerSummary[]>([]);
  const [presets, setPresets] = useState<McpServerPresetSummary[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [modal, setModal] = useState<{ serverId?: string; preset?: McpServerPresetSummary | null; key: number } | null>(null);

  async function reload() {
    try {
      const res = await api.getMcpServers();
      setServers(res.servers ?? []);
      setPresets(res.presets ?? []);
      setConfigPath(res.config_path ?? '');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    }
    onRefresh();
  }

  useEffect(() => {
    void reload();
  }, []);

  async function handleToggle(s: McpServerSummary) {
    setBusyKey(`toggle:${s.id}`);
    try {
      await api.patchMcpServerEnabled(s.id, s.enabled === false);
      await reload();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTest(s: McpServerSummary) {
    setBusyKey(`mcp:${s.id}`);
    try {
      const res = await api.testMcpServer(s.id);
      const ok = res['ok'] === true;
      const tools = Array.isArray(res['tools']) ? (res['tools'] as unknown[]).length : 0;
      const text = ok
        ? `${zh ? '连接成功' : 'Connected'} · tools=${tools} · ${String(res['latencyMs'] ?? '?')}ms`
        : `${zh ? '测试失败' : 'Failed'}: ${String(res['error'] ?? 'failed')}`;
      setTestResults((prev) => ({ ...prev, [s.id]: { ok, text } }));
      if (ok) await reload();
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [s.id]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(s: McpServerSummary) {
    if (!(await confirmAction({
      title: zh ? '删除 MCP Server' : 'Delete MCP Server',
      message: zh ? `确定删除 MCP Server ${s.id}？绑定它的 Role 需先移除对应 mcp_tools。` : `Delete MCP server ${s.id}?`,
      confirmText: zh ? '删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(`del:${s.id}`);
    try {
      await api.deleteMcpServer(s.id);
      setNotice({ tone: 'ok', text: `${zh ? '已删除 MCP Server' : 'Deleted MCP server'} ${s.id}` });
      await reload();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div class="field-stack" data-mcp-manager style={{ gap: '14px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? 'MCP 服务管理与预设' : 'MCP Servers & Presets'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn primary" onClick={() => setModal({ key: Date.now(), preset: null })}>+ {zh ? '新增 MCP Server' : 'New MCP Server'}</button>
            <button type="button" class="pill-btn" onClick={() => void reload()}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
        </div>
        {presets.length > 0 && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }} data-mcp-presets>
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                class="pill-btn"
                data-mcp-preset={p.id}
                title={`[${p.category || 'general'}] ${p.description || ''}`}
                onClick={() => setModal({ preset: p, key: Date.now() })}
              >
                + {p.title || p.id}
              </button>
            ))}
          </div>
        )}
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '8px' }}>
          {zh
            ? '策略提示：network_policy 为 allow_egress 的 MCP Server 只能绑定到 data_policy=cloud_allowed 的 Role；本地无出网 MCP 使用 local_only。'
            : 'Policy note: allow_egress MCP servers require Role data_policy=cloud_allowed.'}
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      <div class="grid-cards">
        {servers.length === 0 && (
          <div class="inline-card" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
            {zh ? '尚未配置下游 MCP Server。可点击上方预设或「+ 新增 MCP Server」。' : 'No downstream MCP servers configured.'}
          </div>
        )}
        <PaginatedItems items={servers} renderItem={(s) => {
          const tools = s.cached_tools ?? [];
          const toolCount = s.discovered_tool_count ?? tools.length;
          const expanded = expandedTools[s.id] === true;
          const tRes = testResults[s.id];
          const endpoint = s.transport === 'streamable_http' ? (s.url || '') : `${s.command || ''} ${(s.args || []).join(' ')}`.trim();
          return (
            <div key={s.id} class="entity-card" data-mcp-card={s.id}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <strong>{s.name || s.id}</strong>
                <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <span class={`status-chip ${s.enabled === false ? '' : 'ok'}`}>{s.enabled === false ? 'disabled' : 'enabled'}</span>
                  <label style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <input type="checkbox" checked={s.enabled !== false} disabled={busyKey === `toggle:${s.id}`} onChange={() => void handleToggle(s)} />
                    <span>{zh ? '启用' : 'Enabled'}</span>
                  </label>
                </div>
              </div>
              <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{s.id}</div>
              <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                <span class="status-chip">{s.transport || 'stdio'}</span>
                <span class={`status-chip ${s.network_policy === 'allow_egress' ? 'accent' : ''}`}>{s.network_policy || 'local_only'}</span>
                <span class={`status-chip ${s.connected ? 'ok' : ''}`}>{s.connected ? (zh ? '已连接' : 'connected') : (zh ? '未连接' : 'idle')}</span>
              </div>
              <div class="mono" style={{ fontSize: '11.5px', overflowWrap: 'anywhere' }}>{endpoint || '—'}</div>
              {s.cwd && <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>cwd: {s.cwd}</div>}
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh ? '并发' : 'conc'} {s.max_concurrency ?? 2} · {zh ? '超时' : 'timeout'} {s.tool_timeout_seconds ?? 180}s · {zh ? '空闲' : 'idle_ttl'} {s.idle_ttl_seconds ?? 600}s
                {typeof s.in_flight === 'number' ? ` · in_flight=${s.in_flight}` : ''}
              </div>
              {tRes && (
                <div class={`status-chip ${tRes.ok ? 'ok' : 'err'}`} data-mcp-test-result={s.id} style={{ fontSize: '11.5px', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{tRes.text}</div>
              )}
              <div>
                <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={() => setExpandedTools((prev) => ({ ...prev, [s.id]: !prev[s.id] }))}>
                  {expanded ? '▾' : '▸'} {zh ? '查看工具' : 'Tools'} ({toolCount})
                </button>
              </div>
              {expanded && (
                <div data-mcp-tools={s.id} style={{ fontSize: '11.5px', maxHeight: '180px', overflowY: 'auto', border: '1px solid var(--border-default)', borderRadius: '6px', padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {tools.length === 0 ? (
                    <span style={{ color: 'var(--text-muted)' }}>{zh ? '暂无缓存工具列表，点击「测试连接」发现工具后刷新。' : 'No cached tools yet. Run Test to discover tools.'}</span>
                  ) : (
                    tools.map((t) => (
                      <div key={t.name}>
                        <span class="mono" style={{ fontWeight: 600 }}>{t.name}</span>
                        {t.description && <span style={{ color: 'var(--text-muted)' }}> — {t.description.slice(0, 120)}</span>}
                      </div>
                    ))
                  )}
                </div>
              )}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn" disabled={busyKey === `mcp:${s.id}`} onClick={() => void handleTest(s)}>
                  {busyKey === `mcp:${s.id}` ? '… ' : ''}{zh ? '测试连接' : 'Test'}
                </button>
                <button type="button" class="pill-btn" onClick={() => setModal({ serverId: s.id, key: Date.now() })}>{zh ? '编辑' : 'Edit'}</button>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busyKey === `del:${s.id}`} onClick={() => void handleDelete(s)}>{zh ? '删除' : 'Delete'}</button>
              </div>
            </div>
          );
        }} />
      </div>

      {configPath && <div class="mono" data-mcp-config-path style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>配置文件: {configPath}</div>}

      {modal && (
        <McpServerFormModal
          key={modal.key}
          zh={zh}
          serverId={modal.serverId}
          preset={modal.preset ?? null}
          mcpServers={servers}
          onClose={() => setModal(null)}
          onSaved={() => { void reload(); }}
        />
      )}
    </div>
  );
}
