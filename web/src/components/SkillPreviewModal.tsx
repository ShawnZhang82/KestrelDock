import { useEffect, useState } from 'preact/hooks';
import { api } from '../lib/api';

interface SkillPreviewModalProps {
  zh: boolean;
  skillId: string;
  onClose: () => void;
}

export function SkillPreviewModal({ zh, skillId, onClose }: SkillPreviewModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skill, setSkill] = useState<{
    id: string;
    description?: string;
    content?: string;
    required_tools?: string[];
    tags?: string[];
  } | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api.getSkillDetail(skillId)
      .then((res) => {
        if (!alive) return;
        setSkill(res.skill ?? null);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [skillId]);

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-skill-preview={skillId} style={{ maxWidth: '860px', width: '95vw', maxHeight: '88vh', overflowY: 'auto' }}>
        <div class="inline-card-head">
          <strong class="mono">SKILL · {skillId}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        {loading && <div style={{ marginTop: '10px', color: 'var(--text-muted)' }}>{zh ? '加载中…' : 'Loading…'}</div>}
        {error && <div class="status-chip" style={{ color: 'var(--err)', marginTop: '10px' }}>{error}</div>}
        {skill && !loading && (
          <div class="field-stack" style={{ marginTop: '10px' }}>
            {skill.description && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{skill.description}</div>}
            {skill.required_tools && skill.required_tools.length > 0 && (
              <div style={{ fontSize: '11.5px' }}>
                required_tools: {skill.required_tools.map((t) => <span key={t} class="status-chip mono" style={{ marginRight: '4px' }}>{t}</span>)}
              </div>
            )}
            <pre class="mono" style={{ whiteSpace: 'pre-wrap', fontSize: '12px', maxHeight: '55vh', overflowY: 'auto', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '8px' }}>
              {skill.content ?? (zh ? '（无内容）' : '(no content)')}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
