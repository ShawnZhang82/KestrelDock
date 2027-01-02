import { useState } from 'preact/hooks';
import { api, type AgentConfigDetail, type McpServerSummary, type SharedSkillSummary } from '../../lib/api';
import { AgentAvatar } from '../../components/AgentAvatar';

const WORKSPACE_TOOL_POOL = [
  'read', 'ls', 'find', 'grep', 'write', 'edit',
  'office_read', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx',
];
const DIRECT_WRITE_TOOLS = new Set(['write', 'edit']);
const OFFICE_WRITE_TOOLS = new Set(['office_create_docx', 'office_create_xlsx', 'office_create_pptx']);

const PRESET_OPTIONS = [
  ['preset:owl', '🦉'], ['preset:fox', '🦊'], ['preset:sparkles', '✨'], ['preset:shield', '🛡️'],
  ['preset:robot', '🤖'], ['preset:cat', '🐱'], ['preset:dog', '🐶'], ['preset:panda', '🐼'],
  ['preset:rocket', '🚀'], ['preset:bulb', '💡'], ['preset:book', '📚'], ['preset:compass', '🧭'],
] as const;

const QUICK_EMOJIS = ['🦊', '🐼', '🦉', '🤖', '✨', '🛡️', '🚀', '📚'];

interface PersonaConfigSectionProps {
  v: {
    id: string;
    nickname: string;
    avatar: string;
    chat_pinned: boolean;
    description: string;
    soul: string;
    persona_overlay: string;
    reasoning_style: string;
    skills: string[];
    tools: string[];
    tools_mode: 'inherit' | 'custom';
    mcp_tools: Array<{ server: string; allow: string[] }>;
    mcp_tools_mode?: 'inherit' | 'custom' | 'none';
    data_policy: 'local_only' | 'cloud_allowed';
    persona_data_policy_override?: 'local_only' | 'cloud_allowed';
  };
  patch: (p: Partial<PersonaConfigSectionProps['v']> & Record<string, unknown>) => void;
  mode: 'assistant' | 'subagent';
  initial?: Partial<AgentConfigDetail> | null;
  currentRoleSoul: string;
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  roleBuiltinTools: string[];
  defaultToolsSelection: string[];
  effectiveWriteAccess: string;
  mcpDraft: Array<{ server: string; allowText: string }>;
  setMcpDraft: (next: Array<{ server: string; allowText: string }>) => void;
  focusText: string;
  setFocusText: (s: string) => void;
  onOpenSkillEditor: (skillId?: string) => void;
  onOpenMcpEditor: (serverId?: string) => void;
  zh: boolean;
}

function toggleItem(arr: string[], item: string, on: boolean): string[] {
  if (on) return arr.includes(item) ? arr : [...arr, item];
  return arr.filter((x) => x !== item);
}

