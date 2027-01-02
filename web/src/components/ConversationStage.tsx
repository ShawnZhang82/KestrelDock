import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type ArtifactPreviewTarget,
  WorkflowStepperCard,
  WriterDiffCard,
} from '../features/chat/InlineCards';
import { OmniComposer, type OmniSubmitPayload } from '../features/chat/OmniComposer';
import {
  api,
  type AgentSummary,
  type ChatInputAttachmentMetaView,
  type ChatMessageItem,
  type NodeSummary,
  type PendingApprovalItem,
  type ProjectSummary,
  type TaskSummary,
  type TeamSummary,
  type ChatFileAttachment,
  type WorkflowCatalogSummary,
  type WorkflowRunSummary,
  type SubagentProposalView,
} from '../lib/api';
import { type Lang, t } from '../lib/i18n';
import { getWorkingIndicatorText } from '../lib/chat-status';
import { MarkdownCopyButton, MarkdownMessage } from './MarkdownMessage';
import type { ComponentChildren } from 'preact';
import { chatAgentLabel, defaultAvatarForAgent, extractChatTeamRunId, resolveBubbleSenderDisplay } from '../lib/domain-normalizers';
import { isSystemAssistantId } from '../lib/chat-tree-model';
import { AgentAvatar } from './AgentAvatar';
import { formatGroupFailureMessage, groupMemberColor, groupStageBadgeLabel } from '../features/chat/group-chat-model';
import { statusLabel, statusTone } from '../lib/labels';
import { InlineArenaChatCard, InlineWorkflowLinkedCard } from '../features/chat/InlineChatCards';
import { SubagentProposalCard } from '../features/chat/SubagentProposalCard';
import { partitionSubagentProposals, reasoningModeBadgeLabel } from '../lib/subagent-cards';
import { filterWorkflowRunsForChatStage } from '../lib/chat-workflow-scope';
import { formatElapsedDuration } from '../lib/chat-workflow-launch';
import type { WorkingProgressSnapshot } from '../hooks/useWorkingProgress';
import { canQuickPreviewInDrawer, classifyArtifactPreviewKind } from '../lib/artifact-preview';
import { getStarterPrompts } from '../lib/starter-prompts';
import { diagnoseChatError } from '../lib/chat-error-recovery';
import { formatLiveTokenMeter } from '../lib/token-cost';
import { OnboardingChecklistCard } from './OnboardingChecklistCard';
import type { OnboardingStatusSnapshot } from '../lib/api';

function formatAttachmentSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface ConversationStageProps {
  lang: Lang;
  agents: AgentSummary[];
  teams: TeamSummary[];
  workflows: WorkflowCatalogSummary[];
  projects: ProjectSummary[];
  nodes: NodeSummary[];
  messages: ChatMessageItem[];
  pendingApprovals: PendingApprovalItem[];
  pendingWriterTasks: TaskSummary[];
  recentRuns: WorkflowRunSummary[];
  selectedAgentId: string;
  selectedNodeId: string;
  sending: boolean;
  onCancelSending?: () => void;
  workingProgressDetail?: string | null;
  workingProgress?: WorkingProgressSnapshot | null;
  sendError: string | null;
  onSelectAgent: (id: string) => void;
  onSelectNode: (id: string) => void;
  onSubmitOmni: (payload: OmniSubmitPayload) => void;
  onInspectRun: (run: WorkflowRunSummary) => void;
  onInspectRunById: (runId: string) => void;
  onInspectWriter: (task: TaskSummary) => void;
  onPreviewArtifact: (art: ArtifactPreviewTarget) => void;
  onOpenInbox: () => void;
  onSwitchWorkbench: (wb: 'workflows' | 'agents' | 'fleet') => void;
  onWorkflowStageDecision?: (runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) => Promise<void>;
  activeThreadId?: string | null;
  onOpenTeamRun?: (teamRunId: string) => void;
  composerMode: import('../features/chat/OmniComposer').ComposerMode;
  onComposerModeChange: (mode: import('../features/chat/OmniComposer').ComposerMode) => void;
  selectedTeamId: string;
  onSelectTeam: (id: string) => void;
  arenaTeamIds: string[];
  onArenaTeamIdsChange: (ids: string[]) => void;
  groupMembers?: Array<{ memberKey: string; label: string }>;
  onCreateAgent?: () => void;
  onCreateGroup?: () => void;
  modelReadiness?: { ready: boolean; reason?: 'no_backend' | 'no_binding' } | null;
  onboarding?: OnboardingStatusSnapshot | null;
  uiMode?: 'simple' | 'pro';
  hasThreads?: boolean;
  hasToolsOrCustomAgents?: boolean;
  checklistDismissed?: boolean;
  checklistCollapsed?: boolean;
  onToggleChecklistCollapse?: () => void;
  onDismissChecklist?: () => void;
  onOpenSetupWizard?: () => void;
  onStartTour?: () => void;
  onOpenAttachProject?: () => void;
  onOpenMcpSetup?: () => void;
  onOpenModelSetup?: () => void;
  onWebSearchEnabled?: () => void;
  onForkedThread?: (newThreadId: string) => void;
  onForkThread?: (threadId: string, upToMessageId: number) => Promise<{ threadId: string; title?: string; copiedCount?: number }>;
  topSlot?: ComponentChildren;
  subagentProposals?: SubagentProposalView[];
  subagentBusyId?: string | null;
  onSubagentProposalDecision?: (proposalId: string, decision: 'approve' | 'inline' | 'cancel', selectedItemIds?: string[], rememberSession?: boolean) => Promise<void>;
  subagentSessionGrants?: Array<{ category: string }>;
  onRevokeSubagentGrants?: () => Promise<void> | void;
  hasEarlierMessages?: boolean;
  loadingEarlierMessages?: boolean;
  onLoadEarlierMessages?: () => void;
}

