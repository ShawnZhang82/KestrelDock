import { useEffect, useState } from 'preact/hooks';
import { api, type BackendSummary, type McpServerSummary, type WorkerSummary } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { showToast } from '../../components/GlobalFeedbackHost';
import { ModelsSettingsPanel } from './models/ModelsSettingsPanel';
import { WorkersSettingsPanel } from './workers/WorkersSettingsPanel';
import { McpServersManager } from './mcp/McpServersManager';

interface SettingsWorkbenchProps {
  lang: Lang;
  mcpServers: McpServerSummary[];
  onRefresh: () => void;
  requestedTab?: { tab: SettingsTab; nonce: number; highlightCapability?: string };
  initialSubTab?: SettingsTab | null;
  onSubTabChange?: (tab: SettingsTab) => void;
}

export type SettingsTab = 'models' | 'workers' | 'mcp';

export function SettingsWorkbench({
  lang,
  mcpServers,
  onRefresh,
  requestedTab,
  initialSubTab,
  onSubTabChange,
}: SettingsWorkbenchProps) {
  const zh = lang === 'zh';
  const [tab, setTab] = useState<SettingsTab>(initialSubTab ?? 'models');
  useEffect(() => {
    if (initialSubTab) setTab(initialSubTab);
  }, [initialSubTab]);
  const changeTab = (next: SettingsTab) => {
    setTab(next);
    onSubTabChange?.(next);
  };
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
    <WorkbenchScaffold
      header={(
        <WorkbenchHeader
          title={zh ? '模型与设置' : 'Models & Settings'}
          subtitle={zh ? '配置模型后端与密钥池、外部执行器与 MCP 服务' : 'Configure model backends and key pools, external workers, and MCP services'}
        />
      )}
      tabs={(
        <WorkbenchTabs<SettingsTab>
          active={tab}
          onChange={changeTab}
          label={zh ? '设置分类' : 'Settings sections'}
          tabs={[
            { id: 'models', label: zh ? '模型池' : 'Model Pools', count: backends.length },
            { id: 'workers', label: zh ? '外部执行器' : 'External Workers', count: workers.length },
            { id: 'mcp', label: zh ? 'MCP 服务' : 'MCP Servers', count: mcpServers.length },
          ]}
        />
      )}
    >
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {tab === 'models' && (
        <ModelsSettingsPanel
          lang={lang}
          highlightCapability={highlightCapability}
          onNotify={(tone, text) => { setNotice({ tone, text }); showToast(tone, text); }}
        />
      )}

      {tab === 'workers' && (
        <WorkersSettingsPanel lang={lang} onNotify={(tone, text) => { setNotice({ tone, text }); showToast(tone, text); }} />
      )}

      {tab === 'mcp' && <McpServersManager lang={lang} onRefresh={onRefresh} />}
    </WorkbenchScaffold>
  );
}
