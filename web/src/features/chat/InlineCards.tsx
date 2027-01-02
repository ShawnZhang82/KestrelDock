import { useEffect, useState } from 'preact/hooks';
import {
  api,
  parseArtifactUri,
  type TaskSummary,
  type WorkflowArtifactRecord,
  type WorkflowRunSummary,
} from '../../lib/api';
import { type Lang, t } from '../../lib/i18n';

export interface ArtifactPreviewTarget {
  taskRunId: string;
  name: string;
  mimeType?: string;
  stageId?: string;
  /** Optional direct URLs for non-artifact deliverables (e.g. task workspace files). */
  downloadUrl?: string;
  previewUrl?: string;
}

function stageTone(status: string): string {
  if (status === 'succeeded') return 'ok';
  if (status === 'awaiting_approval') return 'warn';
  if (status === 'failed' || status === 'timed_out') return 'err';
  if (status === 'running') return 'accent';
  return '';
}

interface WorkflowStepperCardProps {
  lang: Lang;
  run: WorkflowRunSummary;
  onInspectRun: (run: WorkflowRunSummary) => void;
  onPreviewArtifact: (art: ArtifactPreviewTarget) => void;
}

export function WorkflowStepperCard({
  lang,
  run,
  onInspectRun,
  onPreviewArtifact,
}: WorkflowStepperCardProps) {
  const [artifacts, setArtifacts] = useState<WorkflowArtifactRecord[]>([]);

  useEffect(() => {
    let active = true;
    if (run.status === 'succeeded' || run.status === 'awaiting_approval') {
      api
        .getWorkflowRunArtifacts(run.runId)
        .then((res) => {
          if (active && Array.isArray(res.artifacts)) {
            setArtifacts(res.artifacts);
          }
        })
        .catch(() => {
          // ignore transient artifact fetch error
        });
    }
    return () => {
      active = false;
    };
  }, [run.runId, run.status]);

  const stages = Object.values(run.stages ?? {});
  const featuredArtifacts = artifacts.filter((a) =>
    /\.(pptx|mp4|webm|srt|md|xlsx|docx|png|jpg|webp|json)$/i.test(a.uri) &&
    !a.uri.endsWith('rag-context.md') &&
    !a.uri.endsWith('.log'),
  );

  return (
    <div class={`inline-card ${run.status === 'awaiting_approval' ? 'warn' : ''}`}>
      <div class="inline-card-head">
        <span class="inline-card-title">
          <span class={`dot ${stageTone(run.status) || 'accent'}`} />
          <span>{run.workflowId}</span>
          <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', fontWeight: 400 }}>
            {run.runId}
          </span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span class={`status-chip ${stageTone(run.status)}`}>{run.status}</span>
          <button type="button" class="pill-btn" onClick={() => onInspectRun(run)}>
            {t(lang, 'openInDrawer')}
          </button>
        </div>
      </div>

      {stages.length > 0 && (
        <div class="stage-stepper" aria-label="Workflow stages">
          {stages.map((st) => (
            <span key={st.nodeId} class={`stage-pill ${stageTone(st.status)}`} title={st.assignedNodeId || ''}>
              <span>{st.nodeId}</span>
              {st.assignedNodeId && st.status !== 'pending' && st.status !== 'skipped' && (
                <span class="mono" style={{ opacity: 0.75, fontSize: '10.5px' }}>@{st.assignedNodeId}</span>
              )}
            </span>
          ))}
        </div>
      )}

      {featuredArtifacts.length > 0 && (
        <div class="artifact-chip-row">
          {featuredArtifacts.slice(0, 6).map((art) => {
            const parsed = parseArtifactUri(art.uri);
            if (!parsed) return null;
            return (
              <button
                key={art.artifactId}
                type="button"
                class="artifact-chip"
                onClick={() =>
                  onPreviewArtifact({
                    taskRunId: parsed.taskRunId,
                    name: parsed.name,
                    mimeType: art.mimeType,
                    stageId: art.stageId,
                  })
                }
              >
                <span>📎</span>
                <span>{parsed.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface WriterDiffCardProps {
  lang: Lang;
  task: TaskSummary;
  onInspectWriter: (task: TaskSummary) => void;
}

export function WriterDiffCard({ lang, task, onInspectWriter }: WriterDiffCardProps) {
  return (
    <div class="inline-card warn">
      <div class="inline-card-head">
        <span class="inline-card-title">
          <span class="dot warn" />
          <span>{t(lang, 'writerApprovals')} · {task.role}</span>
          <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', fontWeight: 400 }}>
            {task.run_id}
          </span>
        </span>
        <button type="button" class="pill-btn primary" onClick={() => onInspectWriter(task)}>
          {t(lang, 'openInDrawer')}
        </button>
      </div>
      {task.summary && (
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{task.summary.slice(0, 220)}</div>
      )}
    </div>
  );
}
