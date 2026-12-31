import { useEffect, useRef, useState } from 'preact/hooks';
import {
  api,
  type ProjectVerificationSpecView,
  type VerificationSpecAuditView,
} from '../../lib/api';

interface ProjectVerificationSectionProps {
  zh: boolean;
  projectId: string;
}

export function ProjectVerificationSection({ zh, projectId }: ProjectVerificationSectionProps) {
  const [spec, setSpec] = useState<ProjectVerificationSpecView | null>(null);
  const [audit, setAudit] = useState<VerificationSpecAuditView | null>(null);
  const [editing, setEditing] = useState(false);
  const [jsonDraft, setJsonDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const reqSeqRef = useRef(0);

  async function load(targetProjectId = projectId) {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setFeedback(null);
    try {
      const res = await api.getProjectVerification(targetProjectId);
      if (seq !== reqSeqRef.current) return;
      setSpec(res.verification);
      setAudit(res.audit);
      if (res.verification) {
        setJsonDraft(JSON.stringify(res.verification, null, 2));
      } else {
        setJsonDraft('');
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    setEditing(false);
    setSpec(null);
    setAudit(null);
    setJsonDraft('');
    void load(projectId);
    return () => { reqSeqRef.current += 1; };
  }, [projectId]);

  async function handleScaffold(persist: boolean) {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.scaffoldProjectVerification(projectId, persist);
      setSpec(res.verification);
      setAudit(res.audit);
      setJsonDraft(JSON.stringify(res.verification, null, 2));
      if (!persist) setEditing(true);
      setFeedback({
        tone: 'ok',
        text: persist
          ? (zh ? '已自动探测代码库并保存 .kdk/verification.yaml' : 'Scaffolded and saved .kdk/verification.yaml')
          : (zh ? '已生成验证契约草案，请检查后点击保存' : 'Scaffolded draft — review and click Save'),
      });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveJson() {
    setBusy(true);
    setFeedback(null);
    try {
      const parsed = JSON.parse(jsonDraft) as ProjectVerificationSpecView;
      const res = await api.saveProjectVerification(projectId, parsed);
      setSpec(res.verification);
      setAudit(res.audit);
      setJsonDraft(JSON.stringify(res.verification, null, 2));
      setEditing(false);
      setFeedback({ tone: 'ok', text: zh ? '已校验并保存验证契约' : 'Validated and saved verification spec' });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="inline-card" data-project-verification-section={projectId}>
      <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '6px' }}>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '12.5px' }}>
            {zh ? '🧪 项目实证验证契约（.kdk/verification.yaml · P48）' : '🧪 Project Verification Harness (P48)'}
          </strong>
          {spec ? (
            <span class={`status-chip ${audit?.ok === false ? 'err' : 'ok'}`}>
              {spec.app_name} · {spec.surface} · {audit?.ok === false ? (zh ? '校验异常' : 'Invalid') : (zh ? '已就绪' : 'Valid')}
            </span>
          ) : (
            <span class="status-chip">{zh ? '未配置' : 'Not configured'}</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="pill-btn"
            data-scaffold-verification
            disabled={busy || loading}
            onClick={() => void handleScaffold(true)}
          >
            {busy ? '…' : (zh ? '⚡ 自动探测并保存' : '⚡ Auto-Scaffold & Save')}
          </button>
          <button
            type="button"
            class="pill-btn"
            data-edit-verification
            disabled={busy || loading}
            onClick={() => {
              if (!jsonDraft && spec) setJsonDraft(JSON.stringify(spec, null, 2));
              setEditing(!editing);
            }}
          >
            {editing ? (zh ? '收起编辑' : 'Close editor') : (zh ? '编辑 JSON' : 'Edit JSON')}
          </button>
        </div>
      </div>

      {loading && <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>{zh ? '读取验证契约中…' : 'Loading verification spec…'}</div>}
      {feedback && <div class={`status-chip ${feedback.tone}`} style={{ marginTop: '6px', whiteSpace: 'normal' }}>{feedback.text}</div>}

      {audit && audit.errors.length > 0 && (
        <div style={{ fontSize: '11.5px', color: 'var(--err)', marginTop: '6px' }}>
          {audit.errors.map((e, i) => <div key={i}>• {e}</div>)}
        </div>
      )}
      {audit && audit.warnings.length > 0 && (
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {audit.warnings.map((w, i) => <div key={i}>ℹ {w}</div>)}
        </div>
      )}

      {!loading && !spec && !editing && (
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>
          {zh
            ? '尚未配置验证契约。点击「自动探测并保存」可根据 package.json / pyproject.toml / Cargo.toml 自动生成 Launch / Doctor / Drive / Evidence / Cleanup 与用户视角 Feature Map。'
            : 'No verification harness yet. Click Auto-Scaffold to inspect this workspace and generate a Launch/Doctor/Drive/Evidence/Cleanup spec and Feature Map.'}
        </div>
      )}

      {!loading && spec && !editing && (
        <div class="field-stack" style={{ gap: '6px', marginTop: '8px', fontSize: '12px' }}>
          <div><strong>Launch:</strong> <code class="mono">{spec.launch.command}</code> <span style={{ color: 'var(--text-muted)' }}>({spec.launch.ready_signal})</span></div>
          <div><strong>Doctor:</strong> <code class="mono">{spec.doctor.command}</code> <span style={{ color: 'var(--text-muted)' }}>({spec.doctor.expected_signal})</span></div>
          <div><strong>Drive:</strong> {spec.drive.harness}</div>
          <div>
            <strong>Evidence:</strong> <code class="mono">{spec.evidence.output_dir}</code> · {spec.evidence.artifacts.join(', ')}
            {spec.evidence.keep_after_cleanup && <span class="status-chip ok" style={{ marginLeft: '6px' }}>{zh ? '清理保留证据 ✓' : 'Evidence preserved ✓'}</span>}
          </div>
          <div>
            <strong>Cleanup:</strong> <span class="mono">{spec.cleanup.command}</span>
            {spec.cleanup.kill_owned_only && <span class="status-chip ok" style={{ marginLeft: '6px' }}>{zh ? '仅回收自有进程 ✓' : 'Owned PIDs only ✓'}</span>}
          </div>
          {spec.features.length > 0 && (
            <div style={{ marginTop: '4px' }}>
              <strong>{zh ? `用户视角 Feature Map（${spec.features.length}）` : `Feature Map (${spec.features.length})`}</strong>
              <div class="field-stack" style={{ gap: '4px', marginTop: '4px' }}>
                {spec.features.map((f) => (
                  <div key={f.id} style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--bg-canvas)' }}>
                    <div><strong>{f.name}</strong> <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>({f.id} · {f.entry_point})</span></div>
                    <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)', marginTop: '2px' }}>{f.observable_end_state}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {editing && (
        <div class="field-stack" style={{ gap: '6px', marginTop: '8px' }}>
          <textarea
            class="field-textarea mono"
            rows={12}
            data-verification-json-editor
            value={jsonDraft}
            placeholder='{"schema_version":1,"app_name":"..."}'
            onInput={(e) => setJsonDraft((e.currentTarget as HTMLTextAreaElement).value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleScaffold(false)}>
              {zh ? '生成草案到编辑器' : 'Load scaffold draft'}
            </button>
            <button type="button" class="pill-btn primary" data-save-verification-json disabled={busy || !jsonDraft.trim()} onClick={() => void handleSaveJson()}>
              {busy ? '…' : (zh ? '校验并保存' : 'Validate & Save')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
