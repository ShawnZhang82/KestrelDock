import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type ProjectExtensionsView } from '../../lib/api';

interface ProjectExtensionsSectionProps {
  zh: boolean;
  projectId: string;
  isRemote?: boolean;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * P59.2b: Visualizes detected `.kdk/` declarative project extensions
 * (`instructions.md`, `skills/`, `workflows/`, `verification.yaml`, warnings)
 * and offers a non-destructive 1-click starter scaffold.
 */
export function ProjectExtensionsSection({ zh, projectId, isRemote = false }: ProjectExtensionsSectionProps) {
  const [ext, setExt] = useState<ProjectExtensionsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const reqSeqRef = useRef(0);

  async function load(targetProjectId = projectId) {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setFeedback(null);
    try {
      const res = await api.getProjectExtensions(targetProjectId);
      if (seq !== reqSeqRef.current) return;
      setExt(res);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    setExt(null);
    setBusy(false);
    if (isRemote) {
      setLoading(false);
      setFeedback(null);
      return;
    }
    void load(projectId);
    return () => { reqSeqRef.current += 1; };
  }, [projectId, isRemote]);

  async function handleScaffold() {
    if (isRemote) return;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.scaffoldProjectExtensions(projectId);
      if (seq !== reqSeqRef.current) return;
      setExt(res);
      const createdCount = res.created?.length ?? 0;
      const skippedCount = res.skipped?.length ?? 0;
      setFeedback({
        tone: 'ok',
        text: createdCount > 0
          ? (zh
              ? `已生成 ${createdCount} 个示例文件：${res.created.join('、')}${skippedCount > 0 ? `（跳过已有 ${skippedCount} 个）` : ''}`
              : `Created ${createdCount} starter file(s): ${res.created.join(', ')}${skippedCount > 0 ? ` (skipped ${skippedCount} existing)` : ''}`)
          : (zh
              ? '示例 .kdk/ 扩展文件已全部存在，未覆盖任何已有内容。'
              : 'All starter .kdk/ files already exist; nothing was overwritten.'),
      });
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (seq === reqSeqRef.current) setBusy(false);
    }
  }

  const hasInstructions = Boolean(ext?.instructions?.present);
  const skillCount = ext?.skills?.length ?? 0;
  const workflowCount = ext?.workflows?.length ?? 0;
  const warningCount = ext?.warnings?.length ?? 0;

