import { useMemo, useRef, useState } from 'preact/hooks';
import type {
  AgentSummary,
  NodeSummary,
  ProjectSummary,
  TeamSummary,
  WorkflowCatalogSummary,
} from '../../lib/api';
import { type Lang, t } from '../../lib/i18n';
import { buildComposerProjectOptions, chatAgentCompactLabel, chatAgentLabel } from '../../lib/domain-normalizers';
import { collectGroupMentionIds } from './group-chat-model';

export type ComposerMode = 'agent' | 'team' | 'arena' | 'workflow';

export interface OmniSubmitPayload {
  mode: ComposerMode;
  text: string;
  agentId: string;
  teamId: string;
  arenaTeamIds: string[];
  workflowId: string;
  nodeId: string;
  workspace?: string;
  allowRuntimeDelegation: boolean;
  mentionMemberIds?: string[];
}

interface OmniComposerProps {
  lang: Lang;
  agents: AgentSummary[];
  teams: TeamSummary[];
  workflows: WorkflowCatalogSummary[];
  projects: ProjectSummary[];
  nodes: NodeSummary[];
  selectedAgentId: string;
  selectedNodeId: string;
  sending: boolean;
  onCancelSending?: () => void;
  onSelectAgent: (id: string) => void;
  onSelectNode: (id: string) => void;
  onSubmit: (payload: OmniSubmitPayload) => void;
  onOpenAgentsManage?: () => void;
  mode: ComposerMode;
  onModeChange: (mode: ComposerMode) => void;
  teamId: string;
  onTeamChange: (id: string) => void;
  arenaTeamIds: string[];
  onArenaTeamsChange: (ids: string[]) => void;
  groupMembers?: Array<{ memberKey: string; label: string }>;
}

interface MentionOption {
  id: string;
  kind: 'agent' | 'team' | 'workflow' | 'project' | 'group_member';
  label: string;
  sub: string;
}

