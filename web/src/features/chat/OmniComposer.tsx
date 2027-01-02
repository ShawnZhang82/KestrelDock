import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  AgentSummary,
  ChatInputAttachmentPayload,
  NodeSummary,
  ProjectSummary,
  TeamSummary,
  WorkflowCatalogSummary,
} from '../../lib/api';
import { type Lang, t } from '../../lib/i18n';
import { buildComposerProjectOptions, chatAgentCompactLabel } from '../../lib/domain-normalizers';
import { normalizeReasoningModeSetting } from '../../lib/subagent-cards';
import { collectGroupMentionIds } from './group-chat-model';

export type ComposerMode = 'agent' | 'team' | 'arena' | 'workflow';

const MAX_COMPOSER_ATTACHMENTS = 5;
const MAX_COMPOSER_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const COMPOSER_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.docx,.xlsx,.pptx,.txt,.md,.csv,.tsv,.json,.yaml,.yml,.log,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sh,.sql,.html,.css,.xml,.toml,.diff,.patch';

interface PendingComposerAttachment extends ChatInputAttachmentPayload {
  id: string;
  sizeBytes: number;
  isImage: boolean;
  previewUrl?: string;
}

export interface OmniSubmitPayload {
  mode: ComposerMode;
  text: string;
  attachments?: ChatInputAttachmentPayload[];
  agentId: string;
  teamId: string;
  arenaTeamIds: string[];
  workflowId: string;
  nodeId: string;
  workspace?: string;
  allowRuntimeDelegation: boolean;
  mentionMemberIds?: string[];
  reasoningMode?: 'off' | 'low' | 'medium' | 'high';
}

interface OmniComposerProps {
  lang: Lang;
  uiMode?: 'simple' | 'pro';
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
  prefillRequest?: { nonce: number; text: string } | null;
}

interface MentionOption {
  id: string;
  kind: 'workflow' | 'project' | 'group_member';
  label: string;
  sub: string;
}

