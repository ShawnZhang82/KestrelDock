import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { type Lang, t } from '../lib/i18n';

export interface CommandPaletteAction {
  id: string;
  label: string;
  sub?: string;
  group: string;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  lang: Lang;
  actions: CommandPaletteAction[];
  onClose: () => void;
}

export function CommandPalette({ open, lang, actions, onClose }: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 14);
    return actions
      .filter((a) => `${a.label} ${a.sub ?? ''} ${a.group}`.toLowerCase().includes(q))
      .slice(0, 14);
  }, [actions, query]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      if (!dlg.open) dlg.showModal();
      setTimeout(() => inputRef.current?.focus(), 10);
    } else if (dlg.open) {
      dlg.close();
    }
  }, [open]);

  function handleKeyDown(ev: KeyboardEvent) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setSelectedIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setSelectedIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
    } else if (ev.key === 'Enter' && filtered[selectedIdx]) {
      ev.preventDefault();
      const item = filtered[selectedIdx]!;
      onClose();
      item.onSelect();
    } else if (ev.key === 'Escape') {
      onClose();
    }
  }

  return (
    <dialog
      ref={dialogRef}
      class="cmd-dialog"
      aria-label="Command Palette"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div class="cmd-search-row">
        <span style={{ color: 'var(--text-muted)' }}>⌘</span>
        <input
          ref={inputRef}
          class="cmd-search-input"
          type="text"
          value={query}
          onInput={(e) => {
            setQuery((e.currentTarget as HTMLInputElement).value);
            setSelectedIdx(0);
          }}
          onKeyDown={handleKeyDown}
          placeholder={t(lang, 'searchPlaceholder')}
        />
        <span class="kbd">ESC</span>
      </div>
      <div class="cmd-list" role="listbox">
        {filtered.length === 0 ? (
          <div style={{ padding: '18px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '13px' }}>
            —
          </div>
        ) : (
          filtered.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={idx === selectedIdx}
              class={`cmd-item ${idx === selectedIdx ? 'selected' : ''}`}
              onClick={() => {
                onClose();
                item.onSelect();
              }}
              onMouseEnter={() => setSelectedIdx(idx)}
            >
              <span>{item.label}</span>
              <span class="cmd-item-sub">{item.sub ?? item.group}</span>
            </button>
          ))
        )}
      </div>
    </dialog>
  );
}
