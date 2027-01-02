import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type AgentConfigDetail,
  type BackendSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { isSystemAssistantId } from '../../lib/chat-tree-model';
import {
  agentDetailToFormValues,
  basicValuesToUpsertBody,
  formValuesToUpsertBody,
  isSystemOverlayAgentId,
  personaValuesToPatchBody,
  type AgentFormSubmitValues,
} from './agent-form-payload';
import { MemoryPanel } from './MemoryPanel';
import { AgentVersionPanel } from './AgentVersionPanel';
import { BasicConfigSection } from './BasicConfigSection';
import { PersonaConfigSection } from './PersonaConfigSection';
import { SkillEditorModal } from './SkillEditorModal';
import { McpServerFormModal } from './McpServerFormModal';

export { formValuesToUpsertBody };
export type { AgentFormSubmitValues };

type SaveScope = 'basic' | 'persona' | 'all';

interface AgentConfigFormProps {
  mode: 'assistant' | 'subagent';
  initialId?: string;
  initial: Partial<AgentConfigDetail> | null;
  baselineSoulContent?: string;
  lockRole?: boolean;
  roles: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  subagentOptions: Array<{ id: string; description?: string }>;
  workflows: WorkflowCatalogSummary[];
  zh: boolean;
  busy?: boolean;
  onCatalogsChanged?: () => void;
  onCancel: () => void;
  onSubmit: (values: AgentFormSubmitValues, scope: SaveScope) => void;
  onRestoreDefault?: () => Promise<void> | void;
  hasLocalOverride?: boolean;
  uiMode?: 'simple' | 'pro';
  embedded?: boolean;
  defaultTab?: 'persona' | 'basic';
}