export function PersonaConfigSection({
  v,
  patch,
  mode,
  initial,
  currentRoleSoul,
  skills,
  mcpServers,
  roleBuiltinTools,
  defaultToolsSelection,
  effectiveWriteAccess,
  mcpDraft,
  setMcpDraft,
  focusText,
  setFocusText,
  onOpenSkillEditor,
  onOpenMcpEditor,
  zh,
}: PersonaConfigSectionProps) {
  const [skillQuery, setSkillQuery] = useState('');
  const [mcpDiscovered, setMcpDiscovered] = useState<Record<string, string[]>>({});
  const [mcpBusy, setMcpBusy] = useState<Record<string, boolean>>({});
  const [localHint, setLocalHint] = useState<string | null>(null);

  const workspaceWriteAllowed = effectiveWriteAccess === 'workspace_direct' || effectiveWriteAccess === 'isolated_worktree';
  const artifactWriteAllowed = workspaceWriteAllowed || effectiveWriteAccess === 'artifacts_only';

  const previewName = v.nickname.trim() || (
    v.id === 'general-assistant'
      ? '通用助手'
      : v.id === 'coding-assistant'
        ? '编程助手'
        : v.id === 'office-assistant'
          ? '文档与数据助手'
          : v.id === 'ops-assistant'
            ? '运维管家'
            : v.description.trim() || v.id || '未命名 Agent'
  );
  const filteredSkills = skills.filter((s) => {
    const q = skillQuery.trim().toLowerCase();
    if (!q) return true;
    return `${s.id} ${s.name ?? ''} ${s.description ?? ''}`.toLowerCase().includes(q);
  });

  const boundMcpServers = new Set(mcpDraft.map((m) => m.server));
  const registeredMcpIds = new Set(mcpServers.map((s) => s.id));
  const orphanMcpBindings = mcpDraft.filter((m) => !registeredMcpIds.has(m.server));
  const policyWarningServers = (v.mcp_tools_mode ?? 'inherit') === 'custom'
    ? mcpDraft.filter((m) => {
        if (v.data_policy !== 'local_only') return false;
        const s = mcpServers.find((srv) => srv.id === m.server);
        return s ? (s.network_policy ?? 'local_only') !== 'local_only' : false;
      })
    : [];

  function toggleMcpServerBinding(serverId: string, enabled: boolean) {
    if (enabled) {
      const next = boundMcpServers.has(serverId)
        ? mcpDraft
        : [...mcpDraft, { server: serverId, allowText: '*' }];
      setMcpDraft(next);
      patch({ mcp_tools_mode: 'custom' });
      return;
    }
    const next = mcpDraft.filter((m) => m.server !== serverId);
    setMcpDraft(next);
    if (next.length === 0) {
      patch({ mcp_tools_mode: 'none' });
    }
  }

  async function discoverTools(serverId: string) {
    setMcpBusy((p) => ({ ...p, [serverId]: true }));
    setLocalHint(null);
    try {
      const res = (await api.testMcpServer(serverId)) as {
        ok?: boolean;
        tools?: Array<string | { name?: string }>;
        error?: string | { message?: string };
      };
      const names = (res.tools ?? [])
        .map((t) => (typeof t === 'string' ? t : t?.name ?? ''))
        .filter(Boolean);
      if (!res.ok && names.length === 0) {
        const msg = typeof res.error === 'string' ? res.error : res.error?.message;
        setLocalHint(`${zh ? '拉取工具失败' : 'Discovery failed'}: ${msg ?? serverId}`);
      } else {
        setMcpDiscovered((prev) => ({ ...prev, [serverId]: names }));
        if (names.length === 0) setLocalHint(`${zh ? '未发现可用工具' : 'No tools discovered'}: ${serverId}`);
      }
    } catch (err) {
      setLocalHint(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy((p) => ({ ...p, [serverId]: false }));
    }
  }

  const eff = initial?.effective;

  return (
    <div class="field-stack" style={{ marginTop: '12px' }}>
      {localHint && <div class="status-chip warn">{localHint}</div>}

      <section class="persona-identity-card">
        <div class="persona-identity-preview">
          <AgentAvatar avatar={v.avatar || undefined} agentId={v.id || 'agent'} size="lg" />
          <div class="persona-identity-preview-text">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <strong style={{ fontSize: '14px' }}>{previewName}</strong>
              <span class="status-chip" style={{ fontSize: '10.5px' }}>
                {mode === 'assistant' ? (zh ? '单聊与群聊身份预览' : 'Chat identity preview') : (zh ? '子 Agent 与群成员身份预览' : 'Subagent identity preview')}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>{v.description || (zh ? '职责简介将显示在这里' : 'Role summary preview')}</div>
          </div>
        </div>

        <div class="field-group" style={{ marginTop: '12px' }}>
          <span class="field-label">{zh ? '头像（Emoji、preset 预设或图片 URL）' : 'Avatar'}</span>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              class="field-input mono"
              style={{ flex: '1 1 240px' }}
              value={v.avatar}
              placeholder={zh ? '如 🦊 或 preset:fox 或 https://… 留空用默认图标' : 'Emoji, preset:fox, or URL'}
              onInput={(e) => patch({ avatar: (e.currentTarget as HTMLInputElement).value })}
            />
            {v.avatar && <button type="button" class="pill-btn" onClick={() => patch({ avatar: '' })}>{zh ? '清除' : 'Clear'}</button>}
          </div>
          <div class="persona-preset-grid" style={{ marginTop: '6px' }}>
            {PRESET_OPTIONS.map(([val, emoji]) => (
              <button
                key={val}
                type="button"
                class={`persona-preset-btn${v.avatar === val ? ' active' : ''}`}
                title={val}
                onClick={() => patch({ avatar: val })}
              >
                {emoji}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: '4px', marginTop: '6px', flexWrap: 'wrap' }}>
            {QUICK_EMOJIS.map((em) => (
              <button key={em} type="button" class="pill-btn" style={{ padding: '2px 8px' }} onClick={() => patch({ avatar: em })}>{em}</button>
            ))}
          </div>
        </div>

        <div class="agent-form-grid" style={{ marginTop: '10px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '昵称（会话树、标题与气泡显示）' : 'Nickname'}</span>
            <input
              class="field-input"
              maxLength={32}
              value={v.nickname}
              placeholder={zh ? '如：小 K（留空则回退简介或默认名）' : 'Nickname (max 32 chars)'}
              onInput={(e) => patch({ nickname: (e.currentTarget as HTMLInputElement).value })}
            />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '职责简介（擅长做什么）' : 'Role description'}</span>
            <input
              class="field-input"
              maxLength={512}
              value={v.description}
              placeholder={zh ? '描述这个 Agent 的职责与擅长领域' : 'What this Agent is good at'}
              onInput={(e) => patch({ description: (e.currentTarget as HTMLInputElement).value })}
            />
          </label>
        </div>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', marginTop: '10px', cursor: 'pointer' }} data-field="chat-pinned-row">
          <input
            type="checkbox"
            checked={v.chat_pinned}
            data-field="chat-pinned"
            style={{ marginTop: '3px' }}
            onChange={(e) => patch({ chat_pinned: (e.currentTarget as HTMLInputElement).checked })}
          />
          <span style={{ fontSize: '12.5px' }}>
            <strong>{zh ? '常驻对话框' : 'Pin to chat sidebar'}</strong>
            <span style={{ display: 'block', fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {zh
                ? '勾选后固定在首页左侧助手列表；取消勾选后收起到侧边栏底部「已隐藏/非常驻助手」分组，不影响群聊与任务调用。'
                : 'Pinned assistants stay in the chat sidebar; unpinned ones move to the collapsed section without affecting chats or tasks.'}
            </span>
          </span>
        </label>
      </section>

      <div class="field-group">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
          <span class="field-label">Soul {zh ? '人格指令' : 'Instructions'}</span>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span class={`status-chip ${v.soul.trim() ? 'accent' : ''}`}>
              {v.soul.trim() ? (zh ? '个人自定义（替代 Role SOUL）' : 'Custom Soul') : (zh ? '继承 Role SOUL' : 'Role SOUL inherited')}
            </span>
            <button type="button" class="pill-btn" onClick={() => patch({ soul: currentRoleSoul })}>{zh ? '从当前 Role SOUL 导入' : 'Import Role SOUL'}</button>
            <button type="button" class="pill-btn" onClick={() => patch({ soul: '' })}>{zh ? '清空恢复继承' : 'Clear'}</button>
          </div>
        </div>
        <textarea
          class="field-textarea"
          rows={7}
          maxLength={12000}
          value={v.soul}
          placeholder={zh ? '留空则继承所选 Role 的 SOUL.md；填写完整人格指令则作为该 Agent 的核心人格。' : 'Leave blank to inherit Role SOUL.md'}
          onInput={(e) => patch({ soul: (e.currentTarget as HTMLTextAreaElement).value })}
        />
        <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{v.soul.length}/12000</span>
      </div>

      <div class="field-group">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
          <span class="field-label">{zh ? `个人技能 Skills（${v.skills.length}/12）` : `Personal skills (${v.skills.length}/12)`}</span>
          <button type="button" class="pill-btn" onClick={() => onOpenSkillEditor()}>+ {zh ? '新建 / 管理 Skill' : 'New / manage Skill'}</button>
        </div>
        <input
          class="field-input"
          placeholder={zh ? '搜索技能名称或描述…' : 'Filter skills…'}
          value={skillQuery}
          onInput={(e) => setSkillQuery((e.currentTarget as HTMLInputElement).value)}
          style={{ marginBottom: '6px' }}
        />
        <div class="skill-pick-list" style={{ maxHeight: '200px', overflowY: 'auto' }}>
          {filteredSkills.map((s) => {
            const checked = v.skills.includes(s.id);
            return (
              <div key={s.id} class="skill-pick-row">
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && v.skills.length >= 12}
                    onChange={(e) => patch({ skills: toggleItem(v.skills, s.id, (e.currentTarget as HTMLInputElement).checked) })}
                  />
                  <span class="mono" style={{ fontSize: '12px' }}>{s.id}</span>
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.description ?? ''}
                    {s.required_tools && s.required_tools.length > 0 ? ` [需工具: ${s.required_tools.join(', ')}]` : ''}
                  </span>
                </label>
                <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => onOpenSkillEditor(s.id)}>{zh ? '查看/编辑' : 'Edit'}</button>
              </div>
            );
          })}
        </div>
        <span style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {zh ? '技能所需工具必须已包含在个人工具或 Role 工具中，保存时校验，不会自动扩权。' : 'Skill required_tools must already be granted; never auto-expanded on save.'}
        </span>
      </div>

      <div class="field-group">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
          <span class="field-label">MCP {zh ? '外部工具' : 'tools'}</span>
          <button type="button" class="pill-btn" onClick={() => onOpenMcpEditor()}>+ {zh ? '新增 / 管理 MCP Server' : 'New / manage MCP'}</button>
        </div>
        <span style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '6px' }}>
          {zh
            ? '直接勾选全局已注册的 MCP Server 即可授权给当前 Agent，无需修改底层 Role 蓝图；外网 MCP 仍受 data_policy 安全约束。'
            : 'Toggle registered MCP servers directly on this Agent without editing Role blueprints; data_policy guardrails still apply.'}
        </span>
        <label class="field-group" style={{ marginBottom: '8px' }}>
          <span class="field-label">{zh ? 'MCP 授权模式' : 'MCP binding mode'}</span>
          <select class="field-select" data-field="mcp-tools-mode" value={v.mcp_tools_mode ?? 'inherit'} onChange={(e) => patch({ mcp_tools_mode: (e.currentTarget as HTMLSelectElement).value as 'inherit' | 'custom' | 'none' })}>
            <option value="custom">{zh ? '自主选择 MCP 工具（推荐）' : 'Custom MCP servers (recommended)'}</option>
            <option value="inherit">{zh ? '跟随底层 Role 默认模板' : 'Follow Role default template'}</option>
            <option value="none">{zh ? '禁用所有外部 MCP' : 'Disable all external MCP'}</option>
          </select>
        </label>

        {mcpServers.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '8px 10px', border: '1px dashed var(--border-subtle)', borderRadius: '8px' }}>
            {zh
              ? '尚未注册任何 MCP Server。点击右上角「+ 新增 / 管理 MCP Server」完成注册后，即可在此直接勾选绑定。'
              : 'No MCP servers registered yet. Click "+ New / manage MCP" above to register one and bind it here.'}
          </div>
        ) : (
          <div data-mcp-server-checklist style={{ display: 'grid', gap: '6px' }}>
            {mcpServers.map((s) => {
              const isCustomMode = (v.mcp_tools_mode ?? 'inherit') === 'custom';
              const draftIdx = mcpDraft.findIndex((m) => m.server === s.id);
              const checked = isCustomMode && draftIdx >= 0;
              const isEgress = (s.network_policy ?? 'local_only') !== 'local_only';
              const isDisabled = s.enabled === false;
              return (
                <div
                  key={s.id}
                  data-mcp-server-card={s.id}
                  style={{
                    border: `1px solid ${checked ? 'var(--accent)' : 'var(--border-subtle)'}`,
                    borderRadius: '8px',
                    padding: '8px 10px',
                    background: checked ? 'color-mix(in srgb, var(--accent) 6%, transparent)' : 'transparent',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 200px', cursor: isDisabled && !checked ? 'not-allowed' : 'pointer', minWidth: 0 }}>
                      <input
                        type="checkbox"
                        data-mcp-server-toggle={s.id}
                        checked={checked}
                        disabled={isDisabled && !checked}
                        onChange={(e) => toggleMcpServerBinding(s.id, (e.currentTarget as HTMLInputElement).checked)}
                      />
                      <span class="mono" style={{ fontWeight: 600, fontSize: '12.5px' }}>{s.id}</span>
                      <span class={`status-chip ${isEgress ? 'warn' : ''}`} style={{ fontSize: '10.5px' }}>
                        {isEgress ? (zh ? '联网 egress' : 'egress') : (zh ? '仅本地' : 'local')}
                      </span>
                      {isDisabled && (
                        <span class="status-chip" style={{ fontSize: '10.5px', color: 'var(--err)' }}>
                          {zh ? '已禁用' : 'disabled'}
                        </span>
                      )}
                    </label>
                    <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => onOpenMcpEditor(s.id)}>
                      {zh ? '配置 Server' : 'Edit server'}
                    </button>
                  </div>
                  {checked && draftIdx >= 0 && (
                    <div style={{ marginTop: '8px', paddingLeft: '22px' }}>
                      <div class="mcp-binding-row">
                        <input
                          class="field-input mono"
                          style={{ flex: '1 1 200px' }}
                          aria-label={zh ? `${s.id} 允许的工具列表` : `Allowed tools for ${s.id}`}
                          value={mcpDraft[draftIdx]!.allowText}
                          onInput={(e) => {
                            const text = (e.currentTarget as HTMLInputElement).value;
                            setMcpDraft(mcpDraft.map((x, i) => i === draftIdx ? { ...x, allowText: text } : x));
                          }}
                          placeholder="*"
                        />
                        <button
                          type="button"
                          class="pill-btn"
                          disabled={Boolean(mcpBusy[s.id])}
                          onClick={() => void discoverTools(s.id)}
                        >
                          {mcpBusy[s.id] ? '…' : (zh ? '发现工具' : 'Discover')}
                        </button>
                      </div>
                      {(mcpDiscovered[s.id]?.length ?? 0) > 0 && (
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px', fontSize: '11.5px' }}>
                          <span style={{ color: 'var(--text-muted)' }}>{zh ? `发现 ${mcpDiscovered[s.id]!.length} 个工具` : `${mcpDiscovered[s.id]!.length} tools`}</span>
                          <button
                            type="button"
                            class="pill-btn"
                            style={{ fontSize: '11px' }}
                            onClick={() => setMcpDraft(mcpDraft.map((x, i) => i === draftIdx ? { ...x, allowText: mcpDiscovered[s.id]!.join(', ') } : x))}
                          >
                            {zh ? '填入全部工具名' : 'Fill all'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {(v.mcp_tools_mode ?? 'inherit') === 'custom' && orphanMcpBindings.length > 0 && (
          <div style={{ marginTop: '6px', display: 'grid', gap: '4px' }}>
            {orphanMcpBindings.map((m) => (
              <div key={m.server} class="mcp-binding-row">
                <span class="mono" style={{ fontWeight: 600, color: 'var(--err)' }}>{m.server}</span>
                <span style={{ fontSize: '11.5px', color: 'var(--text-muted)', flex: 1 }}>
                  {zh ? '该 MCP Server 当前未在全局池中注册' : 'Not registered in MCP pool'}
                </span>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => toggleMcpServerBinding(m.server, false)}>✕</button>
              </div>
            ))}
          </div>
        )}

        {policyWarningServers.length > 0 && (
          <div
            role="status"
            aria-live="polite"
            data-mcp-policy-warning
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              flexWrap: 'wrap',
              marginTop: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid var(--err)',
              fontSize: '12px',
              color: 'var(--err)',
            }}
          >
            <span>
              {zh
                ? `当前助手数据策略为仅本地（local_only），外网 MCP（${policyWarningServers.map((m) => m.server).join(', ')}）需切换为允许云端后才能保存。`
                : `Current data_policy is local_only; switch to cloud_allowed to bind egress MCP (${policyWarningServers.map((m) => m.server).join(', ')}).`}
            </span>
            <button
              type="button"
              class="pill-btn primary"
              data-switch-cloud-allowed
              onClick={() => patch({ data_policy: 'cloud_allowed', persona_data_policy_override: 'cloud_allowed' })}
            >
              {zh ? '一键切换为允许云端 (cloud_allowed)' : 'Switch to cloud_allowed'}
            </button>
          </div>
        )}
      </div>

      {/* Layer 2: Fine-tuning & Builtin Workspace Tool Ceiling (collapsed by default) */}
      <details class="advanced-config-disclosure" data-agent-persona-advanced>
        <summary class="advanced-config-summary">
          <span>⚙ {zh ? '高级人设与内置工具微调（语气补充 / 思维风格 / 内置工具裁剪）' : 'Advanced Persona & Built-in Tool Fine-Tuning'}</span>
          {(Boolean(v.persona_overlay.trim()) || Boolean(v.reasoning_style) || Boolean(focusText.trim()) || v.tools_mode === 'custom') && (
            <span class="status-chip accent" style={{ fontSize: '10.5px' }}>{zh ? '已自定义' : 'Customized'}</span>
          )}
        </summary>
        <div class="field-stack" style={{ marginTop: '12px', gap: '12px' }}>
          <div class="field-group">
            <span class="field-label">{zh ? '语气与表达补充（persona_overlay）' : 'Tone & style supplement (persona_overlay)'}</span>
            <textarea
              class="field-textarea"
              rows={3}
              maxLength={2000}
              value={v.persona_overlay}
              placeholder={zh ? '例如：说话温和简洁，先给结论再解释；不使用emoji。' : 'Optional tone and expression preferences'}
              onInput={(e) => patch({ persona_overlay: (e.currentTarget as HTMLTextAreaElement).value })}
            />
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {zh ? `在 Soul 之上补充口吻与风格（${v.persona_overlay.length}/2000），不会扩大工具或数据权限。` : 'Layers tone/style atop Soul; never widens permissions.'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
            <label class="field-group" style={{ flex: '1 1 200px' }}>
              <span class="field-label">{zh ? '思维风格 reasoning_style' : 'Reasoning style'}</span>
              <select class="field-select" value={v.reasoning_style} onChange={(e) => patch({ reasoning_style: (e.currentTarget as HTMLSelectElement).value })}>
                <option value="">{zh ? '默认' : 'Default'}</option>
                <option value="balanced">balanced</option>
                <option value="exploratory">exploratory</option>
                <option value="conservative">conservative</option>
                <option value="adversarial">adversarial</option>
              </select>
            </label>
            <label class="field-group" style={{ flex: '2 1 260px' }}>
              <span class="field-label">{zh ? '专注领域 focus_bias（逗号分隔，最多 8 个）' : 'Focus bias tags'}</span>
              <input class="field-input" value={focusText} placeholder="security, concurrency" onInput={(e) => setFocusText((e.currentTarget as HTMLInputElement).value)} />
            </label>
          </div>

          <div class="field-group" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
            <span class="field-label" style={{ fontWeight: 600 }}>{zh ? '个人工具（内置工作区工具裁剪）' : 'Personal builtin tools'}</span>
            <label class="field-group" style={{ maxWidth: 420, marginTop: '4px' }}>
              <select
                class="field-select"
                data-field="builtin-tools-mode"
                value={v.tools_mode}
                onChange={(e) => {
                  const nextMode = (e.currentTarget as HTMLSelectElement).value as 'inherit' | 'custom';
                  if (nextMode === 'custom') {
                    patch({ tools_mode: 'custom', tools: [...defaultToolsSelection] });
                  } else {
                    patch({ tools_mode: 'inherit' });
                  }
                }}
              >
                <option value="inherit">{zh ? '跟随 Role 默认工具集（推荐）' : 'Inherit Role default tools'}</option>
                <option value="custom">{zh ? '自定义工具子集（在上限内选配）' : 'Custom tool subset'}</option>
              </select>
            </label>
            {v.tools_mode === 'custom' && (
              <div class="field-stack" style={{ gap: '8px', marginTop: '6px' }}>
                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>{zh ? '角色基础工具' : 'Role baseline tools'}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  {roleBuiltinTools.map((tool) => {
                    const disabled = DIRECT_WRITE_TOOLS.has(tool) ? !workspaceWriteAllowed : OFFICE_WRITE_TOOLS.has(tool) ? !artifactWriteAllowed : false;
                    return (
                      <label key={tool} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center', opacity: disabled ? 0.5 : 1 }}>
                        <input
                          type="checkbox"
                          data-extra-tool={tool}
                          disabled={disabled}
                          checked={v.tools.includes(tool)}
                          onChange={(e) => patch({ tools: toggleItem(v.tools, tool, (e.currentTarget as HTMLInputElement).checked) })}
                        />
                        <span class="mono">{tool}</span>
                      </label>
                    );
                  })}
                  {roleBuiltinTools.length === 0 && <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '当前 Role 未声明基础工具' : 'No baseline tools declared'}</span>}
                </div>
                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>{zh ? '附加工作区与办公工具' : 'Workspace & office tools'}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  {WORKSPACE_TOOL_POOL.map((tool) => {
                    const disabled = DIRECT_WRITE_TOOLS.has(tool) ? !workspaceWriteAllowed : OFFICE_WRITE_TOOLS.has(tool) ? !artifactWriteAllowed : false;
                    return (
                      <label key={tool} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center', opacity: disabled ? 0.5 : 1 }} title={disabled ? (zh ? `当前 write_access (${effectiveWriteAccess}) 下不可写` : 'Disabled by write policy') : tool}>
                        <input
                          type="checkbox"
                          data-extra-tool={tool}
                          disabled={disabled}
                          checked={v.tools.includes(tool)}
                          onChange={(e) => patch({ tools: toggleItem(v.tools, tool, (e.currentTarget as HTMLInputElement).checked) })}
                        />
                        <span>{tool}{disabled ? (zh ? '（禁写）' : ' (ro)') : ''}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {zh ? '跨节点远端执行时，工具挂载与写权限以目标节点的 Role / 沙箱策略为准。' : 'Remote node execution enforces the target node local Role/sandbox policy.'}
            </span>
          </div>
        </div>
      </details>

      {eff && (
        <details class="field-group" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px' }}>
          <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--text-secondary)' }}>
            {zh ? `上次保存的生效预览（内置工具 ${eff.builtin_tools.length} · 技能 ${eff.skills.length} · MCP ${eff.mcp_tools.length}）` : 'Saved effective configuration preview'}
          </summary>
          <div style={{ fontSize: '11.5px', marginTop: '6px', display: 'grid', gap: '4px' }}>
            <div><strong>Soul:</strong> {eff.soul_source} · <code>{eff.builtin_tools.join(', ') || '（无内置工具）'}</code></div>
            {eff.mcp_tools.length > 0 && <div><strong>MCP:</strong> {eff.mcp_tools.map((m) => `${m.server}(${m.allow.join(',')})`).join('；')}</div>}
            {eff.warnings.length > 0 && (
              <div style={{ color: 'var(--warn, #b45309)' }}>
                {zh ? '提示：' : 'Warnings: '}{eff.warnings.join('；')}
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}
