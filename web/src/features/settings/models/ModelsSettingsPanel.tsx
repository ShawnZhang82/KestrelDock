import { useEffect, useState } from 'preact/hooks';
import { confirmAction } from '../../../components/GlobalFeedbackHost';
import {
  api,
  type BackendSummary,
  type CapabilityBindingView,
  type KeyHealthSnapshotView,
  type ModelHealthSnapshotView,
} from '../../../lib/api';
import type { Lang } from '../../../lib/i18n';
import { BackendEditorModal } from './BackendEditorModal';
import {
  BACKEND_PRESETS,
  DEFAULT_BACKEND_DRIVERS,
  bindModelToCapability,
  bindingsToDraftMap,
  buildBindingsSavePayload,
  capabilitySlots,
  findBlankedBoundSlots,
  mergeModelRows,
  syncDraftForCapability,
  type BackendPreset,
  type CapabilityBindingDraft,
  type ModelCatalogRow,
} from './backend-form-model';
import { PaginatedItems, PaginationControls, usePagination } from '../../../components/PaginationBar';

interface ModelsSettingsPanelProps {
  lang: Lang;
  highlightCapability?: string;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

interface QuickBindResult {
  tone: 'ok' | 'err';
  text: string;
}

function ModelCatalogItem(props: {
  zh: boolean;
  row: ModelCatalogRow;
  backendName: string;
  slots: string[];
  busy: boolean;
  onToggle: (modelId: string, enabled: boolean) => void;
  onProbe: (modelId: string) => void;
  onBind: (capability: string, modelId: string) => Promise<QuickBindResult>;
}) {
  const { zh, row, backendName, slots, busy, onToggle, onProbe, onBind } = props;
  const [cap, setCap] = useState(slots[0] ?? 'coding_fast');
  const [binding, setBinding] = useState(false);
  const [bindRes, setBindRes] = useState<QuickBindResult | null>(null);
  const effectiveCap = slots.includes(cap) ? cap : (slots[0] ?? 'coding_fast');

  return (
    <div data-model-row={row.id} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', padding: '7px 10px', borderBottom: '1px solid var(--border-default)', fontSize: '12px' }}>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
        <input type="checkbox" checked={row.enabled} disabled={busy} title={zh ? '启用/禁用该模型' : 'Enable/disable model'} onChange={(e) => onToggle(row.id, (e.currentTarget as HTMLInputElement).checked)} />
        <span class="mono" style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{row.id}</span>
        {row.status && (
          <span class={`status-chip ${row.status === 'healthy' ? 'ok' : row.status === 'disabled' || row.status === 'untested' ? '' : 'warn'}`}>
            {row.status}{typeof row.latencyMs === 'number' ? ` ${row.latencyMs}ms` : ''}
          </span>
        )}
        {row.supportsTools === true && <span class="status-chip ok">tools✓</span>}
        {row.supportsTools === false && <span class="status-chip warn">tools✗</span>}
        {row.circuitState && row.circuitState !== 'closed' && <span class="status-chip warn">{row.circuitState}</span>}
      </div>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" class="pill-btn" disabled={busy || !row.enabled} onClick={() => onProbe(row.id)}>
          {zh ? '探测' : 'Probe'}
        </button>
        <select class="field-select field-select-sm" value={effectiveCap} onChange={(e) => setCap((e.currentTarget as HTMLSelectElement).value)}>
          {slots.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <button
          type="button"
          class="pill-btn primary"
          disabled={binding || !effectiveCap}
          onClick={() => {
            setBinding(true);
            setBindRes(null);
            void onBind(effectiveCap, row.id).then(setBindRes).finally(() => setBinding(false));
          }}
        >
          {binding ? '…' : (zh ? `绑定 ${backendName}` : 'Bind')}
        </button>
      </div>
      {bindRes && (
        <div class={`status-chip ${bindRes.tone}`} style={{ width: '100%', marginTop: '4px' }}>{bindRes.text}</div>
      )}
    </div>
  );
}

export function ModelsSettingsPanel({ lang, highlightCapability, onNotify }: ModelsSettingsPanelProps) {
  const zh = lang === 'zh';
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [capabilityBindings, setCapabilityBindings] = useState<Record<string, CapabilityBindingView>>({});
  const [drivers, setDrivers] = useState<string[]>(DEFAULT_BACKEND_DRIVERS);
  const [poolModels, setPoolModels] = useState<ModelHealthSnapshotView[]>([]);
  const [poolKeys, setPoolKeys] = useState<KeyHealthSnapshotView[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [drafts, setDrafts] = useState<Record<string, CapabilityBindingDraft>>({});
  const [allowCloudDraft, setAllowCloudDraft] = useState(false);
  const [selectedCatalogBackend, setSelectedCatalogBackend] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [discoveredExtra, setDiscoveredExtra] = useState<Record<string, string[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cardResults, setCardResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [localNotice, setLocalNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [editing, setEditing] = useState<{ backend?: BackendSummary | null; preset?: BackendPreset | null } | null>(null);

  function notify(tone: 'ok' | 'err' | 'accent', text: string) {
    setLocalNotice({ tone, text });
    onNotify?.(tone, text);
  }

  function mergeDiscovered(name: string, models: string[]) {
    if (!models.length) return;
    setDiscoveredExtra((prev) => ({ ...prev, [name]: Array.from(new Set([...(prev[name] ?? []), ...models])).sort() }));
  }

  function applySnapshot(res: Awaited<ReturnType<typeof api.getBackends>>, resetDrafts: boolean) {
    const list = res.backends ?? [];
    setBackends(list);
    setCapabilityBindings(res.capability_bindings ?? {});
    if (res.available_drivers?.length) setDrivers(res.available_drivers);
    setPoolModels(res.pool_health?.models ?? []);
    setPoolKeys(res.pool_health?.keys ?? []);
    if (res.config_path) setConfigPath(res.config_path);
    if (resetDrafts) {
      setDrafts(bindingsToDraftMap(res.capability_bindings ?? {}));
      setAllowCloudDraft(res.allow_cloud_for_builtin_roles === true);
    }
    setSelectedCatalogBackend((prev) => {
      if (prev && list.some((b) => b.name === prev)) return prev;
      const highlighted = highlightCapability ? res.capability_bindings?.[highlightCapability]?.backend : undefined;
      return (highlighted && list.some((b) => b.name === highlighted) ? highlighted : list[0]?.name) || '';
    });
    setDiscoveredExtra((prev) => {
      const next: Record<string, string[]> = { ...prev };
      for (const b of list) {
        if (b.health?.models?.length) next[b.name] = Array.from(new Set([...(next[b.name] ?? []), ...b.health.models])).sort();
      }
      for (const m of res.pool_health?.models ?? []) {
        next[m.backend] = Array.from(new Set([...(next[m.backend] ?? []), m.model_id])).sort();
      }
      return next;
    });
  }

  async function loadAll(probe?: boolean, resetDrafts = true) {
    setBusyKey(probe ? 'probe-all' : 'refresh');
    try {
      const res = await api.getBackends(probe);
      applySnapshot(res, resetDrafts);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function refreshModelsOnly(): Promise<Record<string, CapabilityBindingView> | null> {
    try {
      const res = await api.getBackends(false);
      const cb = res.capability_bindings ?? {};
      setBackends(res.backends ?? []);
      setCapabilityBindings(cb);
      setPoolModels(res.pool_health?.models ?? []);
      setPoolKeys(res.pool_health?.keys ?? []);
      setDiscoveredExtra((prev) => {
        const next = { ...prev };
        for (const b of res.backends ?? []) {
          if (b.health?.models?.length) next[b.name] = Array.from(new Set([...(next[b.name] ?? []), ...b.health.models])).sort();
        }
        return next;
      });
      return cb;
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  useEffect(() => {
    void loadAll(false, true);
  }, []);

  useEffect(() => {
    if (!highlightCapability) return;
    if (backends.length > 0) {
      const b = capabilityBindings[highlightCapability]?.backend;
      if (b && backends.some((item) => item.name === b)) setSelectedCatalogBackend(b);
    }
    const timer = setTimeout(() => {
      const escaped = highlightCapability.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const el = document.querySelector<HTMLElement>(`[data-capability-row="${escaped}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
    return () => clearTimeout(timer);
  }, [highlightCapability, backends.length]);

  async function handleTestBackend(bk: BackendSummary) {
    setBusyKey(`test:${bk.name}`);
    try {
      const res = await api.testBackend(bk.name);
      const ok = res.ok === true;
      const models = Array.isArray(res.models) ? res.models : [];
      if (ok && models.length) mergeDiscovered(bk.name, models);
      setCardResults((prev) => ({
        ...prev,
        [bk.name]: {
          ok,
          text: ok
            ? `${zh ? '连接成功' : 'Connected'} · ${res.latencyMs ?? 0}ms · ${models.length} models`
            : `${zh ? '连接失败' : 'Failed'}: ${res.error || 'unknown'}`,
        },
      }));
      if (ok) await refreshModelsOnly();
    } catch (err) {
      setCardResults((prev) => ({ ...prev, [bk.name]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteBackend(bk: BackendSummary) {
    const label = bk.source === 'override' ? (zh ? `恢复 ${bk.name} 到 Profile 默认？` : `Reset ${bk.name} to profile default?`) : (zh ? `确定删除后端 ${bk.name}？` : `Delete backend ${bk.name}?`);
    if (!(await confirmAction({
      title: bk.source === 'override' ? (zh ? '恢复默认后端' : 'Reset backend') : (zh ? '删除模型后端' : 'Delete backend'),
      message: label,
      confirmText: zh ? '确认' : 'Confirm',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(`del:${bk.name}`);
    try {
      const res = await api.deleteBackend(bk.name);
      notify('ok', res.fell_back_to_profile ? (zh ? `${bk.name} 已恢复为 Profile 默认配置` : `${bk.name} reset to profile default`) : (zh ? `已删除后端 ${bk.name}` : `Deleted ${bk.name}`));
      await loadAll(false, true);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveBindings() {
    setBusyKey('save-bindings');
    const blankedSlots = findBlankedBoundSlots(capabilityBindings, drafts);
    try {
      await api.saveBackendConfig(buildBindingsSavePayload(drafts, allowCloudDraft));
      await loadAll(false, true);
      if (blankedSlots.length > 0) {
        notify(
          'accent',
          (zh
            ? '有效绑定与云端策略已保存；注意：后端合并接口不支持通过留空解绑以下已绑定槽位，它们保持原绑定（如需解绑请改绑到其它后端/模型）：'
            : 'Saved, but the merge-only API does not unbind blanked slots; these keep their existing binding: ') + blankedSlots.join(', '),
        );
      } else {
        notify('ok', zh ? '能力绑定与云端策略已保存' : 'Capability bindings and cloud policy saved');
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleProbeEnabled(bkName: string) {
    setBusyKey(`probe-enabled:${bkName}`);
    try {
      const res = await api.probeBackendModels(bkName);
      if (res.pool_health?.models) {
        const incoming = res.pool_health.models;
        setPoolModels((prev) => [...prev.filter((m) => m.backend !== bkName || !incoming.some((i) => i.model_id === m.model_id)), ...incoming]);
      }
      notify('ok', `${zh ? '已探活启用模型数' : 'Probed models'}: ${res.summary?.probed ?? '-'}`);
      await refreshModelsOnly();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleProbeOne(bkName: string, modelId: string) {
    setBusyKey(`probe-one:${bkName}:${modelId}`);
    try {
      const res = await api.probeBackendModels(bkName, modelId);
      if (res.pool_health?.models) {
        const incoming = res.pool_health.models;
        setPoolModels((prev) => [...prev.filter((m) => m.backend !== bkName || !incoming.some((i) => i.model_id === m.model_id)), ...incoming]);
      }
      const first = res.summary?.results?.[0];
      notify(first?.status === 'healthy' ? 'ok' : 'accent', `${modelId}: ${first?.status ?? 'probed'}${first?.latency_ms != null ? ` ${first.latency_ms}ms` : ''}`);
      await refreshModelsOnly();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleModel(bkName: string, modelId: string, enabled: boolean) {
    setBusyKey(`toggle-model:${bkName}:${modelId}`);
    try {
      await api.setBackendModelEnabled(bkName, modelId, enabled);
      await refreshModelsOnly();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleQuickBind(cap: string, modelId: string, backendName: string): Promise<QuickBindResult> {
    try {
      const fresh = await api.getBackends(false);
      const body = bindModelToCapability(fresh.capability_bindings ?? {}, cap, backendName, modelId) as { capability_bindings: Record<string, unknown> };
      await api.saveBackendConfig({
        capability_bindings: body.capability_bindings,
        allow_cloud_for_builtin_roles: fresh.allow_cloud_for_builtin_roles === true,
      });
      const updated = await refreshModelsOnly();
      if (updated) setDrafts((prev) => syncDraftForCapability(prev, cap, updated));
      return { tone: 'ok', text: zh ? `已将 ${cap} 绑定到 ${backendName} :: ${modelId}` : `Bound ${cap} to ${backendName} :: ${modelId}` };
    } catch (err) {
      return { tone: 'err', text: err instanceof Error ? err.message : String(err) };
    }
  }

  function patchDraft(cap: string, p: Partial<CapabilityBindingDraft>) {
    setDrafts((prev) => ({ ...prev, [cap]: { ...prev[cap]!, ...p } }));
  }

  const catalogBackend = backends.find((b) => b.name === selectedCatalogBackend) ?? backends[0];
  const catalogRows = catalogBackend
    ? mergeModelRows(catalogBackend, poolModels, discoveredExtra[catalogBackend.name], modelFilter)
    : [];
  const slots = capabilitySlots(capabilityBindings);
  const catalogPg = usePagination(catalogRows, 10, [catalogBackend?.name ?? '', modelFilter]);

  return (
    <div class="field-stack" data-models-settings-panel style={{ gap: '14px' }}>
      {localNotice && <div class={`status-chip ${localNotice.tone}`}>{localNotice.text}</div>}

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '模型后端与预设' : 'Model Backends & Presets'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn primary" onClick={() => setEditing({ backend: null, preset: null })}>+ {zh ? '新增后端' : 'New Backend'}</button>
            <button type="button" class="pill-btn" disabled={busyKey === 'probe-all'} onClick={() => void loadAll(true, true)}>
              {busyKey === 'probe-all' ? (zh ? '全探测中…' : 'Probing…') : (zh ? '全部探测' : 'Probe All')}
            </button>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll(false, true)}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }} data-backend-presets>
          {BACKEND_PRESETS.map((p) => (
            <button key={p.name} type="button" class="pill-btn" data-backend-preset={p.name} onClick={() => setEditing({ backend: null, preset: p })}>
              + {p.label}
            </button>
          ))}
        </div>
        {configPath && <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '8px' }}>{lang === 'zh' ? '配置文件：' : 'Config file: '}{configPath}</div>}
      </div>

      <div class="wb-card-grid">
        <PaginatedItems items={backends} renderItem={(bk) => {
          const bKeys = poolKeys.filter((k) => k.backend === bk.name);
          const testRes = cardResults[bk.name];
          const isProfileOnly = bk.source === 'profile';
          return (
            <div key={bk.name} class="entity-card" data-backend-card={bk.name}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <strong class="mono">{bk.name}</strong>
                <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                  <span class={`status-chip ${bk.is_local ? 'ok' : 'accent'}`}>{bk.is_local ? (zh ? '本地' : 'Local') : (zh ? '云端' : 'Cloud')}</span>
                  {bk.source && <span class="status-chip">{bk.source === 'override' ? (zh ? '已覆盖' : 'Override') : bk.source === 'builtin' ? (zh ? '内置' : 'Built-in') : bk.source}</span>}
                  {bk.probe?.enabled && <span class="status-chip ok">probe {bk.probe.interval_seconds}s</span>}
                </div>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }} class="mono">{bk.driver} · {bk.base_url}</div>
              <div style={{ fontSize: '12px' }} class="mono">
                {zh ? '健康检查：' : 'Health check: '}{bk.health_check || '/v1/models'}
              </div>
              <div style={{ fontSize: '12px' }}>
                {bk.api_key_env
                  ? `ENV:${bk.api_key_env} (${bk.api_key_env_set ? (zh ? '已设置' : 'set') : (zh ? '未设置' : 'unset')})`
                  : bk.has_api_key ? `KEY: ${bk.api_key_masked || '****'}` : (zh ? '未配置密钥' : 'No key')}
                {bk.api_key_env && bk.api_key_masked ? ` · KEY: ${bk.api_key_masked}` : ''}
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh ? '策略' : 'strategy'}: {bk.key_strategy || 'round_robin'} · {zh ? '模型配置' : 'configured models'}: {bk.models?.length ?? 0}
              </div>
              {(bk.api_keys?.length ?? 0) > 0 && (
                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', fontSize: '11px' }} data-backend-pool-keys={bk.name}>
                  {bk.api_keys!.map((k) => {
                    const kh = bKeys.find((x) => x.key_id === k.id);
                    return (
                      <span key={k.id} class={`status-chip ${k.enabled === false ? '' : kh?.status === 'healthy' ? 'ok' : kh?.status === 'cooldown' || kh?.status === 'auth_failed' ? 'warn' : ''}`} title={kh?.last_error || ''}>
                        {k.id}{k.enabled === false ? ' (off)' : kh?.status ? ` ${kh.status}` : ''}
                      </span>
                    );
                  })}
                </div>
              )}
              {testRes && (
                <div class={`status-chip ${testRes.ok ? 'ok' : 'err'}`} data-backend-test-result={bk.name} style={{ fontSize: '11.5px', whiteSpace: 'normal' }}>{testRes.text}</div>
              )}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                <button type="button" class="pill-btn" disabled={busyKey === `test:${bk.name}`} onClick={() => void handleTestBackend(bk)}>
                  {busyKey === `test:${bk.name}` ? '…' : (zh ? '测试连接' : 'Test')}
                </button>
                <button type="button" class="pill-btn" onClick={() => setEditing({ backend: bk, preset: null })}>{zh ? '编辑' : 'Edit'}</button>
                <button
                  type="button"
                  class="pill-btn"
                  disabled={isProfileOnly || busyKey === `del:${bk.name}`}
                  title={isProfileOnly ? (zh ? '内置 Profile 后端不可直接删除，可点击编辑保存为覆盖配置' : 'Profile backends cannot be deleted directly') : ''}
                  style={!isProfileOnly ? { color: 'var(--err)' } : undefined}
                  onClick={() => void handleDeleteBackend(bk)}
                >
                  {bk.source === 'override' ? (zh ? '恢复默认' : 'Reset') : (zh ? '删除' : 'Delete')}
                </button>
              </div>
            </div>
          );
        }} />
      </div>

      <div class="inline-card" data-capability-bindings-panel style={{ gap: '10px' }}>
        <div class="inline-card-head">
          <div>
            <strong>{zh ? '能力绑定与云端策略' : 'Capability Bindings & Cloud Policy'}</strong>
            {highlightCapability && (
              <div class="status-chip accent" data-highlight-capability={highlightCapability} style={{ marginTop: '4px' }}>
                {zh ? `目标能力绑定：${highlightCapability}` : `Target capability: ${highlightCapability}`}
              </div>
            )}
          </div>
          <button type="button" class="pill-btn primary" data-save-bindings disabled={busyKey === 'save-bindings'} onClick={() => void handleSaveBindings()}>
            {busyKey === 'save-bindings' ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存能力绑定' : 'Save Bindings')}
          </button>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
          <input type="checkbox" checked={allowCloudDraft} data-allow-cloud onChange={(e) => setAllowCloudDraft((e.currentTarget as HTMLInputElement).checked)} />
          <span>{zh ? '允许内置角色使用云端模型' : 'Allow built-in roles to use cloud models'}</span>
          <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>{zh ? '（需与角色的数据策略一致）' : '(Must match role data policy)'}</span>
        </label>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          {zh ? '提示：后端接口按槽位键合并保存，留空不会解绑已存在的槽位；如需更换请改选其它后端/模型。' : 'Note: bindings merge by slot key; leaving a bound slot blank does not unbind it.'}
        </div>
        <div class="field-stack" style={{ gap: '8px' }}>
          {Object.entries(drafts).map(([cap, d]) => {
            const highlighted = highlightCapability === cap;
            const backendModels = mergeModelRows(backends.find((b) => b.name === d.backend), poolModels, discoveredExtra[d.backend], '')
              .map((r) => r.id);
            const datalistId = `cap-models-${cap.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
            return (
              <div
                key={cap}
                data-capability-row={cap}
                data-highlighted={highlighted ? 'true' : undefined}
                style={{
                  padding: '10px', borderRadius: '8px', border: highlighted ? '2px solid var(--accent)' : '1px solid var(--border-default)',
                  background: highlighted ? 'var(--bg-active)' : undefined,
                }}
              >
                <div class="mono" style={{ fontWeight: 600, fontSize: '12.5px', marginBottom: '8px' }}>{cap}</div>
                <div style={{ display: 'grid', gap: '8px', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', alignItems: 'start' }}>
                  <label style={{ fontSize: '12px' }}>
                    <span style={{ display: 'block', marginBottom: '4px', color: 'var(--text-muted)' }}>{zh ? '模型后端' : 'Backend'}</span>
                    <select class="field-select" value={d.backend} onChange={(e) => patchDraft(cap, { backend: (e.currentTarget as HTMLSelectElement).value })}>
                      <option value="">—</option>
                      {d.backend && !backends.some((b) => b.name === d.backend) && <option value={d.backend}>{d.backend}</option>}
                      {backends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
                    </select>
                  </label>
                  <label style={{ fontSize: '12px' }}>
                    <span style={{ display: 'block', marginBottom: '4px', color: 'var(--text-muted)' }}>{zh ? '模型 ID' : 'Model ID'}</span>
                    <input class="field-input mono" list={datalistId} value={d.model_id} placeholder="model_id" onInput={(e) => patchDraft(cap, { model_id: (e.currentTarget as HTMLInputElement).value })} />
                    <datalist id={datalistId}>{backendModels.map((m) => <option key={m} value={m} />)}</datalist>
                  </label>
                  <label style={{ fontSize: '12px' }}>
                    <span style={{ display: 'block', marginBottom: '4px', color: 'var(--text-muted)' }}>{zh ? '推理强度' : 'Reasoning mode'}</span>
                    <select class="field-select" value={d.reasoning_mode} onChange={(e) => patchDraft(cap, { reasoning_mode: (e.currentTarget as HTMLSelectElement).value as CapabilityBindingDraft['reasoning_mode'] })}>
                      <option value="off">off</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </label>
                  <label style={{ fontSize: '12px' }}>
                    <span style={{ display: 'block', marginBottom: '4px', color: 'var(--text-muted)' }}>{zh ? '备选模型（每行一条：后端 :: 模型 ID）' : 'Fallbacks (one per line: backend :: model_id)'}</span>
                    <textarea class="field-textarea mono" rows={2} value={d.fallbacksText} placeholder="backend :: model_id" onInput={(e) => patchDraft(cap, { fallbacksText: (e.currentTarget as HTMLTextAreaElement).value })} />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div class="inline-card" data-model-catalog style={{ gap: '10px' }}>
        <div class="inline-card-head">
          <strong>{zh ? '模型目录与探活' : 'Model Catalog & Probing'}</strong>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select class="field-select" style={{ width: 'auto', minWidth: '160px' }} value={catalogBackend?.name ?? ''} onChange={(e) => setSelectedCatalogBackend((e.currentTarget as HTMLSelectElement).value)}>
              {backends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </select>
            <input type="search" class="field-input" style={{ maxWidth: '220px' }} value={modelFilter} placeholder={zh ? '搜索过滤模型' : 'Filter models'} onInput={(e) => setModelFilter((e.currentTarget as HTMLInputElement).value)} />
            <button
              type="button"
              class="pill-btn"
              disabled={!catalogBackend || busyKey === `probe-enabled:${catalogBackend.name}`}
              onClick={() => { if (catalogBackend) void handleProbeEnabled(catalogBackend.name); }}
            >
              {zh ? '探测全部已启用模型' : 'Probe Enabled Models'}
            </button>
          </div>
        </div>
        {catalogPg.total === 0 ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', padding: '10px 0' }}>
            {zh ? '暂无已发现模型。点击后端卡片「测试连接」发现模型，或点击上方「探测全部已启用模型」/「全部探测」。' : 'No discovered models yet. Use Test on a backend card or Probe Enabled Models.'}
          </div>
        ) : (
          <div style={{ border: '1px solid var(--border-default)', borderRadius: '8px', overflow: 'hidden' }}>
            {catalogPg.rows.map((row) => (
              <ModelCatalogItem
                key={row.id}
                zh={zh}
                row={row}
                backendName={catalogBackend!.name}
                slots={slots}
                busy={busyKey === `toggle-model:${catalogBackend!.name}:${row.id}` || busyKey === `probe-one:${catalogBackend!.name}:${row.id}`}
                onToggle={(mid, en) => { if (catalogBackend) void handleToggleModel(catalogBackend.name, mid, en); }}
                onProbe={(mid) => { if (catalogBackend) void handleProbeOne(catalogBackend.name, mid); }}
                onBind={(cap, mid) => (catalogBackend ? handleQuickBind(cap, mid, catalogBackend.name) : Promise.resolve({ tone: 'err', text: 'no backend' }))}
              />
            ))}
            <PaginationControls p={catalogPg} />
          </div>
        )}
      </div>

      {editing && (
        <BackendEditorModal
          key={editing.backend?.name ?? editing.preset?.name ?? '__new_backend__'}
          zh={zh}
          backend={editing.backend ?? null}
          preset={editing.preset ?? null}
          drivers={drivers}
          onClose={() => setEditing(null)}
          onSaved={async () => { await loadAll(false, true); }}
        />
      )}
    </div>
  );
}
