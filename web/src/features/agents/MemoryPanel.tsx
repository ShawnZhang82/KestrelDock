import { useEffect, useState } from 'preact/hooks';
import { api, type AgentMemoryEntry, type AgentMemorySearchHit } from '../../lib/api';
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
  const [kindFilter, setKindFilter] = useState<'all' | 'rule' | 'episodic' | 'semantic' | 'cursor'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<AgentMemorySearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newKind, setNewKind] = useState<'rule' | 'episodic' | 'semantic' | 'cursor'>('semantic');
  const [newValue, setNewValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ns = namespace.trim();
    setSearchHits(null);
    setSearchQuery('');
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
    if (searchQuery.trim()) {
      const s = await api.searchAgentMemory(ns, searchQuery.trim(), { includeProposed: true, limit: 30 });
      setSearchHits(s.hits ?? []);
    }
  }

  async function runSearch() {
    const ns = namespace.trim();
    const q = searchQuery.trim();
    if (!ns) return;
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      // Query across all kinds and filter client-side via kindFilter so toggling filter tabs never drops hits.
      const res = await api.searchAgentMemory(ns, q, {
        includeProposed: true,
        limit: 50,
      });
      setSearchHits(res.hits ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }

  async function confirmRule(entryKey: string) {
    const ns = namespace.trim();
    if (!ns) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmAgentRule(ns, entryKey);
      await reload();
      onNotice?.('ok', zh ? `规则 ${entryKey} 已确认生效` : `Rule ${entryKey} confirmed`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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
      setSearchHits((prev) => (prev ? prev.filter((h) => h.entry.entryKey !== key) : null));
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

  const displayedEntries: Array<{ entry: AgentMemoryEntry; score?: number; matchSource?: string }> = searchHits !== null
    ? searchHits
        .filter((h) => kindFilter === 'all' || h.entry.kind === kindFilter)
        .map((h) => ({ entry: h.entry, score: h.score, matchSource: h.matchSource }))
    : (kindFilter === 'all' ? entries : entries.filter((m) => m.kind === kindFilter)).map((entry) => ({ entry }));
  const pg = usePagination(displayedEntries, 10, [kindFilter, namespace, searchHits !== null ? searchQuery : '']);

  if (!namespace.trim()) {
    return <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{zh ? '未填写记忆命名空间（自动记忆沉淀已关闭）' : 'No memory namespace set (auto-consolidation disabled)'}</div>;
  }

  return (
    <div class="field-stack">
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        {(['all', 'rule', 'semantic', 'episodic', 'cursor'] as const).map((k) => (
          <button
            key={k}
            type="button"
            class={`pill-btn${kindFilter === k ? ' primary' : ''}`}
            onClick={() => setKindFilter(k)}
          >
            {k === 'rule' ? (zh ? 'rule (规则)' : 'rule') : k}
          </button>
        ))}
        <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{displayedEntries.length} / {entries.length}</span>
        <button type="button" class="pill-btn" disabled={busy} onClick={() => void clearAll()}>
          {zh ? '清空空间' : 'Clear all'}
        </button>
      </div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="search"
          class="field-input"
          data-memory-search-input
          style={{ flex: '1 1 200px' }}
          value={searchQuery}
          onInput={(e) => {
            const v = (e.currentTarget as HTMLInputElement).value;
            setSearchQuery(v);
            if (!v.trim()) setSearchHits(null);
          }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void runSearch(); } }}
          placeholder={zh ? 'FTS5 语义/关键词检索记忆与规则…' : 'Search memory & rules with FTS5…'}
        />
        <button type="button" class="pill-btn" data-memory-search-btn disabled={searching} onClick={() => void runSearch()}>
          {searching ? (zh ? '检索中…' : 'Searching…') : (zh ? '检索' : 'Search')}
        </button>
        {searchHits !== null && (
          <button type="button" class="pill-btn" onClick={() => { setSearchQuery(''); setSearchHits(null); }}>
            {zh ? '清除检索' : 'Clear'}
          </button>
        )}
      </div>
      {error && <div class="status-chip" style={{ color: 'var(--err)' }}>{error}</div>}
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        <input class="field-input mono" style={{ flex: '1 1 120px' }} value={newKey} onInput={(e) => setNewKey((e.currentTarget as HTMLInputElement).value)} placeholder="entry_key" />
        <select class="field-select" style={{ width: 'auto' }} value={newKind} onChange={(e) => setNewKind((e.currentTarget as HTMLSelectElement).value as 'rule' | 'semantic' | 'episodic' | 'cursor')}>
          <option value="rule">rule</option>
          <option value="semantic">semantic</option>
          <option value="episodic">episodic</option>
          <option value="cursor">cursor</option>
        </select>
        <input class="field-input" style={{ flex: '2 1 180px' }} value={newValue} onInput={(e) => setNewValue((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '记忆内容' : 'Memory value'} />
        <button type="button" class="pill-btn primary" disabled={busy || !newKey.trim()} onClick={() => void addEntry()}>
          + {zh ? '写入' : 'Put'}
        </button>
      </div>
      {pg.rows.map(({ entry: m, score, matchSource }) => (
        <div key={m.entryKey} class="node-health-row">
          <div style={{ minWidth: 0, flex: 1 }}>
            <span class="mono" style={{ fontWeight: 600 }}>{m.entryKey}</span>
            <span class={`status-chip${m.kind === 'rule' ? ' accent' : ''}`} style={{ marginLeft: '6px' }}>{m.kind}</span>
            {m.status === 'proposed' && (
              <span class="status-chip warn" data-memory-proposed-badge style={{ marginLeft: '6px' }}>
                {zh ? '待确认' : 'Proposed'}
              </span>
            )}
            {score !== undefined && (
              <span class="status-chip" style={{ marginLeft: '6px', fontSize: '10.5px' }}>
                {matchSource ?? 'fts5'} · {score}
              </span>
            )}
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
          {m.status === 'proposed' && (
            <button
              type="button"
              class="pill-btn primary"
              data-confirm-memory-rule={m.entryKey}
              disabled={busy}
              onClick={() => void confirmRule(m.entryKey)}
            >
              {zh ? '确认生效' : 'Confirm'}
            </button>
          )}
          <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void removeEntry(m.entryKey)}>✕</button>
        </div>
      ))}
      <PaginationControls p={pg} standalone />
    </div>
  );
}
