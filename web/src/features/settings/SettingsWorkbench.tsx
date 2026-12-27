import { useEffect, useState } from 'preact/hooks';
import { api, type BackendSummary, type McpServerSummary, type WorkerSummary } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { ModelsSettingsPanel } from './models/ModelsSettingsPanel';
import { WorkersSettingsPanel } from './workers/WorkersSettingsPanel';
import { McpServersManager } from './mcp/McpServersManager';

interface SettingsWorkbenchProps {
  lang: Lang;
  mcpServers: McpServerSummary[];
  onRefresh: () => void;
  requestedTab?: { tab: SettingsTab; nonce: number; highlightCapability?: string };
}

export type SettingsTab = 'models' | 'workers' | 'mcp';

export function SettingsWorkbench({
  lang,
  mcpServers,
  onRefresh,
  requestedTab,
}: SettingsWorkbenchProps) {
  const zh = lang === 'zh';
  const [tab, setTab] = useState<SettingsTab>('models');
  const [highlightCapability, setHighlightCapability] = useState('');
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [workers, setWorkers] = useState<WorkerSummary[]>([]);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  async function loadSettingsData() {
    const [b, w] = await Promise.allSettled([api.getBackends(), api.getWorkers()]);
    if (b.status === 'fulfilled') setBackends(b.value.backends ?? []);
    if (w.status === 'fulfilled') setWorkers(w.value.workers ?? []);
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

  return (
    <div class="workbench-frame">
      <div class="inline-card-head">
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '模型池、Worker 与 MCP 设置' : 'Settings — Models, Workers & MCP'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '统一管理推理后端与 Key 池、外部 CLI/ACP Worker 与 MCP 服务' : 'Manage model pools, external CLI/ACP workers, and MCP servers'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div class="mode-tabs" role="tablist">
            {([
              ['models', zh ? `模型池 (${backends.length})` : `Models (${backends.length})`],
              ['workers', zh ? `外部 Worker (${workers.length})` : `Workers (${workers.length})`],
              ['mcp', `MCP (${mcpServers.length})`],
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

      {tab === 'mcp' && <McpServersManager lang={lang} onRefresh={onRefresh} />}

    </div>
  );
}
