import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentConfigDetail,
  type AgentSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { confirmAction, showToast } from '../../components/GlobalFeedbackHost';
import { AgentConfigForm } from '../agents/AgentConfigForm';
import { buildAgentSaveRequest, type AgentFormSubmitValues } from '../agents/agent-form-payload';
import { MemoryPanel } from '../agents/MemoryPanel';
import { isSystemAssistantId } from '../../lib/chat-tree-model';
import { partitionAgentsByExposure } from '../../lib/domain-normalizers';

interface QuickAgentModalProps {
  zh: boolean;
  mode: 'create' | 'edit' | 'memory';
  agentId?: string;
  uiMode?: 'simple' | 'pro';
  agents: AgentSummary[];
  roleGroups: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  workflows: WorkflowCatalogSummary[];
  onClose: () => void;
  onSaved: (agentId: string, isNew: boolean) => Promise<void> | void;
  onCatalogsChanged: () => void;
}

export function QuickAgentModal({
  zh,
  mode,
  agentId,
  uiMode = 'pro',
  agents,
  roleGroups,
  skills,
  mcpServers,
  workflows,
  onClose,
  onSaved,
  onCatalogsChanged,
}: QuickAgentModalProps) {
  const [detail, setDetail] = useState<Partial<AgentConfigDetail> | null>(
    mode === 'create' ? { role: 'general/researcher', data_policy: 'cloud_allowed', chat_exposure: 'assistant' } : null,
  );
  const [loading, setLoading] = useState(mode !== 'create');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode === 'create' || !agentId) return;
    let alive = true;
    setLoading(true);
    setError(null);
    api.getAgentConfig(agentId)
      .then((res) => {
        if (alive) setDetail(res.agent ?? {});
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [mode, agentId]);

  const subagentOptions = partitionAgentsByExposure(agents).subagents.map((s) => ({
    id: s.id,
    description: s.description,
  }));

  async function handleSubmit(values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all' = 'all') {
    setBusy(true);
    setError(null);
    try {
      const isEdit = mode === 'edit' && Boolean(agentId);
      const req = buildAgentSaveRequest(values, scope, isEdit);
      const targetId = agentId && isEdit ? agentId : values.id;
      if (req.method === 'PATCH') await api.updateAgentPersona(targetId, req.body);
      else await api.upsertAgent(targetId, req.body);
      await onSaved(targetId, !isEdit);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  if (mode === 'memory') {
    const targetSummary = agents.find((a) => a.id === agentId);
    const ns = (detail?.memory_namespace && String(detail.memory_namespace).trim())
      || (targetSummary?.memory_namespace && String(targetSummary.memory_namespace).trim())
      || (agentId ? `agent:${agentId}` : '');
    return (
      <ModalDialog
        size="lg"
        testId="quick-agent-memory-modal"
        title={zh ? `Agent 持久化记忆 · ${targetSummary?.name || agentId || ''}` : `Agent Memory · ${targetSummary?.name || agentId || ''}`}
        subtitle={ns ? `${zh ? '命名空间' : 'Namespace'}: ${ns}` : undefined}
        error={error}
        onClose={onClose}
        footer={(
          <button type="button" class="pill-btn" onClick={onClose}>{zh ? '关闭' : 'Close'}</button>
        )}
      >
        {loading ? (
          <div class="empty-state" style={{ padding: '18px' }}>{zh ? '正在加载记忆…' : 'Loading memory…'}</div>
        ) : (
          <MemoryPanel namespace={ns} zh={zh} />
        )}
      </ModalDialog>
    );
  }

  const isEdit = mode === 'edit' && Boolean(agentId);
  const isSystem = Boolean(agentId && isSystemAssistantId(agentId));
  const agentSummaryObj = agentId ? agents.find((a) => a.id === agentId) : undefined;

  async function handleRestoreDefault() {
    if (!agentId || !isSystem) return;
    const ok = await confirmAction({
      title: zh ? '恢复系统默认助手配置' : 'Restore system assistant defaults',
      message: zh
        ? `确定将「${agentSummaryObj?.nickname || agentSummaryObj?.name || agentId}」恢复为出厂默认配置？当前自定义人设、权限、技能与模型覆盖将被清除。`
        : `Reset "${agentId}" to factory defaults? Local persona, permission, skill, and model overrides will be cleared.`,
      confirmText: zh ? '恢复默认' : 'Restore',
      cancelText: zh ? '取消' : 'Cancel',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.restoreAgentDefault(agentId);
      const refreshed = await api.getAgentConfig(agentId);
      setDetail(refreshed.agent ?? {});
      await onSaved(agentId, false);
      showToast('ok', zh ? `已恢复 ${agentId} 出厂默认配置` : `Restored ${agentId} defaults`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      size="xl"
      cardClassName="agent-config-modal-card"
      testId="quick-agent-modal"
      title={isEdit
        ? (zh ? `配置 Agent · ${agentId}` : `Configure Agent · ${agentId}`)
        : (zh ? '添加自定义 Agent 助手' : 'Add Custom Agent Assistant')}
      subtitle={isEdit
        ? (isSystem
          ? (zh ? '系统内置助手受保护不可删除，可自定义人设、Skills、MCP 与模型偏好' : 'System assistant: customize persona, skills, MCP, and model preferences')
          : (zh ? '修改完成后立即生效，左侧树自动同步' : 'Changes apply immediately'))
        : (zh ? '创建后自动出现在左侧「助手」树中，可直接开始单聊或拉入群聊' : 'Appears immediately in the left Agents tree for 1:1 or group chats')}
      error={error}
      onClose={() => { if (!busy) onClose(); }}
    >
      {loading || !detail ? (
        <div class="empty-state" style={{ padding: '18px' }}>{zh ? '正在加载 Agent 配置…' : 'Loading configuration…'}</div>
      ) : (
        <AgentConfigForm
          key={`${agentId ?? '__new__'}:${detail.updated_at ?? ''}:${agentSummaryObj?.has_local_override ? '1' : '0'}`}
          mode="assistant"
          initialId={isEdit ? agentId : undefined}
          initial={detail}
          lockRole={isSystem}
          hasLocalOverride={Boolean(agentSummaryObj?.has_local_override)}
          onRestoreDefault={isSystem ? handleRestoreDefault : undefined}
          uiMode={uiMode}
          roles={roleGroups}
          skills={skills}
          mcpServers={mcpServers}
          subagentOptions={subagentOptions}
          workflows={workflows}
          zh={zh}
          busy={busy}
          embedded
          onCatalogsChanged={onCatalogsChanged}
          onCancel={onClose}
          onSubmit={(vals, scope) => void handleSubmit(vals, scope)}
        />
      )}
    </ModalDialog>
  );
}
