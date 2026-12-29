import { useEffect, useState } from 'preact/hooks';
import { api } from '../../../lib/api';
import { buildAssetsQuery, buildDuplicatesQuery } from '../fleet-models';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';
import { statusLabel } from '../../../lib/labels';
import { WorkbenchSection } from '../../../components/WorkbenchLayout';
import { JsonViewer } from '../../../components/JsonViewer';
import { showToast } from '../../../components/GlobalFeedbackHost';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

function fmtBytes(bytes?: unknown): string {
  const b = typeof bytes === 'number' ? bytes : Number(bytes);
  if (!Number.isFinite(b)) return '—';
  if (Math.abs(b) >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (Math.abs(b) >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (Math.abs(b) >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function fmtDateTime(iso?: string): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 16);
}

function growthDelta(g: Record<string, unknown> | null, zh: boolean): { text: string; pct: string; hint: string } {
  if (!g) return { text: '—', pct: '', hint: zh ? '加载中…' : 'Loading…' };
  if (g['status'] === 'empty') {
    return {
      text: zh ? '自动积累中' : 'Collecting',
      pct: '',
      hint: zh ? '系统每天自动记录快照，无需手动操作' : 'Daily snapshots are captured automatically',
    };
  }
  const pts = arr(g['points']);
  if (pts.length < 2) {
    const onlyDate = String(pts[0]?.['localDate'] ?? pts[0]?.['capturedAt'] ?? '').slice(0, 10);
    return {
      text: zh ? '已采 1 天' : '1 day logged',
      pct: '',
      hint: onlyDate
        ? (zh ? `已记录 ${onlyDate}，积累满 2 天后自动计算变化` : `Logged ${onlyDate}; delta appears after 2 days`)
        : (zh ? '积累满 2 天后自动计算变化' : 'Delta appears after 2 days'),
    };
  }
  const firstPt = pts[0] ?? {};
  const lastPt = pts[pts.length - 1] ?? {};
  const first = Number(firstPt['totalBytes']);
  const last = Number(lastPt['totalBytes']);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return { text: '—', pct: '', hint: '' };
  const delta = last - first;
  const pct = first > 0 ? ` (${delta >= 0 ? '+' : ''}${((delta / first) * 100).toFixed(1)}%)` : '';
  const startDate = String(firstPt['localDate'] ?? firstPt['capturedAt'] ?? '').slice(0, 10);
  const endDate = String(lastPt['localDate'] ?? lastPt['capturedAt'] ?? '').slice(0, 10);
  return {
    text: `${delta >= 0 ? '+' : '-'}${fmtBytes(Math.abs(delta))}`,
    pct,
    hint: startDate && endDate ? `${startDate} → ${endDate}` : '',
  };
}

const BREAKDOWN_META: Record<string, { zh: string; en: string; descZh: string; descEn: string; color: string }> = {
  runs: { zh: '任务运行与产物', en: 'Task runs & artifacts', descZh: '历史任务日志、中间结果与交付文件', descEn: 'Task logs, results, and artifacts', color: '#2563eb' },
  release_cache: { zh: '升级包缓存', en: 'Release cache', descZh: 'Hub 缓存的节点托管升级包（自动保留最新 3 版）', descEn: 'Cached release tarballs for fleet upgrades', color: '#7c3aed' },
  workspaces: { zh: '隔离工作树', en: 'Isolated worktrees', descZh: '代码修改任务的独立 git 工作树副本', descEn: 'Git worktrees for isolated write tasks', color: '#0891b2' },
  quarantine: { zh: '清理隔离区', en: 'Quarantine', descZh: '已安全移入隔离区、保留期内可恢复的文件', descEn: 'Recoverable quarantined files awaiting expiry', color: '#d97706' },
  outputs: { zh: '输出镜像', en: 'Output mirrors', descZh: '工作流与任务输出目录镜像', descEn: 'Mirrored workflow and task outputs', color: '#059669' },
  conversations: { zh: '对话归档', en: 'Conversations', descZh: '持久化对话上下文文件', descEn: 'Persisted conversation files', color: '#6366f1' },
  database: { zh: 'SQLite 状态库', en: 'SQLite state DB', descZh: '任务、会话、工作流与记忆数据库', descEn: 'Tasks, threads, workflows, and memory DB', color: '#64748b' },
};

const CANDIDATE_KIND_LABELS: Record<string, { zh: string; en: string }> = {
  worker_log: { zh: 'Worker 日志', en: 'Worker log' },
  event_log: { zh: '事件日志', en: 'Event log' },
  output_mirror: { zh: '输出镜像', en: 'Output mirror' },
  conversation: { zh: '旧对话文件', en: 'Conversation' },
  artifact: { zh: '过期产物', en: 'Artifact' },
  request_file: { zh: '请求文件', en: 'Request file' },
  result_file: { zh: '结果文件', en: 'Result file' },
};

interface QuarantineJobRow {
  jobId: string;
  createdAt: string;
  quarantineUntil: string;
  status: string;
  totalEntries: number;
  quarantinedCount: number;
  quarantinedBytes: number;
  expired: boolean;
}

type StorageView = 'storage' | 'growth' | 'assets';

export function StorageSection({
  zh,
  activeView = 'storage',
  onOpenOpsAutomation,
}: {
  zh: boolean;
  activeView?: StorageView | null;
  onOpenOpsAutomation?: () => void;
}) {
  const [localStatus, setLocalStatus] = useState<Record<string, unknown> | null>(null);
  const [fleetStatus, setFleetStatus] = useState<Record<string, unknown> | null>(null);
  const [fleetPlan, setFleetPlan] = useState<Record<string, unknown> | null>(null);
  const [growth30, setGrowth30] = useState<Record<string, unknown> | null>(null);
  const [quarantineJobs, setQuarantineJobs] = useState<QuarantineJobRow[]>([]);
  const [quarantineDays, setQuarantineDays] = useState<number>(7);
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);

  // Advanced data audit (lazy-loaded only when expanded)
  const [auditOpen, setAuditOpen] = useState(false);
  const [assetSummary, setAssetSummary] = useState<Record<string, unknown> | null>(null);
  const [dupAudit, setDupAudit] = useState<Record<string, unknown> | null>(null);
  const [verifyResult, setVerifyResult] = useState<Record<string, unknown> | null>(null);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  async function loadCore() {
    setBusyKey('load');
    const results = await Promise.allSettled([
      api.getStorageStatus(),
      api.getFleetStorageStatus(),
      api.getFleetStoragePlan(),
      api.getStorageGrowth('?days=30&horizonDays=30'),
      api.getStorageQuarantine(),
    ]);
    if (results[0].status === 'fulfilled') setLocalStatus(results[0].value as unknown as Record<string, unknown>);
    if (results[1].status === 'fulfilled') setFleetStatus(results[1].value);
    if (results[2].status === 'fulfilled') setFleetPlan(results[2].value);
    if (results[3].status === 'fulfilled') setGrowth30(results[3].value);
    if (results[4].status === 'fulfilled') {
      setQuarantineJobs(results[4].value.jobs ?? []);
      if (typeof results[4].value.quarantineDays === 'number') setQuarantineDays(results[4].value.quarantineDays);
    }
    const firstErr = results.find((r) => r.status === 'rejected');
    if (firstErr && firstErr.status === 'rejected') {
      setNotice({
        tone: 'err',
        text: `${zh ? '部分存储数据加载失败：' : 'Some storage data failed: '}${firstErr.reason instanceof Error ? firstErr.reason.message : String(firstErr.reason)}`,
      });
    }
    setBusyKey(null);
  }

  useEffect(() => {
    void loadCore();
  }, []);

  useEffect(() => {
    if (!auditOpen || assetSummary) return;
    void api.getAssets('?limit=1').then((v) => setAssetSummary(rec(v['summary']))).catch(() => {});
  }, [auditOpen, assetSummary]);

  async function applySafeCleanup() {
    setBusyKey('apply');
    setNotice(null);
    try {
      const res = await api.applyStorageRetention();
      const applied = rec(res.applied);
      const movedCount = Number(applied['movedCount'] ?? 0);
      const movedBytes = Number(applied['movedBytes'] ?? 0);
      setConfirmCleanup(false);
      const msg = movedCount > 0
        ? (zh
            ? `已将 ${movedCount} 个过期文件（共 ${fmtBytes(movedBytes)}）安全移入隔离区，${quarantineDays} 天内随时可恢复。`
            : `Moved ${movedCount} expired files (${fmtBytes(movedBytes)}) to recoverable quarantine (${quarantineDays}d retention).`)
        : (zh ? '当前没有满足过期条件的可清理文件。' : 'No expired files eligible for quarantine.');
      setNotice({ tone: 'ok', text: msg });
      showToast('ok', msg);
      await loadCore();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function restoreBatch(jobId: string) {
    setBusyKey(`restore:${jobId}`);
    setNotice(null);
    try {
      const res = await api.restoreStorageQuarantine(jobId);
      const count = res.restored?.restoredCount ?? 0;
      const fails = res.restored?.failures?.length ?? 0;
      setConfirmRestoreId(null);
      const restoreMsg = zh
        ? `已从隔离批次 ${jobId} 恢复 ${count} 个文件${fails > 0 ? `（${fails} 个文件因目标已存在等原因跳过）` : ''}。`
        : `Restored ${count} files from ${jobId}${fails > 0 ? ` (${fails} skipped)` : ''}.`;
      setNotice({ tone: fails > 0 ? 'accent' : 'ok', text: restoreMsg });
      showToast(fails > 0 ? 'accent' : 'ok', restoreMsg);
      await loadCore();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function runIntegrityVerify() {
    const built = buildAssetsQuery({ limit: 250, offset: 0 });
    if (!built.ok) return;
    setBusyKey('verify');
    try {
      setVerifyResult(await api.verifyAssets(built.query));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function runDupAudit() {
    const built = buildDuplicatesQuery({ limit: 20 });
    if (!built.ok) return;
    setBusyKey('dup');
    try {
      setDupAudit(await api.getAssetDuplicates(built.query));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  if (activeView === null) return <div data-storage-section style={{ display: 'none' }} />;

  const localCap = rec(fleetStatus?.['localStorageCapacity']);
  const localFs = rec(localStatus?.['filesystem']);
  const localUsedPct =
    typeof localCap['used_percent'] === 'number'
      ? (localCap['used_percent'] as number)
      : typeof localFs['usedPercent'] === 'number'
        ? (localFs['usedPercent'] as number)
        : null;
  const localAvailBytes = localCap['available_bytes'] ?? localFs['availableBytes'];
  const localTotalBytes = localCap['total_bytes'] ?? localFs['totalBytes'];
  const pressureLevel = String(localFs['level'] ?? (localUsedPct !== null && localUsedPct >= 85 ? 'warning' : 'normal'));

  const localPlan = rec(fleetPlan?.['local']);
  const localPlanCandidates = [...arr(localPlan['candidates'])].sort(
    (a, b) => Number(b['sizeBytes'] ?? 0) - Number(a['sizeBytes'] ?? 0),
  );
  const candidateCount = Number(localPlan['candidateCount'] ?? 0);
  const candidateBytes = Number(localPlan['candidateBytes'] ?? 0);

  const breakdownRows = arr(localStatus?.['breakdown']).map((row) => ({
    key: String(row['key'] ?? ''),
    files: Number(row['files'] ?? 0),
    bytes: Number(row['bytes'] ?? 0),
  }));
  const breakdownTotal = breakdownRows.reduce((sum, r) => sum + (Number.isFinite(r.bytes) ? r.bytes : 0), 0);

  const fleetNodes = arr(fleetStatus?.['nodes']);
  const fleetNodesPg = usePagination(fleetNodes, 10);
  const d30 = growthDelta(growth30, zh);
  const activeQuarantine = quarantineJobs.filter((j) => j.quarantinedCount > 0);

  const kpiLabels: Array<{ key: string; zh: string; en: string }> = [
    { key: 'assetCount', zh: '资产文件数', en: 'Asset files' },
    { key: 'runCount', zh: '关联任务数', en: 'Runs with assets' },
    { key: 'totalBytes', zh: '总存储占用', en: 'Total size' },
    { key: 'missingCount', zh: '缺失文件数', en: 'Missing files' },
    { key: 'blockedCount', zh: '受阻文件数', en: 'Blocked files' },
  ];

  return (
    <div data-storage-section class="field-stack" style={{ gap: '16px' }}>
      {notice && <div class={`status-chip ${notice.tone}`} style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      {/* 1. Storage Overview KPIs */}
      <WorkbenchSection
        title={zh ? '磁盘与空间概览' : 'Disk & Storage Overview'}
        subtitle={zh ? '掌握本机磁盘水位、空间去向与可安全释放容量（每日后台自动记录增长快照）' : 'Local disk pressure, space breakdown, reclaimable bytes, and automatic daily trend'}
        actions={(
          <>
            {onOpenOpsAutomation && (
              <button type="button" class="pill-btn" onClick={onOpenOpsAutomation}>
                ⚙ {zh ? '自动定时清理设置' : 'Auto-cleanup schedule'}
              </button>
            )}
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadCore()}>
              {busyKey === 'load' ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh')}
            </button>
          </>
        )}
      >
        <div class="wb-kpi-grid">
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '本机磁盘占用' : 'Local disk used'}</span>
            <strong class={`wb-kpi-value ${localUsedPct !== null && localUsedPct >= 85 ? 'warn' : ''}`}>
              {localUsedPct !== null ? `${localUsedPct}%` : '—'}
            </strong>
            {localUsedPct !== null && (
              <div class={`wb-progress ${localUsedPct >= 85 ? 'warn' : 'ok'}`}>
                <div style={{ width: `${Math.min(100, Math.max(0, localUsedPct))}%` }} />
              </div>
            )}
            <span class="wb-kpi-hint">{zh ? '水位状态' : 'Level'}: {statusLabel(pressureLevel, zh)}</span>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '可用磁盘空间' : 'Available space'}</span>
            <strong class="wb-kpi-value">{fmtBytes(localAvailBytes)}</strong>
            <span class="wb-kpi-hint">{zh ? '总容量' : 'Total'} {fmtBytes(localTotalBytes)}</span>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '预计可释放空间' : 'Reclaimable'}</span>
            <strong class={`wb-kpi-value ${candidateCount > 0 ? 'warn' : 'ok'}`}>{fmtBytes(candidateBytes)}</strong>
            <span class="wb-kpi-hint">
              {candidateCount > 0
                ? (zh ? `${candidateCount} 个过期文件可安全移入隔离区` : `${candidateCount} expired files ready`)
                : (zh ? '当前无过期文件，空间整洁' : 'No expired files')}
            </span>
          </div>
          <div class="wb-kpi wb-kpi-sub" data-storage-growth>
            <span class="wb-kpi-label">{zh ? '近 30 天空间变化' : '30-day growth'}</span>
            <strong class="wb-kpi-value" style={{ fontSize: '18px' }}>{d30.text}{d30.pct}</strong>
            <span class="wb-kpi-hint">{d30.hint}</span>
          </div>
        </div>
      </WorkbenchSection>

      {/* 2. Space Breakdown Visualization */}
      <WorkbenchSection
        title={zh ? '本机空间构成（谁占用了硬盘）' : 'Local Space Breakdown'}
        subtitle={
          breakdownTotal > 0
            ? (zh ? `KestrelDock 托管数据合计 ${fmtBytes(breakdownTotal)}` : `Total KestrelDock-managed data: ${fmtBytes(breakdownTotal)}`)
            : (zh ? '各托管目录文件数与字节占比' : 'Disk footprint by managed directory')
        }
      >
        {breakdownTotal > 0 && (
          <div
            style={{
              display: 'flex',
              height: '14px',
              borderRadius: '7px',
              overflow: 'hidden',
              background: 'var(--bg-subtle)',
              gap: '1px',
            }}
            aria-label={zh ? '存储占用占比条' : 'Storage breakdown bar'}
          >
            {breakdownRows.filter((r) => r.bytes > 0).map((r) => {
              const pct = Math.max(1.5, (r.bytes / breakdownTotal) * 100);
              const meta = BREAKDOWN_META[r.key];
              return (
                <div
                  key={r.key}
                  style={{ width: `${pct}%`, background: meta?.color ?? '#94a3b8' }}
                  title={`${meta ? (zh ? meta.zh : meta.en) : r.key}: ${fmtBytes(r.bytes)}`}
                />
              );
            })}
          </div>
        )}
        <div class="wb-scroll-x">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th>{zh ? '数据类别' : 'Category'}</th>
                <th>{zh ? '说明' : 'Description'}</th>
                <th style={{ textAlign: 'right' }}>{zh ? '文件数' : 'Files'}</th>
                <th style={{ textAlign: 'right' }}>{zh ? '占用空间' : 'Size'}</th>
                <th style={{ textAlign: 'right' }}>{zh ? '占比' : 'Share'}</th>
              </tr>
            </thead>
            <tbody>
              {breakdownRows.map((r) => {
                const meta = BREAKDOWN_META[r.key];
                const share = breakdownTotal > 0 ? `${((r.bytes / breakdownTotal) * 100).toFixed(1)}%` : '0%';
                return (
                  <tr key={r.key}>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                        <span style={{ width: '10px', height: '10px', borderRadius: '3px', background: meta?.color ?? '#94a3b8', display: 'inline-block' }} />
                        {meta ? (zh ? meta.zh : meta.en) : r.key}
                      </span>
                    </td>
                    <td style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{meta ? (zh ? meta.descZh : meta.descEn) : '—'}</td>
                    <td class="mono" style={{ textAlign: 'right' }}>{r.files}</td>
                    <td class="mono" style={{ textAlign: 'right', fontWeight: 600 }}>{fmtBytes(r.bytes)}</td>
                    <td class="mono" style={{ textAlign: 'right', color: 'var(--text-muted)' }}>{share}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </WorkbenchSection>

      {/* 3. Safe Cleanup & Quarantine Recovery Workbench */}
      <WorkbenchSection
        title={zh ? '安全清理与隔离区恢复' : 'Safe Cleanup & Quarantine Recovery'}
        subtitle={
          zh
            ? `清理只将过期文件移入可恢复隔离区（保留 ${quarantineDays} 天），绝不删除活跃任务或用户项目源码`
            : `Cleanup moves expired files to recoverable quarantine (${quarantineDays}d retention); active tasks and source repos are never touched`
        }
        actions={
          candidateCount > 0 && !confirmCleanup ? (
            <button
              type="button"
              class="pill-btn primary"
              data-apply-safe-cleanup
              disabled={busyKey !== null}
              onClick={() => setConfirmCleanup(true)}
            >
              {zh ? `一键安全清理 (${candidateCount} 项 · ${fmtBytes(candidateBytes)})` : `Safe Cleanup (${candidateCount} · ${fmtBytes(candidateBytes)})`}
            </button>
          ) : null
        }
      >
        {confirmCleanup && (
          <div class="inline-card" style={{ borderColor: 'var(--accent)', padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div style={{ fontSize: '12.5px' }}>
              <strong>{zh ? '确认移入隔离区？' : 'Confirm move to quarantine?'}</strong>
              <div style={{ color: 'var(--text-secondary)', marginTop: '2px' }}>
                {zh
                  ? `将把 ${candidateCount} 个过期运行文件（共 ${fmtBytes(candidateBytes)}）移入隔离区，${quarantineDays} 天内可随时在下方一键恢复。`
                  : `Will move ${candidateCount} expired files (${fmtBytes(candidateBytes)}) into quarantine; recoverable for ${quarantineDays} days.`}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => setConfirmCleanup(false)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" disabled={busyKey !== null} onClick={() => void applySafeCleanup()}>
                {busyKey === 'apply' ? (zh ? '清理中…' : 'Cleaning…') : (zh ? '确认安全移入隔离区' : 'Confirm Quarantine')}
              </button>
            </div>
          </div>
        )}

        <div data-fleet-storage-plan class="field-stack" style={{ gap: '10px' }}>
          {localPlanCandidates.length === 0 ? (
            <div class="wb-info-note">
              {zh
                ? `当前无待清理过期文件（受保护 ${String(localPlan['protectedCount'] ?? 0)} 项 · 跳过 ${String(localPlan['skippedCount'] ?? 0)} 项）。可前往「运维自动化」开启每日定时隔离清理。`
                : `No expired cleanup candidates (protected: ${String(localPlan['protectedCount'] ?? 0)}, skipped: ${String(localPlan['skippedCount'] ?? 0)}).`}
            </div>
          ) : (
            <div class="wb-scroll-x">
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ textAlign: 'left' }}>
                    <th>{zh ? '类别' : 'Kind'}</th>
                    <th>{zh ? '相对路径' : 'Relative path'}</th>
                    <th style={{ textAlign: 'right' }}>{zh ? '大小' : 'Size'}</th>
                  </tr>
                </thead>
                <tbody>
                  {localPlanCandidates.slice(0, 10).map((c, i) => {
                    const kindKey = String(c['kind'] ?? '');
                    const label = CANDIDATE_KIND_LABELS[kindKey] ? (zh ? CANDIDATE_KIND_LABELS[kindKey].zh : CANDIDATE_KIND_LABELS[kindKey].en) : kindKey;
                    return (
                      <tr key={i}>
                        <td><span class="status-chip accent">{label}</span></td>
                        <td class="mono" style={{ maxWidth: '460px' }} title={String(c['relativePath'] ?? '')}>{String(c['relativePath'] ?? '')}</td>
                        <td class="mono" style={{ textAlign: 'right' }}>{fmtBytes(c['sizeBytes'])}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {localPlanCandidates.length > 10 && (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>
                  {zh ? `仅展示占用最大的前 10 项（共 ${localPlanCandidates.length} 项）` : `Showing top 10 of ${localPlanCandidates.length} candidates`}
                </div>
              )}
            </div>
          )}

          {activeQuarantine.length > 0 && (
            <div class="field-stack" style={{ gap: '8px', marginTop: '6px' }}>
              <strong style={{ fontSize: '13px' }}>{zh ? `可恢复的隔离区批次 (${activeQuarantine.length})` : `Recoverable Quarantine Batches (${activeQuarantine.length})`}</strong>
              <div class="wb-scroll-x">
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ textAlign: 'left' }}>
                      <th>{zh ? '批次 ID' : 'Batch ID'}</th>
                      <th>{zh ? '移入时间' : 'Quarantined at'}</th>
                      <th>{zh ? '保留到期' : 'Expires at'}</th>
                      <th style={{ textAlign: 'right' }}>{zh ? '文件 / 大小' : 'Files / Size'}</th>
                      <th style={{ textAlign: 'right' }}>{zh ? '操作' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeQuarantine.map((j) => (
                      <tr key={j.jobId}>
                        <td class="mono">{j.jobId}</td>
                        <td class="mono" style={{ fontSize: '12px' }}>{fmtDateTime(j.createdAt)}</td>
                        <td class="mono" style={{ fontSize: '12px' }}>
                          {fmtDateTime(j.quarantineUntil)}
                          {j.expired && <span class="status-chip warn" style={{ marginLeft: '6px' }}>{zh ? '已到期' : 'Expired'}</span>}
                        </td>
                        <td class="mono" style={{ textAlign: 'right' }}>{j.quarantinedCount} / {fmtBytes(j.quarantinedBytes)}</td>
                        <td style={{ textAlign: 'right' }}>
                          {confirmRestoreId === j.jobId ? (
                            <span style={{ display: 'inline-flex', gap: '6px' }}>
                              <button type="button" class="pill-btn" onClick={() => setConfirmRestoreId(null)}>{zh ? '取消' : 'Cancel'}</button>
                              <button type="button" class="pill-btn primary" disabled={busyKey !== null} onClick={() => void restoreBatch(j.jobId)}>
                                {busyKey === `restore:${j.jobId}` ? (zh ? '恢复中…' : 'Restoring…') : (zh ? '确认恢复' : 'Confirm')}
                              </button>
                            </span>
                          ) : (
                            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => setConfirmRestoreId(j.jobId)}>
                              {zh ? '恢复文件' : 'Restore'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </WorkbenchSection>

      {/* 4. Fleet Disk Capacity Table */}
      <WorkbenchSection
        title={zh ? '集群各节点磁盘水位' : 'Fleet Node Disk Capacity'}
        subtitle={zh ? '对比本机与所有远端节点的磁盘剩余空间与健康状态' : 'Compare disk headroom and health across local and remote nodes'}
      >
        <div class="wb-scroll-x" data-fleet-storage-nodes>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th>{zh ? '节点' : 'Node'}</th>
                <th>{zh ? '状态' : 'Status'}</th>
                <th style={{ minWidth: '180px' }}>{zh ? '磁盘占用' : 'Disk Usage'}</th>
                <th style={{ textAlign: 'right' }}>{zh ? '可用 / 总容量' : 'Available / Total'}</th>
                <th>{zh ? '健康' : 'Health'}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="mono">
                  <strong>{String(fleetStatus?.['localNodeId'] ?? 'local')}</strong>
                  <span class="status-chip accent" style={{ marginLeft: '6px' }}>{zh ? '本机' : 'Local'}</span>
                </td>
                <td><span class="status-chip ok">{statusLabel('online', zh)}</span></td>
                <td>
                  {localUsedPct !== null ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div class={`wb-progress ${localUsedPct >= 85 ? 'warn' : 'ok'}`} style={{ flex: 1 }}>
                        <div style={{ width: `${Math.min(100, Math.max(0, localUsedPct))}%` }} />
                      </div>
                      <span class="mono" style={{ fontSize: '12px', minWidth: '42px' }}>{localUsedPct}%</span>
                    </div>
                  ) : '—'}
                </td>
                <td class="mono" style={{ textAlign: 'right' }}>{fmtBytes(localAvailBytes)} / {fmtBytes(localTotalBytes)}</td>
                <td><span class={`status-chip ${pressureLevel === 'normal' ? 'ok' : 'warn'}`}>{statusLabel(pressureLevel, zh)}</span></td>
              </tr>
              {fleetNodesPg.rows.map((n, i) => {
                const cap = rec(n['storageCapacity']);
                const h = rec(n['health']);
                const pct = typeof cap['used_percent'] === 'number' ? (cap['used_percent'] as number) : null;
                return (
                  <tr key={i} data-storage-node={String(n['nodeId'])}>
                    <td class="mono"><strong>{String(n['nodeId'])}</strong></td>
                    <td>
                      <span class={`status-chip ${n['online'] ? 'ok' : 'warn'}`}>
                        {n['online'] ? statusLabel('online', zh) : statusLabel('offline', zh)}
                      </span>
                    </td>
                    <td>
                      {pct !== null ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <div class={`wb-progress ${pct >= 85 ? 'warn' : 'ok'}`} style={{ flex: 1 }}>
                            <div style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
                          </div>
                          <span class="mono" style={{ fontSize: '12px', minWidth: '42px' }}>{pct}%</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{n['error'] ? String(n['error']).slice(0, 60) : '—'}</span>
                      )}
                    </td>
                    <td class="mono" style={{ textAlign: 'right' }}>
                      {pct !== null ? `${fmtBytes(cap['available_bytes'])} / ${fmtBytes(cap['total_bytes'])}` : '—'}
                    </td>
                    <td>{String(h['state'] ?? '—')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {fleetNodes.length > 10 && <PaginationControls p={fleetNodesPg} />}
      </WorkbenchSection>

      {/* 5. Collapsible Advanced Audit (formerly Data Assets tab) */}
      <details
        class="inline-card"
        style={{ padding: '12px 14px' }}
        onToggle={(e) => setAuditOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>
          {zh ? '高级审计：文件完整性校验、重复文件空间分析与原始数据' : 'Advanced Audit: Integrity Check, Duplicate Files & Raw Data'}
        </summary>
        <div class="field-stack" data-storage-assets style={{ gap: '14px', marginTop: '14px' }}>
          {assetSummary && (
            <div class="wb-kpi-grid">
              {kpiLabels.map(({ key, zh: lz, en }) => (
                <div key={key} class="wb-kpi wb-kpi-sub">
                  <span class="wb-kpi-label">{zh ? lz : en}</span>
                  <strong class={`wb-kpi-value ${key === 'missingCount' || key === 'blockedCount' ? (Number(assetSummary[key] ?? 0) > 0 ? 'warn' : 'ok') : ''}`}>
                    {key === 'totalBytes' ? fmtBytes(assetSummary[key]) : String(assetSummary[key] ?? 0)}
                  </strong>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runIntegrityVerify()}>
              {busyKey === 'verify' ? (zh ? '校验中…' : 'Verifying…') : (zh ? '运行文件完整性校验' : 'Verify file integrity')}
            </button>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runDupAudit()}>
              {busyKey === 'dup' ? (zh ? '扫描中…' : 'Scanning…') : (zh ? '扫描重复文件空间' : 'Scan duplicate files')}
            </button>
          </div>

          {verifyResult && (
            <div class="wb-kpi wb-kpi-sub" style={{ gap: '6px' }}>
              <span class="wb-kpi-label">{zh ? '完整性校验结果' : 'Integrity result'}</span>
              {typeof verifyResult['ok'] === 'boolean' && (
                <strong class={`wb-kpi-value ${verifyResult['ok'] ? 'ok' : 'warn'}`} style={{ fontSize: '16px' }}>
                  {verifyResult['ok'] ? (zh ? '全部文件完整' : 'All files intact') : (zh ? '发现缺失或异常文件' : 'Issues detected')}
                </strong>
              )}
              <details>
                <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>{zh ? '展开校验明细' : 'Expand details'}</summary>
                <JsonViewer value={verifyResult} zh={zh} maxHeight={260} />
              </details>
            </div>
          )}

          {dupAudit && (
            <div class="field-stack" data-dup-audit style={{ gap: '8px' }}>
              <div class="wb-kpi-grid">
                <div class="wb-kpi wb-kpi-sub">
                  <span class="wb-kpi-label">{zh ? '重复文件组' : 'Duplicate groups'}</span>
                  <strong class="wb-kpi-value">{String(dupAudit['duplicateGroupsTotal'] ?? 0)}</strong>
                </div>
                <div class="wb-kpi wb-kpi-sub">
                  <span class="wb-kpi-label">{zh ? '重复文件数' : 'Duplicate files'}</span>
                  <strong class="wb-kpi-value">{String(dupAudit['duplicateFileCount'] ?? 0)}</strong>
                </div>
                <div class="wb-kpi wb-kpi-sub">
                  <span class="wb-kpi-label">{zh ? '重复占用空间' : 'Duplicate footprint'}</span>
                  <strong class="wb-kpi-value">{fmtBytes(dupAudit['independentDuplicateBytes'])}</strong>
                </div>
              </div>
              <details>
                <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>{zh ? '展开重复文件明细' : 'Expand duplicate details'}</summary>
                <JsonViewer value={dupAudit} zh={zh} maxHeight={260} />
              </details>
            </div>
          )}

          <details>
            <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>{zh ? '查看原始存储状态与清理计划 JSON' : 'Raw storage status & plan JSON'}</summary>
            <JsonViewer value={{ localStatus, fleetPlan, growth30 }} zh={zh} maxHeight={260} />
          </details>
        </div>
      </details>
    </div>
  );
}