export function OmniComposer({
  lang,
  agents,
  teams,
  workflows,
  projects,
  nodes,
  selectedAgentId,
  selectedNodeId,
  sending,
  onCancelSending,
  onSelectAgent,
  onSelectNode,
  onSubmit,
  onOpenAgentsManage,
  mode,
  onModeChange: setMode,
  teamId,
  onTeamChange: setTeamId,
  arenaTeamIds,
  onArenaTeamsChange,
  groupMembers = [],
}: OmniComposerProps) {
  const [draft, setDraft] = useState('');
  const [workflowId, setWorkflowId] = useState<string>('');
  const [projectPath, setProjectPath] = useState<string>('');
  const [allowRuntimeDelegation, setAllowRuntimeDelegation] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const effectiveTeamId = teamId || teams[0]?.id || '';
  const effectiveWorkflowId = workflowId || workflows[0]?.workflowId || '';
  const projectOptions = useMemo(() => buildComposerProjectOptions(projects), [projects]);

  // Detect trailing @, /, or # mention token for lightweight autocomplete
  const mentionState = useMemo(() => {
    const m = /(?:^|\s)([@/#])([^\s]*)$/.exec(draft);
    if (!m?.[1]) return null;
    const trigger = m[1];
    const q = (m[2] ?? '').toLowerCase();
    const options: MentionOption[] = [];
    if (trigger === '@') {
      if (mode === 'team' && groupMembers.length > 0) {
        for (const m of groupMembers) {
          if (`${m.label} ${m.memberKey}`.toLowerCase().includes(q)) {
            options.push({ id: m.memberKey, kind: 'group_member', label: m.label, sub: `群成员${m.memberKey ? '' : ''}` });
          }
        }
      } else {
        for (const a of agents) {
          if (a.effective_enabled === false) continue;
          if (`${a.id} ${a.name ?? ''}`.toLowerCase().includes(q)) {
            options.push({ id: a.id, kind: 'agent', label: chatAgentLabel(a), sub: `Agent · ${a.role ?? a.id}` });
          }
        }
        for (const tm of teams) {
          if (`${tm.id} ${tm.name}`.toLowerCase().includes(q)) {
            options.push({ id: tm.id, kind: 'team', label: tm.name, sub: `Team · ${tm.mode}` });
          }
        }
      }
    } else if (trigger === '/') {
      for (const wf of workflows) {
        if (`${wf.workflowId} ${wf.name ?? ''}`.toLowerCase().includes(q)) {
          options.push({
            id: wf.workflowId,
            kind: 'workflow',
            label: wf.name || wf.workflowId,
            sub: `Workflow · v${wf.latestPublishedVersion ?? wf.latestVersion ?? '-'}`,
          });
        }
      }
    } else if (trigger === '#') {
      for (const o of projectOptions) {
        if (`${o.projectId} ${o.label} ${o.sub}`.toLowerCase().includes(q)) {
          options.push({ id: o.id, kind: 'project', label: o.label, sub: o.sub });
        }
      }
    }
    return { trigger, rawToken: `${trigger}${m[2] ?? ''}`, options: options.slice(0, 8) };
  }, [agents, draft, projectOptions, teams, workflows, groupMembers, mode]);

  function applyMention(opt: MentionOption) {
    if (opt.kind === 'group_member') {
      setDraft((prev) => `${prev.replace(/(?:^|\s)[@/#][^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : ''))}@${opt.label} `);
      textareaRef.current?.focus();
      return;
    }
    setDraft((prev) => prev.replace(/(?:^|\s)[@/#][^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : '')));
    if (opt.kind === 'agent') {
      setMode('agent');
      onSelectAgent(opt.id);
    } else if (opt.kind === 'team') {
      setMode('team');
      setTeamId(opt.id);
    } else if (opt.kind === 'workflow') {
      setMode('workflow');
      setWorkflowId(opt.id);
    } else if (opt.kind === 'project') {
      setProjectPath(opt.id);
    }
    textareaRef.current?.focus();
  }

  function toggleArenaTeam(id: string) {
    onArenaTeamsChange(arenaTeamIds.includes(id) ? arenaTeamIds.filter((x) => x !== id) : [...arenaTeamIds, id]);
  }

  const canSend =
    !sending &&
    (mode === 'workflow' || draft.trim().length > 0) &&
    (mode !== 'arena' || arenaTeamIds.length >= 2) &&
    (mode !== 'team' || Boolean(effectiveTeamId)) &&
    (mode !== 'workflow' || Boolean(effectiveWorkflowId)) &&
    (mode !== 'agent' || agents.some((agent) => agent.id === selectedAgentId && agent.effective_enabled !== false));

  function handleSend() {
    if (!canSend) return;
    const text = draft.trim();
    setDraft('');
    onSubmit({
      mode,
      text,
      agentId: selectedAgentId || agents[0]?.id || '',
      teamId: effectiveTeamId,
      arenaTeamIds,
      workflowId: effectiveWorkflowId,
      nodeId: selectedNodeId,
      ...(projectPath ? { workspace: projectPath } : {}),
      allowRuntimeDelegation,
      ...(mode === 'team' ? { mentionMemberIds: collectGroupMentionIds(text, groupMembers) } : {}),
    });
  }

  return (
    <div class="composer-dock">
      <div class="composer-box" style={{ position: 'relative' }}>
        {mentionState && mentionState.options.length > 0 && (
          <div class="mention-menu" role="listbox" aria-label="Quick Mentions">
            {mentionState.options.map((opt) => (
              <button
                key={`${opt.kind}:${opt.id}`}
                type="button"
                class="cmd-item"
                onClick={() => applyMention(opt)}
              >
                <span>{opt.label}</span>
                <span class="cmd-item-sub">{opt.sub}</span>
              </button>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div class="mode-tabs" role="tablist" aria-label="Dispatch Mode">
            {(['agent', 'team', 'arena', 'workflow'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                class={`mode-tab ${mode === m ? 'active' : ''}`}
                onClick={() => setMode(m)}
              >
                {m === 'agent'
                  ? t(lang, 'modeAgent')
                  : m === 'team'
                    ? t(lang, 'modeTeam')
                    : m === 'arena'
                      ? t(lang, 'modeArena')
                      : t(lang, 'modeWorkflow')}
              </button>
            ))}
          </div>

          {projectPath && (
            <span class="status-chip accent" style={{ cursor: 'pointer' }} onClick={() => setProjectPath('')} title={projectPath}>
              # {projectOptions.find((o) => o.id === projectPath)?.label || projectPath.split('/').filter(Boolean).pop() || projectPath} ✕
            </span>
          )}
        </div>

        {mode === 'arena' && (
          <div class="arena-team-chips">
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t(lang, 'selectTeamsArena')}</span>
            {teams.length < 2 ? (
              <span style={{ fontSize: '12px', color: 'var(--warn)' }}>
                {lang === 'zh' ? '请先在「智能体与团队 → 团队」创建至少 2 个团队' : 'Create at least 2 teams first'}
              </span>
            ) : (
              teams.map((tm) => (
                <button
                  key={tm.id}
                  type="button"
                  class={`team-chip ${arenaTeamIds.includes(tm.id) ? 'selected' : ''}`}
                  onClick={() => toggleArenaTeam(tm.id)}
                >
                  {arenaTeamIds.includes(tm.id) ? '✓' : '+'} {tm.name}
                </button>
              ))
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          class="composer-input"
          rows={2}
          value={draft}
          onInput={(e) => setDraft((e.currentTarget as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              if (!e.metaKey && !e.ctrlKey && mentionState && mentionState.options.length > 0) return;
              e.preventDefault();
              handleSend();
            }
          }}
          placeholder={
            mode === 'workflow'
              ? (lang === 'zh'
                ? '工作流参数（可选）：留空使用默认参数；也可输入 JSON，如 {"node_id":"shanghai-vps","requested_action":"diagnose_only"}。运行将归属到当前会话（无会话则自动新建）。'
                : 'Workflow inputs (optional): leave blank for defaults, or enter JSON e.g. {"node_id":"shanghai-vps"}. Run is attached to the current or a new conversation.')
              : t(lang, 'composerPlaceholder')
          }
        />

        <div class="composer-toolbar">
          <div class="composer-selectors">
            {mode === 'agent' && agents.length === 0 && (
              <div class="status-chip" style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '8px 10px', marginBottom: '8px' }}>
                <span>{lang === 'zh' ? '当前没有启用的日常助手，日常对话已暂停。' : 'No enabled daily assistant available; chat is paused.'}</span>
                {onOpenAgentsManage && (
                  <button type="button" class="pill-btn primary" onClick={onOpenAgentsManage}>
                    {lang === 'zh' ? '前往日常 Agent 管理' : 'Manage assistants'}
                  </button>
                )}
              </div>
            )}
            {mode === 'agent' && (
              <select
                class="compact-select composer-agent-select"
                aria-label={t(lang, 'targetAgent')}
                value={selectedAgentId}
                onChange={(e) => onSelectAgent((e.currentTarget as HTMLSelectElement).value)}
              >
                {agents.length === 0 && <option value="coding/scout">coding/scout</option>}
                {agents.map((a) => (
                  <option key={a.id} value={a.id} disabled={a.effective_enabled === false} title={`${a.id}${a.description ? ` — ${a.description}` : ''}`}>
                    {chatAgentCompactLabel(a)}{a.effective_enabled === false ? ' · disabled' : ''}
                  </option>
                ))}
              </select>
            )}

            {mode === 'team' && (
              <select
                class="compact-select"
                aria-label={t(lang, 'modeTeam')}
                value={effectiveTeamId}
                onChange={(e) => setTeamId((e.currentTarget as HTMLSelectElement).value)}
              >
                {teams.length === 0 && <option value="">—</option>}
                {teams.map((tm) => (
                  <option key={tm.id} value={tm.id}>{tm.name} ({tm.mode})</option>
                ))}
              </select>
            )}

            {mode === 'workflow' && (
              <select
                class="compact-select"
                aria-label={t(lang, 'modeWorkflow')}
                value={effectiveWorkflowId}
                onChange={(e) => setWorkflowId((e.currentTarget as HTMLSelectElement).value)}
              >
                {workflows.length === 0 && <option value="">—</option>}
                {workflows.map((wf) => (
                  <option key={wf.workflowId} value={wf.workflowId}>
                    {wf.name || wf.workflowId} (v{wf.latestPublishedVersion ?? wf.latestVersion ?? '-'})
                  </option>
                ))}
              </select>
            )}

            {mode !== 'workflow' && (
              <select
                class="compact-select"
                aria-label={t(lang, 'targetNode')}
                value={selectedNodeId}
                onChange={(e) => onSelectNode((e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="auto">auto</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>{n.id}</option>
                ))}
              </select>
            )}

            <select
              class="compact-select"
              aria-label={t(lang, 'attachProject')}
              value={projectPath}
              onChange={(e) => setProjectPath((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">{t(lang, 'noProject')}</option>
              {projectOptions.map((o) => (
                <option key={o.projectId} value={o.id}># {o.label}</option>
              ))}
            </select>

            {mode !== 'workflow' && (
              <label
                style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                title={lang === 'zh' ? '允许本次对话在运行时调用其获准的子 Agent' : 'Allow runtime subagent delegation for this message'}
              >
                <input
                  type="checkbox"
                  data-allow-delegation="1"
                  checked={allowRuntimeDelegation}
                  onChange={(e) => setAllowRuntimeDelegation((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{lang === 'zh' ? '允许运行时委派' : 'Allow delegation'}</span>
              </label>
            )}
          </div>

          {sending && onCancelSending ? (
            <button
              type="button"
              class="pill-btn"
              data-cancel-sending
              style={{ borderColor: 'var(--err, #dc2626)', color: 'var(--err, #dc2626)' }}
              onClick={onCancelSending}
            >
              ■ {lang === 'zh' ? '停止' : 'Stop'}
            </button>
          ) : (
            <button
              type="button"
              class="pill-btn primary"
              disabled={!canSend}
              onClick={handleSend}
              title={lang === 'zh' ? 'Enter 发送 · Shift+Enter 换行' : 'Enter to send · Shift+Enter for newline'}
            >
              {sending
                ? t(lang, 'sending')
                : mode === 'workflow'
                  ? t(lang, 'launchWorkflow')
                  : t(lang, 'send')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
