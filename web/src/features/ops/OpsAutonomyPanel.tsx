import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type OpsAutonomyView,
  type OpsHubConnectionView,
  type OpsHubTestResult,
  type OpsLedgerItem,
  type ScheduleSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import {
  buildHubConnectionPayload,
  getDefaultAutonomyDraft,
  mergeAutonomyDraft,
  normalizeAutonomyDraftForSave,
  validateAutonomyDraftLocal,
  OPS_EXCLUSIVE_WORKFLOW_IDS,
  type OpsAutonomyConfig,
  type HygieneTempCleanupAction,
  type RetentionQuarantineApplyAction,
  type RestartManagedNodeServiceAction,
} from './ops-autonomy-model';

const WHITELIST_ACTIONS: ReadonlyArray<{
  key: 'hygiene_temp_cleanup' | 'retention_quarantine_apply' | 'restart_managed_node_service' | 'hub_cache_warm';
  zh: string;
  en: string;
}> = [
  { key: 'hygiene_temp_cleanup', zh: '临时沙箱隔离清理', en: 'Temp sandbox quarantine cleanup' },
  { key: 'retention_quarantine_apply', zh: '过期输出隔离清理', en: 'Expired output quarantine cleanup' },
  { key: 'restart_managed_node_service', zh: '托管节点服务异常重启', en: 'Managed node service restart' },
  { key: 'hub_cache_warm', zh: 'Hub 升级包缓存预热', en: 'Hub upgrade cache warm' },
];

const HARDFLOOR_ACTIONS: ReadonlyArray<{ key: string; zh: string; en: string }> = [
  { key: 'release_rollout', zh: '版本升级', en: 'Release rollout' },
  { key: 'hub_service_restart', zh: 'Hub 服务重启', en: 'Hub service restart' },
  { key: 'set_role_concurrency_limit', zh: '角色并发调整', en: 'Role concurrency adjust' },
];

const OPS_WORKFLOW_LABELS: Record<string, string> = {
  'ops.fleet-patrol': '全网巡检',
  'ops.hub-guardian': 'Hub 守护',
  'ops.node-remediate': '节点修复',
  'ops.release-rollout-supervisor': '升级发布监督',
  'ops.system-hygiene': '系统隔离清理',
};

function fmtTime(raw?: string | null): string {
  if (!raw) return '—';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toLocaleString();
}

function statusTone(status: string): string {
  switch (status) {
    case 'succeeded': return 'ok';
    case 'failed': return 'err';
    case 'executing': return 'accent';
    case 'blocked': return 'err';
    default: return 'warn';
  }
}

function scheduleTriggerLabel(s: ScheduleSummary, zh: boolean): string {
  if (s.triggerKind === 'cron') return `cron: ${s.cronExpr ?? '—'}`;
  if (s.triggerKind === 'event') return zh ? '事件触发' : 'event';
  return zh ? `每 ${s.intervalSeconds ?? '?'} 秒` : `every ${s.intervalSeconds ?? '?'}s`;
}

