import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type BackendSummary,
  type McpServerSummary,
  type ProjectSummary,
  type WorkerSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { ModelsSettingsPanel } from './models/ModelsSettingsPanel';
import { WorkersSettingsPanel } from './workers/WorkersSettingsPanel';

interface SettingsWorkbenchProps {
  lang: Lang;
  mcpServers: McpServerSummary[];
  projects: ProjectSummary[];
  onRefresh: () => void;
  requestedTab?: { tab: SettingsTab; nonce: number; highlightCapability?: string };
}

export type SettingsTab = 'models' | 'workers' | 'mcp' | 'projects';

export function SettingsWorkbench({
  lang,
  mcpServers,
  projects,
  onRefresh,
  requestedTab,
}: SettingsWorkbenchProps) {
  const zh = lang === 'zh';
  const [tab, setTab] = useState<SettingsTab>('models');
  const [highlightCapability, setHighlightCapability] = useState('');
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [workers, setWorkers] = useState<WorkerSummary[]>([]);
  const [gateway, setGateway] = useState<Record<string, unknown> | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [newProjId, setNewProjId] = useState('');
  const [newProjPath, setNewProjPath] = useState('');

  async function loadSettingsData() {
    const [b, w, g] = await Promise.allSettled([
      api.getBackends(),
      api.getWorkers(),
      api.getGateway(),
    ]);
    if (b.status === 'fulfilled') setBackends(b.value.backends ?? []);
    if (w.status === 'fulfilled') setWorkers(w.value.workers ?? []);
    if (g.status === 'fulfilled') setGateway(g.value);
  }

  useEffect(() => {
    void loadSettingsData();
  }, []);

  useEffect(() => {
    if (requestedTab) {
      setTab(requestedTab.tab);
      setHighlightCapability(requestedTab.highlightCapability ?? '');
    }
  }, [requestedTab?.nonce]);

  async function handleTestMcp(id: string) {
    setBusyKey(`mcp:${id}`);
    setNotice(null);
    try {
      await api.testMcpServer(id);
      setNotice({ tone: 'ok', text: zh ? `MCP Server ${id} 连接测试通过` : `MCP server ${id} test succeeded` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'MCP test failed' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddProject() {
    if (!newProjId.trim() || !newProjPath.trim()) return;
    setBusyKey('add-proj');
    setNotice(null);
    try {
      await api.createProject({ id: newProjId.trim(), name: newProjId.trim(), path: newProjPath.trim() });
      setNewProjId('');
      setNewProjPath('');
      setNotice({ tone: 'ok', text: zh ? '已注册工作区项目' : 'Registered project workspace' });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to register project' });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div class="workbench-frame">
      <div class="inline-card-head">
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '模型池、Worker、MCP 与接入设置' : 'Settings — Models, Workers, MCP & Access'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '统一管理推理后端与 Key 池、外部 CLI/ACP Worker、MCP 服务、项目工作区与远端网关' : 'Manage model pools, external CLI/ACP workers, MCP servers, project workspaces & remote gateway'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div class="mode-tabs" role="tablist">
            {([
              ['models', zh ? `模型池 (${backends.length})` : `Models (${backends.length})`],
              ['workers', zh ? `外部 Worker (${workers.length})` : `Workers (${workers.length})`],
              ['mcp', `MCP (${mcpServers.length})`],
              ['projects', zh ? `项目与网关 (${projects.filter((p) => !p.archived).length})` : `Projects & Gateway`],
            ] as const).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                class={`mode-tab ${tab === id ? 'active' : ''}`}
                onClick={() => setTab(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <a class="pill-btn" href="/legacy#backends">{zh ? '高级编辑 (旧版) ↗' : 'Advanced Legacy ↗'}</a>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {tab === 'models' && (
        <ModelsSettingsPanel
          lang={lang}
          highlightCapability={highlightCapability}
          onNotify={(tone, text) => setNotice({ tone, text })}
        />
      )}

      {tab === 'workers' && (
        <WorkersSettingsPanel lang={lang} onNotify={(tone, text) => setNotice({ tone, text })} />
      )}

      {tab === 'mcp' && (
        <div class="grid-cards">
          {mcpServers.length === 0 ? (
            <div class="inline-card" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
              {zh ? '尚未配置下游 MCP Server。' : 'No downstream MCP servers configured.'}
            </div>
          ) : (
            mcpServers.map((srv) => (
              <div key={srv.id} class="entity-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <strong>{srv.name || srv.id}</strong>
                  <span class={`status-chip ${srv.enabled === false ? '' : 'ok'}`}>{srv.transport || 'stdio'}</span>
                </div>
                <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{srv.id}</div>
                <div>
                  <button type="button" class="pill-btn" disabled={busyKey === `mcp:${srv.id}`} onClick={() => void handleTestMcp(srv.id)}>
                    {zh ? '测试连接' : 'Test Connection'}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'projects' && (
        <div class="field-stack" style={{ gap: '14px' }}>
          <div class="inline-card">
            <div class="inline-card-head">
              <strong>📁 {zh ? '注册工作区项目' : 'Register Project Workspace'}</strong>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input class="field-input mono" style={{ flex: '1 1 160px' }} value={newProjId} onInput={(e) => setNewProjId((e.currentTarget as HTMLInputElement).value)} placeholder="project-id" />
              <input class="field-input mono" style={{ flex: '2 1 260px' }} value={newProjPath} onInput={(e) => setNewProjPath((e.currentTarget as HTMLInputElement).value)} placeholder="/path/to/repo" />
              <button type="button" class="pill-btn primary" disabled={busyKey === 'add-proj' || !newProjId.trim() || !newProjPath.trim()} onClick={() => void handleAddProject()}>
                + {zh ? '注册' : 'Register'}
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {projects.filter((p) => !p.archived).map((p) => (
                <div key={p.id} class="node-health-row">
                  <strong class="mono">{p.name || p.id}</strong>
                  <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{p.path}</span>
                </div>
              ))}
            </div>
          </div>

          {gateway && (
            <div class="inline-card">
              <div class="inline-card-head">
                <strong>🔐 {zh ? '远端 MCP 网关与 OAuth 客户端' : 'Remote MCP Gateway & OAuth'}</strong>
                <a class="pill-btn" href="/legacy#nodes">{zh ? '管理 Token / 配对 ↗' : 'Manage Pairing ↗'}</a>
              </div>
              <pre class="diff-pre" style={{ maxBlockSize: '200px' }}>{JSON.stringify(gateway, null, 2).slice(0, 2000)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
