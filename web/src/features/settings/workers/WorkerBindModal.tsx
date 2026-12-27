import { useState } from 'preact/hooks';
import { api, type RoleGroupSummary, type WorkerSummary } from '../../../lib/api';
import { buildWorkerBindPayload, collectWorkerBindings } from './worker-form-model';

interface WorkerBindModalProps {
  zh: boolean;
  worker: WorkerSummary;
  groups: RoleGroupSummary[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export function WorkerBindModal({ zh, worker, groups, onClose, onSaved }: WorkerBindModalProps) {
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [setDefault, setSetDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const summary = collectWorkerBindings(worker.id, groups);

  function toggleInList(list: string[], value: string, checked: boolean): string[] {
    if (checked) return list.includes(value) ? list : [...list, value];
    return list.filter((x) => x !== value);
  }

  async function submit(unbind: boolean) {
    if (selectedGroups.length === 0 && selectedRoles.length === 0) {
      setError(zh ? '请至少勾选一个要绑定或解绑的角色组 / 角色' : 'Select at least one group or role target');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.bindWorker(worker.id, buildWorkerBindPayload(selectedGroups, selectedRoles, setDefault, unbind));
      const count = (res.updated_groups?.length ?? 0) + (res.updated_roles?.length ?? 0);
      await onSaved();
      void count;
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-worker-bind style={{ maxWidth: '780px', width: '94vw', maxHeight: '86vh', overflowY: 'auto' }}>
        <div class="inline-card-head">
          <strong>{zh ? `Worker 批量绑定 / 解绑 · ${worker.id}` : `Bulk Bind Worker · ${worker.id}`}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>

        <div class="inline-card" style={{ marginTop: '10px' }}>
          <div style={{ fontSize: '12px', fontWeight: 600 }}>{zh ? '当前已绑定（✓ 标记；带「默认」表示在组 default_allowed_workers 中）' : 'Currently bound'}</div>
          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '6px', fontSize: '11.5px' }}>
            {summary.boundGroups.length === 0 && summary.boundRoles.length === 0 && <span style={{ color: 'var(--text-muted)' }}>{zh ? '尚未绑定到任何组或角色' : 'Not bound to any groups or roles'}</span>}
            {summary.boundGroups.map((g) => (
              <span key={`g-${g}`} class={`status-chip ${summary.defaultGroups.includes(g) ? 'accent' : ''}`}>组 {g}{summary.defaultGroups.includes(g) ? ' · 默认' : ''}</span>
            ))}
            {summary.boundRoles.map((r) => <span key={`r-${r}`} class="status-chip">{r}</span>)}
          </div>
        </div>

        {error && <div class="status-chip err" style={{ display: 'block', marginTop: '10px' }}>{error}</div>}

        <div class="field-stack" style={{ marginTop: '10px' }}>
          <div>
            <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>{zh ? '角色组（groups）' : 'Role Groups'}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {groups.map((g) => {
                const bound = summary.boundGroups.includes(g.id);
                return (
                  <label key={g.id} data-bind-group={g.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', padding: '4px 8px', border: '1px solid var(--border-default)', borderRadius: '6px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selectedGroups.includes(g.id)}
                      onChange={(e) => setSelectedGroups((prev) => toggleInList(prev, g.id, (e.currentTarget as HTMLInputElement).checked))}
                    />
                    <span>{g.id}{bound ? ' ✓' : ''}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>{zh ? '角色（roles，使用角色 ID）' : 'Roles'}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}>
              {groups.flatMap((g) => (g.roles ?? []).map((r) => {
                const bound = summary.boundRoles.includes(r.id);
                return (
                  <label key={r.id} data-bind-role={r.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', padding: '3px 7px', border: '1px solid var(--border-default)', borderRadius: '6px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selectedRoles.includes(r.id)}
                      onChange={(e) => setSelectedRoles((prev) => toggleInList(prev, r.id, (e.currentTarget as HTMLInputElement).checked))}
                    />
                    <span class="mono">{r.id}{bound ? ' ✓' : ''}</span>
                  </label>
                );
              }))}
            </div>
          </div>

          <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' }}>
            <input type="checkbox" checked={setDefault} onChange={(e) => setSetDefault((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? 'set_default（绑定时同时设为该组/角色的默认 Worker）' : 'set_default'}</span>
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void submit(true)}>{zh ? '解绑所选' : 'Unbind Selected'}</button>
            <button type="button" class="pill-btn primary" data-bind-submit disabled={busy} onClick={() => void submit(false)}>{busy ? '…' : (zh ? '绑定所选' : 'Bind Selected')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
