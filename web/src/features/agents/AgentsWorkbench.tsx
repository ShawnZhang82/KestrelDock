import { useEffect, useState } from 'preact/hooks';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import type {
  AgentSummary,
  McpServerSummary,
  RoleGroupSummary,
  ScheduleSummary,
  SharedSkillSummary,
  TeamSummary,
  WorkflowCatalogSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { AssistantsPanel } from './AssistantsPanel';
import { SubagentsPanel } from './SubagentsPanel';
import { RolesPanel } from './RolesPanel';
import { TeamsPanel } from './TeamsPanel';
import { SchedulesPanel } from './SchedulesPanel';
import { AgentOpsPanel } from './ops/AgentOpsPanel';

interface AgentsWorkbenchProps {
  lang: Lang;
  agents: AgentSummary[];
  teams: TeamSummary[];
  workflows: WorkflowCatalogSummary[];
  roleGroups: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  schedules: ScheduleSummary[];
  onChatWithAgent: (agentId: string) => void;
  onChatWithTeam?: (teamId: string) => void;
  onStartArena?: (teamIds: string[]) => void;
  onOpenChatThread?: (threadId: string) => void;
  onRefresh: () => void;
  onOpenCapabilityBinding?: (capability: string) => void;
  onOpenRoleBlueprints?: () => void;
  uiMode?: 'simple' | 'pro';
  onEnableProMode?: () => void;
  externalNodeId?: string | null;
  nodeContextNonce?: number;
  initialSubTab?: AgentsSubTab | null;
  onSubTabChange?: (tab: AgentsSubTab) => void;
  onOpenWorkflowRunDetail?: (runId: string) => void;
}

type AgentsSubTab = 'assistants' | 'subagents' | 'roles' | 'teams' | 'schedules' | 'ops';

export function AgentsWorkbench({
  lang,
  agents,
  teams,
  workflows,
  roleGroups,
  skills,
  mcpServers,
  schedules,
  onChatWithAgent,
  onChatWithTeam,
  onStartArena,
  onOpenChatThread,
  onRefresh,
  onOpenCapabilityBinding,
  onOpenRoleBlueprints,
  uiMode = 'pro',
  onEnableProMode,
  externalNodeId = null,
  nodeContextNonce = 0,
  initialSubTab,
  onSubTabChange,
  onOpenWorkflowRunDetail,
}: AgentsWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<AgentsSubTab>(initialSubTab ?? 'assistants');
  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);
  const changeSubTab = (next: AgentsSubTab) => {
    setSubTab(next);
    onSubTabChange?.(next);
  };
  useEffect(() => {
    if (externalNodeId && nodeContextNonce) changeSubTab('ops');
  }, [nodeContextNonce]);
  const [subPrefill, setSubPrefill] = useState<{ roleId?: string; nonce: number }>({ nonce: 0 });
  const [asstTemplate, setAsstTemplate] = useState<{ roleId?: string; nonce: number }>({ nonce: 0 });

  useEffect(() => {
    if (uiMode === 'simple' && (subTab === 'subagents' || subTab === 'roles' || subTab === 'ops')) {
      changeSubTab('assistants');
    }
  }, [uiMode]);

  const subagentCount = agents.filter((a) => a.chat_exposure !== 'assistant').length;
  const assistantCount = agents.filter((a) => a.chat_exposure === 'assistant').length;
  const roleCount = roleGroups.reduce((n, g) => n + (g.roles?.length ?? 0), 0);

  return (
    <WorkbenchScaffold
      header={(
        <WorkbenchHeader
          title={zh ? '智能体与团队' : 'Agents & Teams'}
          subtitle={uiMode === 'simple'
            ? (zh ? '开箱即用的系统助手与自定义助手、协作群聊与定时任务' : 'Out-of-the-box system & custom assistants, group teams, and schedules')
            : (zh ? '日常助手开箱即用，支持按需定制；团队与定时任务管理协作与常驻自动化' : 'Out-of-the-box daily assistants, collaborative teams, schedules, and subagent runs')}
          actions={uiMode === 'simple' ? (
            onEnableProMode ? (
              <button type="button" class="pill-btn" data-agents-unlock-pro onClick={onEnableProMode}>
                ⚡ {zh ? '切换到专业模式（子智能体 / 角色蓝图 / 质量分析）' : 'Switch to Pro Mode (Subagents / Roles / Ops)'}
              </button>
            ) : undefined
          ) : (
            onOpenRoleBlueprints ? (
              <button
                type="button"
                class="pill-btn"
                data-open-role-blueprints
                onClick={onOpenRoleBlueprints}
                title={zh ? '底层 Role 蓝图已归入「设置 → 系统高级设置」' : 'Role blueprints live under Settings → Advanced'}
              >
                ⚙ {zh ? `进阶：角色蓝图 (${roleCount}) →` : `Advanced: Roles (${roleCount}) →`}
              </button>
            ) : undefined
          )}
        />
      )}
      tabs={(
        <WorkbenchTabs<AgentsSubTab>
          active={subTab}
          onChange={changeSubTab}
          label={zh ? '智能体分类' : 'Agent sections'}
          tabs={uiMode === 'simple' ? [
            { id: 'assistants', label: zh ? '日常助手' : 'Daily Assistants', count: assistantCount },
            { id: 'teams', label: zh ? '团队与群聊' : 'Teams & Groups', count: teams.length },
            { id: 'schedules', label: zh ? '定时任务' : 'Schedules', count: schedules.length },
          ] : [
            { id: 'assistants', label: zh ? '日常助手' : 'Daily Assistants', count: assistantCount },
            { id: 'teams', label: zh ? '团队与群聊' : 'Teams & Groups', count: teams.length },
            { id: 'schedules', label: zh ? '定时任务' : 'Schedules', count: schedules.length },
            { id: 'subagents', label: zh ? '子智能体' : 'Subagents', count: subagentCount },
            { id: 'ops', label: zh ? '运行与质量' : 'Runs & Quality' },
            ...(subTab === 'roles' ? [{ id: 'roles' as const, label: zh ? '角色蓝图' : 'Role Blueprints', count: roleCount }] : []),
          ]}
        />
      )}
    >

      {subTab === 'assistants' && (
        <AssistantsPanel
          zh={zh}
          uiMode={uiMode}
          agents={agents}
          roleGroups={roleGroups}
          skills={skills}
          mcpServers={mcpServers}
          workflows={workflows}
          templateRoleId={asstTemplate.roleId}
          templateNonce={asstTemplate.nonce}
          onChatWithAgent={onChatWithAgent}
          onRefresh={onRefresh}
        />
      )}
      {subTab === 'subagents' && (
        <SubagentsPanel
          zh={zh}
          agents={agents}
          roleGroups={roleGroups}
          skills={skills}
          mcpServers={mcpServers}
          workflows={workflows}
          prefillRoleId={subPrefill.roleId}
          prefillNonce={subPrefill.nonce}
          onRefresh={onRefresh}
        />
      )}
      {subTab === 'roles' && (
        <RolesPanel
          zh={zh}
          roleGroups={roleGroups}
          agents={agents}
          skills={skills}
          mcpServers={mcpServers}
          onOpenCapabilityBinding={onOpenCapabilityBinding}
          onSpawnSubagent={(roleId) => {
            setSubPrefill({ roleId, nonce: Date.now() });
            setSubTab('subagents');
          }}
          onCreateAssistantFromRole={(roleId) => {
            setAsstTemplate({ roleId, nonce: Date.now() });
            setSubTab('assistants');
          }}
          onRefresh={onRefresh}
        />
      )}
      {subTab === 'teams' && (
        <TeamsPanel
          zh={zh}
          agents={agents}
          roleGroups={roleGroups}
          teams={teams}
          onRefresh={onRefresh}
          onChatWithTeam={onChatWithTeam ?? (() => {})}
          onStartArena={onStartArena ?? (() => {})}
          onOpenChatThread={onOpenChatThread}
        />
      )}
      {subTab === 'schedules' && (
        <SchedulesPanel zh={zh} agents={agents} workflows={workflows} schedules={schedules} onRefresh={onRefresh} onOpenWorkflowRunDetail={onOpenWorkflowRunDetail} />
      )}
      {subTab === 'ops' && (
        <AgentOpsPanel lang={lang} roleGroups={roleGroups} externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />
      )}
    </WorkbenchScaffold>
  );
}