export function AgentConfigForm({
  mode,
  initialId,
  initial,
  baselineSoulContent,
  lockRole,
  roles,
  skills,
  mcpServers,
  subagentOptions,
  workflows,
  zh,
  busy,
  onCatalogsChanged,
  onCancel,
  onSubmit,
  onRestoreDefault,
  hasLocalOverride,
  uiMode = 'pro',
  embedded = false,
  defaultTab,
}: AgentConfigFormProps) {
  const [v, setV] = useState<AgentFormSubmitValues>(() => agentDetailToFormValues(initial ?? {}, mode));
  const [mcpDraft, setMcpDraft] = useState<Array<{ server: string; allowText: string }>>(() =>
    (initial?.mcp_tools ?? []).map((m) => ({ server: m.server, allowText: m.allow.join(', ') })),
  );
  const [focusText, setFocusText] = useState(() => (initial?.focus_bias ?? []).join(', '));
  const [localSkills, setLocalSkills] = useState(skills);
  const [localMcp, setLocalMcp] = useState(mcpServers);
  const [skillModal, setSkillModal] = useState<{ open: boolean; skillId?: string }>({ open: false });
  const [mcpModal, setMcpModal] = useState<{ open: boolean; serverId?: string }>({ open: false });
  const [activeMemNs, setActiveMemNs] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [innerTab, setInnerTab] = useState<'persona' | 'basic' | 'versions'>(() => defaultTab ?? (mode === 'subagent' ? 'basic' : 'persona'));
  const [versionsEverOpened, setVersionsEverOpened] = useState(false);
  const [modelBackends, setModelBackends] = useState<BackendSummary[]>([]);

  useEffect(() => {
    let alive = true;
    api.getBackends()
      .then((res) => { if (alive) setModelBackends(res.backends ?? []); })
      .catch(() => { if (alive) setModelBackends([]); });
    return () => { alive = false; };
  }, []);

  useEffect(() => { setLocalSkills(skills); }, [skills]);
  useEffect(() => { setLocalMcp(mcpServers); }, [mcpServers]);

  const allRoles = useMemo(() => roles.flatMap((g) => g.roles ?? []), [roles]);
  const roleOptions = useMemo(
    () => [...allRoles].sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ id: r.id, description: r.description, soulContent: r.soulContent })),
    [allRoles],
  );
  const currentRole = allRoles.find((r) => r.id === v.role);
  const currentRoleSoul = currentRole?.soulContent ?? baselineSoulContent ?? '';
  const roleBuiltinTools = currentRole?.tools ?? [];
  const defaultToolsSelection = Array.from(new Set([...roleBuiltinTools, ...(initial?.extra_tools ?? [])]));
  const effectiveWriteAccess = v.permission_profile === 'read_only'
    ? 'none'
    : (v.permission_profile === 'daily_collab' || v.permission_profile === 'trusted_auto')
      ? 'workspace_direct'
      : (currentRole?.write_access ?? 'none');

  const idInvalid = !v.id.trim() || !/^[a-z][a-z0-9_-]{0,47}$/.test(v.id.trim());
  const sysOverlay = isSystemOverlayAgentId(initialId ?? v.id);
  const canGovernVersions = Boolean(initialId) && !isSystemOverlayAgentId(initialId ?? '') && initial?.source !== 'builtin_role' && initial?.source !== 'role_alias';

  function patch(p: Partial<AgentFormSubmitValues>) {
    setLocalError(null);
    setV((prev) => ({ ...prev, ...p }));
  }

  function buildCurrentFormValues(): AgentFormSubmitValues {
    const mcp_tools = mcpDraft
      .map((m) => ({
        server: m.server,
        allow: Array.from(new Set(m.allowText.split(',').map((x) => x.trim()).filter(Boolean))),
      }))
      .filter((m) => m.allow.length > 0);
    return {
      ...v,
      id: v.id.trim(),
      focus_bias: focusText.split(',').map((x) => x.trim()).filter(Boolean),
      mcp_tools,
      allowed_subagents: v.whitelistMode === 'all' ? undefined : (v.allowed_subagents ?? []),
    };
  }

  function submitCurrent(scope: SaveScope) {
    const next = buildCurrentFormValues();
    try {
      if (scope === 'persona' || scope === 'all') personaValuesToPatchBody(next);
      if (scope === 'basic' || scope === 'all') basicValuesToUpsertBody(next, Boolean(initialId));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
      return;
    }
    setLocalError(null);
    onSubmit(next, scope);
  }

  return (
    <div class={embedded ? 'agent-config-form' : 'inline-card agent-config-form'} style={embedded ? undefined : { marginBottom: '14px' }}>
      {!embedded && (
        <div class="inline-card-head">
          <strong>
            {initialId
              ? (zh ? `配置 Agent · ${initialId}` : `Edit Agent · ${initialId}`)
              : (v.chat_exposure === 'assistant' ? (zh ? '新建日常助手' : 'New Daily Assistant') : (zh ? '新建子 Agent' : 'New Subagent'))}
          </strong>
          <button type="button" class="pill-btn" data-close-agent-form onClick={onCancel}>✕</button>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div class="mode-tabs" role="tablist" style={{ marginTop: '10px' }}>
          <button type="button" role="tab" aria-selected={innerTab === 'persona'} class={`mode-tab ${innerTab === 'persona' ? 'active' : ''}`} data-agent-inner-tab="persona" onClick={() => setInnerTab('persona')}>
            {zh ? '人设与能力' : 'Persona & Skills'}
          </button>
          <button type="button" role="tab" aria-selected={innerTab === 'basic'} class={`mode-tab ${innerTab === 'basic' ? 'active' : ''}`} data-agent-inner-tab="basic" onClick={() => setInnerTab('basic')}>
            {zh ? '权限与模型' : 'Permissions & Model'}
          </button>
          {uiMode !== 'simple' && (
            <button
              type="button"
              role="tab"
              aria-selected={innerTab === 'versions'}
              class={`mode-tab ${innerTab === 'versions' ? 'active' : ''}`}
              data-agent-inner-tab="versions"
              onClick={() => { setInnerTab('versions'); if (canGovernVersions) setVersionsEverOpened(true); }}
            >
              {zh ? '版本治理' : 'Versions'}
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginTop: '8px' }}>
          {sysOverlay && initialId && isSystemAssistantId(initialId) && (
            <span class={`status-chip ${hasLocalOverride ? 'ok' : 'accent'}`} style={{ fontSize: '11px' }}>
              {hasLocalOverride ? (zh ? '系统内置 · 已自定义' : 'Built-in · Customized') : (zh ? '系统内置 · 出厂默认' : 'Built-in · Default')}
            </span>
          )}
          {initialId && innerTab !== 'versions' && (
            <button type="button" class="pill-btn" onClick={() => setActiveMemNs(v.memory_namespace.trim() || `agent:${v.id.trim()}`)}>
              🧠 {zh ? '记忆' : 'Memory'}
            </button>
          )}
        </div>
      </div>

      {localError && <div class="status-chip" style={{ color: 'var(--err)', marginTop: '8px' }} role="alert">{localError}</div>}
      {localNotice && <div class="status-chip ok" style={{ marginTop: '8px' }}>{localNotice}</div>}

      {innerTab === 'persona' && (
        <PersonaConfigSection
          v={v}
          patch={patch}
          mode={mode}
          initial={initial}
          currentRoleSoul={currentRoleSoul}
          skills={localSkills}
          mcpServers={localMcp}
          roleBuiltinTools={roleBuiltinTools}
          defaultToolsSelection={defaultToolsSelection}
          effectiveWriteAccess={effectiveWriteAccess}
          mcpDraft={mcpDraft}
          setMcpDraft={setMcpDraft}
          focusText={focusText}
          setFocusText={setFocusText}
          onOpenSkillEditor={(skillId) => setSkillModal({ open: true, skillId })}
          onOpenMcpEditor={(serverId) => setMcpModal({ open: true, serverId })}
          zh={zh}
        />
      )}

      {innerTab === 'basic' && (
        <BasicConfigSection
          v={v}
          patch={patch}
          initialId={initialId}
          mode={mode}
          sysOverlay={sysOverlay}
          lockRole={lockRole}
          roleOptions={roleOptions}
          modelBackends={modelBackends}
          subagentOptions={subagentOptions}
          workflows={workflows}
          zh={zh}
          onOpenMemory={(ns) => setActiveMemNs(ns)}
        />
      )}

      {innerTab === 'versions' && !canGovernVersions && (
        <div data-version-panel-unavailable style={{ marginTop: '12px', padding: '14px', border: '1px solid var(--border-subtle)', borderRadius: '10px', display: 'grid', gap: '8px' }}>
          <strong style={{ fontSize: '13px' }}>{zh ? '当前 Agent 无版本治理列表' : 'Version governance is unavailable for this Agent'}</strong>
          <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0, lineHeight: 1.65 }}>
            {!initialId
              ? (zh ? '该 Agent 尚未创建。请先在底部点击「创建 Agent」完成保存，之后即可在此注册版本、激活/回滚与配置灰度发布。' : 'Create this Agent first using the button below; you can then register versions and manage rollouts here.')
              : (zh ? '系统内置助手或内置/用户角色映射 Agent 通过配置覆盖层（overlay）管理，不产生 SemVer 版本发布记录。你可以在「人设与能力」和「基础配置」中保存对它们的个性化修改。' : 'System and role-mapped Agents are managed via configuration overlays rather than SemVer releases. Edit their overrides in the Persona or Basic tabs.')}
          </p>
        </div>
      )}

      {canGovernVersions && initialId && versionsEverOpened && (
        <div style={{ display: innerTab === 'versions' ? 'block' : 'none' }} data-version-panel-wrapper>
          <AgentVersionPanel
            zh={zh}
            agentId={initialId}
            activeOwner={initial?.owner || v.owner || 'local'}
            buildFormValues={buildCurrentFormValues}
            onChanged={onCatalogsChanged}
          />
        </div>
      )}

      {innerTab !== 'versions' && (
        <div class="agent-config-form-actions" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', alignItems: 'center', marginTop: '14px', flexWrap: 'wrap' }}>
          {initialId && innerTab === 'basic' && (
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginRight: 'auto' }}>
              {sysOverlay
                ? (zh ? '基础保存更新系统 overlay，不影响 Soul、技能与昵称。' : 'Basic save updates overlay and keeps persona intact.')
                : (zh ? `注意：保存会直接覆盖当前版本 v${v.version} 并清空灰度 rollout 策略（不影响 Soul、技能与昵称）。` : 'Saving overwrites the active version and clears rollout policy (persona unchanged).')}
            </span>
          )}
          {initialId && innerTab === 'persona' && (
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginRight: 'auto' }}>
              {zh ? '昵称与头像修改不覆盖版本、不清空灰度' : 'Identity edits preserve version & rollout'}
            </span>
          )}
          {sysOverlay && initialId && isSystemAssistantId(initialId) && onRestoreDefault && hasLocalOverride && (
            <button type="button" class="pill-btn" data-restore-agent-default disabled={busy} onClick={() => void onRestoreDefault()}>
              ↺ {zh ? '恢复出厂默认' : 'Restore defaults'}
            </button>
          )}
          <button type="button" class="pill-btn" onClick={onCancel}>{zh ? '取消' : 'Cancel'}</button>
          {!initialId ? (
            <button
              type="button"
              class="pill-btn primary"
              data-save-scope="all"
              disabled={busy || idInvalid || !v.role.trim()}
              onClick={() => submitCurrent('all')}
            >
              {busy ? '…' : (zh ? '创建 Agent' : 'Create Agent')}
            </button>
          ) : (
            <button
              type="button"
              class="pill-btn primary"
              data-save-scope={innerTab}
              disabled={busy || (innerTab === 'basic' && idInvalid)}
              onClick={() => submitCurrent(innerTab)}
            >
              {busy ? '…' : innerTab === 'persona' ? (zh ? '保存人设与能力' : 'Save persona') : (zh ? '保存基础配置' : 'Save basic')}
            </button>
          )}
        </div>
      )}

      {activeMemNs && (
        <ModalDialog
          size="lg"
          testId="agent-form-memory-modal"
          title={zh ? `Agent 持久化记忆 · ${v.nickname || v.id}` : `Agent Memory · ${v.nickname || v.id}`}
          subtitle={`Namespace: ${activeMemNs}`}
          onClose={() => setActiveMemNs(null)}
        >
          <MemoryPanel namespace={activeMemNs} zh={zh} onNotice={(_tone, text) => setLocalNotice(text)} />
        </ModalDialog>
      )}

      {skillModal.open && (
        <SkillEditorModal
          zh={zh}
          initialSkillId={skillModal.skillId}
          skills={localSkills}
          onClose={() => setSkillModal({ open: false })}
          onSaved={async (newId) => {
            const res = await api.getSkills();
            setLocalSkills(res.skills ?? []);
            if (newId) setV((prev) => ({ ...prev, skills: Array.from(new Set([...prev.skills, newId])).slice(0, 12) }));
            onCatalogsChanged?.();
          }}
        />
      )}
      {mcpModal.open && (
        <McpServerFormModal
          zh={zh}
          serverId={mcpModal.serverId}
          mcpServers={localMcp}
          onClose={() => setMcpModal({ open: false })}
          onSaved={async () => {
            const res = await api.getMcpServers();
            setLocalMcp(res.servers ?? []);
            onCatalogsChanged?.();
          }}
        />
      )}
    </div>
  );
}

