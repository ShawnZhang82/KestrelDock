import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type TeamRunSummary } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { isTerminalWorkflowStatus } from '../../lib/chat-workflow-launch';

interface InlineWorkflowLinkedCardProps {
  lang: Lang;
  runId: string;
  workflowId: string;
  status: string;
  awaitingApprovalStage?: string | null;
  onOpenDrawer: () => void;
  onDecision: (runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) => Promise<void>;
}

export function InlineWorkflowLinkedCard({
  lang,
  runId,
  workflowId,
  status,
  awaitingApprovalStage,
  onOpenDrawer,
  onDecision,
}: InlineWorkflowLinkedCardProps) {
  const zh = lang === 'zh';
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [doneText, setDoneText] = useState<string | null>(null);
  const [live, setLive] = useState<{ status: string; awaiting: string | null } | null>(null);
  const terminalRef = useRef(isTerminalWorkflowStatus(status));

  useEffect(() => {
    let alive = true;
    terminalRef.current = isTerminalWorkflowStatus(status);
    const tick = async () => {
      if (terminalRef.current) return;
      try {
        const res = await api.getWorkflowRun(runId);
        if (!alive || !res.run) return;
        const stages = Object.values(res.run.stages ?? {}) as Array<{ status: string; nodeId?: string }>;
        const appr = stages.find((s) => s.status === 'awaiting_approval')?.nodeId ?? null;
        terminalRef.current = isTerminalWorkflowStatus(res.run.status);
        setLive({ status: res.run.status, awaiting: appr });
      } catch { /* keep last known state */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2500);
    return () => { alive = false; window.clearInterval(timer); };
  }, [runId]);

  const effStatus = live?.status ?? status;
  const effAwaiting = live ? live.awaiting : (awaitingApprovalStage ?? null);

  useEffect(() => {
    setDoneText(null);
  }, [effAwaiting]);

  async function decide(decision: 'approved' | 'rejected') {
    if (!effAwaiting) return;
    setBusy(true);
    setErr(null);
    try {
      await onDecision(runId, effAwaiting, decision, note);
      setDoneText(decision === 'approved' ? (zh ? '已批准' : 'Approved') : (zh ? '已拒绝' : 'Rejected'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class={`inline-card ${effAwaiting && !doneText ? 'warn' : ''}`} data-inline-wf-card={runId} style={{ padding: '10px 12px' }}>
      <div class="inline-card-head">
        <span class="inline-card-title" style={{ fontSize: '12.5px' }}>
          ⚡ {workflowId} · <span class="mono">{runId}</span>
        </span>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          <span class={`status-chip ${doneText && effAwaiting ? 'ok' : effAwaiting ? 'warn' : effStatus === 'succeeded' ? 'ok' : 'accent'}`}>
            {doneText && effAwaiting ? doneText : (effAwaiting ? `⏸ ${effAwaiting}` : effStatus)}
          </span>
          <button type="button" class="pill-btn" onClick={onOpenDrawer}>
            {zh ? '在抽屉中打开' : 'Open in drawer'}
          </button>
        </div>
      </div>
      {effAwaiting && !doneText && (
        <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            class="field-input"
            style={{ flex: 1, minWidth: '160px', fontSize: '12px' }}
            placeholder={zh ? '审批备注（可选）' : 'Approval note (optional)'}
            value={note}
            onInput={(e) => setNote((e.currentTarget as HTMLInputElement).value)}
          />
          <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void decide('approved')}>
            {zh ? '批准' : 'Approve'}
          </button>
          <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy} onClick={() => void decide('rejected')}>
            {zh ? '拒绝' : 'Reject'}
          </button>
        </div>
      )}
      {err && <div style={{ fontSize: '11.5px', color: 'var(--err)', marginTop: '4px' }}>{err}</div>}
    </div>
  );
}

interface InlineArenaChatCardProps {
  zh: boolean;
  teamRunId: string;
  onOpenDetail: (teamRunId: string) => void;
}

export function InlineArenaChatCard({ zh, teamRunId, onOpenDetail }: InlineArenaChatCardProps) {
  const [run, setRun] = useState<TeamRunSummary | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    api.getTeamRun(teamRunId)
      .then((res) => {
        if (!alive) return;
        setRun(res.teamRun);
        setErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setErr(e instanceof Error ? e.message : String(e));
      });
    return () => { alive = false; };
  }, [teamRunId, nonce]);

  return (
    <div class="inline-card" data-inline-arena-card={teamRunId} style={{ padding: '10px 12px', marginTop: '6px' }}>
      <div class="inline-card-head">
        <span style={{ fontSize: '12.5px' }}>
          ⚔ {zh ? '竞技场 / 团队运行' : 'Team / Arena'} · <span class="mono">{teamRunId}</span>
        </span>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          {run?.status && <span class={`status-chip ${run.status === 'succeeded' ? 'ok' : 'accent'}`}>{run.status}</span>}
          {run?.winnerTeamId && <span class="status-chip ok">优胜: {run.winnerTeamId}</span>}
          <button type="button" class="pill-btn" onClick={() => onOpenDetail(teamRunId)}>
            {zh ? '查看对比详情' : 'View details'}
          </button>
        </div>
      </div>
      {err && (
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {err}{' '}
          <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => setNonce((n) => n + 1)}>{zh ? '重试' : 'Retry'}</button>
        </div>
      )}
      {!run && !err && <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>{zh ? '加载中…' : 'Loading…'}</div>}
      {run && (run.results ?? []).length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' }}>
          {(run.results ?? []).slice(0, 3).map((r) => (
            <div key={r.teamId} style={{ fontSize: '12px' }}>
              <strong>{r.teamName || r.teamId}</strong>
              {r.score !== undefined ? ` · ${r.score}分` : ''}
              <span style={{ color: 'var(--text-muted)' }}> — {(r.summary || '').replace(/\s+/g, ' ').slice(0, 90)}{(r.summary || '').length > 90 ? '…' : ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
