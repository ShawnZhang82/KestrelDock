import { useEffect, useState } from 'preact/hooks';
import { api, type SharedSkillSummary } from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { confirmAction } from '../../components/GlobalFeedbackHost';

interface SkillEditorModalProps {
  zh: boolean;
  initialSkillId?: string;
  skills: SharedSkillSummary[];
  onClose: () => void;
  onSaved: (skillId?: string) => void;
}

function csv(v: string): string[] {
  return Array.from(new Set(v.split(',').map((s) => s.trim()).filter(Boolean)));
}

export function SkillEditorModal({ zh, initialSkillId, skills, onClose, onSaved }: SkillEditorModalProps) {
  const parts = (initialSkillId ?? '').split('/');
  const [domain, setDomain] = useState(parts[0] && parts.length === 2 ? parts[0] : 'custom');
  const [name, setName] = useState(parts.length === 2 ? parts[1] ?? '' : '');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [requiredTools, setRequiredTools] = useState('read');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!initialSkillId) return;
    let alive = true;
    api.getSkillDetail(initialSkillId)
      .then((res) => {
        if (!alive) return;
        const s = res.skill;
        setDisplayName(s.name ?? '');
        setDescription(s.description ?? '');
        setBody(s.content ?? '');
        setRequiredTools((s.required_tools ?? []).join(', '));
        setTags((s.tags ?? []).join(', '));
      })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [initialSkillId]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.saveSkill(domain.trim(), name.trim(), {
        description: description.trim(),
        body,
        displayName: displayName.trim() || undefined,
        required_tools: csv(requiredTools),
        tags: csv(tags),
      });
      onSaved((res.skill as { id?: string } | undefined)?.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteUserSkill(id: string) {
    const [d, n] = id.split('/');
    if (!d || !n) return;
    if (!(await confirmAction({
      title: zh ? '删除用户 Skill' : 'Delete user skill',
      message: zh ? `确定删除用户 Skill ${id}？` : `Delete user skill ${id}?`,
      confirmText: zh ? '删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setError(null);
    try {
      await api.deleteSkill(d, n);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const userSkills = skills.filter((s) => s.source === 'user_shared');

  return (
    <ModalDialog
      size="md"
      testId="skill-editor-modal"
      title={initialSkillId ? (zh ? `编辑 Skill · ${initialSkillId}` : `Edit Skill · ${initialSkillId}`) : (zh ? '新建用户 Skill' : 'New User Skill')}
      onClose={onClose}
      footer={(
        <>
          <button type="button" class="pill-btn" onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
          <button type="button" class="pill-btn primary" disabled={busy || !description.trim() || !body.trim()} onClick={() => void save()}>
            {busy ? '…' : (zh ? '保存 Skill' : 'Save Skill')}
          </button>
        </>
      )}
    >
      <div>
        {error && <div class="status-chip" style={{ color: 'var(--err)', margin: '8px 0' }}>{error}</div>}
        <div class="field-stack" style={{ marginTop: '10px' }}>
          <div style={{ display: 'flex', gap: '8px' }}>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">Domain</span>
              <input class="field-input mono" value={domain} disabled={Boolean(initialSkillId)} onInput={(e) => setDomain((e.currentTarget as HTMLInputElement).value)} placeholder="custom" />
            </label>
            <label class="field-group" style={{ flex: 1 }}>
              <span class="field-label">Name</span>
              <input class="field-input mono" value={name} disabled={Boolean(initialSkillId)} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} placeholder="my_skill" />
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">{zh ? '显示名称' : 'Display name'}</span>
            <input class="field-input" value={displayName} onInput={(e) => setDisplayName((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '描述（必填）' : 'Description (required)'}</span>
            <input class="field-input" value={description} onInput={(e) => setDescription((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">SKILL.md {zh ? '正文指令' : 'instructions'}</span>
            <textarea class="field-textarea" rows={8} value={body} onInput={(e) => setBody((e.currentTarget as HTMLTextAreaElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '所需工具（逗号分隔）' : 'Required tools (comma separated)'}</span>
            <input class="field-input mono" value={requiredTools} onInput={(e) => setRequiredTools((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '标签（逗号分隔）' : 'Tags'}</span>
            <input class="field-input" value={tags} onInput={(e) => setTags((e.currentTarget as HTMLInputElement).value)} />
          </label>
          {userSkills.length > 0 && (
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? `用户自建 Skill 管理（${userSkills.length}）` : `User skills (${userSkills.length})`}</summary>
              <div class="field-stack" style={{ marginTop: '8px' }}>
                {userSkills.map((s) => (
                  <div key={s.id} class="node-health-row">
                    <span class="mono">{s.id}</span>
                    <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void deleteUserSkill(s.id)}>{zh ? '删除' : 'Delete'}</button>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
