import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../../lib/api';

interface EvalCaseItem {
  caseId: string;
  title: string;
  prompt: string;
  targetKind: 'agent' | 'team';
  targetId: string;
  tags?: string[];
}

interface EvalSuiteItem {
  suiteId: string;
  name: string;
  description?: string;
  updatedAt?: string;
  cases: EvalCaseItem[];
}

interface EvalCaseResultItem {
  caseId: string;
  passed: boolean;
  score: number;
  durationMs: number;
  tokensUsed: number;
  failures: string[];
}

interface EvalRunReportItem {
  runId: string;
  suiteId: string;
  label: string;
  recordedAt: string;
  totalCases: number;
  passedCases: number;
  passRate: number;
  avgScore: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTokens: number;
  results: EvalCaseResultItem[];
}

interface EvalComparisonItem {
  baselineLabel: string;
  candidateLabel: string;
  passRateDelta: number;
  avgScoreDelta: number;
  avgLatencyMsDelta: number;
  avgTokensDelta: number;
  improvements: string[];
  regressions: string[];
  verdict: 'improved' | 'regressed' | 'neutral';
}

export function GoldenEvalSection({ zh }: { zh: boolean }) {
  const [suites, setSuites] = useState<EvalSuiteItem[]>([]);
  const [selectedSuiteId, setSelectedSuiteId] = useState<string>('');
  const [runs, setRuns] = useState<EvalRunReportItem[]>([]);
  const [comparison, setComparison] = useState<EvalComparisonItem | null>(null);
  const [runLabel, setRunLabel] = useState('candidate');
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const runsReqIdRef = useRef(0);

  async function loadSuites() {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listEvalSuites();
      const list = (res.suites ?? []) as unknown as EvalSuiteItem[];
      setSuites(list);
      setSelectedSuiteId((prev) => {
        if (list.length === 0) return '';
        if (prev && list.some((s) => s.suiteId === prev)) return prev;
        return list[0]!.suiteId;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function loadRuns(suiteId: string) {
    const reqId = ++runsReqIdRef.current;
    if (!suiteId) {
      setRuns([]);
      return;
    }
    try {
      const res = await api.listEvalSuiteRuns(suiteId);
      if (reqId !== runsReqIdRef.current) return;
      setRuns((res.runs ?? []) as unknown as EvalRunReportItem[]);
    } catch (err) {
      if (reqId !== runsReqIdRef.current) return;
      setRuns([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void loadSuites();
  }, []);

  useEffect(() => {
    setComparison(null);
    if (selectedSuiteId) void loadRuns(selectedSuiteId);
    else setRuns([]);
  }, [selectedSuiteId]);

  const activeSuite = suites.find((s) => s.suiteId === selectedSuiteId) ?? null;

  async function handleRunSuite() {
    if (!activeSuite || running) return;
    const targetSuiteId = activeSuite.suiteId;
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runEvalSuite(targetSuiteId, {
        label: runLabel.trim() || 'candidate',
      });
      const report = res.report as unknown as EvalRunReportItem | undefined;
      const cmp = (res.comparison ?? null) as unknown as EvalComparisonItem | null;
      setComparison(cmp);
      if (report) {
        setNotice(
          zh
            ? `评测完成：通过 ${report.passedCases}/${report.totalCases}（均分 ${report.avgScore}，平均耗时 ${report.avgLatencyMs}ms）`
            : `Eval completed: ${report.passedCases}/${report.totalCases} passed (avg score ${report.avgScore}, ${report.avgLatencyMs}ms)`,
        );
      }
      await loadRuns(targetSuiteId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div class="field-stack" data-golden-eval-section style={{ gap: '12px' }}>
      <div class="inline-card" style={{ padding: '12px 14px', gap: '10px' }}>
        <div class="inline-card-head">
          <div>
            <strong style={{ fontSize: '13.5px' }}>{zh ? '🎯 Golden Eval 回归评测套件' : '🎯 Golden Eval Regression Suites'}</strong>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
              {zh
                ? '在单聊或群聊顶栏点击「📌 录为评测」沉淀真实对话用例，可在此一键运行回归并对比模型/Prompt 改动的 A/B 指标。'
                : 'Capture real threads via "Save Eval" in chat, run regression suites, and inspect A/B comparison verdicts.'}
            </div>
          </div>
          <button type="button" class="pill-btn" disabled={loading || running} onClick={() => void loadSuites()}>
            {loading ? (zh ? '刷新中…' : 'Loading…') : (zh ? '刷新' : 'Refresh')}
          </button>
        </div>

        {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}
        {notice && <div class="status-chip ok" style={{ whiteSpace: 'normal' }}>{notice}</div>}

        {suites.length === 0 && !loading ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '暂无评测套件。请先在对话页点击「📌 录为评测」录制首个回归用例。' : 'No eval suites yet. Capture a thread from Chat first.'}
          </div>
        ) : (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select
              class="field-select"
              data-eval-suite-select
              style={{ width: 'auto', minWidth: '220px' }}
              disabled={running}
              value={selectedSuiteId}
              onChange={(e) => setSelectedSuiteId((e.currentTarget as HTMLSelectElement).value)}
            >
              {suites.map((s) => (
                <option key={s.suiteId} value={s.suiteId}>
                  {s.name} ({s.suiteId} · {s.cases.length} {zh ? '用例' : 'cases'})
                </option>
              ))}
            </select>
            <input
              type="text"
              class="field-input"
              data-eval-run-label
              style={{ width: '160px' }}
              value={runLabel}
              onInput={(e) => setRunLabel((e.currentTarget as HTMLInputElement).value)}
              placeholder={zh ? '版本标签（如 v2）' : 'Run label'}
            />
            <button
              type="button"
              class="pill-btn primary"
              data-eval-run-btn
              disabled={!activeSuite || activeSuite.cases.length === 0 || running}
              onClick={() => void handleRunSuite()}
            >
              {running ? (zh ? '评测执行中…' : 'Running…') : (zh ? '🚀 运行回归评测' : '🚀 Run Suite')}
            </button>
          </div>
        )}
      </div>

      {comparison && (
        <div
          class="inline-card"
          data-eval-comparison-card
          style={{
            padding: '10px 14px',
            borderColor: comparison.verdict === 'improved' ? 'var(--ok)' : comparison.verdict === 'regressed' ? 'var(--err)' : 'var(--border-subtle)',
          }}
        >
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <strong>{zh ? 'A/B 对比裁决' : 'A/B Verdict'}</strong>
            <span class={`status-chip ${comparison.verdict === 'improved' ? 'ok' : comparison.verdict === 'regressed' ? 'err' : ''}`}>
              {comparison.verdict}
            </span>
            <span class="mono" style={{ fontSize: '11.5px' }}>
              {comparison.baselineLabel} → {comparison.candidateLabel}
            </span>
            <span class="mono" style={{ fontSize: '11.5px' }}>
              Δpass={(comparison.passRateDelta * 100).toFixed(1)}% · Δscore={comparison.avgScoreDelta >= 0 ? `+${comparison.avgScoreDelta}` : comparison.avgScoreDelta} · Δlatency={comparison.avgLatencyMsDelta}ms
            </span>
          </div>
        </div>
      )}

      {activeSuite && (
        <div class="inline-card" style={{ padding: '12px 14px', gap: '8px' }}>
          <strong style={{ fontSize: '13px' }}>
            {zh ? `套件用例（${activeSuite.cases.length}）` : `Suite Cases (${activeSuite.cases.length})`}
          </strong>
          {activeSuite.cases.map((c) => (
            <div key={c.caseId} class="node-health-row">
              <div style={{ minWidth: 0, flex: 1 }}>
                <span class="mono" style={{ fontWeight: 600 }}>{c.caseId}</span>
                <span class="status-chip accent" style={{ marginLeft: '6px', fontSize: '10.5px' }}>
                  {c.targetKind}:{c.targetId}
                </span>
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                  {c.title}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {runs.length > 0 && (
        <div class="inline-card" data-eval-runs-list style={{ padding: '12px 14px', gap: '8px' }}>
          <strong style={{ fontSize: '13px' }}>
            {zh ? `历史评测报告（${runs.length}）` : `Run History (${runs.length})`}
          </strong>
          {runs.map((r) => (
            <details key={r.runId} class="entity-card" style={{ padding: '8px 10px' }}>
              <summary style={{ cursor: 'pointer', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12px' }}>
                <strong class="mono">{r.label}</strong>
                <span class={`status-chip ${r.passRate >= 1 ? 'ok' : r.passRate >= 0.6 ? 'warn' : 'err'}`}>
                  {r.passedCases}/{r.totalCases} ({Math.round(r.passRate * 100)}%)
                </span>
                <span class="mono">score={r.avgScore}</span>
                <span class="mono">{r.avgLatencyMs}ms (p95 {r.p95LatencyMs}ms)</span>
                {r.avgTokens > 0 && <span class="mono">{r.avgTokens} tok</span>}
                <span style={{ color: 'var(--text-muted)', marginLeft: 'auto', fontSize: '11px' }}>{r.recordedAt}</span>
              </summary>
              <div class="field-stack" style={{ marginTop: '8px', gap: '4px' }}>
                {r.results.map((cr) => (
                  <div key={cr.caseId} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', fontSize: '11.5px' }}>
                    <span class="mono">{cr.caseId}</span>
                    <span class={`status-chip ${cr.passed ? 'ok' : 'err'}`}>{cr.passed ? 'PASS' : 'FAIL'} · {cr.score}</span>
                    <span class="mono">{cr.durationMs}ms</span>
                    {cr.failures.length > 0 && (
                      <span style={{ color: 'var(--err)' }}>{cr.failures.join('; ')}</span>
                    )}
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