  return (
    <section class="inline-card" data-project-extensions-section={projectId} aria-label={zh ? '项目 .kdk 扩展配置' : 'Project .kdk Extensions'}>
      <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '6px' }}>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '12.5px' }}>
            {zh ? '🧩 项目扩展契约（.kdk/ · P59.2）' : '🧩 Project Extensions (.kdk/ · P59.2)'}
          </strong>
          {ext ? (
            <span class={`status-chip ${ext.has_kdk_dir ? 'ok' : ''}`} data-kdk-dir-status>
              {ext.has_kdk_dir ? (zh ? '已启用 .kdk/' : '.kdk/ detected') : (zh ? '未初始化' : 'Not initialized')}
            </span>
          ) : null}
          {warningCount > 0 && (
            <span class="status-chip warn" data-kdk-warnings-badge>
              {zh ? `${warningCount} 条提示` : `${warningCount} warning(s)`}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            class="pill-btn"
            data-refresh-kdk-extensions
            disabled={isRemote || busy || loading}
            onClick={() => void load(projectId)}
          >
            {loading ? '…' : (zh ? '刷新' : 'Refresh')}
          </button>
          <button
            type="button"
            class="pill-btn primary"
            data-scaffold-kdk-extensions
            disabled={isRemote || busy || loading}
            onClick={() => void handleScaffold()}
          >
            {busy ? '…' : (zh ? '⚡ 生成示例 .kdk/' : '⚡ Scaffold .kdk/')}
          </button>
        </div>
      </div>

      {isRemote && (
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }} data-kdk-remote-notice>
          {zh
            ? '该项目归属远端节点，本机无法直接扫描或生成其 .kdk/ 扩展目录（任务派发到目标节点时会自动加载）。'
            : 'This project resides on a remote node; local .kdk/ scanning and scaffolding are unavailable here (extensions are loaded automatically on the target node during execution).'}
        </div>
      )}

      {!isRemote && loading && (
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>
          {zh ? '扫描项目 .kdk/ 扩展中…' : 'Scanning .kdk/ extensions…'}
        </div>
      )}

      {feedback && (
        <div class={`status-chip ${feedback.tone}`} data-kdk-scaffold-feedback style={{ marginTop: '6px', whiteSpace: 'normal' }}>
          {feedback.text}
        </div>
      )}

      {!loading && ext && (
        <div class="field-stack" style={{ gap: '8px', marginTop: '8px' }}>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }} data-kdk-summary-chips>
            <span class={`status-chip ${hasInstructions ? 'ok' : ''}`} data-kdk-instructions-chip>
              instructions.md: {hasInstructions ? (zh ? `已加载 (${formatBytes(ext.instructions?.size_bytes)})` : `Loaded (${formatBytes(ext.instructions?.size_bytes)})`) : (zh ? '未配置' : 'None')}
            </span>
            <span class={`status-chip ${skillCount > 0 ? 'ok' : ''}`} data-kdk-skills-chip>
              skills/: {skillCount}
            </span>
            <span class={`status-chip ${workflowCount > 0 ? 'ok' : ''}`} data-kdk-workflows-chip>
              workflows/: {workflowCount}
            </span>
            <span class={`status-chip ${ext.has_verification_yaml ? 'ok' : ''}`} data-kdk-verification-chip>
              verification.yaml: {ext.has_verification_yaml ? (zh ? '已配置' : 'Present') : (zh ? '未配置' : 'None')}
            </span>
          </div>

          {!ext.has_kdk_dir && (
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              {zh
                ? '该项目尚未创建 .kdk/ 目录。点击「生成示例 .kdk/」可无损创建 .kdk/instructions.md 与示例技能模板（绝不覆盖已有文件，只读声明式加载，不执行任意脚本）。'
                : 'No .kdk/ directory detected yet. Click "Scaffold .kdk/" to safely create starter instructions.md and an example skill without overwriting existing files.'}
            </div>
          )}

          {hasInstructions && ext.instructions?.preview && (
            <details class="inline-card" style={{ padding: '6px 10px' }} data-kdk-instructions-preview>
              <summary style={{ cursor: 'pointer', fontSize: '12px', fontWeight: 600 }}>
                {zh ? '查看 .kdk/instructions.md 预览' : 'Preview .kdk/instructions.md'}
                {ext.instructions.truncated && (
                  <span class="status-chip warn" style={{ marginLeft: '6px' }}>{zh ? '已按上限截断' : 'Truncated'}</span>
                )}
              </summary>
              <pre
                role="region"
                aria-label={zh ? '.kdk/instructions.md 内容预览' : '.kdk/instructions.md preview'}
                tabIndex={0}
                class="mono"
                style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', maxHeight: '200px', overflowY: 'auto', marginTop: '6px', marginBottom: 0 }}
              >
                <code>{ext.instructions.preview}</code>
              </pre>
            </details>
          )}

          {skillCount > 0 && (
            <div data-kdk-skills-list>
              <div class="field-label" style={{ marginBottom: '4px' }}>{zh ? `项目技能（${skillCount}）` : `Project Skills (${skillCount})`}</div>
              <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '12px', display: 'grid', gap: '4px' }}>
                {ext.skills.map((s) => (
                  <li key={s.id}>
                    <strong>{s.name}</strong> <code class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{s.relative_path}</code>
                    {s.description && <span style={{ color: 'var(--text-secondary)' }}> — {s.description}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {workflowCount > 0 && (
            <div data-kdk-workflows-list>
              <div class="field-label" style={{ marginBottom: '4px' }}>{zh ? `项目工作流模板（${workflowCount}）` : `Project Workflow Templates (${workflowCount})`}</div>
              <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '12px', display: 'grid', gap: '4px' }}>
                {ext.workflows.map((w) => (
                  <li key={w.id}>
                    <strong>{w.name}</strong> <code class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{w.relative_path}</code>
                    {w.description && <span style={{ color: 'var(--text-secondary)' }}> — {w.description}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {warningCount > 0 && (
            <ul data-kdk-warnings-list style={{ margin: 0, paddingLeft: '18px', fontSize: '11.5px', color: 'var(--warn, #d97706)' }}>
              {ext.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
