import { useEffect, useState } from 'preact/hooks';
import { WorkbenchSection } from '../../components/WorkbenchLayout';
import { dataPolicyLabel } from '../../lib/labels';
import {
  api,
  type AgentConfigDetail,
  type AgentSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type McpServerSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { partitionAgentsByExposure, chatAgentLabel } from '../../lib/domain-normalizers';
import { isSystemAssistantId } from '../../lib/chat-tree-model';
import { getAgentActionPolicy } from './agent-lifecycle';
import { buildAgentSaveRequest, type AgentFormSubmitValues } from './agent-form-payload';
import { AgentConfigForm } from './AgentConfigForm';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
import { ConfirmDialog } from '../../components/ConfirmDialog';

interface AssistantsPanelProps {
  zh: boolean;
  uiMode?: 'simple' | 'pro';
  agents: AgentSummary[];
  roleGroups: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  workflows: WorkflowCatalogSummary[];
  templateRoleId?: string;
  templateNonce?: number;
  onChatWithAgent: (id: string) => void;
  onRefresh: () => void;
}

function findTemplate(roleGroups: RoleGroupSummary[], roleId?: string) {
  if (!roleId) return undefined;
  for (const g of roleGroups) {
    const found = (g.roles ?? []).find((r) => r.id === roleId);
    if (found) return found;
  }
  return undefined;
}

export function AssistantsPanel({
  zh,
  uiMode = 'pro',
  agents,
  roleGroups,
  skills,
  mcpServers,
  workflows,
  templateRoleId,
  templateNonce,
  onChatWithAgent,
  onRefresh,
}: AssistantsPanelProps) {
  const [editing, setEditing] = useState<{ initialId?: string; initial: Partial<AgentConfigDetail> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDlg, setConfirmDlg] = useState<{ title: string; message: string; onConfirm: () => Promise<void> | void } | null>(null);

  const assistants = partitionAgentsByExposure(agents).assistants;
  const isSystemAssistant = (a: AgentSummary) => isSystemAssistantId(a.id);
  const systemAssistants = assistants.filter(isSystemAssistant);
  const customAssistants = assistants.filter((a) => !isSystemAssistant(a));

  function openCreateFromTemplate(roleId?: string) {
    setFormError(null);
    const tpl = findTemplate(roleGroups, roleId);
    setEditing({
      initial: tpl
        ? {
            role: tpl.id,
            data_policy: (tpl.data_policy as 'local_only' | 'cloud_allowed') ?? 'local_only',
            soul: tpl.soulContent ?? '',
            skills: tpl.skills ?? [],
            mcp_tools: tpl.mcp_tools ?? [],
          }
        : { role: 'general/researcher', data_policy: 'cloud_allowed' },
    });
  }

  useEffect(() => {
    if (templateRoleId && templateNonce) openCreateFromTemplate(templateRoleId);
  }, [templateNonce]);

  async function openEdit(id: string) {
    setFormError(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.getAgentConfig(id);
      setEditing({ initialId: id, initial: res.agent });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all' = 'all') {
    if (scope !== 'persona' && editing?.initialId && values.chat_exposure !== (editing.initial?.chat_exposure ?? 'assistant')) {
      setConfirmDlg({
        title: zh ? '切换 Agent 层级' : 'Switch agent layer',
        message: zh ? `确定将该 Agent 切换到「${values.chat_exposure === 'assistant' ? '日常助手' : '子 Agent'}」层级吗？` : 'Switch this Agent chat_exposure layer?',
        onConfirm: () => performSubmit(values, scope),
      });
      return;
    }
    await performSubmit(values, scope);
  }

  async function performSubmit(values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all') {
    setBusy(true);
    setFormError(null);
    try {
      const isEdit = Boolean(editing?.initialId);
      const req = buildAgentSaveRequest(values, scope, isEdit);
      const targetId = editing?.initialId ?? values.id;
      if (req.method === 'PATCH') await api.updateAgentPersona(targetId, req.body);
      else await api.upsertAgent(targetId, req.body);
      setEditing(null);
      setFormError(null);
      const savedMsg = scope === 'persona'
        ? (zh ? `已保存人设与能力：${targetId}` : `Saved persona: ${targetId}`)
        : scope === 'basic'
          ? (zh ? `已保存基础配置：${targetId}` : `Saved basic config: ${targetId}`)
          : values.chat_exposure === 'assistant' ? (zh ? `已保存日常助手：${targetId}` : `Saved assistant: ${targetId}`) : (zh ? `已保存子 Agent：${targetId}` : `Saved subagent: ${targetId}`);
      setNotice({ tone: 'ok', text: savedMsg });
      onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function removeAgent(a: AgentSummary) {
    const label = a.description || a.id;
    setConfirmDlg({
      title: zh ? '删除自定义助手' : 'Delete assistant',
      message: zh ? `确定删除自定义助手「${label}」？历史聊天记录将保留。` : `Delete assistant "${label}"? Chat history is preserved.`,
      onConfirm: async () => {
        setBusy(true);
        try {
          await api.deleteAgent(a.id);
          if (editing?.initialId === a.id) setEditing(null);
          setNotice({ tone: 'ok', text: zh ? `已删除：${a.id}` : `Deleted: ${a.id}` });
          onRefresh();
        } catch (err) {
          setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      },
    });
  }

  function resetDefault(id: string) {
    setConfirmDlg({
      title: zh ? '恢复默认配置' : 'Restore defaults',
      message: zh ? `恢复 ${id} 的出厂默认配置？当前自定义 Soul/Skill/MCP 覆盖将被清除。` : `Reset ${id} to factory defaults?`,
      onConfirm: async () => {
        try {
          await api.restoreAgentDefault(id);
          if (editing?.initialId === id) await openEdit(id);
          onRefresh();
        } catch (err) {
          setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
        }
      },
    });
  }

  function renderCard(a: AgentSummary) {
    const policy = getAgentActionPolicy(a);
    return (
      <div key={a.id} class="entity-card" data-agent-id={a.id}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <strong>{chatAgentLabel(a)}</strong>
          <div style={{ display: 'flex', gap: '4px' }}>
            {a.id === 'general-assistant' && <span class="status-chip accent">{zh ? '系统通用助手' : 'System Assistant'}</span>}
            {a.id === 'coding-assistant' && <span class="status-chip accent">{zh ? '系统编程助手' : 'Coding Assistant'}</span>}
            {a.id === 'office-assistant' && <span class="status-chip accent">{zh ? '系统文档助手' : 'Office Assistant'}</span>}
            {a.id === 'ops-assistant' && <span class="status-chip accent">{zh ? '系统运维助手' : 'Ops Assistant'}</span>}
            {a.effective_enabled === false && <span class="status-chip">{zh ? '已停用' : 'Disabled'}</span>}
            {a.has_local_override && <span class="status-chip ok">{zh ? '已定制' : 'Customized'}</span>}
          </div>
        </div>
        <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{a.id}</div>
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
          {a.has_custom_soul ? (zh ? '独立提示词' : 'Custom prompt') : (zh ? '角色默认提示词' : 'Role prompt')}
          {' · MCP '}{(a.mcp_tools ?? []).length}
          {' · '}{zh ? '技能' : 'Skills'} {(a.skills ?? []).length}
          {' · '}{dataPolicyLabel(a.data_policy, zh)}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px', marginLeft: 'auto' }}>
          <button type="button" class="pill-btn primary" disabled={!policy.canChat} onClick={() => onChatWithAgent(a.id)}>
            {zh ? '去对话' : 'Chat'}
          </button>
          <button type="button" class="pill-btn" disabled={busy} onClick={() => void openEdit(a.id)}>
            {zh ? '配置' : 'Configure'}
          </button>
          {policy.canResetDefault && (
            <button type="button" class="pill-btn" onClick={() => void resetDefault(a.id)}>
              {zh ? '恢复默认' : 'Reset'}
            </button>
          )}
          {policy.canDelete && (
            <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void removeAgent(a)}>
              {zh ? '删除' : 'Delete'}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}
      <div class="inline-card-head">
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
          {zh ? '日常助手可直接对话，拥有独立提示词、技能、MCP 工具与专属记忆，并可按需委派子智能体。' : 'Assistants you can chat with directly; they can delegate subagents.'}
        </div>
        <button type="button" class="pill-btn primary" onClick={() => openCreateFromTemplate()}>
          ＋ {zh ? '新建日常助手' : 'New Daily Assistant'}
        </button>
      </div>

      {editing && (
        <ModalDialog
          size="xl"
          cardClassName="agent-config-modal-card"
          testId="agent-config-modal"
          title={editing.initialId ? (zh ? `配置 Agent · ${editing.initialId}` : `Edit Agent · ${editing.initialId}`) : (zh ? '新建日常助手' : 'New Daily Assistant')}
          error={formError}
          onClose={() => { setFormError(null); setEditing(null); }}
        >
          <AgentConfigForm
            embedded
            key={`${editing.initialId ?? '__new__'}:${agents.find((a) => a.id === editing.initialId)?.has_local_override ? '1' : '0'}`}
            mode="assistant"
            initialId={editing.initialId}
            initial={editing.initial}
            hasLocalOverride={Boolean(editing.initialId && agents.find((a) => a.id === editing.initialId)?.has_local_override)}
            onRestoreDefault={editing.initialId && isSystemAssistantId(editing.initialId)
              ? () => resetDefault(editing.initialId!)
              : undefined}
            uiMode={uiMode}
            roles={roleGroups}
            skills={skills}
            mcpServers={mcpServers}
            subagentOptions={partitionAgentsByExposure(agents).subagents.map((s) => ({ id: s.id, description: s.description }))}
            workflows={workflows}
            zh={zh}
            busy={busy}
            onCatalogsChanged={onRefresh}
            onCancel={() => { setFormError(null); setEditing(null); }}
            onSubmit={(v, scope) => void handleSubmit(v, scope)}
          />
        </ModalDialog>
      )}

      {confirmDlg && (
        <ConfirmDialog
          title={confirmDlg.title}
          message={confirmDlg.message}
          confirmText={zh ? '确认' : 'Confirm'}
          cancelText={zh ? '取消' : 'Cancel'}
          onConfirm={confirmDlg.onConfirm}
          onCancel={() => setConfirmDlg(null)}
        />
      )}

      <WorkbenchSection title={zh ? '系统助手' : 'System Assistants'} subtitle={zh ? '开箱内置 4 位日常专家：通用助手、编程助手、文档与数据助手、KDK 运维管家' : '4 built-in daily assistants: General, Coding, Office & Data, and KDK Ops'}>
        <div class="wb-card-grid">{systemAssistants.map(renderCard)}</div>
      </WorkbenchSection>
      <WorkbenchSection
        title={zh ? '自定义助手' : 'Custom Assistants'}
        subtitle={zh ? '按需配置的专属对话助手（可拥有独立提示词、技能与工具）' : 'Personalized assistants with custom prompts, skills, and tools'}
        actions={<span class="wb-tab-count">{customAssistants.length}</span>}
      >
        {customAssistants.length === 0 ? <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '暂无自定义助手，点击右上角「新建日常助手」创建。' : 'No custom assistants yet. Click New Daily Assistant above to create one.'}</div> : <div class="wb-card-grid"><PaginatedItems items={customAssistants} renderItem={renderCard} /></div>}
      </WorkbenchSection>
    </div>
  );
}
