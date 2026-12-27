import { parseJsonText } from './workflow-model';

interface JsonFieldProps {
  label: string;
  text: string;
  onText: (t: string) => void;
  onParsed?: (v: unknown | undefined) => void;
  rows?: number;
  placeholder?: string;
}

export function JsonField({ label, text, onText, onParsed, rows = 4, placeholder }: JsonFieldProps) {
  const parsed = parseJsonText(text);
  return (
    <label class="field-group">
      <span class="field-label">{label}</span>
      <textarea
        class="field-textarea mono"
        rows={rows}
        value={text}
        placeholder={placeholder}
        onInput={(e) => {
          const t = (e.currentTarget as HTMLTextAreaElement).value;
          onText(t);
          const p = parseJsonText(t);
          if (p.ok) onParsed?.(p.value);
        }}
      />
      {!parsed.ok && <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>JSON 格式错误: {parsed.error}</span>}
    </label>
  );
}
