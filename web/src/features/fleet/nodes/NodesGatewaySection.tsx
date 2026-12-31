import { useEffect, useState } from 'preact/hooks';
import { api, type NodeSummary, type StatusSnapshot } from '../../../lib/api';
import { HealthMatrixCard } from '../HealthMatrixCard';
import { NodeFormModal } from './NodeFormModal';
import { CapabilityMatchCard } from '../ops/CapabilityMatchCard';
import { confirmAction, showToast } from '../../../components/GlobalFeedbackHost';
import { buildClientCreateBody, buildGatewayServeCommand, buildPairBody, readFleetSummaryCounts } from '../fleet-models';
import { PaginatedItems } from '../../../components/PaginationBar';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = '—'): string {
  return typeof v === 'string' && v ? v : v !== undefined && v !== null ? String(v) : fallback;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback */ }
  return false;
}

export function NodesGatewaySection({
  zh,
  statusNodes,
  onRefreshStatus,
  activeHubContextNodeId = null,
  onSelectHubContextNode,
}: {
  zh: boolean;
  statusNodes: NodeSummary[];
  status?: StatusSnapshot | null;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
  activeHubContextNodeId?: string | null;
  onSelectHubContextNode?: (nodeId: string | null) => void;
  onRefreshStatus?: () => void;
}) {
  const [remoteNodes, setRemoteNodes] = useState<NodeSummary[]>([]);
  const [localInfo, setLocalInfo] = useState<Record<string, unknown>>({});
  const [configPath, setConfigPath] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [nodeResults, setNodeResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [editing, setEditing] = useState<{ node: NodeSummary | null; nonce: number } | null>(null);

  const [fleetContext, setFleetContext] = useState<Record<string, unknown> | null>(null);
  const [gw, setGw] = useState<Record<string, unknown> | null>(null);
  const [clients, setClients] = useState<Array<Record<string, unknown>>>([]);
  const [pairResult, setPairResult] = useState<Record<string, unknown> | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotateAck, setRotateAck] = useState(false);
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);
  const [newClientSecret, setNewClientSecret] = useState<{ id: string; secret: string } | null>(null);
  const [newClientName, setNewClientName] = useState('gemini-web');
  const [newClientReadOnly, setNewClientReadOnly] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  function notify(tone: 'ok' | 'err' | 'accent', text: string) {
    setNotice({ tone, text });
  }

  async function loadNodes(refresh = false) {
    setBusyKey(refresh ? 'nodes-refresh' : busyKey);
    try {
      const res = await api.getNodes(refresh);
      setRemoteNodes(res.nodes ?? []);
      setLocalInfo(rec(res.local));
      setConfigPath(res.config_path ?? '');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function loadGateway() {
    const [g, c] = await Promise.allSettled([api.getGateway(), api.getGatewayClients()]);
    if (g.status === 'fulfilled') setGw(g.value);
    if (c.status === 'fulfilled') setClients(c.value.clients ?? []);
  }

  async function loadContext(nodeId: string) {
    try {
      const res = await api.getFleetContext({ nodeId: nodeId || 'all', refresh: false });
      setFleetContext(res);
    } catch {
      try {
        const all = await api.getFleetContext({ nodeId: 'all', refresh: false });
        setFleetContext(all);
      } catch { /* ignore */ }
    }
  }

  useEffect(() => {
    void loadNodes(false);
    void loadGateway();
  }, []);

  useEffect(() => {
    void loadContext(activeHubContextNodeId || 'all');
  }, [activeHubContextNodeId]);

  async function doCopy(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } else {
      notify('accent', '当前浏览器环境不支持一键复制，请手动选中文本复制');
    }
  }

  async function handleProbeNode(node: NodeSummary) {
    setBusyKey(`test:${node.id}`);
    try {
      if (node.local) {
        await api.getStatus();
      } else {
        const res = await api.testNode(node.id);
        setNodeResults((prev) => ({
          ...prev,
          [node.id]: {
            ok: res['online'] !== false,
            text: res['online'] === false
              ? `离线/失败: ${String(res['error'] ?? '')}`
              : `online · ${String(res['latencyMs'] ?? res['latency_ms'] ?? '?')}ms`,
          },
        }));
      }
      await loadNodes(false);
      onRefreshStatus?.();
    } catch (err) {
      setNodeResults((prev) => ({ ...prev, [node.id]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleResetCircuit(node: NodeSummary) {
    setBusyKey(`reset:${node.id}`);
    try {
      await api.resetNodeCircuit(node.id);
      notify('ok', `已复位 ${node.id} 熔断器`);
      await loadNodes(true);
      onRefreshStatus?.();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleNode(n: NodeSummary) {
    setBusyKey(`toggle:${n.id}`);
    try {
      await api.patchNodeEnabled(n.id, n.enabled === false);
      await loadNodes(true);
      onRefreshStatus?.();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteNode(n: NodeSummary) {
    if (!(await confirmAction({
      title: zh ? '删除远端节点' : 'Delete remote node',
      message: zh ? `确认删除远端节点 ${n.id}（${n.url}）的注册配置？` : `Delete remote node ${n.id} (${n.url}) registration?`,
      confirmText: zh ? '删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(`del:${n.id}`);
    try {
      await api.deleteNode(n.id);
      notify('ok', `已删除节点注册 ${n.id}`);
      await loadNodes(true);
      onRefreshStatus?.();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handlePair(readOnly: boolean) {
    const built = buildPairBody(readOnly);
    if (!built.ok) return;
    setBusyKey('pair');
    try {
      const res = await api.createGatewayPair(built.body as { read_only: boolean });
      setPairResult(res as Record<string, unknown>);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRotate() {
    if (!rotateAck) return;
    setBusyKey('rotate');
    try {
      const res = await api.rotateGatewayToken();
      setRotatedToken(res.master_token ?? null);
      setRotateOpen(false);
      setRotateAck(false);
      await loadGateway();
      notify('accent', 'API Token 已轮换：请立即更新所有远端客户端的 token 配置');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateClient() {
    setBusyKey('client-create');
    try {
      const body = buildClientCreateBody(newClientName, newClientReadOnly);
      const res = await api.createGatewayClient(body);
      const secret = typeof res['client_secret'] === 'string' ? res['client_secret'] : '';
      const cid = typeof res['client_id'] === 'string' ? res['client_id'] : '';
      if (secret) setNewClientSecret({ id: cid, secret });
      await loadGateway();
      notify('ok', `已创建 OAuth 客户端 ${cid}`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevokeClient(clientId: string) {
    if (!(await confirmAction({
      title: zh ? '撤销 OAuth 客户端' : 'Revoke OAuth client',
      message: zh ? `确认撤销 OAuth 客户端 ${clientId}？使用它的应用将立即失去访问权限。` : `Revoke OAuth client ${clientId}? Connected apps will lose access immediately.`,
      confirmText: zh ? '确认撤销' : 'Revoke',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(`client-del:${clientId}`);
    try {
      await api.deleteGatewayClient(clientId);
      await loadGateway();
      notify('ok', `已撤销客户端 ${clientId}`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const gwDevice = rec(gw?.['device']);
  const serveCmd = gw ? buildGatewayServeCommand({
    node_id: str(gw['node_id'], 'local'),
    allowed_workspaces: Array.isArray(gw['allowed_workspaces']) ? (gw['allowed_workspaces'] as string[]) : [],
    public_url: typeof gw['public_url'] === 'string' ? gw['public_url'] : null,
  }) : '';

  const fcNodes = Array.isArray(fleetContext?.['nodes']) ? (fleetContext!['nodes'] as Array<Record<string, unknown>>) : [];
  const fcSummary = rec(fleetContext?.['fleet_summary']);
  const currentSelectValue = activeHubContextNodeId || 'all';

  return (
    <div class="field-stack" data-nodes-gateway-section style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`} style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <HealthMatrixCard
        zh={zh}
        nodes={statusNodes}
        busyKey={busyKey}
        onProbe={(n) => void handleProbeNode(n)}
        onResetCircuit={(n) => void handleResetCircuit(n)}
      />

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '远端节点注册' : 'Remote Nodes'} ({remoteNodes.length})</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadNodes(true)}>{zh ? '强制刷新 (?refresh=1)' : 'Refresh'}</button>
            <button type="button" class="pill-btn primary" data-add-node onClick={() => setEditing({ node: null, nonce: Date.now() })}>+ {zh ? '新增节点' : 'Add Node'}</button>
          </div>
        </div>
        <div class="inline-card" style={{ marginTop: '8px', padding: '8px 10px', fontSize: '12px' }}>
          <div>
            <strong>{zh ? '本机节点' : 'Local Node'}</strong>：<span class="mono">{str(localInfo['node_id'])}</span>
            {localInfo['profile'] ? ` · profile ${String(localInfo['profile'])}` : ''}
            {localInfo['pressure_level'] ? ` · ${zh ? '压力 ' : 'Load '}${String(localInfo['pressure_level'])}` : ''}
          </div>
        </div>
        {configPath && <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '6px' }}>{zh ? '配置文件：' : 'Config file: '}{configPath}</div>}

        <div class="field-stack" style={{ marginTop: '10px', gap: '8px' }}>
          {remoteNodes.length === 0 && <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '尚未注册远端节点（当前为本机独立运行）。' : 'No remote nodes registered.'}</div>}
          <PaginatedItems items={remoteNodes} renderItem={(n) => (
            <div key={n.id} class="entity-card" data-remote-node={n.id} style={{ gap: '6px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong class="mono">{n.id}</strong>
                  <span class={`status-chip ${n.online ? 'ok' : 'warn'}`}>{n.online ? (zh ? `在线 · ${n.latency_ms ?? '?'} ms` : `Online · ${n.latency_ms ?? '?'}ms`) : (zh ? '离线' : 'Offline')}</span>
                  {n.enabled === false && <span class="status-chip warn">{zh ? '已停用' : 'Disabled'}</span>}
                  {n.readonly_only && <span class="status-chip">{zh ? '只读' : 'Read-only'}</span>}
                  <span class="status-chip accent">{n.trust_zone || 'private_lan'}</span>
                  {n.quality && (n.quality.circuitOpen || n.quality.successRate !== null) && (
                    <span
                      class={`status-chip ${n.quality.circuitOpen ? 'err' : (n.quality.scoreAdjustment >= 0 ? 'ok' : 'warn')}`}
                      data-node-quality-chip={n.id}
                      title={`reason=${n.quality.reasonCode}, scoreAdj=${n.quality.scoreAdjustment}`}
                    >
                      {n.quality.circuitOpen
                        ? (zh ? '质量熔断' : 'Quality circuit open')
                        : `${zh ? '质量 ' : 'Quality '}${Math.round((n.quality.successRate ?? 1) * 100)}%${n.quality.emaLatencyMs !== null ? ` · ${n.quality.emaLatencyMs}ms` : ''}`}
                    </span>
                  )}
                </div>
                <label style={{ display: 'flex', gap: '4px', alignItems: 'center', fontSize: '11.5px' }}>
                  <input type="checkbox" checked={n.enabled !== false} disabled={busyKey !== null} onChange={() => void handleToggleNode(n)} />
                  <span>{zh ? '启用' : 'Enabled'}</span>
                </label>
              </div>
              <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {n.title || ''} · {n.url} · priority={n.priority ?? 0}{n.tags?.length ? ` · tags: ${n.tags.join(', ')}` : ''}
              </div>
              {n.error && <div class="status-chip warn" style={{ fontSize: '11px' }}>{n.error}</div>}
              {nodeResults[n.id] && (
                <div class={`status-chip ${nodeResults[n.id]!.ok ? 'ok' : 'err'}`} data-node-test-result={n.id}>{nodeResults[n.id]!.text}</div>
              )}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void handleProbeNode(n)}>{zh ? '测试连接' : 'Test'}</button>
                <button type="button" class="pill-btn" onClick={() => setEditing({ node: n, nonce: Date.now() })}>{zh ? '编辑' : 'Edit'}</button>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void handleResetCircuit(n)}>{zh ? '复位熔断' : 'Reset Circuit'}</button>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busyKey !== null} onClick={() => void handleDeleteNode(n)}>{zh ? '删除' : 'Delete'}</button>
              </div>
            </div>
          )} />
        </div>
      </div>

      <div class="inline-card" data-hub-context-switcher style={{ gap: '8px' }}>
        <div class="inline-card-head">
          <strong>{zh ? 'Hub 节点上下文切换器' : 'Hub Node Context Switcher'}</strong>
          <select
            class="field-select"
            style={{ width: 'auto', minWidth: '180px' }}
            data-field="hub-context-node"
            value={currentSelectValue}
            onChange={(e) => onSelectHubContextNode?.((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="all">{zh ? '全部节点' : 'All nodes'}</option>
            {fcNodes.map((n) => (
              <option key={str(n['id'])} value={str(n['id'], '')}>{str(n['label'] ?? n['id'])} ({n['online'] ? 'online' : 'offline'})</option>
            ))}
          </select>
        </div>
        {fleetContext && (
          <div style={{ fontSize: '12px' }}>
            {zh ? '当前上下文：' : 'Context target:' } <span class="mono">{str(fleetContext['selected_node_id'])}</span>
            {Object.keys(fcSummary).length > 0 && (
              <span data-fleet-summary-counts style={{ marginLeft: '10px', color: 'var(--text-muted)' }}>
                {(() => { const c = readFleetSummaryCounts(fcSummary); return `总数 ${c.total} · 在线 ${c.online} · 离线 ${c.offline} · 熔断 ${c.openCircuits}`; })()}
              </span>
            )}
          </div>
        )}
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          选择具体节点后，「任务与工作 → 会话管理」与「智能体与团队 → 运行与质量 → Agent Runs」会自动按该节点过滤；选择“全部节点上下文”清除节点过滤。
        </div>
      </div>

      {gw && (
        <div class="field-stack" data-gateway-panel style={{ gap: '12px' }}>
          <div class="inline-card">
            <div class="inline-card-head">
              <strong>网关与远程接入 (Gateway — OAuth 2.1)</strong>
              <span class="status-chip accent">node={str(gw['node_id'])}</span>
            </div>
            <div class="agent-form-grid" style={{ marginTop: '8px', fontSize: '12px' }}>
              <div>public_url: <span class="mono">{str(gw['public_url'], '本地代理 (未配置公网 URL)')}</span></div>
              <div>活跃配对码: <span class="mono">{String(gw['active_pairing_codes'] ?? 0)}</span></div>
              <div>活跃会话: <span class="mono">{String(gw['active_sessions'] ?? 0)}</span></div>
              <div>Master Token: {gw['has_master_token'] ? '已配置 (不回显)' : '未配置'}</div>
            </div>
            <div style={{ fontSize: '12px', marginTop: '6px' }}>
              设备: {str(gwDevice['hostname'], '—')} · {str(gwDevice['platform'], '—')}/{str(gwDevice['arch'], '—')} · {String(gwDevice['cpu_cores'] ?? '?')}C / {String(gwDevice['memory_total_gb'] ?? '?')}GB
              {gwDevice['gpu_hint'] ? ` · ${String(gwDevice['gpu_hint'])}` : ''}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
              允许的工作区: <span class="mono">{(Array.isArray(gw['allowed_workspaces']) ? (gw['allowed_workspaces'] as string[]).join(', ') : '') || '—'}</span>
            </div>

            <div class="inline-card" style={{ marginTop: '10px', background: 'var(--bg-canvas)' }}>
              <div class="inline-card-head">
                <strong style={{ fontSize: '12.5px' }}>kdk serve 启动命令（不含 Token）</strong>
                <button type="button" class="pill-btn" onClick={() => void doCopy('serve', serveCmd)}>{copiedKey === 'serve' ? '已复制 ✓' : '复制命令'}</button>
              </div>
              <pre class="mono" data-gateway-serve-cmd style={{ fontSize: '12px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', margin: '6px 0 0 0' }}>{serveCmd}</pre>
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
              <button type="button" class="pill-btn primary" data-pair-full disabled={busyKey === 'pair'} onClick={() => void handlePair(false)}>生成完整权限配对码</button>
              <button type="button" class="pill-btn" data-pair-ro disabled={busyKey === 'pair'} onClick={() => void handlePair(true)}>生成只读配对码</button>
            </div>
            {pairResult && (
              <div data-pair-result class="inline-card" style={{ marginTop: '8px', border: '1px solid var(--accent)' }}>
                <div style={{ fontSize: '12px' }}><div>
                  {pairResult['read_only'] ? '只读 (RO)' : '完整权限 (FULL)'} · 到期: <span class="mono">{str(pairResult['expires_at'])}</span> · TTL {String(pairResult['ttl_seconds'] ?? '?')}s
                </div></div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px', flexWrap: 'wrap' }}>
                  <strong class="mono" style={{ fontSize: '18px', letterSpacing: '1px' }}>{str(pairResult['code'], '')}</strong>
                  <button type="button" class="pill-btn" onClick={() => void doCopy('pair', str(pairResult['code'], ''))}>
                    {copiedKey === 'pair' ? '已复制 ✓' : '复制配对码'}
                  </button>
                </div>
              </div>
            )}

            <div style={{ marginTop: '12px', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <strong style={{ fontSize: '13px' }}>API Token 轮换</strong>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>轮换会立即使所有已签发客户端 token 与配对码失效，需手动同步更新所有节点。</div>
                </div>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} data-open-rotate onClick={() => { setRotateOpen(true); setRotateAck(false); }}>轮换 API Token</button>
              </div>
              {rotatedToken && (
                <div class="inline-card" data-new-master-token style={{ marginTop: '8px', border: '1px solid var(--warn)', background: 'var(--bg-canvas)' }}>
                  <div class="status-chip warn">新 Token 仅在此处显示一次，请立即复制并更新客户端</div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px', flexWrap: 'wrap' }}>
                    <code class="mono" style={{ overflowWrap: 'anywhere' }}>{rotatedToken}</code>
                    <button type="button" class="pill-btn" onClick={() => void doCopy('master', rotatedToken)}>{copiedKey === 'master' ? '已复制 ✓' : '复制新 Token'}</button>
                    <button type="button" class="pill-btn" onClick={() => setRotatedToken(null)}>我已保存，隐藏</button>
                  </div>
                </div>
              )}
            </div>

            <div style={{ marginTop: '12px', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
              <strong style={{ fontSize: '13px' }}>OAuth 客户端 ({clients.length})</strong>
              <div class="field-stack" style={{ marginTop: '6px', gap: '6px' }}>
                <PaginatedItems items={clients} renderItem={(c, i) => {
                  const cid = str(c['client_id'], '');
                  return (
                    <div key={cid || i} data-oauth-client={cid} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', fontSize: '12px', alignItems: 'center' }}>
                      <span>
                        <span class="mono">{cid}</span> <span class="status-chip">{c['read_only'] ? 'RO' : 'FULL'}</span>
                        <span style={{ color: 'var(--text-muted)', marginLeft: '6px' }}>{str(c['name'], '')} · {str(c['created_at'], '')}</span>
                      </span>
                      <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void handleRevokeClient(cid)}>撤销</button>
                    </div>
                  );
                }} />
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginTop: '8px' }}>
                <input class="field-input mono" style={{ maxWidth: '200px' }} value={newClientName} onInput={(e) => setNewClientName((e.currentTarget as HTMLInputElement).value)} placeholder="客户端名称" />
                <label style={{ display: 'flex', gap: '5px', fontSize: '12px', alignItems: 'center' }}>
                  <input type="checkbox" checked={newClientReadOnly} onChange={(e) => setNewClientReadOnly((e.currentTarget as HTMLInputElement).checked)} />
                  <span>只读 (read_only)</span>
                </label>
                <button type="button" class="pill-btn primary" data-create-client disabled={busyKey === 'client-create'} onClick={() => void handleCreateClient()}>创建客户端</button>
              </div>
              {newClientSecret && (
                <div class="inline-card" data-new-client-secret style={{ marginTop: '8px', background: 'var(--bg-canvas)' }}>
                  <div style={{ fontSize: '11.5px', color: 'var(--warn)' }}>client_secret 仅在创建时显示一次，请妥善保存（列表接口不再返回明文）：</div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '4px', flexWrap: 'wrap' }}>
                    <code class="mono">client_id: {newClientSecret.id}</code>
                    <code class="mono" style={{ overflowWrap: 'anywhere' }}>secret: {newClientSecret.secret}</code>
                    <button type="button" class="pill-btn" onClick={() => void doCopy('cs', newClientSecret.secret)}>复制 secret</button>
                    <button type="button" class="pill-btn" onClick={() => setNewClientSecret(null)}>隐藏</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {editing && (
        <NodeFormModal
          key={editing.node?.id ?? `new_${editing.nonce}`}
          zh={zh}
          node={editing.node}
          onClose={() => setEditing(null)}
          onSaved={async () => { await loadNodes(true); onRefreshStatus?.(); }}
        />
      )}

      <details class="inline-card" style={{ padding: '12px 14px' }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>
          {zh ? '高级诊断：节点调度能力匹配测试 (Placement Matcher)' : 'Advanced Diagnostics: Node Placement Matcher'}
        </summary>
        <div style={{ marginTop: '12px' }}>
          <CapabilityMatchCard zh={zh} />
        </div>
      </details>

      {rotateOpen && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setRotateOpen(false); }}>
          <div class="kdk-modal-card" data-rotate-confirm-modal style={{ maxWidth: '560px', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong style={{ color: 'var(--err)' }}>危险确认：轮换网关 API Token</strong>
              <button type="button" class="pill-btn" data-cancel-rotate onClick={() => setRotateOpen(false)}>✕</button>
            </div>
            <p style={{ fontSize: '13px' }}>
              此操作会使当前网关签发的所有 Bearer Token 和未使用的配对码立即失效。Hub 及所有依赖该 token 的远端节点连接都会中断，直到手动更新新 Token。本 UI 不自动修改其它节点配置。
            </p>
            <label style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12.5px' }}>
              <input type="checkbox" checked={rotateAck} onChange={(e) => setRotateAck((e.currentTarget as HTMLInputElement).checked)} />
              <span>我已知晓风险，并准备好手动更新所有客户端配置</span>
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
              <button type="button" class="pill-btn" onClick={() => setRotateOpen(false)}>取消</button>
              <button type="button" class="pill-btn" data-confirm-rotate style={{ background: 'var(--err)', color: '#fff' }} disabled={!rotateAck || busyKey === 'rotate'} onClick={() => void handleRotate()}>
                确认轮换 Token
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
