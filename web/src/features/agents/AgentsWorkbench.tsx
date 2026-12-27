import { useEffect, useState } from 'preact/hooks';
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
  onRefresh: () => void;
  onOpenCapabilityBinding?: (capability: string) => void;
  externalNodeId?: string | null;
  nodeContextNonce?: number;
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
  onRefresh,
  onOpenCapabilityBinding,
  externalNodeId = null,
  nodeContextNonce = 0,
}: AgentsWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<AgentsSubTab>('assistants');
  useEffect(() => {
    if (externalNodeId && nodeContextNonce) setSubTab('ops');
  }, [nodeContextNonce]);
  const [subPrefill, setSubPrefill] = useState<{ roleId?: string; nonce: number }>({ nonce: 0 });
  const [asstTemplate, setAsstTemplate] = useState<{ roleId?: string; nonce: number }>({ nonce: 0 });

  const subagentCount = agents.filter((a) => a.chat_exposure !== 'assistant').length;
  const assistantCount = agents.filter((a) => a.chat_exposure === 'assistant').length;
  const roleCount = roleGroups.reduce((n, g) => n + (g.roles?.length ?? 0), 0);

  return (
    <div class="workbench-frame">
      <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '智能体与团队' : 'Agents & Teams'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '日常助手（通用 / 自定义）→ 调用子 Agent 层 → 底层 Role 蓝图；团队与定时沿用完整能力' : 'Daily Assistants → Subagents → Role Blueprints; Teams & Schedules'}
          </div>
        </div>
        <div class="mode-tabs" role="tablist">
          {([
            ['assistants', zh ? `日常 Agent (${assistantCount})` : `Daily Agents (${assistantCount})`],
            ['subagents', zh ? `子 Agent (${subagentCount})` : `Subagents (${subagentCount})`],
            ['roles', zh ? `Role 蓝图 (${roleCount})` : `Role Blueprints (${roleCount})`],
            ['teams', zh ? `团队 (${teams.length})` : `Teams (${teams.length})`],
            ['schedules', zh ? `定时任务 (${schedules.length})` : `Schedules (${schedules.length})`],
            ['ops', zh ? '运行与质量' : 'Ops & Quality'],
          ] as const).map(([id, lbl]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={subTab === id}
              class={`mode-tab ${subTab === id ? 'active' : ''}`}
              onClick={() => setSubTab(id)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'assistants' && (
        <AssistantsPanel
          zh={zh}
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
        <TeamsPanel zh={zh} agents={agents} roleGroups={roleGroups} teams={teams} onRefresh={onRefresh} />
      )}
      {subTab === 'schedules' && (
        <SchedulesPanel zh={zh} agents={agents} workflows={workflows} schedules={schedules} onRefresh={onRefresh} />
      )}
      {subTab === 'ops' && (
        <AgentOpsPanel lang={lang} roleGroups={roleGroups} externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />
      )}
    </div>
  );
}
