import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type BackendSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type WorkerSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { showToast } from '../../components/GlobalFeedbackHost';
import { ModelsSettingsPanel } from './models/ModelsSettingsPanel';
import { WorkersSettingsPanel } from './workers/WorkersSettingsPanel';
import { McpServersManager } from './mcp/McpServersManager';
import { RolesPanel } from '../agents/RolesPanel';

export type SettingsTab = 'models' | 'mcp' | 'routing' | 'workers' | 'roles';
export type SettingsTier = 'basic' | 'advanced';

export function tierForSettingsTab(tab: SettingsTab): SettingsTier {
  return tab === 'models' || tab === 'mcp' ? 'basic' : 'advanced';
}

interface SettingsWorkbenchProps {
  lang: Lang;
  mcpServers: McpServerSummary[];
  agents?: AgentSummary[];
  roleGroups?: RoleGroupSummary[];
  skills?: SharedSkillSummary[];
  uiMode?: 'simple' | 'pro';
  onEnableProMode?: (targetTab?: SettingsTab) => void;
  onOpenSetupWizard?: () => void;
  onRefresh: () => void;
  onCreateAgentFromRole?: (roleId: string, exposure: 'assistant' | 'subagent') => void;
  requestedTab?: { tab: SettingsTab; nonce: number; highlightCapability?: string };
  initialSubTab?: SettingsTab | null;
  onSubTabChange?: (tab: SettingsTab) => void;
}

export function SettingsWorkbench({
  lang,
  mcpServers,
  agents = [],
  roleGroups = [],
  skills = [],
  uiMode = 'pro',
  onEnableProMode,
  onOpenSetupWizard,
  onRefresh,
  onCreateAgentFromRole,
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

  const activeTier = uiMode === 'simple' ? 'basic' : tierForSettingsTab(tab);
  const roleCount = roleGroups.reduce((n, g) => n + (g.roles?.length ?? 0), 0);

  useEffect(() => {
    if (uiMode === 'simple' && tierForSettingsTab(tab) === 'advanced') {
      changeTab('models');
    }
  }, [uiMode]);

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
      const targetTab = requestedTab.highlightCapability ? 'routing' : requestedTab.tab;
      changeTab(targetTab);
      setHighlightCapability(requestedTab.highlightCapability ?? '');
    }
  }, [requestedTab?.nonce]);

  function switchTier(nextTier: SettingsTier) {
    if (nextTier === activeTier) return;
    changeTab(nextTier === 'basic' ? 'models' : 'routing');
  }

  return (
    <WorkbenchScaffold
      header={(
        <WorkbenchHeader
          title={zh ? '模型与设置' : 'Models & Settings'}
          subtitle={activeTier === 'basic'
            ? (zh ? '基础设置：快速配置默认模型与常用 MCP 扩展工具，开箱即可驱动通用助手与运维管家' : 'Basic Settings: quick default model setup and everyday MCP tools')
            : (zh ? '系统高级设置：能力槽位路由矩阵、外部 CLI 执行器与底层角色权限蓝图' : 'Advanced System Settings: capability routing, external CLI workers, and role blueprints')}
          actions={uiMode === 'simple' ? (
            onEnableProMode ? (
              <button
                type="button"
                class="pill-btn"
                data-settings-unlock-pro
                onClick={() => onEnableProMode('routing')}
              >
                ⚙ {zh ? '开启专业模式（路由 / 执行器 / 角色蓝图）' : 'Unlock Pro Mode (Routing / Workers / Roles)'}
              </button>
            ) : undefined
          ) : (
            <div class="seg-group settings-tier-switcher" role="group" aria-label={zh ? '设置层级' : 'Settings tier'} data-settings-tier-switcher>
              <button
                type="button"
                class={`seg-btn ${activeTier === 'basic' ? 'active' : ''}`}
                data-settings-tier="basic"
                onClick={() => switchTier('basic')}
              >
                {zh ? '基础设置（常用）' : 'Basic'}
              </button>
              <button
                type="button"
                class={`seg-btn ${activeTier === 'advanced' ? 'active' : ''}`}
                data-settings-tier="advanced"
                onClick={() => switchTier('advanced')}
              >
                {zh ? '系统高级设置' : 'Advanced'}
              </button>
            </div>
          )}
        />
      )}
      tabs={activeTier === 'basic' ? (
        <WorkbenchTabs<SettingsTab>
          active={tab}
          onChange={changeTab}
          label={zh ? '基础设置分类' : 'Basic settings sections'}
          tabs={[
            { id: 'models', label: zh ? '默认模型与后端' : 'Default Model & Backends', count: backends.length },
            { id: 'mcp', label: zh ? 'MCP 扩展工具' : 'MCP Tools', count: mcpServers.length },
          ]}
        />
      ) : (
        <WorkbenchTabs<SettingsTab>
          active={tab}
          onChange={changeTab}
          label={zh ? '系统高级设置分类' : 'Advanced settings sections'}
          tabs={[
            { id: 'routing', label: zh ? '能力槽位路由与探活' : 'Capability Routing & Probing' },
            { id: 'workers', label: zh ? '外部执行器 (Workers)' : 'External Workers', count: workers.length },
            { id: 'roles', label: zh ? '角色权限蓝图' : 'Role Blueprints', count: roleCount },
          ]}
        />
      )}
    >
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {tab === 'models' && (
        <ModelsSettingsPanel
          lang={lang}
          tier="basic"
          onNotify={(tone, text) => { setNotice({ tone, text }); showToast(tone, text); }}
          onOpenSetupWizard={onOpenSetupWizard}
          onOpenAdvancedRouting={() => {
            if (uiMode === 'simple' && onEnableProMode) onEnableProMode('routing');
            else changeTab('routing');
          }}
          onBackendsChanged={() => { void loadSettingsData(); onRefresh(); }}
        />
      )}

      {tab === 'mcp' && <McpServersManager lang={lang} onRefresh={onRefresh} />}

      {tab === 'routing' && (
        <ModelsSettingsPanel
          lang={lang}
          tier="advanced"
          highlightCapability={highlightCapability}
          onNotify={(tone, text) => { setNotice({ tone, text }); showToast(tone, text); }}
          onBackendsChanged={() => { void loadSettingsData(); onRefresh(); }}
        />
      )}

      {tab === 'workers' && (
        <WorkersSettingsPanel
          lang={lang}
          onNotify={(tone, text) => { setNotice({ tone, text }); showToast(tone, text); }}
          onAgentCreated={onRefresh}
        />
      )}

      {tab === 'roles' && (
        <RolesPanel
          zh={zh}
          roleGroups={roleGroups}
          agents={agents}
          skills={skills}
          mcpServers={mcpServers}
          onSpawnSubagent={(roleId) => onCreateAgentFromRole?.(roleId, 'subagent')}
          onCreateAssistantFromRole={(roleId) => onCreateAgentFromRole?.(roleId, 'assistant')}
          onOpenCapabilityBinding={(capability) => {
            setHighlightCapability(capability);
            changeTab('routing');
          }}
          onRefresh={onRefresh}
        />
      )}
    </WorkbenchScaffold>
  );
}
