import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentConfigDetail,
  type AgentSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type McpServerSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { partitionAgentsByExposure } from '../../lib/domain-normalizers';
import { getAgentActionPolicy } from './agent-lifecycle';
import { buildAgentSaveRequest, type AgentFormSubmitValues } from './agent-form-payload';
import { AgentConfigForm } from './AgentConfigForm';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
import { ConfirmDialog } from '../../components/ConfirmDialog';

interface SubagentsPanelProps {
  zh: boolean;
  agents: AgentSummary[];
  roleGroups: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  workflows: WorkflowCatalogSummary[];
  prefillRoleId?: string;
  prefillNonce?: number;
  onRefresh: () => void;
}

function isSystemId(id: string) {
  return id.startsWith('builtin:') || id.startsWith('role:');
}

export function SubagentsPanel({
  zh,
  agents,
  roleGroups,
  skills,
  mcpServers,
  workflows,
  prefillRoleId,
  prefillNonce,
  onRefresh,
}: SubagentsPanelProps) {
  const [editing, setEditing] = useState<{ initialId?: string; initial: Partial<AgentConfigDetail> } | null>(null);
  const [tombstoned, setTombstoned] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDlg, setConfirmDlg] = useState<{ title: string; message: string; onConfirm: () => Promise<void> | void } | null>(null);

  const subagents = partitionAgentsByExposure(agents).subagents;

  useEffect(() => {
    let alive = true;
    api.getAgentsCatalog()
      .then((res) => { if (alive) setTombstoned(res.tombstoned_agent_ids ?? []); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [agents]);

  useEffect(() => {
    if (prefillRoleId && prefillNonce) {
      setEditing({ initial: { role: prefillRoleId } });
    }
  }, [prefillNonce]);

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
    if (scope !== 'persona' && editing?.initialId && values.chat_exposure !== (editing.initial?.chat_exposure ?? 'subagent')) {
      setConfirmDlg({
        title: zh ? '切换 Agent 层级' : 'Switch agent layer',
        message: zh ? `确定将该 Agent 切换到「${values.chat_exposure === 'assistant' ? '日常助手' : '子 Agent'}」层级吗？` : 'Switch this Agent chat_exposure layer?',
        onConfirm: () => performSubmit(values, scope),
      });
      return;
    }
    await performSubmit(values, scope);
  }

  async function performSubmit(values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all' = 'all') {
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
          : values.chat_exposure === 'subagent' ? (zh ? `已保存子 Agent：${targetId}` : `Saved subagent: ${targetId}`) : (zh ? `已保存日常助手：${targetId}` : `Saved assistant: ${targetId}`);
      setNotice({ tone: 'ok', text: savedMsg });
      onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function removeSub(a: AgentSummary) {
    const sys = isSystemId(a.id);
    const msg = sys
      ? (zh ? `确定移除内置子 Agent「${a.id}」？移除后可在本页下方“已移除的内置子 Agent”中恢复。` : `Remove built-in subagent ${a.id}? You can restore it below.`)
      : (zh ? `确定永久删除自定义子 Agent「${a.id}」？` : `Permanently delete subagent ${a.id}?`);
    setConfirmDlg({
      title: zh ? (sys ? '移除内置子 Agent' : '删除自定义子 Agent') : 'Remove subagent',
      message: msg,
      onConfirm: async () => {
        setBusy(true);
        try {
          await api.deleteAgent(a.id);
          if (editing?.initialId === a.id) setEditing(null);
          const cat = await api.getAgentsCatalog();
          setTombstoned(cat.tombstoned_agent_ids ?? []);
          setNotice({ tone: 'ok', text: zh ? `已${sys ? '移除' : '删除'}：${a.id}` : `Deleted: ${a.id}` });
          onRefresh();
        } catch (err) {
          setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function restoreSub(id: string) {
    try {
      await api.restoreAgentDefault(id);
      setTombstoned((prev) => prev.filter((t) => t !== id));
      setNotice({ tone: 'ok', text: zh ? `已恢复：${id}` : `Restored: ${id}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}
      <div class="status-chip accent" style={{ display: 'block', padding: '8px 12px' }}>
        {zh
          ? '子 Agent 属于系统内部执行层，用户不可直接对话；可由日常通用/自定义助手、团队或工作流调用。'
          : 'Subagents are internal executors. They cannot be directly chatted with, and are invoked by assistants, teams, or workflows.'}
      </div>
      <div class="inline-card-head">
        <div class="field-label">{zh ? `子 Agent 列表（${subagents.length}）` : `Subagents (${subagents.length})`}</div>
        <button type="button" class="pill-btn primary" onClick={() => { setFormError(null); setNotice(null); setEditing({ initial: { role: 'general/researcher' } }); }}>
          ＋ {zh ? '新建子 Agent' : 'New Subagent'}
        </button>
      </div>

      {editing && (
        <ModalDialog
          size="xl"
          cardClassName="agent-config-modal-card"
          testId="agent-config-modal"
          title={editing.initialId ? (zh ? `配置 Agent · ${editing.initialId}` : `Edit Agent · ${editing.initialId}`) : (zh ? '新建子 Agent' : 'New Subagent')}
          error={formError}
          onClose={() => { setFormError(null); setEditing(null); }}
        >
          <AgentConfigForm
            embedded
            key={`${editing.initialId ?? `new_${editing.initial.role}`}`}
            mode="subagent"
            initialId={editing.initialId}
            initial={editing.initial}
            lockRole={Boolean(editing.initialId && isSystemId(editing.initialId))}
            roles={roleGroups}
            skills={skills}
            mcpServers={mcpServers}
            subagentOptions={[]}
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

      <div class="grid-cards">
        <PaginatedItems items={subagents} renderItem={(a) => {
          const policy = getAgentActionPolicy(a);
          const sys = isSystemId(a.id);
          return (
            <div key={a.id} class="entity-card" data-subagent-id={a.id}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                <strong class="mono" style={{ fontSize: '12.5px' }}>{a.id}</strong>
                <div style={{ display: 'flex', gap: '4px' }}>
                  {sys && !a.has_local_override && <span class="status-chip">Role 派生</span>}
                  {a.source === 'local_registry' && <span class="status-chip accent">自定义实例</span>}
                  {a.has_local_override && <span class="status-chip ok">已定制覆盖</span>}
                  {a.effective_enabled === false && <span class="status-chip">已停用</span>}
                </div>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{a.description || a.role}</div>
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Role: <span class="mono">{a.role}</span> · {a.has_custom_soul ? '自定义 Soul' : 'Role SOUL'} · MCP {(a.mcp_tools ?? []).length} · Skills {(a.skills ?? []).length}
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                {policy.canEdit && (
                  <button type="button" class="pill-btn" disabled={busy} onClick={() => void openEdit(a.id)}>
                    {zh ? '配置' : 'Configure'}
                  </button>
                )}
                {policy.canDelete && (
                  <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void removeSub(a)}>
                    {zh ? (sys ? '移除' : '删除') : 'Remove'}
                  </button>
                )}
              </div>
            </div>
          );
        }} />
      </div>

      {tombstoned.length > 0 && (
        <details class="inline-card">
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? `已移除的内置子 Agent（${tombstoned.length}，可恢复）` : `Removed built-in subagents (${tombstoned.length})`}</summary>
          <div class="field-stack" style={{ marginTop: '8px' }}>
            {tombstoned.map((id) => (
              <div key={id} class="node-health-row">
                <span class="mono">{id}</span>
                <button type="button" class="pill-btn" onClick={() => void restoreSub(id)}>{zh ? '恢复' : 'Restore'}</button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