export function ConversationStage({
  lang,
  agents,
  teams,
  workflows,
  projects,
  nodes,
  messages,
  pendingApprovals,
  pendingWriterTasks,
  recentRuns,
  selectedAgentId,
  selectedNodeId,
  sending,
  onCancelSending,
  workingProgressDetail,
  workingProgress = null,
  sendError,
  onSelectAgent,
  onSelectNode,
  onSubmitOmni,
  onInspectRun,
  onInspectRunById,
  onInspectWriter,
  onPreviewArtifact,
  onOpenInbox,
  onSwitchWorkbench,
  onWorkflowStageDecision,
  activeThreadId = null,
  onOpenTeamRun,
  composerMode,
  onComposerModeChange,
  selectedTeamId,
  onSelectTeam,
  arenaTeamIds,
  onArenaTeamIdsChange,
  groupMembers,
  onCreateAgent,
  onCreateGroup,
  modelReadiness,
  onboarding = null,
  uiMode = 'simple',
  hasThreads = false,
  hasToolsOrCustomAgents = false,
  checklistDismissed = false,
  checklistCollapsed = false,
  onToggleChecklistCollapse,
  onDismissChecklist,
  onOpenSetupWizard,
  onStartTour,
  onOpenAttachProject,
  onOpenMcpSetup,
  onOpenModelSetup,
  onWebSearchEnabled,
  onForkedThread,
  onForkThread,
  topSlot,
  subagentProposals = [],
  subagentBusyId = null,
  onSubagentProposalDecision,
  subagentSessionGrants = [],
  onRevokeSubagentGrants,
  hasEarlierMessages = false,
  loadingEarlierMessages = false,
  onLoadEarlierMessages,
}: ConversationStageProps) {
  const totalInbox = pendingApprovals.length + pendingWriterTasks.length;
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);
  const working = getWorkingIndicatorText(lang, selectedAgent ? chatAgentLabel(selectedAgent) : selectedAgentId || 'Agent');
  const proposalPartition = partitionSubagentProposals(subagentProposals, messages);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [prefillRequest, setPrefillRequest] = useState<{ nonce: number; text: string } | null>(null);
  const [forkingMsgId, setForkingMsgId] = useState<string | null>(null);

  async function handleForkAtMessage(messageId: number) {
    if (!activeThreadId) return;
    setForkingMsgId(String(messageId));
    try {
      const fn = onForkThread ?? ((tid: string, upTo: number) => api.forkChatThread(tid, upTo));
      const res = await fn(activeThreadId, messageId);
      if (res.threadId) onForkedThread?.(res.threadId);
    } catch {
      // handled gracefully by keeping current thread open
    } finally {
      setForkingMsgId(null);
    }
  }
  const starterPrompts = getStarterPrompts({
    lang: lang === 'zh' ? 'zh' : 'en',
    mode: composerMode === 'team' ? 'team' : 'agent',
    agentId: selectedAgent?.id ?? selectedAgentId,
  });
  const handlePrefillPrompt = (text: string) => {
    setPrefillRequest({ nonce: Date.now() + Math.random(), text });
  };
  useEffect(() => {
    if (!sending) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSec(0);
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sending, activeThreadId]);
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastMessageKey = `${activeThreadId ?? ''}:${lastMessage?.id ?? messages.length}`;
  const activeProposalStateKey = subagentProposals.filter((p) => p.status === 'pending' || p.status === 'running').map((p) => `${p.proposalId}:${p.status}`).join(',');
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeThreadId, lastMessageKey, activeProposalStateKey]);

  return (
    <div class="conv-stage">
      {topSlot}
      <div class="conv-scroll" ref={scrollRef}>
        <div class="conv-inner">
          {subagentSessionGrants.length > 0 && (
            <div data-subagent-grant-banner style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', padding: '7px 12px', marginBottom: '8px', borderRadius: '8px', border: '1px solid var(--border-subtle)', background: 'var(--bg-subtle, rgba(99,102,241,0.06))', fontSize: '12px' }}>
              <span>
                {lang === 'zh'
                  ? `本会话已开启子代理同类免确认（${subagentSessionGrants.map((g) => (g.category === 'subagent_workspace_write' ? '工作区/产物写入类' : '只读分析类')).join('、')}），不含 shell/部署类`
                  : `Session subagent auto-confirm active (${subagentSessionGrants.length}); excludes shell/deploy`}
              </span>
              <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={() => void onRevokeSubagentGrants?.()}>
                {lang === 'zh' ? '撤销免问' : 'Revoke'}
              </button>
            </div>
          )}
          {((onboarding && onboarding.needsSetup) || (modelReadiness && !modelReadiness.ready)) && (
            <div class="inline-card first-run-banner" data-first-run-model-banner role="status">
              <div class="inline-card-head">
                <span class="inline-card-title">
                  <span class="dot warn" />
                  {lang === 'zh'
                    ? '开箱 1 步引导：配置默认模型即可启用「通用助手」与「运维管家」'
                    : 'Quick 1-Step Setup: Configure a default model to activate built-in assistants'}
                </span>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {onOpenSetupWizard && (
                    <button type="button" class="pill-btn primary" data-first-run-setup-btn onClick={onOpenSetupWizard}>
                      ⚡ {lang === 'zh' ? '1 分钟配置向导' : '1-Min Setup Wizard'}
                    </button>
                  )}
                  {onOpenModelSetup && (
                    <button type="button" class="pill-btn" onClick={onOpenModelSetup}>
                      {lang === 'zh' ? '模型设置' : 'Model Settings'}
                    </button>
                  )}
                </div>
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                {onboarding?.modelStatus === 'profile_placeholder_unreachable'
                  ? (lang === 'zh'
                    ? '当前仅存在未启动的默认本机占位配置（127.0.0.1），发消息前请先用 1 分钟向导贴 1 个云端 API Key 或一键接入已运行的 Ollama / oMLX。'
                    : 'Only an unreachable default local placeholder is configured. Use the 1-minute wizard to add a cloud API key or connect Ollama / oMLX.')
                  : (onboarding?.modelStatus === 'no_backend' || modelReadiness?.reason === 'no_backend')
                    ? (lang === 'zh'
                      ? '当前尚未配置可用的模型后端或 API 密钥。填入 1 个厂商 Key 或本地模型地址后，无需理解复杂角色与权限即可直接开聊。'
                      : 'No usable model backend or API key detected yet. Add 1 provider key or local endpoint to start chatting right away.')
                    : (lang === 'zh'
                      ? '已检测到模型后端，但尚未选定默认对话模型。在配置向导或基础设置中一键选择默认模型即可自动完成绑定。'
                      : 'A backend exists, but no default model slot is bound yet. Pick a default model to finish setup.')}
              </div>
            </div>
          )}
          {messages.length === 0 && onboarding && !checklistDismissed && onToggleChecklistCollapse && onDismissChecklist && onOpenSetupWizard && onStartTour && onOpenAttachProject && onOpenMcpSetup && (
            <OnboardingChecklistCard
              zh={lang === 'zh'}
              onboarding={onboarding}
              hasThreads={hasThreads}
              hasProjects={projects.length > 0}
              hasToolsOrCustomAgents={hasToolsOrCustomAgents}
              collapsed={checklistCollapsed}
              dismissed={checklistDismissed}
              onToggleCollapse={onToggleChecklistCollapse}
              onDismiss={onDismissChecklist}
              onOpenWizard={onOpenSetupWizard}
              onTryFirstPrompt={() => {
                const first = starterPrompts[0];
                if (first) handlePrefillPrompt(first.prompt);
              }}
              onOpenAttachProject={onOpenAttachProject}
              onOpenMcpSetup={onOpenMcpSetup}
              onStartTour={onStartTour}
              onWebSearchEnabled={onWebSearchEnabled}
            />
          )}
          {totalInbox > 0 && (
            <div class="inline-card warn">
              <div class="inline-card-head">
                <span class="inline-card-title">
                  <span class="dot warn" />
                  {t(lang, 'pendingApprovals')} ({totalInbox})
                </span>
                <button type="button" class="pill-btn primary" onClick={onOpenInbox}>
                  {t(lang, 'openInDrawer')}
                </button>
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                {[
                  ...pendingApprovals.map((a) => `${a.workflowId} · ${a.stageId}`),
                  ...pendingWriterTasks.map((tk) => `Writer · ${tk.run_id}`),
                ].join('  ·  ')}
              </div>
            </div>
          )}

          {messages.length === 0 ? (
            <>
              {composerMode === 'team' ? (
                (() => {
                  const activeTeam = teams.find((tm) => tm.id === selectedTeamId);
                  return (
                    <div class="agent-welcome-card" data-group-welcome>
                      <div class="agent-welcome-badge">👥 {lang === 'zh' ? 'Agent 群聊新话题' : 'Agent Group Topic'}</div>
                      <h1 class="hero-title">{activeTeam?.name || (lang === 'zh' ? 'Agent 群聊' : 'Agent Group')}</h1>
                      <p class="hero-sub">
                        {activeTeam?.sharedInstructions
                          || (lang === 'zh'
                            ? `当前群内共 ${groupMembers?.length ?? activeTeam?.members?.length ?? 0} 位成员。直接发送议题，系统将按群策略自动调度协作，也可输入 @成员昵称 点名发言。`
                            : `${groupMembers?.length ?? activeTeam?.members?.length ?? 0} members ready. Send a topic or use @name to address specific members.`)}
                      </p>
                      <div class="starter-prompts" data-starter-prompts data-tour="starter-prompts">
                        <span class="starter-prompts-label">{lang === 'zh' ? '一键填入常用开场（可编辑后再发送）' : 'Quick starter prompts (editable before sending)'}</span>
                        <div class="starter-prompts-row">
                          {starterPrompts.map((sp) => (
                            <button
                              key={sp.id}
                              type="button"
                              class="starter-prompt-btn"
                              data-starter-prompt-id={sp.id}
                              onClick={() => handlePrefillPrompt(sp.prompt)}
                            >
                              <span class="starter-prompt-badge">{sp.badge}</span>
                              <span class="starter-prompt-title">{sp.title}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                      <div class="quick-chips">
                        <button type="button" class="quick-chip" onClick={() => onCreateGroup?.()}>
                          <span class="quick-chip-title">👥 {lang === 'zh' ? '新建另一个群聊' : 'Create another group'}</span>
                          <span class="quick-chip-desc">{lang === 'zh' ? '按不同业务场景组建专属多 Agent 协作群' : 'Assemble a new multi-agent group'}</span>
                        </button>
                        <button type="button" class="quick-chip" onClick={() => onSwitchWorkbench('agents')}>
                          <span class="quick-chip-title">🤖 {lang === 'zh' ? '管理智能体与团队' : 'Manage agents & teams'}</span>
                          <span class="quick-chip-desc">{lang === 'zh' ? '编辑角色、Soul、Skills、MCP 与竞技场对比' : 'Configure roles, skills, MCP, and arena'}</span>
                        </button>
                        <button type="button" class="quick-chip" onClick={() => onSwitchWorkbench('workflows')}>
                          <span class="quick-chip-title">⚡ {t(lang, 'quick2Title')}</span>
                          <span class="quick-chip-desc">{t(lang, 'quick2Desc')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })()
              ) : (
                <div class="agent-welcome-card" data-agent-welcome={selectedAgent?.id ?? ''}>
                  <div class="agent-welcome-badge">
                    {defaultAvatarForAgent(selectedAgent?.id ?? '')}{' '}
                    {isSystemAssistantId(selectedAgent?.id ?? '')
                      ? (lang === 'zh' ? '系统内置助手 · 新会话' : 'Built-in Assistant · New Chat')
                      : (lang === 'zh' ? '自定义 Agent · 新会话' : 'Custom Agent · New Chat')}
                  </div>
                  <h1 class="hero-title">{selectedAgent ? chatAgentLabel(selectedAgent) : t(lang, 'heroTitle')}</h1>
                  <p class="hero-sub">
                    {selectedAgent?.description && selectedAgent.description !== chatAgentLabel(selectedAgent)
                      ? selectedAgent.description
                      : (selectedAgent?.id === 'coding-assistant'
                        ? (lang === 'zh'
                          ? '专注代码阅读、架构分析、安全审查与根因排障。挂载 # 项目目录即可查证源码并输出最小修复建议。'
                          : 'Focused on code reading, architecture mapping, security review, and root-cause debugging.')
                        : selectedAgent?.id === 'office-assistant'
                          ? (lang === 'zh'
                            ? '专注 Word / Excel / PPT 文档生成、结构化汇报写作与本地表格核查。直接说明受众与数据即可产出交付件。'
                            : 'Focused on Word, Excel, PowerPoint authoring, structured briefs, and spreadsheet analysis.')
                          : selectedAgent?.id === 'ops-assistant'
                            ? (lang === 'zh'
                              ? '专注多节点健康巡检、日志排障、磁盘清理与受控运维操作。直接描述故障或节点名即可开始。'
                              : 'Focused on multi-node fleet diagnostics, log inspection, and controlled maintenance.')
                            : (lang === 'zh'
                              ? '在下方输入需求即可开启新会话；每个话题独立管理上下文，也可在左侧添加自定义 Agent 或组建群聊。'
                              : 'Type below to start a focused conversation under this Agent, or add custom Agents and groups from the left tree.'))}
                  </p>
                  <div class="starter-prompts" data-starter-prompts data-tour="starter-prompts">
                    <span class="starter-prompts-label">{lang === 'zh' ? '试试这些常用需求（点击填入输入框，不自动发送）' : 'Try a starter prompt (fills input without auto-sending)'}</span>
                    <div class="starter-prompts-row">
                      {starterPrompts.map((sp) => (
                        <button
                          key={sp.id}
                          type="button"
                          class="starter-prompt-btn"
                          data-starter-prompt-id={sp.id}
                          onClick={() => handlePrefillPrompt(sp.prompt)}
                        >
                          <span class="starter-prompt-badge">{sp.badge}</span>
                          <span class="starter-prompt-title">{sp.title}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div class="quick-chips">
                    <button type="button" class="quick-chip" onClick={() => onCreateAgent ? onCreateAgent() : onSwitchWorkbench('agents')}>
                      <span class="quick-chip-title">＋ {lang === 'zh' ? '添加自定义 Agent' : 'Add Custom Agent'}</span>
                      <span class="quick-chip-desc">{lang === 'zh' ? '定制专属人设 Soul、Skills、MCP 工具与持久化记忆' : 'Create a custom assistant with Soul, Skills, MCP & memory'}</span>
                    </button>
                    <button type="button" class="quick-chip" onClick={() => onCreateGroup ? onCreateGroup() : onSwitchWorkbench('agents')}>
                      <span class="quick-chip-title">👥 {lang === 'zh' ? '创建 Agent 群聊' : 'Create Agent Group'}</span>
                      <span class="quick-chip-desc">{lang === 'zh' ? '拉多位助手与子代理进群，支持 @点名与调度员协同' : 'Combine multiple agents into a collaborative group chat'}</span>
                    </button>
                    <button type="button" class="quick-chip" onClick={() => onSwitchWorkbench(selectedAgent?.id === 'ops-assistant' ? 'fleet' : 'workflows')}>
                      <span class="quick-chip-title">{selectedAgent?.id === 'ops-assistant' ? t(lang, 'quick3Title') : t(lang, 'quick2Title')}</span>
                      <span class="quick-chip-desc">{selectedAgent?.id === 'ops-assistant' ? t(lang, 'quick3Desc') : t(lang, 'quick2Desc')}</span>
                    </button>
                  </div>
                </div>
              )}

              {pendingWriterTasks.slice(0, 2).map((tk) => (
                <WriterDiffCard key={tk.run_id} lang={lang} task={tk} onInspectWriter={onInspectWriter} />
              ))}

              {filterWorkflowRunsForChatStage(recentRuns, activeThreadId).slice(0, 3).map((run) => (
                <WorkflowStepperCard
                  key={run.runId}
                  lang={lang}
                  run={run}
                  onInspectRun={onInspectRun}
                  onPreviewArtifact={onPreviewArtifact}
                />
              ))}
            </>
          ) : (
            <div class="msg-list">
              {hasEarlierMessages && onLoadEarlierMessages && (
                <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px' }}>
                  <button type="button" class="pill-btn" onClick={onLoadEarlierMessages} disabled={loadingEarlierMessages}>
                    {loadingEarlierMessages
                      ? (lang === 'zh' ? '加载中…' : 'Loading…')
                      : (lang === 'zh' ? '加载更早消息' : 'Load earlier messages')}
                  </button>
                </div>
              )}
              {messages.map((m, idx) => {
                const linked = m.linkedWorkflows ?? m.metadata?.linkedWorkflows ?? [];
                const childChips = m.child_runs && m.child_runs.length > 0 ? m.child_runs : (m.metadata?.childRuns ?? []);
                const msgProposals = m.id !== undefined ? (proposalPartition.byMessageId.get(String(m.id)) ?? []) : [];
                const metaObj = (m.metadata ?? {}) as Record<string, unknown>;
                const compactionMeta = metaObj['contextCompaction'] && typeof metaObj['contextCompaction'] === 'object'
                  ? (metaObj['contextCompaction'] as { compactedCount?: number; beforeEstTokens?: number; afterEstTokens?: number })
                  : null;
                if (compactionMeta) {
                  const saved = Math.max(0, (compactionMeta.beforeEstTokens ?? 0) - (compactionMeta.afterEstTokens ?? 0));
                  return (
                    <details
                      key={m.id ?? idx}
                      class="inline-card"
                      data-compaction-checkpoint
                      style={{ maxWidth: 720, margin: '6px auto', padding: '8px 12px' }}
                    >
                      <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--text-secondary)', fontWeight: 500 }}>
                        🗜 {lang === 'zh'
                          ? `已压缩 ${compactionMeta.compactedCount ?? 0} 条早期消息（节省约 ${saved.toLocaleString()} tok）· 点击查看摘要`
                          : `Compacted ${compactionMeta.compactedCount ?? 0} older messages (~${saved.toLocaleString()} tok saved) · View summary`}
                      </summary>
                      <div class="msg-body md-msg-body" style={{ marginTop: '8px', fontSize: '12.5px' }}>
                        <MarkdownMessage text={m.content} lang={lang} />
                      </div>
                    </details>
                  );
                }
                if (m.role === 'system' || metaObj['speakerKind'] === 'system') {
                  const isTurnError = metaObj['stage'] === 'error';
                  if (isTurnError) {
                    return (
                      <div key={m.id ?? idx} class="group-sys-msg group-error-banner" data-group-error="1" role="alert" style={{ maxWidth: 720, margin: '8px auto', padding: '12px 14px', borderRadius: '10px', border: '1px solid rgba(239, 68, 68, 0.35)', background: 'rgba(239, 68, 68, 0.08)', color: 'var(--text-primary)' }}>
                        <div style={{ fontWeight: 600, fontSize: '13px', color: '#ef4444', marginBottom: '4px' }}>{lang === 'zh' ? '本轮群聊执行失败' : 'Group turn failed'}</div>
                        <div style={{ fontSize: '12.5px', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{formatGroupFailureMessage(m.content, lang === 'zh')}</div>
                      </div>
                    );
                  }
                  return (
                    <div key={m.id ?? idx} class="group-sys-msg" style={{ textAlign: 'center', fontSize: '11.5px', color: 'var(--text-muted)', padding: '4px 0' }}>
                      {m.content}
                    </div>
                  );
                }
                const groupBadge = metaObj['groupTurnId'] ? groupStageBadgeLabel(String(metaObj['stage'] ?? ''), String(metaObj['speakerKind'] ?? ''), lang === 'zh', metaObj['discussRound']) : null;
                const sender = m.role === 'user' ? null : resolveBubbleSenderDisplay({ senderLabel: m.senderLabel, targetId: m.targetId, metadata: metaObj }, agents);
                const msgFiles: ChatFileAttachment[] = m.role === 'assistant' && Array.isArray(metaObj['files'])
                  ? (metaObj['files'] as ChatFileAttachment[]).filter((f) => f && typeof f.downloadUrl === 'string' && typeof f.name === 'string')
                  : [];
                const userInputAttachments: ChatInputAttachmentMetaView[] = m.role === 'user' && Array.isArray(metaObj['inputAttachments'])
                  ? (metaObj['inputAttachments'] as ChatInputAttachmentMetaView[]).filter((a) => a && typeof a.name === 'string')
                  : [];
                const numericMsgId = typeof m.id === 'number'
                  ? m.id
                  : (typeof m.id === 'string' && /^\d+$/.test(m.id) ? Number(m.id) : null);
                const isLastAssistantMsg = m.role === 'assistant' && idx === messages.length - 1;
                const prevUserPrompt = isLastAssistantMsg
                  ? [...messages.slice(0, idx)].reverse().find((pm) => pm.role === 'user')?.content
                  : undefined;
                return (
                  <div key={m.id ?? idx} class={`msg-bubble ${m.role === 'user' ? 'user' : m.role}`} data-group-speaker-kind={metaObj['groupTurnId'] ? String(metaObj['speakerKind'] ?? '') : undefined} data-group-stage={metaObj['groupTurnId'] ? String(metaObj['stage'] ?? '') : undefined}>
                    <div class="msg-meta">
                      {metaObj['speakerMemberId'] && <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: groupMemberColor(String(metaObj['speakerMemberId'])) }} />}
                      {sender && <AgentAvatar avatar={sender.avatar} agentId={sender.agentId ?? m.targetId} size="sm" />}
                      <strong>{m.role === 'user' ? (m.senderLabel || 'You') : (sender?.label ?? m.senderLabel ?? selectedAgentId ?? 'Agent')}</strong>
                      {groupBadge && <span class="status-chip accent" style={{ fontSize: '10.5px' }}>{groupBadge}</span>}
                      {m.role !== 'user' && typeof metaObj['taskRunId'] === 'string' && Boolean(metaObj['taskRunId']) && (
                        <button
                          type="button"
                          class={`status-chip ${statusTone(typeof metaObj['status'] === 'string' ? metaObj['status'] : '')}`}
                          data-group-task-status-chip={String(metaObj['taskRunId'])}
                          style={{ cursor: 'pointer', fontSize: '10.5px' }}
                          title={lang === 'zh' ? '点击查看本次执行的任务详情、日志与产物' : 'Click to inspect task run details'}
                          onClick={() => onInspectRunById(String(metaObj['taskRunId']))}
                        >
                          {metaObj['status']
                            ? `${lang === 'zh' ? '任务执行' : 'Task'}: ${statusLabel(String(metaObj['status']), lang === 'zh')}`
                            : (lang === 'zh' ? '查看执行记录' : 'View task run')}
                        </button>
                      )}
                      {m.role !== 'user' && reasoningModeBadgeLabel(metaObj['reasoningMode'], lang) && (
                        <span class="status-chip" data-reasoning-badge>{reasoningModeBadgeLabel(metaObj['reasoningMode'], lang)}</span>
                      )}
                      {m.role !== 'user' && metaObj['deliverableVerification'] && typeof metaObj['deliverableVerification'] === 'object' && (() => {
                        const dv = metaObj['deliverableVerification'] as {
                          ok?: boolean;
                          blockingCount?: number;
                          findingCount?: number;
                          summary?: string;
                          reworked?: boolean;
                          escalatedReasoningMode?: string;
                        };
                        const ok = dv.ok !== false;
                        const label = ok
                          ? (dv.reworked
                              ? (lang === 'zh'
                                  ? `✓ 定点返工验收通过${dv.escalatedReasoningMode ? ` · ${dv.escalatedReasoningMode}` : ''}`
                                  : `✓ Verified after rework${dv.escalatedReasoningMode ? ` · ${dv.escalatedReasoningMode}` : ''}`)
                              : (lang === 'zh' ? '✓ 确定性校验通过' : '✓ Verified'))
                          : (lang === 'zh'
                              ? `⚠ 校验发现 ${dv.blockingCount ?? dv.findingCount ?? 1} 项缺陷`
                              : `⚠ ${dv.blockingCount ?? dv.findingCount ?? 1} verification issue(s)`);
                        return (
                          <span
                            class={`status-chip ${ok ? 'ok' : 'warn'}`}
                            data-deliverable-verification-badge={ok ? 'ok' : 'warn'}
                            style={{ fontSize: '10.5px' }}
                            title={dv.summary || label}
                          >
                            {label}
                          </span>
                        );
                      })()}
                      {m.role !== 'user' && metaObj['turnBudget'] && typeof metaObj['turnBudget'] === 'object' && (() => {
                        const tb = metaObj['turnBudget'] as {
                          elapsedMs?: number;
                          tokensUsed?: number;
                          earlyStopped?: boolean;
                          earlyStopReason?: string | null;
                        };
                        const elapsedSec = typeof tb.elapsedMs === 'number' ? Math.max(1, Math.round(tb.elapsedMs / 1000)) : 0;
                        const tokens = typeof tb.tokensUsed === 'number' ? tb.tokensUsed : 0;
                        if (!tb.earlyStopped && tokens <= 0) return null;
                        const text = tb.earlyStopped
                          ? (lang === 'zh' ? '⚡ 已早停收敛' : '⚡ Early-stopped')
                          : `${tokens.toLocaleString()} tok · ${elapsedSec}s`;
                        const tip = [
                          tb.earlyStopReason ? tb.earlyStopReason : '',
                          tokens > 0 ? `${tokens.toLocaleString()} tokens` : '',
                          elapsedSec > 0 ? `${elapsedSec}s` : '',
                        ].filter(Boolean).join(' · ');
                        return (
                          <span
                            class={`status-chip ${tb.earlyStopped ? 'accent' : ''}`}
                            data-turn-budget-badge
                            style={{ fontSize: '10.5px' }}
                            title={tip || text}
                          >
                            {text}
                          </span>
                        );
                      })()}
                      {m.createdAt && <span class="mono">{new Date(m.createdAt).toLocaleTimeString()}</span>}
                      {m.role !== 'user' && <MarkdownCopyButton text={m.content} zh={lang !== 'en'} />}
                      {isLastAssistantMsg && prevUserPrompt && composerMode === 'agent' && !sending && (
                        <button
                          type="button"
                          class="pill-btn"
                          data-regenerate-last-btn
                          style={{ padding: '1px 7px', fontSize: '11px' }}
                          title={lang === 'zh' ? '使用上一条提问重新生成回复' : 'Regenerate reply from previous prompt'}
                          onClick={() => onSubmitOmni({
                            mode: 'agent',
                            text: prevUserPrompt,
                            agentId: selectedAgentId || agents[0]?.id || '',
                            teamId: selectedTeamId,
                            arenaTeamIds,
                            workflowId: '',
                            nodeId: selectedNodeId,
                            allowRuntimeDelegation: false,
                          })}
                        >
                          ↻ {lang === 'zh' ? '重新生成' : 'Regenerate'}
                        </button>
                      )}
                      {activeThreadId && numericMsgId !== null && !sending && (
                        <button
                          type="button"
                          class="pill-btn"
                          data-fork-message-btn={String(numericMsgId)}
                          disabled={forkingMsgId === String(numericMsgId)}
                          style={{ padding: '1px 7px', fontSize: '11px' }}
                          title={lang === 'zh' ? '从此处复制历史并分叉为新会话' : 'Fork a new conversation from this message'}
                          onClick={() => void handleForkAtMessage(numericMsgId)}
                        >
                          ⑂ {forkingMsgId === String(numericMsgId) ? '…' : (lang === 'zh' ? '分叉' : 'Fork')}
                        </button>
                      )}
                    </div>
                    {userInputAttachments.length > 0 && (
                      <div data-user-attachments style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
                        {userInputAttachments.map((att, aIdx) => (
                          <span key={`${att.name}:${aIdx}`} class="status-chip" style={{ fontSize: '11px' }}>
                            <span aria-hidden="true">{att.kind === 'image' ? '🖼' : '📄'}</span> {att.name}
                            {formatAttachmentSize(att.sizeBytes) ? ` · ${formatAttachmentSize(att.sizeBytes)}` : ''}
                          </span>
                        ))}
                      </div>
                    )}
                    {m.role === 'user'
                      ? <div class="msg-body">{m.content}</div>
                      : <div class="msg-body md-msg-body"><MarkdownMessage text={m.content} lang={lang} /></div>}
                    {msgFiles.length > 0 && (
                      <div class="chat-file-list" data-chat-file-list>
                        {msgFiles.map((f) => {
                          const sizeLabel = formatAttachmentSize(f.sizeBytes);
                          const previewKind = classifyArtifactPreviewKind(f.name);
                          const canDrawerPreview = Boolean(f.runId) && canQuickPreviewInDrawer(f.name);
                          const isHtmlFile = previewKind === 'html';
                          return (
                            <div key={`${f.runId}:${f.downloadUrl}`} class="chat-file-card">
                              <div class="chat-file-info">
                                <span class="chat-file-badge mono">{f.name.split('.').pop()?.toUpperCase().slice(0, 5) || 'FILE'}</span>
                                <div class="chat-file-text">
                                  <div class="chat-file-name">{f.name}</div>
                                  {sizeLabel && <div class="chat-file-size">{sizeLabel}</div>}
                                </div>
                              </div>
                              <div class="chat-file-actions">
                                {canDrawerPreview && (
                                  <button
                                    type="button"
                                    class="pill-btn"
                                    data-chat-file-drawer-preview
                                    onClick={() =>
                                      onPreviewArtifact({
                                        taskRunId: f.runId,
                                        name: f.name,
                                        ...(f.mimeType ? { mimeType: f.mimeType } : {}),
                                        ...(f.source === 'workspace'
                                          ? { downloadUrl: f.downloadUrl, previewUrl: f.previewUrl }
                                          : {}),
                                      })
                                    }
                                  >
                                    {isHtmlFile
                                      ? (lang === 'zh' ? '查看源码' : 'View source')
                                      : (previewKind === 'diff'
                                        ? (lang === 'zh' ? '查看 Diff' : 'View diff')
                                        : (lang === 'zh' ? '抽屉预览' : 'Quick preview'))}
                                  </button>
                                )}
                                {f.previewUrl && (isHtmlFile || !canDrawerPreview) && (
                                  <a class="pill-btn" href={f.previewUrl} target="_blank" rel="noopener noreferrer">
                                    {isHtmlFile ? (lang === 'zh' ? '在浏览器打开' : 'Open in browser') : (lang === 'zh' ? '预览' : 'Preview')}
                                  </a>
                                )}
                                <a class="pill-btn primary" href={f.downloadUrl} download={f.name}>
                                  {lang === 'zh' ? '下载' : 'Download'}
                                </a>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {m.role === 'assistant' && childChips.length > 0 && (
                      <div class="child-run-chip-list">
                        {childChips.map((c) => (
                          <button
                            key={c.run_id}
                            type="button"
                            class="child-run-chip child-run-chip-btn"
                            title={(c.summary ? `${c.summary}\n` : '') + (lang === 'zh' ? '点击查看子 Agent 运行详情' : 'View child run details')}
                            onClick={() => onInspectRunById(c.run_id)}
                          >
                            {lang === 'zh' ? '子 Agent · ' : 'Subagent · '}{c.role} · {c.status === 'succeeded' ? '✓' : c.status}
                          </button>
                        ))}
                      </div>
                    )}
                    {linked.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                        {linked.map((lw) => (
                          <InlineWorkflowLinkedCard
                            key={lw.runId}
                            lang={lang}
                            runId={lw.runId}
                            workflowId={lw.workflowId}
                            status={lw.status}
                            awaitingApprovalStage={lw.awaitingApprovalStage}
                            onOpenDrawer={() => onInspectRunById(lw.runId)}
                            onDecision={(r, st, d, n) => onWorkflowStageDecision ? onWorkflowStageDecision(r, st, d, n) : Promise.resolve()}
                          />
                        ))}
                      </div>
                    )}
                    {(() => {
                      const teamRunId = extractChatTeamRunId(m);
                      return teamRunId ? (
                        <InlineArenaChatCard zh={lang === 'zh'} teamRunId={teamRunId} onOpenDetail={(id) => onOpenTeamRun?.(id)} />
                      ) : null;
                    })()}
                    {msgProposals.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                        {msgProposals.map((p) => (
                          <SubagentProposalCard
                            key={p.proposalId}
                            lang={lang}
                            proposal={p}
                            busy={subagentBusyId === p.proposalId}
                            onDecide={async (id, decision, ids, remember) => { await onSubagentProposalDecision?.(id, decision, ids, remember); }}
                            onInspectRun={onInspectRunById}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {proposalPartition.orphan.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '10px' }}>
              {proposalPartition.orphan.map((p) => (
                <SubagentProposalCard
                  key={p.proposalId}
                  lang={lang}
                  proposal={p}
                  busy={subagentBusyId === p.proposalId}
                  onDecide={async (id, decision, ids, remember) => { await onSubagentProposalDecision?.(id, decision, ids, remember); }}
                  onInspectRun={onInspectRunById}
                />
              ))}
            </div>
          )}

          {sending && (
            <div class="msg-list" style={{ marginTop: '14px' }}>
              <div class="msg-bubble assistant working-bubble" role="status" aria-live="polite" data-working-bubble>
                <div class="working-bubble-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: '1 1 auto' }}>
                    <span class="working-spinner" aria-hidden="true" />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong>{working.title}</strong>
                        <span class="working-elapsed-pill mono" data-working-elapsed>
                          {formatElapsedDuration(elapsedSec)}
                        </span>
                        {(() => {
                          const tokenMeter = formatLiveTokenMeter(workingProgress?.liveUsage, lang === 'zh');
                          return tokenMeter ? (
                            <span
                              class="status-chip mono"
                              data-working-token-meter
                              style={{ fontSize: '10.5px', fontVariantNumeric: 'tabular-nums' }}
                              title={lang === 'zh' ? '实时 Token 与预估费用（流式阶段为估算值，轮次完成后更新为模型上报值）' : 'Live token count & estimated cost'}
                            >
                              {tokenMeter}
                            </span>
                          ) : null;
                        })()}
                        {workingProgress?.nodeId && (
                          <span class="status-chip" style={{ fontSize: '10.5px' }}>
                            {workingProgress.nodeId}
                          </span>
                        )}
                      </div>
                      <div class="msg-body">{workingProgressDetail || working.detail}</div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                    {workingProgress?.runId && (
                      <button
                        type="button"
                        class="pill-btn"
                        data-working-inspect-run
                        style={{ fontSize: '11.5px' }}
                        onClick={() => onInspectRunById(workingProgress.runId!)}
                      >
                        {lang === 'zh' ? '查看轨迹' : 'Inspect'}
                      </button>
                    )}
                    {onCancelSending && (
                      <button
                        type="button"
                        class="pill-btn"
                        style={{ borderColor: 'var(--err, #dc2626)', color: 'var(--err, #dc2626)', fontSize: '12px' }}
                        onClick={onCancelSending}
                      >
                        ■ {lang === 'zh' ? '停止任务' : 'Stop'}
                      </button>
                    )}
                  </div>
                </div>
                {workingProgress?.streamedText && (
                  <div class="msg-body md-msg-body working-stream-body" data-working-stream-text>
                    <MarkdownMessage text={workingProgress.streamedText} lang={lang} />
                    <span class="stream-cursor" aria-hidden="true" />
                  </div>
                )}
                {workingProgress && workingProgress.info.recentSteps.length > 0 && (
                  <details class="working-trace-details" data-working-trace>
                    <summary class="working-trace-summary">
                      <span>
                        {lang === 'zh'
                          ? `实时执行轨迹 · ${workingProgress.info.completedTools > 0 ? `已完成 ${workingProgress.info.completedTools} 次工具调用` : `最近 ${workingProgress.info.recentSteps.length} 步`}`
                          : `Live trace · ${workingProgress.info.completedTools > 0 ? `${workingProgress.info.completedTools} tool call(s) done` : `${workingProgress.info.recentSteps.length} recent step(s)`}`}
                      </span>
                    </summary>
                    <ol class="working-trace-list">
                      {workingProgress.info.recentSteps.map((step) => (
                        <li key={step.id} class={`working-trace-item status-${step.status}`}>
                          <span class="working-trace-marker mono" aria-hidden="true">
                            {step.status === 'done' ? '✓' : step.status === 'error' ? '✕' : '⋯'}
                          </span>
                          <span class="working-trace-label">{step.label}</span>
                          <span class="working-trace-state">
                            {step.status === 'done'
                              ? (lang === 'zh' ? '完成' : 'Done')
                              : step.status === 'error'
                                ? (lang === 'zh' ? '失败' : 'Failed')
                                : (lang === 'zh' ? '执行中' : 'Running')}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </div>
            </div>
          )}

          {sendError && (() => {
            const advice = diagnoseChatError(sendError, lang === 'zh');
            const triggerAction = (kind?: 'setup_wizard' | 'open_models') => {
              if (kind === 'setup_wizard') onOpenSetupWizard?.();
              else if (kind === 'open_models') onOpenModelSetup?.();
            };
            return (
              <div class="inline-card chat-error-recovery-card" data-chat-error-recovery role="alert">
                <div class="inline-card-head" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <strong style={{ color: 'var(--err)', fontSize: '13px' }}>
                    ⚠ {advice?.title ?? sendError}
                  </strong>
                  {(advice?.primaryActionLabel || advice?.secondaryActionLabel) && (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {advice.primaryActionLabel && (
                        <button type="button" class="pill-btn primary" style={{ fontSize: '11.5px' }} onClick={() => triggerAction(advice.primaryActionKind)}>
                          {advice.primaryActionLabel}
                        </button>
                      )}
                      {advice.secondaryActionLabel && (
                        <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={() => triggerAction(advice.secondaryActionKind)}>
                          {advice.secondaryActionLabel}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {advice && advice.explanation !== advice.title && (
                  <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: '4px', lineHeight: 1.5 }}>
                    {advice.explanation}
                  </div>
                )}
                {advice && advice.category !== 'generic' && (
                  <details style={{ marginTop: '6px' }}>
                    <summary style={{ cursor: 'pointer', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                      {lang === 'zh' ? '查看原始错误详情' : 'Show raw error detail'}
                    </summary>
                    <div class="mono" style={{ fontSize: '11.5px', color: 'var(--err)', marginTop: '4px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {sendError}
                    </div>
                  </details>
                )}
              </div>
            );
          })()}
        </div>
      </div>

      <OmniComposer
        lang={lang}
        uiMode={uiMode}
        agents={agents}
        teams={teams}
        workflows={workflows}
        projects={projects}
        nodes={nodes}
        selectedAgentId={selectedAgentId}
        selectedNodeId={selectedNodeId}
        sending={sending}
        onCancelSending={onCancelSending}
        onSelectAgent={onSelectAgent}
        onSelectNode={onSelectNode}
        onSubmit={onSubmitOmni}
        onOpenAgentsManage={() => onSwitchWorkbench('agents')}
        mode={composerMode}
        onModeChange={onComposerModeChange}
        teamId={selectedTeamId}
        onTeamChange={onSelectTeam}
        arenaTeamIds={arenaTeamIds}
        onArenaTeamsChange={onArenaTeamIdsChange}
        groupMembers={groupMembers}
        prefillRequest={prefillRequest}
      />
    </div>
  );
}