export function OpsAutonomyPanel({ lang, onOpenSchedules }: { lang: Lang; onOpenSchedules?: () => void }) {
  const zh = lang === 'zh';
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<OpsAutonomyView | null>(null);
  const [draft, setDraft] = useState<OpsAutonomyConfig>(getDefaultAutonomyDraft());
  const [hub, setHub] = useState<OpsHubConnectionView | null>(null);
  const [hubUrl, setHubUrl] = useState('');
  const [hubNodeId, setHubNodeId] = useState('');
  const [hubToken, setHubToken] = useState('');
  const [hubBusy, setHubBusy] = useState<'save' | 'test' | null>(null);
  const [hubNotice, setHubNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [testResult, setTestResult] = useState<OpsHubTestResult | null>(null);
  const [ledger, setLedger] = useState<OpsLedgerItem[]>([]);
  const [schedules, setSchedules] = useState<ScheduleSummary[]>([]);
  const [schedBusy, setSchedBusy] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyNotice, setPolicyNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const ledgerPg = usePagination(ledger, 10, [ledger.length]);
  const errors = validateAutonomyDraftLocal(draft);

  async function loadAll() {
    setLoading(true);
    setError(null);
    const [autonomy, hubConn, ledgerRes, schedRes] = await Promise.allSettled([
      api.getOpsAutonomy(),
      api.getOpsHubConnection(),
      api.getOpsAutonomyLedger(100),
      api.getSchedules(),
    ]);
    const failed: string[] = [];
    if (autonomy.status === 'fulfilled') {
      setView(autonomy.value);
      setDraft(mergeAutonomyDraft(autonomy.value.config));
    } else {
      failed.push(autonomy.reason instanceof Error ? autonomy.reason.message : String(autonomy.reason));
    }
    if (hubConn.status === 'fulfilled') {
      setHub(hubConn.value);
      setHubUrl(hubConn.value.hub_url ?? '');
      setHubNodeId(hubConn.value.hub_node_id ?? '');
    } else {
      failed.push(hubConn.reason instanceof Error ? hubConn.reason.message : String(hubConn.reason));
    }
    if (ledgerRes.status === 'fulfilled') {
      setLedger(ledgerRes.value.items ?? []);
    } else {
      setLedger([]);
    }
    if (schedRes.status === 'fulfilled') {
      setSchedules(schedRes.value.schedules ?? []);
    } else {
      setSchedules([]);
    }
    if (failed.length > 0) setError(failed.join('；'));
    setLoading(false);
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function saveHub() {
    setHubBusy('save');
    setHubNotice(null);
    try {
      const saved = await api.saveOpsHubConnection(
        buildHubConnectionPayload({ hub_url: hubUrl, hub_node_id: hubNodeId, token: hubToken }),
      );
      setHub(saved);
      setHubToken('');
      setHubNotice({ tone: 'ok', text: zh ? '连接配置已保存' : 'Connection saved' });
    } catch (err) {
      setHubNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setHubBusy(null);
    }
  }

  async function testHub() {
    setHubBusy('test');
    setTestResult(null);
    setHubNotice(null);
    try {
      const res = await api.testOpsHubConnection(
        buildHubConnectionPayload({ hub_url: hubUrl, hub_node_id: hubNodeId, token: hubToken }),
      );
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, code: 'request_failed', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setHubBusy(null);
    }
  }

  async function savePolicy() {
    if (errors.length > 0) return;
    setSavingPolicy(true);
    setPolicyNotice(null);
    try {
      const res = await api.saveOpsAutonomy(normalizeAutonomyDraftForSave(draft) as unknown as Record<string, unknown>);
      setView((prev) => (prev ? { ...prev, config: res.config, source: 'file' } : prev));
      setDraft(mergeAutonomyDraft(res.config));
      setPolicyNotice({ tone: 'ok', text: zh ? '自治策略已保存' : 'Policy saved' });
      const ledgerRes = await api.getOpsAutonomyLedger(100).catch(() => null);
      if (ledgerRes) setLedger(ledgerRes.items ?? []);
    } catch (err) {
      setPolicyNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSavingPolicy(false);
    }
  }

  async function toggleSchedule(s: ScheduleSummary) {
    setSchedBusy(s.scheduleId);
    setError(null);
    try {
      const res = await api.updateSchedule(s.scheduleId, { enabled: !s.enabled });
      setSchedules((prev) => prev.map((x) => (x.scheduleId === s.scheduleId ? (res.schedule ?? { ...x, enabled: !s.enabled }) : x)));
    } catch (err) {
      setError(
        `${zh ? '切换定时任务状态失败' : 'Failed to toggle schedule'}（${s.name}）：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSchedBusy(null);
    }
  }

  const opsSchedules = schedules.filter((s) => s.targetKind === 'workflow' && OPS_EXCLUSIVE_WORKFLOW_IDS.includes(s.targetId));
  const circuits = Object.entries(view?.circuits ?? {}).filter(([, c]) => c.open_until || c.consecutive_failures > 0);

  const numInput = (value: number, onChange: (n: number) => void, opts?: { min?: number; max?: number; width?: string }) => (
    <input
      type="number"
      class="field-input mono"
      style={{ width: opts?.width ?? '110px', display: 'inline-block' }}
      min={opts?.min}
      max={opts?.max}
      value={Number.isFinite(value) ? value : ''}
      onInput={(e) => onChange(Number((e.currentTarget as HTMLInputElement).value))}
    />
  );

  const patchAction = <K extends keyof OpsAutonomyConfig['actions']>(
    key: K,
    patch: Partial<OpsAutonomyConfig['actions'][K]>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      actions: { ...prev.actions, [key]: { ...prev.actions[key], ...patch } },
    }));
  };

  return (
    <div class="field-stack" data-ops-autonomy-panel style={{ gap: '14px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>🔗 {zh ? 'Hub 连接' : 'Hub Connection'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span class={`status-chip ${hub?.configured ? 'ok' : ''}`}>{hub?.configured ? (zh ? '已连接配置' : 'Configured') : (zh ? '未配置' : 'Not configured')}</span>
            {hub?.configured && (
              <span class={`status-chip ${hub?.has_token ? 'ok' : 'warn'}`}>{hub?.has_token ? 'Token 已就绪' : '缺少 Token'}</span>
            )}
          </div>
        </div>
        <div class="field-stack" style={{ gap: '8px', marginTop: '8px' }}>
          <label style={{ fontSize: '12.5px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ minWidth: '96px' }}>{lang === 'zh' ? 'Hub 地址' : 'Hub URL'}</span>
            <input
              class="field-input mono"
              style={{ flex: '1', minWidth: '220px' }}
              placeholder="http://100.104.252.87:8790"
              value={hubUrl}
              onInput={(e) => setHubUrl((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label style={{ fontSize: '12.5px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ minWidth: '96px' }}>{lang === 'zh' ? 'Hub 节点 ID' : 'Hub Node ID'}</span>
            <input
              class="field-input mono"
              style={{ flex: '1', minWidth: '220px' }}
              placeholder="kdk-hub"
              value={hubNodeId}
              onInput={(e) => setHubNodeId((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label style={{ fontSize: '12.5px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ minWidth: '96px' }}>{lang === 'zh' ? '访问令牌' : 'Access Token'}</span>
            <input
              type="password"
              autoComplete="new-password"
              class="field-input mono"
              style={{ flex: '1', minWidth: '220px' }}
              placeholder={zh ? '留空保留已有 Token' : 'Leave blank to keep saved token'}
              value={hubToken}
              onInput={(e) => setHubToken((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" class="pill-btn primary" disabled={hubBusy !== null} onClick={() => void saveHub()}>
              {zh ? '保存连接' : 'Save Connection'}
            </button>
            <button type="button" class="pill-btn" disabled={hubBusy !== null} onClick={() => void testHub()}>
              {zh ? '测试连接' : 'Test Connection'}
            </button>
            {hubBusy && <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '处理中…' : 'working…'}</span>}
          </div>
          {hubNotice && <div class={`status-chip ${hubNotice.tone}`} style={{ whiteSpace: 'normal' }}>{hubNotice.text}</div>}
          {testResult && (
            testResult.ok
              ? <div class="status-chip ok" style={{ whiteSpace: 'normal' }}>{zh ? '连接成功' : 'Connection OK'}{typeof testResult.node_count === 'number' ? `（${zh ? '节点数' : 'nodes'} ${testResult.node_count}）` : ''}{testResult.hub_node_id ? ` · ${testResult.hub_node_id}` : ''}</div>
              : <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{testResult.code ?? 'error'}: {testResult.message ?? (zh ? '连接失败' : 'Connection failed')}</div>
          )}
        </div>
      </div>

      {view?.source === 'invalid_fail_closed' && (
        <div class="status-chip warn" style={{ whiteSpace: 'normal', padding: '10px 12px' }}>
          ⚠ {zh ? '配置文件无效，已回退为全部需人工审批的安全模式（修改并保存后恢复）' : 'Config invalid; fail-closed to approval-only mode (save to recover)'}
        </div>
      )}
      {view && !view.hub_configured && (
        <div class="status-chip" style={{ whiteSpace: 'normal', padding: '10px 12px' }}>
          ℹ {zh ? '未配置 Hub 连接时默认按本地节点视图运行；查询全网请先配置上方 Hub 连接。' : 'Without a Hub connection only the local node view is used; configure the Hub above for fleet-wide queries.'}
        </div>
      )}
      {error && <div class="status-chip err" style={{ whiteSpace: 'normal', padding: '10px 12px' }}>{error}</div>}
      {loading && <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '加载中…' : 'Loading…'}</div>}

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>🛡 {zh ? '自治策略与白名单' : 'Autonomy Policy & Whitelist'}</strong>
          <button type="button" class="pill-btn" onClick={() => void loadAll()}>↻ {zh ? '刷新' : 'Refresh'}</button>
        </div>
        <label style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px', marginTop: '8px' }}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, enabled: (e.currentTarget as HTMLInputElement).checked }))}
          />
          {zh ? '启用运维自治白名单' : 'Enable ops autonomy whitelist'}
        </label>

        <div class="field-stack" style={{ gap: '10px', marginTop: '10px' }}>
          {WHITELIST_ACTIONS.map(({ key, zh: zhLabel, en: enLabel }) => {
            const action = draft.actions[key];
            const hygiene = action as HygieneTempCleanupAction;
            const retention = action as RetentionQuarantineApplyAction;
            const restart = action as RestartManagedNodeServiceAction;
            return (
              <div key={key} class="inline-card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '13px' }}>
                    <input
                      type="checkbox"
                      checked={action.auto}
                      onChange={(e) => patchAction(key, { auto: (e.currentTarget as HTMLInputElement).checked })}
                    />
                    <strong>{zh ? zhLabel : enLabel}</strong>
                  </label>
                  <span class="wb-key-code">{key}</span>
                  <span class={`status-chip ${action.auto ? 'accent' : ''}`}>{action.auto ? (zh ? '自动白名单' : 'Auto') : (zh ? '需人工审批' : 'Approval')}</span>
                </div>
                <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', marginTop: '8px', fontSize: '12.5px' }}>
                  {key === 'hygiene_temp_cleanup' && (
                    <>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '最短保留（小时，≥24）' : 'Min age hours (≥24)'}
                        {numInput(hygiene.min_age_hours, (v) => patchAction(key, { min_age_hours: v }), { min: 24, width: '90px' })}
                      </label>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '单次条目（1–50）' : 'Items per run (1–50)'}
                        {numInput(hygiene.max_items_per_run, (v) => patchAction(key, { max_items_per_run: v }), { min: 1, max: 50, width: '80px' })}
                      </label>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '单次字节上限（≤5 GiB）' : 'Bytes per run (≤5 GiB)'}
                        {numInput(hygiene.max_bytes_per_run, (v) => patchAction(key, { max_bytes_per_run: v }), { min: 0, width: '140px' })}
                      </label>
                    </>
                  )}
                  {key === 'retention_quarantine_apply' && (
                    <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      {zh ? '单次字节上限（≤5 GiB）' : 'Bytes per run (≤5 GiB)'}
                      {numInput(retention.max_bytes_per_run, (v) => patchAction(key, { max_bytes_per_run: v }), { min: 0, width: '140px' })}
                    </label>
                  )}
                  {key === 'restart_managed_node_service' && (
                    <>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '连续探活失败（≥3）' : 'Consecutive probe failures (≥3)'}
                        {numInput(restart.min_consecutive_probe_failures, (v) => patchAction(key, { min_consecutive_probe_failures: v }), { min: 3, width: '80px' })}
                      </label>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '最短离线（秒，≥180）' : 'Min offline seconds (≥180)'}
                        {numInput(restart.min_offline_seconds, (v) => patchAction(key, { min_offline_seconds: v }), { min: 180, width: '90px' })}
                      </label>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '冷却（分钟，≥30）' : 'Cooldown minutes (≥30)'}
                        {numInput(restart.cooldown_minutes, (v) => patchAction(key, { cooldown_minutes: v }), { min: 30, width: '80px' })}
                      </label>
                      <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {zh ? '每节点每日（1–2 次）' : 'Per node per day (1–2)'}
                        {numInput(restart.max_per_node_per_day, (v) => patchAction(key, { max_per_node_per_day: v }), { min: 1, max: 2, width: '70px' })}
                      </label>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          <div class="inline-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginBottom: '6px' }}>
              {zh ? '以下动作始终需人工审批（安全底线，不可自动执行）' : 'These actions always require approval (hard floor)'}
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {HARDFLOOR_ACTIONS.map(({ key, zh: zhLabel, en: enLabel }) => (
                <span key={key} class="status-chip" title={key}>
                  🔒 {zh ? zhLabel : enLabel} · {zh ? '始终需人工审批' : 'approval only'}
                </span>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12.5px' }}>
            <strong>{zh ? '熔断器' : 'Circuit breaker'}</strong>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              {zh ? '连续失败阈值（1–5）' : 'Max consecutive failures (1–5)'}
              {numInput(draft.circuit_breaker.max_consecutive_failures, (v) => setDraft((prev) => ({ ...prev, circuit_breaker: { ...prev.circuit_breaker, max_consecutive_failures: v } })), { min: 1, max: 5, width: '70px' })}
            </label>
          </div>

          {circuits.length > 0 && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {circuits.map(([kind, c]) => {
                const open = c.open_until ? new Date(c.open_until).getTime() > Date.now() : false;
                return (
                  <span key={kind} class={`status-chip ${open ? 'warn' : c.consecutive_failures > 0 ? 'warn' : ''}`}>
                    {open
                      ? `⚡ ${kind} ${zh ? '熔断中，至' : 'open until'} ${fmtTime(c.open_until)}`
                      : `${kind} · ${zh ? '连续失败' : 'failures'} ${c.consecutive_failures}`}
                  </span>
                );
              })}
            </div>
          )}

          {errors.length > 0 && (
            <div class="status-chip err" style={{ whiteSpace: 'normal', display: 'block' }}>
              {errors.map((e) => <div key={e}>· {e}</div>)}
            </div>
          )}
          {policyNotice && <div class={`status-chip ${policyNotice.tone}`} style={{ whiteSpace: 'normal' }}>{policyNotice.text}</div>}
          <div>
            <button
              type="button"
              class="pill-btn primary"
              disabled={errors.length > 0 || savingPolicy}
              onClick={() => void savePolicy()}
            >
              {savingPolicy ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存策略' : 'Save Policy')}
            </button>
          </div>
        </div>
      </div>

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>⏱ {zh ? '运维定时计划与专属工作流' : 'Ops Schedules & Exclusive Workflows'}</strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span class="status-chip">{zh ? '默认关闭，确认白名单策略后再手动开启' : 'Disabled by default; enable after reviewing the whitelist'}</span>
            {onOpenSchedules && (
              <button type="button" class="pill-btn" onClick={onOpenSchedules}>
                {zh ? '在定时任务中管理 ↗' : 'Manage in Schedules ↗'}
              </button>
            )}
          </div>
        </div>
        {opsSchedules.length === 0 ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginTop: '8px' }}>
            {zh ? '暂无 ops 专属定时计划（后端启动时会创建默认计划）。' : 'No ops schedules yet (created by backend bootstrap).'}
          </div>
        ) : (
          <div style={{ overflowX: 'auto', marginTop: '8px' }}>
            <table style={{ width: '100%', fontSize: '12px', borderCollapse: 'collapse' }}>
              <thead><tr style={{ textAlign: 'left' }}><th>{zh ? '名称' : 'Name'}</th><th>workflow</th><th>{zh ? '触发' : 'Trigger'}</th><th>{zh ? '启用' : 'Enabled'}</th><th>{zh ? '最近状态' : 'Last status'}</th></tr></thead>
              <tbody>
                {opsSchedules.map((s) => (
                  <tr key={s.scheduleId} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    <td style={{ padding: '5px 6px' }}>{s.name}</td>
                    <td class="mono">{s.targetId}</td>
                    <td>{scheduleTriggerLabel(s, zh)}</td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`enable ${s.scheduleId}`}
                        checked={s.enabled}
                        disabled={schedBusy === s.scheduleId}
                        onChange={() => void toggleSchedule(s)}
                      />
                    </td>
                    <td><span class={`status-chip ${s.lastStatus === 'succeeded' ? 'ok' : s.lastStatus === 'failed' ? 'err' : ''}`}>{s.lastStatus ?? '—'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ marginTop: '10px', fontSize: '12.5px', color: 'var(--text-muted)' }}>
          {zh ? 'ops-assistant 专属可调工作流：' : 'ops-assistant exclusive workflows:'}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
          {OPS_EXCLUSIVE_WORKFLOW_IDS.map((id) => (
            <span key={id} class="status-chip mono" title={zh ? OPS_WORKFLOW_LABELS[id] ?? id : id}>
              {id}{zh && OPS_WORKFLOW_LABELS[id] ? ` · ${OPS_WORKFLOW_LABELS[id]}` : ''}
            </span>
          ))}
        </div>
      </div>

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>📜 {zh ? '最近自治执行记录' : 'Recent Autonomy Ledger'}</strong>
          <span class="status-chip">{ledger.length}</span>
        </div>
        {ledgerPg.rows.length === 0 ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginTop: '8px' }}>{zh ? '暂无执行记录' : 'No ledger entries'}</div>
        ) : (
          <div style={{ overflowX: 'auto', marginTop: '8px' }}>
            <table style={{ width: '100%', fontSize: '12px', borderCollapse: 'collapse' }}>
              <thead><tr style={{ textAlign: 'left' }}><th>{zh ? '时间' : 'Time'}</th><th>{zh ? '动作' : 'Action'}</th><th>{zh ? '目标' : 'Target'}</th><th>{zh ? '决策' : 'Decision'}</th><th>{zh ? '状态' : 'Status'}</th><th>{zh ? '结果/原因' : 'Reasons'}</th></tr></thead>
              <tbody>
                {ledgerPg.rows.map((item) => (
                  <tr key={item.ledger_id} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    <td style={{ padding: '5px 6px', whiteSpace: 'nowrap' }}>{fmtTime(item.created_at)}</td>
                    <td class="mono">{item.action_kind}</td>
                    <td class="mono">{item.target_node_id ?? '—'}</td>
                    <td><span class={`status-chip ${item.decision === 'auto' ? 'accent' : item.decision === 'blocked' ? 'err' : ''}`}>{item.decision === 'auto' ? (zh ? '白名单自治' : 'auto') : (zh ? '人工审批' : 'approval')}</span></td>
                    <td><span class={`status-chip ${statusTone(item.status)}`}>{item.status}</span></td>
                    <td>{item.reasons && item.reasons.length > 0 ? item.reasons.slice(0, 2).join('，') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <PaginationControls p={ledgerPg} />
          </div>
        )}
      </div>
    </div>
  );
}
