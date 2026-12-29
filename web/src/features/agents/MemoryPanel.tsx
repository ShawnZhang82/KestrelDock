import { useEffect, useState } from 'preact/hooks';
import { api, type AgentMemoryEntry } from '../../lib/api';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import { JsonViewer } from '../../components/JsonViewer';
import { confirmAction } from '../../components/GlobalFeedbackHost';

interface MemoryPanelProps {
  namespace: string;
  zh: boolean;
  onNotice?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

export function MemoryPanel({ namespace, zh, onNotice }: MemoryPanelProps) {
  const [entries, setEntries] = useState<AgentMemoryEntry[]>([]);
  const [kindFilter, setKindFilter] = useState<'all' | 'episodic' | 'semantic' | 'cursor'>('all');
  const [newKey, setNewKey] = useState('');
  const [newKind, setNewKind] = useState<'episodic' | 'semantic' | 'cursor'>('semantic');
  const [newValue, setNewValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ns = namespace.trim();
    if (!ns) {
      setEntries([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api.getAgentMemory(ns)
        .then((res) => { if (alive) setEntries(res.entries ?? []); })
        .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    }, 200);
    return () => { alive = false; clearTimeout(timer); };
  }, [namespace]);

  async function reload() {
    const ns = namespace.trim();
    if (!ns) return;
    const res = await api.getAgentMemory(ns);
    setEntries(res.entries ?? []);
  }

  async function addEntry() {
    const ns = namespace.trim();
    const key = newKey.trim();
    if (!ns || !key) return;
    setBusy(true);
    setError(null);
    try {
      await api.putAgentMemory(ns, key, { kind: newKind, value: newValue, summary: newValue.slice(0, 120) });
      setNewKey('');
      setNewValue('');
      await reload();
      onNotice?.('ok', zh ? '记忆条目已写入' : 'Memory entry saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeEntry(key: string) {
    const ns = namespace.trim();
    if (!ns) return;
    try {
      await api.deleteAgentMemory(ns, key);
      setEntries((prev) => prev.filter((m) => m.entryKey !== key));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function clearAll() {
    const ns = namespace.trim();
    if (!ns) return;
    if (!(await confirmAction({
      title: zh ? '清空记忆命名空间' : 'Clear memory namespace',
      message: zh ? `确定清空命名空间 ${ns} 的全部记忆？` : `Clear all memory in ${ns}?`,
      confirmText: zh ? '确认清空' : 'Clear all',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    try {
      await api.clearAgentMemory(ns);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const shown = kindFilter === 'all' ? entries : entries.filter((m) => m.kind === kindFilter);
  const pg = usePagination(shown, 10, [kindFilter, namespace]);

  if (!namespace.trim()) {
    return <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{zh ? '未填写记忆命名空间（自动记忆沉淀已关闭）' : 'No memory namespace set (auto-consolidation disabled)'}</div>;
  }

  return (
    <div class="field-stack">
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        {(['all', 'episodic', 'semantic', 'cursor'] as const).map((k) => (
          <button
            key={k}
            type="button"
            class={`pill-btn${kindFilter === k ? ' primary' : ''}`}
            onClick={() => setKindFilter(k)}
          >
            {k}
          </button>
        ))}
        <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{shown.length} / {entries.length}</span>
        <button type="button" class="pill-btn" disabled={busy} onClick={() => void clearAll()}>
          {zh ? '清空空间' : 'Clear all'}
        </button>
      </div>
      {error && <div class="status-chip" style={{ color: 'var(--err)' }}>{error}</div>}
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        <input class="field-input mono" style={{ flex: '1 1 120px' }} value={newKey} onInput={(e) => setNewKey((e.currentTarget as HTMLInputElement).value)} placeholder="entry_key" />
        <select class="field-select" style={{ width: 'auto' }} value={newKind} onChange={(e) => setNewKind((e.currentTarget as HTMLSelectElement).value as 'semantic' | 'episodic' | 'cursor')}>
          <option value="semantic">semantic</option>
          <option value="episodic">episodic</option>
          <option value="cursor">cursor</option>
        </select>
        <input class="field-input" style={{ flex: '2 1 180px' }} value={newValue} onInput={(e) => setNewValue((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '记忆内容' : 'Memory value'} />
        <button type="button" class="pill-btn primary" disabled={busy || !newKey.trim()} onClick={() => void addEntry()}>
          + {zh ? '写入' : 'Put'}
        </button>
      </div>
      {pg.rows.map((m) => (
        <div key={m.entryKey} class="node-health-row">
          <div style={{ minWidth: 0, flex: 1 }}>
            <span class="mono" style={{ fontWeight: 600 }}>{m.entryKey}</span>
            <span class="status-chip" style={{ marginLeft: '6px' }}>{m.kind}</span>
            <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px', wordBreak: 'break-word' }}>
              {m.summary || (typeof m.value === 'string' ? m.value.slice(0, 160) : JSON.stringify(m.value).slice(0, 160))}
            </div>
            {m.value !== undefined && m.value !== null && (
              <details style={{ marginTop: '4px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '11.5px', color: 'var(--accent)' }}>{zh ? '查看结构化值' : 'View structured value'}</summary>
                <JsonViewer value={m.value} zh={zh} compact defaultDepth={1} maxHeight={200} />
              </details>
            )}
          </div>
          <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void removeEntry(m.entryKey)}>✕</button>
        </div>
      ))}
      <PaginationControls p={pg} standalone />
    </div>
  );
}
