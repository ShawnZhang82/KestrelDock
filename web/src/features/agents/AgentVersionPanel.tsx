import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentRolloutPolicyInfo,
  type AgentVersionEventItem,
  type AgentVersionItem,
} from '../../lib/api';
import type { AgentFormSubmitValues } from './agent-form-payload';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import {
  buildRegisterVersionPayload,
  buildRolloutPolicyBody,
  buildVersionActionBody,
  candidateRolloutVersions,
  rolloutPolicyToFormState,
  shouldReloadRolloutFormOnRefresh,
  type RolloutFormState,
} from './version-governance-model';

interface AgentVersionPanelProps {
  zh: boolean;
  agentId: string;
  activeOwner: string;
  buildFormValues: () => AgentFormSubmitValues;
  onChanged?: () => void;
}

type VersionActionKind = 'activate' | 'rollback' | 'deprecate';

function formatPolicyLabel(p: AgentRolloutPolicyInfo | null): string {
  if (!p) return '无灰度（全部流量走当前激活版本）';
  if (p.strategy === 'percentage') return `percentage ${p.percentage}% → ${p.candidate_version}`;
  return `allowlist (${p.initiator_ids?.length ?? 0} 个发起者) → ${p.candidate_version}`;
}

export function AgentVersionPanel({ zh, agentId, activeOwner, buildFormValues, onChanged }: AgentVersionPanelProps) {
  const [versions, setVersions] = useState<AgentVersionItem[]>([]);
  const [rollout, setRollout] = useState<AgentRolloutPolicyInfo | null>(null);
  const [rolloutForm, setRolloutForm] = useState<RolloutFormState>(() => rolloutPolicyToFormState(null));
  const [events, setEvents] = useState<AgentVersionEventItem[]>([]);
  const [eventsMeta, setEventsMeta] = useState<{ nextAfterId: number; hasMore: boolean }>({ nextAfterId: 0, hasMore: false });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{ kind: VersionActionKind; version: string; isDeprecated: boolean } | null>(null);
  const [reasonText, setReasonText] = useState('');
  const [allowDeprecated, setAllowDeprecated] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [newVersion, setNewVersion] = useState('');
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [highlightNewVersion, setHighlightNewVersion] = useState('');
  const versionsPg = usePagination(versions, 10);
  const eventsPg = usePagination(events, 10);
  const [rolloutError, setRolloutError] = useState<string | null>(null);

  async function loadAll(reason: 'mount' | 'refresh' | 'register' | 'version-action' | 'rollout-saved' = 'refresh') {
    setLoading(true);
    setLoadError(null);
    const [vRes, eRes] = await Promise.allSettled([
      api.getAgentVersions(agentId),
      api.getAgentVersionEvents(agentId, { limit: 50 }),
    ]);
    if (vRes.status === 'fulfilled') {
      const vs = vRes.value.versions ?? [];
      const pol = vRes.value.rollout ?? null;
      setVersions(vs);
      setRollout(pol);
      if (shouldReloadRolloutFormOnRefresh(reason)) {
        const defaultCand = vs.find((v) => !v.active && v.enabled && !v.deprecated && v.compatible)?.version ?? '';
        setRolloutForm(rolloutPolicyToFormState(pol, pol ? '' : defaultCand));
      }
    } else {
      setLoadError(vRes.reason instanceof Error ? vRes.reason.message : String(vRes.reason));
    }
    if (eRes.status === 'fulfilled') {
      setEvents(eRes.value.events ?? []);
      setEventsMeta({ nextAfterId: eRes.value.next_after_id ?? 0, hasMore: eRes.value.has_more === true });
    }
    setLoading(false);
  }

  useEffect(() => {
    void loadAll('mount');
  }, [agentId]);

  function openAction(kind: VersionActionKind, item: AgentVersionItem) {
    setPendingAction({ kind, version: item.version, isDeprecated: item.deprecated });
    setReasonText('');
    setAllowDeprecated(kind !== 'deprecate' && item.deprecated);
    setActionError(null);
    setNotice(null);
  }

  async function confirmAction() {
    if (!pendingAction) return;
    const built = buildVersionActionBody(pendingAction.kind, pendingAction.version, reasonText, allowDeprecated);
    if (!built.ok) {
      setActionError(built.error);
      return;
    }
    setBusyKey(`action:${pendingAction.version}`);
    setActionError(null);
    try {
      if (pendingAction.kind === 'activate') {
        await api.activateAgentVersion(agentId, built.body as { version: string; reason: string; allow_deprecated?: boolean });
      } else if (pendingAction.kind === 'rollback') {
        await api.rollbackAgentVersion(agentId, built.body as { version: string; reason: string; allow_deprecated?: boolean });
      } else {
        await api.deprecateAgentVersion(agentId, built.body as { version: string; note: string });
      }
      setNotice({
        tone: 'ok',
        text: pendingAction.kind === 'activate'
          ? (zh ? `已激活版本 ${pendingAction.version}` : `Activated ${pendingAction.version}`)
          : pendingAction.kind === 'rollback'
            ? (zh ? `已回滚到版本 ${pendingAction.version}` : `Rolled back to ${pendingAction.version}`)
            : (zh ? `已废弃版本 ${pendingAction.version}` : `Deprecated ${pendingAction.version}`),
      });
      setPendingAction(null);
      setReasonText('');
      await loadAll('version-action');
      onChanged?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function registerNew() {
    setRegisterError(null);
    setNotice(null);
    const built = buildRegisterVersionPayload(buildFormValues(), activeOwner, newVersion);
    if (!built.ok) {
      setRegisterError(built.error);
      return;
    }
    setBusyKey('register');
    try {
      await api.registerAgentVersion(agentId, built.body);
      const vTrim = newVersion.trim();
      await loadAll('register');
      setHighlightNewVersion(vTrim);
      setNewVersion('');
      setNotice({
        tone: 'ok',
        text: (zh
          ? `已注册版本 ${vTrim}（未自动激活）。核对无误后点击该行的「激活」按钮完成切换。`
          : `Registered ${vTrim} (not activated). Click Activate on its row to switch.`),
      });
      onChanged?.();
    } catch (err) {
      setRegisterError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function saveRollout() {
    setRolloutError(null);
    setNotice(null);
    const built = buildRolloutPolicyBody(rolloutForm);
    if (!built.ok) {
      setRolloutError(built.error);
      return;
    }
    setBusyKey('rollout');
    try {
      await api.setAgentRollout(agentId, built.body.policy);
      await loadAll('rollout-saved');
      setNotice({ tone: 'ok', text: zh ? '灰度策略已保存' : 'Rollout policy saved' });
      onChanged?.();
    } catch (err) {
      setRolloutError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function loadMoreEvents() {
    setBusyKey('events-more');
    try {
      const res = await api.getAgentVersionEvents(agentId, { limit: 50, after_id: eventsMeta.nextAfterId });
      const more = res.events ?? [];
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...prev, ...more.filter((e) => !seen.has(e.id))];
      });
      setEventsMeta({ nextAfterId: res.next_after_id ?? eventsMeta.nextAfterId, hasMore: res.has_more === true });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  const candidates = candidateRolloutVersions(versions, rolloutForm.candidate_version);

  return (
    <div class="field-stack" data-version-panel={agentId} style={{ marginTop: '10px', gap: '12px' }}>
      {loading && <div style={{ color: 'var(--text-muted)', fontSize: '12.5px' }}>{zh ? '加载版本信息…' : 'Loading versions…'}</div>}
      {loadError && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{loadError}</div>}
      {notice && <div class={`status-chip ${notice.tone}`} data-version-notice style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? `版本列表 (${versions.length})` : `Releases (${versions.length})`}</strong>
          <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll()}>{zh ? '刷新' : 'Refresh'}</button>
        </div>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {zh ? `版本 owner 锁定为 ${activeOwner || 'local'}；激活或回滚会重置当前灰度策略。` : `Owner locked to ${activeOwner || 'local'}.`}
        </div>
        <div class="field-stack" style={{ marginTop: '10px', gap: '8px' }}>
          {versionsPg.rows.map((v) => {
            const isHighlight = highlightNewVersion === v.version;
            return (
              <div
                key={v.version}
                data-version-row={v.version}
                style={{
                  padding: '10px', borderRadius: '8px', border: isHighlight ? '2px solid var(--accent)' : '1px solid var(--border-default)',
                  background: isHighlight ? 'var(--bg-active)' : 'var(--bg-surface-2)',
                  display: 'flex', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', alignItems: 'center',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <strong class="mono" style={{ fontSize: '13px' }}>{v.version}</strong>
                    {v.active && <span class="status-chip ok">当前激活</span>}
                    {v.deprecated && <span class="status-chip warn">已废弃</span>}
                    {v.enabled === false && <span class="status-chip warn">已禁用</span>}
                    {!v.compatible && <span class="status-chip err">不兼容{v.compatibility_reason ? `: ${v.compatibility_reason}` : ''}</span>}
                    {v.rollout_candidate && <span class="status-chip accent">灰度候选 ({v.rollout_strategy})</span>}
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }} class="mono">
                    role: {v.role} · owner: {v.owner ?? '—'}
                  </div>
                  {v.deprecated && v.deprecation_note && (
                    <div style={{ fontSize: '12px', color: 'var(--warn)' }}>废弃说明：{v.deprecation_note}</div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    class="pill-btn primary"
                    disabled={v.active || busyKey !== null}
                    title={v.active ? '当前已是激活版本' : undefined}
                    onClick={() => openAction('activate', v)}
                  >
                    激活
                  </button>
                  {!v.active && (
                    <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => openAction('rollback', v)}>
                      回滚到此版本
                    </button>
                  )}
                  <button
                    type="button"
                    class="pill-btn"
                    disabled={v.active || busyKey !== null}
                    title={v.active ? '当前激活版本不可废弃，请先激活其它版本' : undefined}
                    style={!v.active ? { color: 'var(--err)' } : undefined}
                    onClick={() => openAction('deprecate', v)}
                  >
                    废弃
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        <PaginationControls p={versionsPg} standalone />

        {pendingAction && (
          <div data-version-action-form style={{ marginTop: '10px', padding: '10px', border: '1px solid var(--border-default)', borderRadius: '8px', background: 'var(--bg-surface)' }}>
            <strong style={{ fontSize: '13px' }}>
              {pendingAction.kind === 'activate'
                ? `激活版本 ${pendingAction.version}`
                : pendingAction.kind === 'rollback' ? `回滚到版本 ${pendingAction.version}` : `废弃版本 ${pendingAction.version}`}
            </strong>
            {actionError && <div class="status-chip err" style={{ display: 'block', marginTop: '8px' }}>{actionError}</div>}
            <label class="field-group" style={{ marginTop: '8px' }}>
              <span class="field-label">{pendingAction.kind === 'deprecate' ? '废弃说明 note（3–512 个字符）' : '操作原因 reason（3–512 个字符）'}</span>
              <textarea class="field-textarea" rows={2} value={reasonText} data-action-reason onInput={(e) => setReasonText((e.currentTarget as HTMLTextAreaElement).value)} />
            </label>
            {pendingAction.kind !== 'deprecate' && (
              <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12px', marginTop: '6px' }}>
                <input type="checkbox" checked={allowDeprecated} onChange={(e) => setAllowDeprecated((e.currentTarget as HTMLInputElement).checked)} />
                <span>允许激活/回滚已废弃版本 (allow_deprecated)</span>
              </label>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
              <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => { setPendingAction(null); setActionError(null); }}>取消</button>
              <button type="button" class="pill-btn primary" data-confirm-version-action disabled={busyKey !== null} onClick={() => void confirmAction()}>
                {busyKey ? '执行中…' : '确认执行'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div class="inline-card" data-register-version>
        <strong style={{ fontSize: '13.5px' }}>{zh ? '注册新版本（不可变发布，不自动切换激活）' : 'Register New Version (no auto-activate)'}</strong>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
          {zh ? '使用当前「基本配置」表单中的配置生成新版本定义（含未保存草稿），owner 锁定为当前激活 owner。' : 'Registers from current form values without changing active version.'}
        </div>
        {registerError && <div class="status-chip err" style={{ display: 'block', marginTop: '8px', whiteSpace: 'normal' }}>{registerError}</div>}
        <div style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
          <input class="field-input mono" style={{ maxWidth: '200px' }} value={newVersion} data-field="new-version" placeholder="例如 1.1.0" onInput={(e) => setNewVersion((e.currentTarget as HTMLInputElement).value)} />
          <button type="button" class="pill-btn primary" data-register-version-btn disabled={busyKey === 'register' || !newVersion.trim()} onClick={() => void registerNew()}>
            {busyKey === 'register' ? '注册中…' : (zh ? '从当前表单配置注册' : 'Register from Form')}
          </button>
        </div>
      </div>

      <div class="inline-card" data-rollout-card>
        <strong style={{ fontSize: '13.5px' }}>{zh ? '灰度发布策略 (Rollout Policy)' : 'Rollout Policy'}</strong>
        <div style={{ fontSize: '12px', marginTop: '6px' }} data-rollout-summary>当前策略：{formatPolicyLabel(rollout)}</div>
        {rolloutError && <div class="status-chip err" style={{ display: 'block', marginTop: '8px' }}>{rolloutError}</div>}
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">strategy</span>
            <select class="field-select" data-field="rollout-strategy" value={rolloutForm.strategy} onChange={(e) => setRolloutForm((prev) => ({ ...prev, strategy: (e.currentTarget as HTMLSelectElement).value as RolloutFormState['strategy'] }))}>
              <option value="none">无灰度 (清除)</option>
              <option value="percentage">percentage（按比例灰度）</option>
              <option value="allowlist">allowlist（指定发起者白名单）</option>
            </select>
          </label>
          {rolloutForm.strategy !== 'none' && (
            <label class="field-group">
              <span class="field-label">candidate_version（候选版本）</span>
              <select class="field-select" data-field="candidate-version" value={rolloutForm.candidate_version} onChange={(e) => setRolloutForm((prev) => ({ ...prev, candidate_version: (e.currentTarget as HTMLSelectElement).value }))}>
                <option value="">— 选择候选版本 —</option>
                {candidates.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}
        </div>
        {rolloutForm.strategy === 'percentage' && (
          <label class="field-group" style={{ marginTop: '8px', maxWidth: '220px' }}>
            <span class="field-label">percentage（0–100 整数）</span>
            <input type="number" min={0} max={100} class="field-input mono" data-field="rollout-percentage" value={rolloutForm.percentage} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setRolloutForm((prev) => ({ ...prev, percentage: v === '' ? '' : Number(v) })); }} />
          </label>
        )}
        {rolloutForm.strategy === 'allowlist' && (
          <label class="field-group" style={{ marginTop: '8px' }}>
            <span class="field-label">initiator_ids（每行一个发起者 ID，自动去重）</span>
            <textarea class="field-textarea mono" rows={3} data-field="rollout-initiators" value={rolloutForm.initiatorIdsText} onInput={(e) => setRolloutForm((prev) => ({ ...prev, initiatorIdsText: (e.currentTarget as HTMLTextAreaElement).value }))} />
          </label>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '8px' }}>
          <button type="button" class="pill-btn primary" data-save-rollout disabled={busyKey === 'rollout'} onClick={() => void saveRollout()}>
            {busyKey === 'rollout' ? '保存中…' : '保存灰度策略'}
          </button>
        </div>
      </div>

      <div class="inline-card" data-version-events>
        <div class="inline-card-head">
          <strong>{zh ? `版本治理审计事件 (${events.length})` : `Version Audit Events (${events.length})`}</strong>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll()}>{zh ? '刷新' : 'Refresh'}</button>
            {eventsMeta.hasMore && (
              <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadMoreEvents()}>{zh ? '加载更多' : 'Load More'}</button>
            )}
          </div>
        </div>
        <div class="field-stack" style={{ marginTop: '8px', gap: '4px' }}>
          {events.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>暂无审计事件记录</div>}
          {eventsPg.rows.map((e) => (
            <div key={e.id} data-event-row={e.id} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', fontSize: '11.5px', padding: '5px 0', borderBottom: '1px solid var(--border-subtle)' }}>
              <span class="mono" style={{ color: 'var(--text-muted)' }}>{e.createdAt}</span>
              <span class="status-chip accent">{e.action}</span>
              <span class="mono">{e.fromVersion ?? '—'} → {e.toVersion ?? '—'}</span>
              <span style={{ color: 'var(--text-muted)' }}>{e.actor}</span>
              {e.reason && <span>{e.reason}</span>}
            </div>
          ))}
        </div>
        <PaginationControls p={eventsPg} standalone />
      </div>
    </div>
  );
}
