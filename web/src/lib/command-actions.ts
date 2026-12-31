import type { CommandPaletteAction } from '../components/CommandPalette';
import type { AgentSummary, TeamSummary, WorkflowCatalogSummary } from './api';
import { t, type Lang } from './i18n';
import type { DashboardUiMode } from './ui-mode';

export type ShellWorkbenchId = 'chat' | 'work' | 'workflows' | 'agents' | 'fleet' | 'settings';
export type ShellThemeMode = 'system' | 'light' | 'dark';

export interface BuildCommandPaletteActionsInput {
  lang: Lang;
  theme: ShellThemeMode;
  uiMode: DashboardUiMode;
  inboxCount: number;
  composerMode: string;
  groupChatTeamId: string;
  selectedAgentId: string;
  workflows: WorkflowCatalogSummary[];
  chatAgents: AgentSummary[];
  teams: TeamSummary[];
  openNewGroupThread: (groupId: string) => void;
  openNewAgentThread: (agentId: string) => void;
  openCreateAgent: () => void;
  openCreateGroup: () => void;
  openInboxDrawer: () => void;
  navigateTo: (wb: ShellWorkbenchId, subTab?: string | null) => void;
  setWorkbench: (wb: ShellWorkbenchId) => void;
  changeUiMode: (next: DashboardUiMode) => void;
  toggleTheme: () => void;
  toggleLang: () => void;
  openAgentNode: (agentId: string) => void;
  openGroupNode: (groupId: string) => void;
}