export function OmniComposer({
  lang,
  uiMode = 'pro',
  agents,
  teams,
  workflows,
  projects,
  nodes,
  selectedAgentId,
  selectedNodeId,
  sending,
  onCancelSending,
  onSelectNode,
  onSubmit,
  onOpenAgentsManage,
  mode,
  teamId,
  arenaTeamIds,
  onArenaTeamsChange,
  groupMembers = [],
  prefillRequest = null,
}: OmniComposerProps) {
  const zh = lang === 'zh';
  const [draft, setDraft] = useState('');
  const [workflowActive, setWorkflowActive] = useState(false);
  const [workflowId, setWorkflowId] = useState<string>('');
  const [projectPath, setProjectPath] = useState<string>('');
  const [allowRuntimeDelegation, setAllowRuntimeDelegation] = useState(false);
  const [reasoningSetting, setReasoningSetting] = useState<string>(() =>
    normalizeReasoningModeSetting(typeof localStorage !== 'undefined' ? localStorage.getItem('kdk_composer_reasoning_mode') : null),
  );
  const [attachments, setAttachments] = useState<PendingComposerAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function readFileToPendingAttachment(file: File): Promise<PendingComposerAttachment> {
    return new Promise((resolve, reject) => {
      if (file.size > MAX_COMPOSER_ATTACHMENT_BYTES) {
        reject(new Error(zh ? `附件「${file.name}」超过 4 MB 上限` : `Attachment "${file.name}" exceeds 4 MB limit`));
        return;
      }
      if (file.size === 0) {
        reject(new Error(zh ? `附件「${file.name}」为空文件` : `Attachment "${file.name}" is empty`));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error(zh ? `读取附件失败：${file.name}` : `Failed to read ${file.name}`));
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const comma = result.indexOf(',');
        const dataBase64 = comma >= 0 ? result.slice(comma + 1) : result;
        const mimeType = file.type || 'application/octet-stream';
        const isImage = mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
        resolve({
          id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || `pasted-image-${Date.now().toString(36)}.png`,
          mimeType,
          sizeBytes: file.size,
          dataBase64,
          isImage,
          ...(isImage && result.startsWith('data:image/') ? { previewUrl: result } : {}),
        });
      };
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(fileList: readonly File[]) {
    if (fileList.length === 0) return;
    setAttachError(null);
    const remaining = MAX_COMPOSER_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setAttachError(zh ? `单条消息最多附加 ${MAX_COMPOSER_ATTACHMENTS} 个文件` : `At most ${MAX_COMPOSER_ATTACHMENTS} attachments per message`);
      return;
    }
    const picked = fileList.slice(0, remaining);
    const loaded: PendingComposerAttachment[] = [];
    for (const f of picked) {
      try {
        loaded.push(await readFileToPendingAttachment(f));
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : String(err));
      }
    }
    if (loaded.length > 0) {
      setAttachments((prev) => [...prev, ...loaded].slice(0, MAX_COMPOSER_ATTACHMENTS));
    }
  }

  useEffect(() => {
    if (!prefillRequest || !prefillRequest.text) return;
    setWorkflowActive(false);
    setDraft(prefillRequest.text);
    const el = textareaRef.current;
    if (el) {
      el.focus();
      const end = prefillRequest.text.length;
      try { el.setSelectionRange(end, end); } catch { /* ignore unsupported selection */ }
    }
  }, [prefillRequest]);

  const effectiveMode: ComposerMode = workflowActive ? 'workflow' : mode;
  const effectiveTeamId = teamId || teams[0]?.id || '';
  const effectiveWorkflowId = workflowId || workflows[0]?.workflowId || '';
  const projectOptions = useMemo(() => buildComposerProjectOptions(projects), [projects]);
  const activeAgent = useMemo(() => agents.find((a) => a.id === selectedAgentId), [agents, selectedAgentId]);
  const activeTeam = useMemo(() => teams.find((tm) => tm.id === effectiveTeamId), [teams, effectiveTeamId]);

  // Detect trailing @ (in group chat), / (workflows), or # (projects)
  const mentionState = useMemo(() => {
    const m = /(?:^|\s)([@/#])([^\s]*)$/.exec(draft);
    if (!m?.[1]) return null;
    const trigger = m[1];
    const q = (m[2] ?? '').toLowerCase();
    const options: MentionOption[] = [];
    if (trigger === '@') {
      if (effectiveMode === 'team' && groupMembers.length > 0) {
        for (const gm of groupMembers) {
          if (`${gm.label} ${gm.memberKey}`.toLowerCase().includes(q)) {
            options.push({ id: gm.memberKey, kind: 'group_member', label: gm.label, sub: zh ? '群成员' : 'Member' });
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
  }, [draft, projectOptions, workflows, groupMembers, effectiveMode, zh]);

  function applyMention(opt: MentionOption) {
    if (opt.kind === 'group_member') {
      setDraft((prev) => `${prev.replace(/(?:^|\s)[@/#][^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : ''))}@${opt.label} `);
      textareaRef.current?.focus();
      return;
    }
    setDraft((prev) => prev.replace(/(?:^|\s)[@/#][^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : '')));
    if (opt.kind === 'workflow') {
      setWorkflowId(opt.id);
      setWorkflowActive(true);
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
    (effectiveMode === 'workflow' || draft.trim().length > 0 || attachments.length > 0) &&
    (effectiveMode !== 'arena' || arenaTeamIds.length >= 2) &&
    (effectiveMode !== 'team' || Boolean(effectiveTeamId)) &&
    (effectiveMode !== 'workflow' || Boolean(effectiveWorkflowId)) &&
    (effectiveMode !== 'agent' || agents.some((agent) => agent.id === selectedAgentId && agent.effective_enabled !== false));

  function handleSend() {
    if (!canSend) return;
    const rawText = draft.trim();
    const text = rawText || (attachments.length > 0 ? (zh ? '请查看并分析我附加的内容。' : 'Please inspect and analyze the attached content.') : '');
    const submitMode = effectiveMode;
    const submitAttachments: ChatInputAttachmentPayload[] | undefined =
      attachments.length > 0
        ? attachments.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
        : undefined;
    setDraft('');
    setAttachments([]);
    setAttachError(null);
    if (workflowActive) setWorkflowActive(false);
    onSubmit({
      mode: submitMode,
      text,
      ...(submitAttachments ? { attachments: submitAttachments } : {}),
      agentId: selectedAgentId || agents[0]?.id || '',
      teamId: effectiveTeamId,
      arenaTeamIds,
      workflowId: effectiveWorkflowId,
      nodeId: selectedNodeId,
      ...(projectPath ? { workspace: projectPath } : {}),
      allowRuntimeDelegation,
      ...(reasoningSetting ? { reasoningMode: reasoningSetting as 'off' | 'low' | 'medium' | 'high' } : {}),
      ...(submitMode === 'team' ? { mentionMemberIds: collectGroupMentionIds(text, groupMembers) } : {}),
    });
  }

  const placeholder = effectiveMode === 'workflow'
    ? (zh
      ? '工作流参数（可选）：留空使用默认参数；或输入 JSON，如 {"node_id":"shanghai-vps"}。运行结果会直接回写当前会话。'
      : 'Workflow inputs (optional JSON or blank for defaults). Run attaches to this conversation.')
    : effectiveMode === 'team'
      ? (zh
        ? `向「${activeTeam?.name || '群聊'}」发送消息… 输入 @ 点名成员，# 挂载项目，Enter 发送`
        : `Message "${activeTeam?.name || 'group'}"… Use @ to mention members, # for project, Enter to send`)
      : effectiveMode === 'arena'
        ? (zh ? '输入多团队竞技场评测题目，Enter 发起对比…' : 'Enter Arena prompt for selected teams…')
        : (zh
          ? `向「${activeAgent ? chatAgentCompactLabel(activeAgent) : 'Agent'}」发送消息… 输入 / 运行工作流，# 挂载项目，Enter 发送`
          : `Message ${activeAgent ? chatAgentCompactLabel(activeAgent) : 'Agent'}… Use / for workflows, # for project, Enter to send`);

  return (
    <div class="composer-dock">
      <div
        class="composer-box"
        data-tour="composer"
        data-composer-drag-active={dragActive ? '1' : undefined}
        style={{
          position: 'relative',
          ...(dragActive ? { outline: '2px dashed var(--accent, #2563eb)', outlineOffset: '2px' } : {}),
        }}
        onDragOver={(e) => {
          if (effectiveMode === 'workflow') return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={() => { if (dragActive) setDragActive(false); }}
        onDrop={(e) => {
          if (effectiveMode === 'workflow') return;
          e.preventDefault();
          setDragActive(false);
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (files.length > 0) void addFiles(files);
        }}
      >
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

        {workflowActive && (
          <div class="workflow-composer-bar" data-workflow-composer-bar>
            <span class="status-chip accent" style={{ fontSize: '11.5px' }}>⚡ {zh ? '触发工作流' : 'Launch Workflow'}</span>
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
            <button
              type="button"
              class="pill-btn"
              style={{ marginLeft: 'auto', fontSize: '11.5px' }}
              onClick={() => setWorkflowActive(false)}
            >
              ✕ {zh ? '返回对话' : 'Back to chat'}
            </button>
          </div>
        )}

        {effectiveMode === 'arena' && (
          <div class="arena-team-chips">
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{t(lang, 'selectTeamsArena')}</span>
            {teams.length < 2 ? (
              <span style={{ fontSize: '12px', color: 'var(--warn)' }}>
                {zh ? '请先创建至少 2 个团队/群聊' : 'Create at least 2 teams first'}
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

        {projectPath && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span class="status-chip accent" style={{ cursor: 'pointer' }} onClick={() => setProjectPath('')} title={projectPath}>
              # {projectOptions.find((o) => o.id === projectPath)?.label || projectPath.split('/').filter(Boolean).pop() || projectPath} ✕
            </span>
          </div>
        )}

        {effectiveMode === 'agent' && agents.length === 0 && (
          <div class="status-chip" style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '8px 10px' }}>
            <span>{zh ? '当前没有启用的日常助手，日常对话已暂停。' : 'No enabled daily assistant available; chat is paused.'}</span>
            {onOpenAgentsManage && (
              <button type="button" class="pill-btn primary" onClick={onOpenAgentsManage}>
                {zh ? '前往日常 Agent 管理' : 'Manage assistants'}
              </button>
            )}
          </div>
        )}

        {attachments.length > 0 && (
          <div
            data-composer-attachments
            style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '4px' }}
          >
            {attachments.map((att) => (
              <span
                key={att.id}
                class="status-chip"
                data-composer-attachment={att.name}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 8px', fontSize: '11.5px' }}
              >
                {att.isImage && att.previewUrl ? (
                  <img
                    src={att.previewUrl}
                    alt={att.name}
                    style={{ width: '20px', height: '20px', objectFit: 'cover', borderRadius: '4px' }}
                  />
                ) : (
                  <span aria-hidden="true">{att.isImage ? '🖼' : '📄'}</span>
                )}
                <span style={{ maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</span>
                <span class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                  {att.sizeBytes >= 1024 ? `${Math.round(att.sizeBytes / 1024)}KB` : `${att.sizeBytes}B`}
                </span>
                <button
                  type="button"
                  aria-label={zh ? `移除附件 ${att.name}` : `Remove attachment ${att.name}`}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 2px', color: 'inherit', fontSize: '11px' }}
                  onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}

        {attachError && (
          <div class="status-chip" role="alert" style={{ color: 'var(--err)', fontSize: '11.5px', marginBottom: '4px' }}>
            {attachError}
          </div>
        )}

        <textarea
          ref={textareaRef}
          class="composer-input"
          rows={2}
          value={draft}
          onInput={(e) => setDraft((e.currentTarget as HTMLTextAreaElement).value)}
          onPaste={(e) => {
            if (effectiveMode === 'workflow') return;
            const items = Array.from(e.clipboardData?.items ?? []);
            const pastedFiles: File[] = [];
            for (const item of items) {
              if (item.kind === 'file') {
                const f = item.getAsFile();
                if (f) pastedFiles.push(f);
              }
            }
            if (pastedFiles.length > 0) {
              e.preventDefault();
              void addFiles(pastedFiles);
            }
          }}
          onKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              if (!e.metaKey && !e.ctrlKey && mentionState && mentionState.options.length > 0) return;
              e.preventDefault();
              handleSend();
            }
          }}
          placeholder={placeholder}
        />

        <div class="composer-toolbar">
          <div class="composer-selectors">
            {effectiveMode !== 'workflow' && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={COMPOSER_ACCEPT}
                  style={{ display: 'none' }}
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={(e) => {
                    const inputEl = e.currentTarget as HTMLInputElement;
                    const files = Array.from(inputEl.files ?? []);
                    inputEl.value = '';
                    if (files.length > 0) void addFiles(files);
                  }}
                />
                <button
                  type="button"
                  class="pill-btn"
                  data-composer-attach-btn
                  style={{ fontSize: '12px', padding: '4px 9px' }}
                  title={zh ? '附加图片、Word/Excel/PPT 或代码/日志文件（也支持直接粘贴截图或拖拽到此）' : 'Attach images, Office docs, or code/logs (or paste/drop directly)'}
                  onClick={() => fileInputRef.current?.click()}
                >
                  📎 {zh ? '附件' : 'Attach'}{attachments.length > 0 ? ` (${attachments.length})` : ''}
                </button>
              </>
            )}
            {mode === 'agent' && workflows.length > 0 && (
              <button
                type="button"
                class={`pill-btn ${workflowActive ? 'primary' : ''}`}
                data-toggle-workflow-launcher
                style={{ fontSize: '12px', padding: '4px 9px' }}
                onClick={() => setWorkflowActive((v) => !v)}
                title={zh ? '在当前会话中触发工作流（也可直接输入 /）' : 'Launch a workflow in this chat (or type /)'}
              >
                ⚡ {zh ? '工作流' : 'Workflow'}
              </button>
            )}

            {effectiveMode !== 'workflow' && nodes.length > 1 && (
              <select
                class="compact-select"
                aria-label={t(lang, 'targetNode')}
                value={selectedNodeId}
                onChange={(e) => onSelectNode((e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="auto">{zh ? '节点: auto' : 'Node: auto'}</option>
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

            {effectiveMode === 'agent' && uiMode === 'pro' && (
              <>
                <label
                  style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  title={zh ? '允许本次对话在运行时调用其获准的专业子助手' : 'Allow runtime subagent delegation for this message'}
                >
                  <input
                    type="checkbox"
                    data-allow-delegation="1"
                    checked={allowRuntimeDelegation}
                    onChange={(e) => setAllowRuntimeDelegation((e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>{zh ? '允许委派' : 'Allow delegation'}</span>
                </label>

                <select
                  class="compact-select"
                  data-reasoning-mode-select
                  aria-label={zh ? '思考深度' : 'Reasoning depth'}
                  title={zh ? '本次消息的思考深度（主要作用于本地推理模型；选择会记住）' : 'Reasoning depth for this message (mainly local reasoning models; remembered)'}
                  value={reasoningSetting}
                  onChange={(e) => {
                    const v = normalizeReasoningModeSetting((e.currentTarget as HTMLSelectElement).value);
                    setReasoningSetting(v);
                    try { localStorage.setItem('kdk_composer_reasoning_mode', v); } catch { /* ignore storage errors */ }
                  }}
                >
                  <option value="">{zh ? '思考：默认' : 'Thinking: Default'}</option>
                  <option value="off">{zh ? '思考：关闭' : 'Thinking: Off'}</option>
                  <option value="low">{zh ? '思考：轻量' : 'Thinking: Low'}</option>
                  <option value="medium">{zh ? '思考：均衡' : 'Thinking: Medium'}</option>
                  <option value="high">{zh ? '思考：深度' : 'Thinking: High'}</option>
                </select>
              </>
            )}

            {effectiveMode === 'agent' && uiMode === 'simple' && (
              <details class="composer-more-options" data-composer-simple-options>
                <summary class="pill-btn" style={{ fontSize: '12px', padding: '4px 9px', listStyle: 'none', cursor: 'pointer' }}>
                  ⚙ {zh ? '选项' : 'Options'}
                  {(allowRuntimeDelegation || reasoningSetting) ? ' •' : ''}
                </summary>
                <div class="composer-more-popover">
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' }}
                    title={zh ? '允许助手在复杂任务中自动调用专业子助手协助' : 'Allow assistant to call specialist subagents when needed'}
                  >
                    <input
                      type="checkbox"
                      data-allow-delegation="1"
                      checked={allowRuntimeDelegation}
                      onChange={(e) => setAllowRuntimeDelegation((e.currentTarget as HTMLInputElement).checked)}
                    />
                    <span>{zh ? '允许调用专业子助手' : 'Allow specialist subagents'}</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', fontSize: '12px' }}>
                    <span>{zh ? '思考深度' : 'Thinking'}</span>
                    <select
                      class="compact-select"
                      data-reasoning-mode-select
                      aria-label={zh ? '思考深度' : 'Reasoning depth'}
                      value={reasoningSetting}
                      onChange={(e) => {
                        const v = normalizeReasoningModeSetting((e.currentTarget as HTMLSelectElement).value);
                        setReasoningSetting(v);
                        try { localStorage.setItem('kdk_composer_reasoning_mode', v); } catch { /* ignore storage errors */ }
                      }}
                    >
                      <option value="">{zh ? '默认' : 'Default'}</option>
                      <option value="off">{zh ? '关闭' : 'Off'}</option>
                      <option value="low">{zh ? '轻量' : 'Low'}</option>
                      <option value="medium">{zh ? '均衡' : 'Medium'}</option>
                      <option value="high">{zh ? '深度' : 'High'}</option>
                    </select>
                  </label>
                </div>
              </details>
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
              ■ {zh ? '停止' : 'Stop'}
            </button>
          ) : (
            <button
              type="button"
              class="pill-btn primary"
              disabled={!canSend}
              onClick={handleSend}
              title={zh ? 'Enter 发送 · Shift+Enter 换行' : 'Enter to send · Shift+Enter for newline'}
            >
              {sending
                ? t(lang, 'sending')
                : effectiveMode === 'workflow'
                  ? t(lang, 'launchWorkflow')
                  : t(lang, 'send')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