export function buildCommandPaletteActions(input: BuildCommandPaletteActionsInput): CommandPaletteAction[] {
  const {
    lang,
    theme,
    uiMode,
    inboxCount,
    composerMode,
    groupChatTeamId,
    selectedAgentId,
    workflows,
    chatAgents,
    teams,
    openNewGroupThread,
    openNewAgentThread,
    openCreateAgent,
    openCreateGroup,
    openInboxDrawer,
    navigateTo,
    setWorkbench,
    changeUiMode,
    toggleTheme,
    toggleLang,
    openAgentNode,
    openGroupNode,
  } = input;

  const base: CommandPaletteAction[] = [
    {
      id: 'act-new-chat',
      label: lang === 'zh' ? '在当前 Agent/群聊下新建会话' : 'New chat under current Agent/Group',
      group: 'Action',
      onSelect: () => {
        if (composerMode === 'team' && groupChatTeamId) openNewGroupThread(groupChatTeamId);
        else openNewAgentThread(selectedAgentId || 'general-assistant');
      },
    },
    {
      id: 'act-create-agent',
      label: lang === 'zh' ? '添加自定义 Agent 助手' : 'Add Custom Agent',
      group: 'Action',
      onSelect: openCreateAgent,
    },
    {
      id: 'act-create-group',
      label: lang === 'zh' ? '创建 Agent 群聊' : 'Create Agent Group',
      group: 'Action',
      onSelect: openCreateGroup,
    },
    {
      id: 'act-inbox',
      label: `${t(lang, 'inbox')} (${inboxCount})`,
      group: 'Action',
      onSelect: openInboxDrawer,
    },
    { id: 'nav-work', label: t(lang, 'wbWork'), group: 'Workbench', onSelect: () => navigateTo('work') },
    { id: 'nav-wf', label: t(lang, 'wbWorkflows'), group: 'Workbench', onSelect: () => navigateTo('workflows') },
    { id: 'nav-ag', label: t(lang, 'wbAgents'), group: 'Workbench', onSelect: () => navigateTo('agents') },
    { id: 'nav-fl', label: t(lang, 'wbFleet'), group: 'Workbench', onSelect: () => navigateTo('fleet') },
    { id: 'nav-st', label: t(lang, 'wbSettings'), group: 'Workbench', onSelect: () => navigateTo('settings') },
    { id: 'sub-upgrade', label: lang === 'zh' ? '节点升级与同步' : 'Node Upgrades & Sync', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'upgrade') },
    { id: 'sub-storage', label: lang === 'zh' ? '资源监控与磁盘清理' : 'Resource Monitor & Disk Cleanup', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'storage') },
    { id: 'sub-ops', label: lang === 'zh' ? '运维自动化与白名单' : 'Ops Automation & Whitelist', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'ops_automation') },
    { id: 'sub-sched', label: lang === 'zh' ? '定时任务管理' : 'Schedules', sub: 'Agents', group: 'Quick Jump', onSelect: () => navigateTo('agents', 'schedules') },
    { id: 'sub-teams', label: lang === 'zh' ? '团队与群聊配置' : 'Teams & Group Chat', sub: 'Agents', group: 'Quick Jump', onSelect: () => navigateTo('agents', 'teams') },
    { id: 'sub-models', label: lang === 'zh' ? '默认模型与后端（基础设置）' : 'Default Model & Backends', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'models') },
    { id: 'sub-routing', label: lang === 'zh' ? '能力槽位路由与探活（高级）' : 'Capability Routing & Probing', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'routing') },
    { id: 'sub-roles', label: lang === 'zh' ? '角色权限蓝图（高级）' : 'Role Blueprints', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'roles') },
    { id: 'sub-workers', label: lang === 'zh' ? '外部执行器 (Workers)' : 'External Workers', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'workers') },
    { id: 'sub-mcp', label: lang === 'zh' ? 'MCP 服务管理' : 'MCP Servers', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'mcp') },
    { id: 'sub-sessions', label: lang === 'zh' ? '会话管理' : 'Sessions', sub: 'Work', group: 'Quick Jump', onSelect: () => navigateTo('work', 'sessions') },
    { id: 'sub-projects', label: lang === 'zh' ? '项目工作区管理' : 'Projects', sub: 'Work', group: 'Quick Jump', onSelect: () => navigateTo('work', 'projects') },
    {
      id: 'act-ui-mode',
      label: uiMode === 'simple'
        ? (lang === 'zh' ? '界面模式：切换到专业模式（展开全部工作台与高级设置）' : 'UI Mode: Switch to Pro Mode')
        : (lang === 'zh' ? '界面模式：切换到简洁模式（聚焦日常对话与基础设置）' : 'UI Mode: Switch to Simple Mode'),
      group: 'Preference',
      onSelect: () => changeUiMode(uiMode === 'simple' ? 'pro' : 'simple'),
    },
    {
      id: 'act-theme',
      label: `Theme: ${theme === 'dark' ? 'Light' : 'Dark'}`,
      group: 'Preference',
      onSelect: toggleTheme,
    },
    {
      id: 'act-lang',
      label: `Language: ${lang === 'zh' ? 'English' : '简体中文'}`,
      group: 'Preference',
      onSelect: toggleLang,
    },
  ];

  for (const wf of workflows.slice(0, 6)) {
    base.push({
      id: `wf-${wf.workflowId}`,
      label: wf.name || wf.workflowId,
      sub: `Workflow · v${wf.latestPublishedVersion ?? wf.latestVersion ?? '-'}`,
      group: 'Workflow',
      onSelect: () => setWorkbench('workflows'),
    });
  }
  for (const ag of chatAgents.slice(0, 8)) {
    base.push({
      id: `ag-${ag.id}`,
      label: ag.name || ag.id,
      sub: `Agent · ${ag.role ?? ''}`,
      group: 'Agent',
      onSelect: () => openAgentNode(ag.id),
    });
  }
  for (const tm of teams.slice(0, 8)) {
    base.push({
      id: `grp-${tm.id}`,
      label: tm.name || tm.id,
      sub: `${lang === 'zh' ? '群聊' : 'Group'} · ${tm.members?.length ?? 0}`,
      group: lang === 'zh' ? '群聊' : 'Group',
      onSelect: () => openGroupNode(tm.id),
    });
  }

  return base;
}
