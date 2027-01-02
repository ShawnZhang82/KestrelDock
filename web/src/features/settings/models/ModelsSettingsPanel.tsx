import { useEffect, useState } from 'preact/hooks';
import { confirmAction } from '../../../components/GlobalFeedbackHost';
import {
  api,
  type BackendSummary,
  type CapabilityBindingView,
  type KeyHealthSnapshotView,
  type ModelHealthSnapshotView,
  type ReasoningBudgetPreset,
} from '../../../lib/api';
import type { Lang } from '../../../lib/i18n';
import { BackendEditorModal } from './BackendEditorModal';
import {
  BACKEND_PRESETS,
  DEFAULT_BACKEND_DRIVERS,
  bindModelToCapability,
  bindingsToDraftMap,
  buildBindingsSavePayload,
  buildQuickDefaultModelBindings,
  capabilitySlots,
  findBlankedBoundSlots,
  mergeModelRows,
  syncDraftForCapability,
  type BackendPreset,
  type CapabilityBindingDraft,
  type ModelCatalogRow,
} from './backend-form-model';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';
import { WorkbenchSection } from '../../../components/WorkbenchLayout';

interface ModelsSettingsPanelProps {
  lang: Lang;
  tier?: 'basic' | 'advanced' | 'all';
  highlightCapability?: string;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
  onOpenAdvancedRouting?: () => void;
  onOpenSetupWizard?: () => void;
  onBackendsChanged?: () => void;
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
    <>
      <tr data-model-row={row.id} style={{ borderBottom: bindRes ? 'none' : undefined }}>
        <td style={{ textAlign: 'center' }}>
          <input type="checkbox" checked={row.enabled} disabled={busy} title={zh ? '启用/禁用该模型' : 'Enable/disable model'} onChange={(e) => onToggle(row.id, (e.currentTarget as HTMLInputElement).checked)} />
        </td>
        <td class="mono" style={{ fontWeight: 600, fontSize: '12px', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{row.id}</td>
        <td>
          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
            {row.status && (
              <span class={`status-chip ${row.status === 'healthy' ? 'ok' : row.status === 'disabled' || row.status === 'untested' ? '' : 'warn'}`}>
                {row.status}{typeof row.latencyMs === 'number' ? ` ${row.latencyMs}ms` : ''}
              </span>
            )}
            {row.supportsTools === true && <span class="status-chip ok">tools✓</span>}
            {row.supportsTools === false && <span class="status-chip warn">tools✗</span>}
            {row.circuitState && row.circuitState !== 'closed' && <span class="status-chip warn">{row.circuitState}</span>}
          </div>
        </td>
        <td>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <select class="field-select field-select-sm" style={{ flex: 1, minWidth: 0 }} value={effectiveCap} onChange={(e) => setCap((e.currentTarget as HTMLSelectElement).value)}>
              {slots.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <button
              type="button"
              class="pill-btn primary"
              style={{ flexShrink: 0 }}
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
        </td>
        <td style={{ textAlign: 'right' }}>
          <button type="button" class="pill-btn" disabled={busy || !row.enabled} onClick={() => onProbe(row.id)}>
            {zh ? '探测' : 'Probe'}
          </button>
        </td>
      </tr>
      {bindRes && (
        <tr data-model-bind-result={row.id}>
          <td colSpan={5} style={{ paddingTop: '4px' }}>
            <div class={`status-chip ${bindRes.tone}`} style={{ whiteSpace: 'normal' }}>{bindRes.text}</div>
          </td>
        </tr>
      )}
    </>
  );
}

export function ModelsSettingsPanel({
  lang,
  tier = 'all',
  highlightCapability,
  onNotify,
  onOpenAdvancedRouting,
  onOpenSetupWizard,
  onBackendsChanged,
}: ModelsSettingsPanelProps) {
  const zh = lang === 'zh';
  const showBasic = tier !== 'advanced';
  const showAdvanced = tier !== 'basic';
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [capabilityBindings, setCapabilityBindings] = useState<Record<string, CapabilityBindingView>>({});
  const [drivers, setDrivers] = useState<string[]>(DEFAULT_BACKEND_DRIVERS);
  const [poolModels, setPoolModels] = useState<ModelHealthSnapshotView[]>([]);
  const [poolKeys, setPoolKeys] = useState<KeyHealthSnapshotView[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [drafts, setDrafts] = useState<Record<string, CapabilityBindingDraft>>({});
  const [allowCloudDraft, setAllowCloudDraft] = useState(false);
  const [reasoningBudget, setReasoningBudget] = useState<ReasoningBudgetPreset>('large');
  const [quickBackend, setQuickBackend] = useState('');
  const [quickModelId, setQuickModelId] = useState('');
  const [quickOverwrite, setQuickOverwrite] = useState(false);
  const [selectedCatalogBackend, setSelectedCatalogBackend] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [discoveredExtra, setDiscoveredExtra] = useState<Record<string, string[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cardResults, setCardResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [localNotice, setLocalNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [editing, setEditing] = useState<{ backend?: BackendSummary | null; preset?: BackendPreset | null } | null>(null);

  function notify(tone: 'ok' | 'err' | 'accent', text: string) {
    if (onNotify) onNotify(tone, text);
    else setLocalNotice({ tone, text });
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
      setReasoningBudget(res.reasoning_budget ?? 'large');
      const primaryBinding = res.capability_bindings?.['general_research']
        ?? Object.values(res.capability_bindings ?? {}).find((b) => b?.backend && b?.model_id);
      setQuickBackend((prev) => {
        if (prev && list.some((b) => b.name === prev)) return prev;
        if (primaryBinding?.backend && list.some((b) => b.name === primaryBinding.backend)) return primaryBinding.backend;
        return list[0]?.name ?? '';
      });
      setQuickModelId((prev) => {
        if (prev.trim()) return prev;
        if (primaryBinding?.model_id) return primaryBinding.model_id;
        return list[0]?.models?.[0]?.id ?? '';
      });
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
      await api.saveBackendConfig(buildBindingsSavePayload(drafts, allowCloudDraft, reasoningBudget));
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
      onBackendsChanged?.();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApplyQuickDefaultModel() {
    const bk = quickBackend.trim();
    const mid = quickModelId.trim();
    if (!bk || !mid) {
      notify('err', zh ? '请先选择模型后端并填写默认模型 ID' : 'Select a model backend and enter a default model ID');
      return;
    }
    setBusyKey('quick-default');
    try {
      const selectedBackendObj = backends.find((b) => b.name === bk);
      const enableCloud = allowCloudDraft || selectedBackendObj?.is_local === false;
      const { payload, updatedSlots, preservedSlots } = buildQuickDefaultModelBindings(
        capabilityBindings,
        bk,
        mid,
        { overwriteExisting: quickOverwrite, allowCloudForBuiltinRoles: enableCloud },
      );
      await api.saveBackendConfig(payload);
      await loadAll(false, true);
      onBackendsChanged?.();
      notify(
        'ok',
        zh
          ? `已设置默认模型 ${bk} :: ${mid}（更新 ${updatedSlots.length} 个槽位${preservedSlots.length > 0 ? `，保留 ${preservedSlots.length} 个已自定义槽位` : ''}）`
          : `Default model set to ${bk} :: ${mid} (${updatedSlots.length} slots updated${preservedSlots.length > 0 ? `, ${preservedSlots.length} custom preserved` : ''})`,
      );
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

  async function handleSetReasoningBudget(preset: ReasoningBudgetPreset) {
    setBusyKey(`budget:${preset}`);
    try {
      await api.saveBackendConfig({ reasoning_budget: preset });
      setReasoningBudget(preset);
      await loadAll(false, true);
      onBackendsChanged?.();
      notify(
        'ok',
        zh
          ? `全局推理预算档位已切换为 ${preset === 'small' ? '精简 (small)' : preset === 'medium' ? '均衡 (medium)' : '深度 (large)'}`
          : `Global reasoning budget set to ${preset}`,
      );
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
  const backendsPg = usePagination(backends, 12);
  const boundSlotCount = Object.values(drafts).filter((d) => d.backend && d.model_id.trim()).length;
  const totalSlotCount = Object.keys(drafts).length;

  const quickBackendObj = backends.find((b) => b.name === quickBackend) ?? backends[0];
  const quickModelOptions = quickBackendObj
    ? mergeModelRows(quickBackendObj, poolModels, discoveredExtra[quickBackendObj.name], '').map((r) => r.id)
    : [];

  return (
    <div class="field-stack" data-models-settings-panel style={{ gap: '14px' }}>
      {localNotice && <div class={`status-chip ${localNotice.tone}`} style={{ whiteSpace: 'normal' }}>{localNotice.text}</div>}

      {showBasic && (
        <WorkbenchSection
          title={zh ? '⚡ 快速配置默认模型（开箱推荐）' : '⚡ Quick Default Model Setup'}
          subtitle={zh
            ? '选定 1 个模型后端与默认模型后，系统会自动绑定尚未配置的核心日常槽位，通用助手与运维管家立即可用。'
            : 'Pick 1 default backend & model to auto-bind core slots so built-in assistants work right away.'}
          actions={(
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {onOpenSetupWizard && (
                <button type="button" class="pill-btn" data-models-open-wizard onClick={onOpenSetupWizard}>
                  🧭 {zh ? '打开 1 分钟配置向导' : 'Open Setup Wizard'}
                </button>
              )}
              <button
                type="button"
                class="pill-btn primary"
                data-apply-quick-default-model
                disabled={busyKey === 'quick-default' || !quickBackend || !quickModelId.trim()}
                onClick={() => void handleApplyQuickDefaultModel()}
              >
                {busyKey === 'quick-default' ? (zh ? '应用中…' : 'Applying…') : (zh ? '一键设为默认模型' : 'Set as Default Model')}
              </button>
            </div>
          )}
        >
          <div class="field-stack" data-quick-model-setup style={{ gap: '10px' }}>
            {backends.length === 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', padding: '10px 12px', borderRadius: '8px', border: '1px dashed var(--border-default)' }}>
                <span style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                  {zh ? '还没有模型后端，请先在下方选一个预设（如 OpenAI、DeepSeek、Gemini 或本地 oMLX）添加后端。' : 'No model backends configured yet. Add one from the presets below.'}
                </span>
                <button type="button" class="pill-btn primary" onClick={() => setEditing({ backend: null, preset: BACKEND_PRESETS[0] ?? null })}>
                  + {zh ? '添加第一个模型后端' : 'Add first backend'}
                </button>
              </div>
            ) : (
              <>
                <div class="agent-form-grid">
                  <label class="field-group">
                    <span class="field-label">{zh ? '默认模型后端' : 'Default backend'}</span>
                    <select
                      class="field-select"
                      data-quick-default-backend
                      value={quickBackend}
                      onChange={(e) => {
                        const nb = (e.currentTarget as HTMLSelectElement).value;
                        setQuickBackend(nb);
                        const bObj = backends.find((x) => x.name === nb);
                        const firstModel = bObj?.models?.[0]?.id ?? discoveredExtra[nb]?.[0] ?? '';
                        setQuickModelId(firstModel);
                      }}
                    >
                      {backends.map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name}{b.is_local === false ? (zh ? '（云端）' : ' (cloud)') : (zh ? '（本地）' : ' (local)')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label class="field-group">
                    <span class="field-label">{zh ? '默认模型 ID' : 'Default model ID'}</span>
                    <input
                      class="field-input mono"
                      list="quick-default-model-list"
                      data-quick-default-model-id
                      value={quickModelId}
                      placeholder={zh ? '选择或输入模型 ID（如 gpt-4o / deepseek-chat / qwen）' : 'Select or enter model ID'}
                      onInput={(e) => setQuickModelId((e.currentTarget as HTMLInputElement).value)}
                    />
                    <datalist id="quick-default-model-list">
                      {quickModelOptions.map((mid) => <option key={mid} value={mid} />)}
                    </datalist>
                  </label>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
                    <input type="checkbox" data-quick-overwrite-slots checked={quickOverwrite} onChange={(e) => setQuickOverwrite((e.currentTarget as HTMLInputElement).checked)} />
                    <span>{zh ? '同时覆盖高级路由中已手动绑定的槽位（默认仅填充未绑定槽位）' : 'Overwrite already-bound capability slots (default fills unbound only)'}</span>
                  </label>
                  <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                    {zh ? `当前已绑定 ${boundSlotCount}/${totalSlotCount} 个能力槽位` : `${boundSlotCount}/${totalSlotCount} slots bound`}
                    {onOpenAdvancedRouting && (
                      <button type="button" class="pill-btn" style={{ marginLeft: '8px', fontSize: '11.5px' }} onClick={onOpenAdvancedRouting}>
                        {zh ? '微调高级路由 →' : 'Advanced routing →'}
                      </button>
                    )}
                  </span>
                </div>
              </>
            )}
          </div>
        </WorkbenchSection>
      )}

      {showBasic && (
      <WorkbenchSection
        title={zh ? '模型后端' : 'Model Backends'}
        subtitle={zh
          ? `共 ${backends.length} 个后端，点击「测试连接」发现模型；密钥池、驱动与接口地址可在编辑中维护。`
          : `${backends.length} backends. Test a connection to discover models or Edit to manage keys and URLs.`}
        actions={(
          <>
            <button type="button" class="pill-btn primary" onClick={() => setEditing({ backend: null, preset: null })}>+ {zh ? '新增后端' : 'New Backend'}</button>
            <button type="button" class="pill-btn" disabled={busyKey === 'probe-all'} onClick={() => void loadAll(true, true)}>
              {busyKey === 'probe-all' ? (zh ? '全探测中…' : 'Probing…') : (zh ? '全部探测' : 'Probe All')}
            </button>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll(false, true)}>{zh ? '刷新' : 'Refresh'}</button>
          </>
        )}
      >
        <div class="inline-card" style={{ padding: '10px 12px', background: 'var(--bg-surface-2)' }}>
          <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text-secondary)' }}>
            {zh ? '常用厂商一键添加（点击即填好接口地址，只需填 API Key）：' : 'Quick add from preset (URL prefilled — just add your API key):'}
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }} data-backend-presets>
            {BACKEND_PRESETS.map((p) => (
              <button key={p.name} type="button" class="pill-btn" data-backend-preset={p.name} onClick={() => setEditing({ backend: null, preset: p })}>
                + {p.label}
              </button>
            ))}
          </div>
        </div>

        {backends.length === 0 ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', padding: '8px 0' }}>
            {zh ? '尚未配置模型后端，点击右上角「新增后端」或展开上方预设添加。' : 'No model backends configured yet. Use New Backend or a preset above.'}
          </div>
        ) : (
          <div class="model-backend-grid">
            {backendsPg.rows.map((bk) => {
              const bKeys = poolKeys.filter((k) => k.backend === bk.name);
              const testRes = cardResults[bk.name];
              const isProfileOnly = bk.source === 'profile';
              const keyLabel = bk.api_key_env
                ? `ENV:${bk.api_key_env} (${bk.api_key_env_set ? (zh ? '已设置' : 'set') : (zh ? '未设置' : 'unset')})`
                : bk.has_api_key ? (bk.api_key_masked || '****') : (zh ? '未配置密钥' : 'No key');
              return (
                <div key={bk.name} class="model-backend-card" data-backend-card={bk.name}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <strong class="mono" style={{ fontSize: '13.5px', overflowWrap: 'anywhere' }}>{bk.name}</strong>
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                      <span class={`status-chip ${bk.is_local ? 'ok' : 'accent'}`}>{bk.is_local ? (zh ? '本地' : 'Local') : (zh ? '云端' : 'Cloud')}</span>
                      {bk.source && <span class="status-chip">{bk.source === 'override' ? (zh ? '已覆盖' : 'Override') : bk.source === 'builtin' ? (zh ? '内置' : 'Built-in') : bk.source}</span>}
                      {bk.probe?.enabled && <span class="status-chip ok">probe {bk.probe.interval_seconds}s</span>}
                    </div>
                  </div>

                  <div class="mono" title={bk.base_url} style={{ fontSize: '12px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {bk.base_url}
                  </div>

                  <div class="model-backend-meta">
                    <div title={bk.driver}><span class="k">{zh ? '驱动' : 'Driver'}</span><span class="mono">{bk.driver}</span></div>
                    <div title={bk.health_check || '/v1/models'}><span class="k">{zh ? '健康检查' : 'Health'}</span><span class="mono">{bk.health_check || '/v1/models'}</span></div>
                    <div title={keyLabel}><span class="k">{zh ? '密钥' : 'Key'}</span><span class="mono">{keyLabel}{bk.api_key_env && bk.api_key_masked ? ` (${bk.api_key_masked})` : ''}</span></div>
                    <div title={`${bk.key_strategy || 'round_robin'} · ${bk.models?.length ?? 0}`}><span class="k">{zh ? '策略' : 'Strategy'}</span><span class="mono">{bk.key_strategy || 'round_robin'} · {bk.models?.length ?? 0}{zh ? ' 个模型' : ''}</span></div>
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

                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px', marginTop: 'auto' }}>
                    <button type="button" class="pill-btn" disabled={busyKey === `test:${bk.name}`} onClick={() => void handleTestBackend(bk)}>
                      {busyKey === `test:${bk.name}` ? '…' : (zh ? '测试连接' : 'Test')}
                    </button>
                    <button type="button" class="pill-btn" onClick={() => setEditing({ backend: bk, preset: null })}>{zh ? '编辑' : 'Edit'}</button>
                    <button
                      type="button"
                      class="pill-btn"
                      disabled={isProfileOnly || busyKey === `del:${bk.name}`}
                      title={isProfileOnly ? (zh ? '内置 Profile 后端不可直接删除，可点击编辑保存为覆盖配置' : 'Profile backends cannot be deleted directly') : ''}
                      style={{ marginLeft: 'auto', ...(!isProfileOnly ? { color: 'var(--err)' } : {}) }}
                      onClick={() => void handleDeleteBackend(bk)}
                    >
                      {bk.source === 'override' ? (zh ? '恢复默认' : 'Reset') : (zh ? '删除' : 'Delete')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {backends.length > 12 && (
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px' }}>
            <PaginationControls p={backendsPg} />
          </div>
        )}
        {configPath && (
          <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
            {zh ? '配置文件：' : 'Config file: '}{configPath}
          </div>
        )}
      </WorkbenchSection>
      )}

      {showBasic && (
        <details class="wb-compact-details inline-card" data-reasoning-budget-disclosure style={{ padding: '10px 14px' }}>
          <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>
            🎚️ {zh ? `高级调优：全局推理预算档位（当前：${reasoningBudget}）` : `Tuning: Global Reasoning Budget (active: ${reasoningBudget})`}
          </summary>
          <div style={{ marginTop: '10px' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
              {zh
                ? '按阶梯统一调节未手动固定的默认推理深度（低配 VPS 或省配额可选精简）；日常使用保持默认即可。'
                : 'Scales unpinned baseline capability reasoning effort in one click while preserving explicit per-capability pins.'}
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }} data-reasoning-budget-selector>
              {([
                { id: 'small' as const, zhLabel: '精简 · Small (-2 档)', enLabel: 'Small (-2 steps)', hint: zh ? '低配 VPS / 省配额优先' : 'Quota-saving / low-spec' },
                { id: 'medium' as const, zhLabel: '均衡 · Medium (-1 档)', enLabel: 'Medium (-1 step)', hint: zh ? '速度与推理深度均衡' : 'Balanced latency & depth' },
                { id: 'large' as const, zhLabel: '深度 · Large (默认基线)', enLabel: 'Large (Default baseline)', hint: zh ? '保持最高默认推理深度' : 'Full baseline reasoning' },
              ]).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-reasoning-budget={opt.id}
                  aria-pressed={reasoningBudget === opt.id}
                  class={`pill-btn ${reasoningBudget === opt.id ? 'primary' : ''}`}
                  disabled={busyKey === `budget:${opt.id}`}
                  title={opt.hint}
                  onClick={() => void handleSetReasoningBudget(opt.id)}
                >
                  {zh ? opt.zhLabel : opt.enLabel}
                </button>
              ))}
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {zh ? `当前生效：${reasoningBudget}` : `Active: ${reasoningBudget}`}
              </span>
            </div>
          </div>
        </details>
      )}

      {showAdvanced && (
      <WorkbenchSection
        title={zh ? '能力绑定' : 'Capability Bindings'}
        subtitle={zh
          ? `为能力槽位指定后端与模型 · 已绑定 ${boundSlotCount}/${totalSlotCount} 个槽位。留空不会解绑已保存的槽位。`
          : `Map capability slots to backend & model · ${boundSlotCount}/${totalSlotCount} bound. Blank fields do not unbind saved slots.`}
        actions={(
          <button type="button" class="pill-btn primary" data-save-bindings disabled={busyKey === 'save-bindings'} onClick={() => void handleSaveBindings()}>
            {busyKey === 'save-bindings' ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存能力绑定' : 'Save Bindings')}
          </button>
        )}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
            <input type="checkbox" checked={allowCloudDraft} data-allow-cloud onChange={(e) => setAllowCloudDraft((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '允许内置角色使用云端模型' : 'Allow built-in roles to use cloud models'}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>{zh ? '（需与角色的数据策略一致）' : '(Must match role data policy)'}</span>
          </label>
          {highlightCapability && (
            <span class="status-chip accent" data-highlight-capability={highlightCapability}>
              {zh ? `目标能力绑定：${highlightCapability}` : `Target capability: ${highlightCapability}`}
            </span>
          )}
        </div>

        <div class="wb-scroll-x" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px' }}>
          <table data-capability-bindings-panel style={{ minWidth: '980px' }}>
            <colgroup>
              <col style={{ width: '16%' }} />
              <col style={{ width: '17%' }} />
              <col style={{ width: '31%' }} />
              <col style={{ width: '11%' }} />
              <col style={{ width: '25%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>{zh ? '能力槽位' : 'Capability'}</th>
                <th>{zh ? '模型后端' : 'Backend'}</th>
                <th>{zh ? '模型 ID' : 'Model ID'}</th>
                <th>{zh ? '推理强度' : 'Reasoning'}</th>
                <th>{zh ? '备选模型（每行：后端 :: 模型 ID）' : 'Fallbacks (backend :: model_id per line)'}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(drafts).map(([cap, d]) => {
                const highlighted = highlightCapability === cap;
                const backendModels = mergeModelRows(backends.find((b) => b.name === d.backend), poolModels, discoveredExtra[d.backend], '')
                  .map((r) => r.id);
                const datalistId = `cap-models-${cap.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                return (
                  <tr
                    key={cap}
                    data-capability-row={cap}
                    data-highlighted={highlighted ? 'true' : undefined}
                    style={highlighted ? { background: 'var(--bg-active)' } : undefined}
                  >
                    <td class="mono" style={{ fontWeight: 600, fontSize: '12px', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                      {cap}
                      {highlighted && <span class="status-chip accent" style={{ marginLeft: '6px' }}>{zh ? '目标' : 'Target'}</span>}
                    </td>
                    <td>
                      <select class="field-select" value={d.backend} onChange={(e) => patchDraft(cap, { backend: (e.currentTarget as HTMLSelectElement).value })}>
                        <option value="">—</option>
                        {d.backend && !backends.some((b) => b.name === d.backend) && <option value={d.backend}>{d.backend}</option>}
                        {backends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
                      </select>
                    </td>
                    <td>
                      <input class="field-input mono" title={d.model_id} list={datalistId} value={d.model_id} placeholder="model_id" onInput={(e) => patchDraft(cap, { model_id: (e.currentTarget as HTMLInputElement).value })} />
                      <datalist id={datalistId}>{backendModels.map((m) => <option key={m} value={m} />)}</datalist>
                    </td>
                    <td>
                      <select class="field-select" value={d.reasoning_mode} onChange={(e) => patchDraft(cap, { reasoning_mode: (e.currentTarget as HTMLSelectElement).value as CapabilityBindingDraft['reasoning_mode'] })}>
                        <option value="off">off</option>
                        <option value="low">low</option>
                        <option value="medium">medium</option>
                        <option value="high">high</option>
                      </select>
                    </td>
                    <td>
                      <textarea class="field-textarea mono cap-fallback-input" rows={1} value={d.fallbacksText} placeholder="backend :: model_id" onInput={(e) => patchDraft(cap, { fallbacksText: (e.currentTarget as HTMLTextAreaElement).value })} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </WorkbenchSection>
      )}

      {showAdvanced && (
      <WorkbenchSection
        title={zh ? '模型目录与探活' : 'Model Catalog & Probing'}
        subtitle={zh
          ? (catalogBackend ? `当前后端：${catalogBackend.name} · 共 ${catalogPg.total} 个模型，可直接启停、探测或快速绑定到能力槽位。` : '选择后端查看已发现的模型')
          : (catalogBackend ? `Backend: ${catalogBackend.name} · ${catalogPg.total} models` : 'Select a backend to view discovered models')}
        actions={(
          <>
            <select class="field-select" style={{ width: 'auto', minWidth: '150px' }} value={catalogBackend?.name ?? ''} onChange={(e) => setSelectedCatalogBackend((e.currentTarget as HTMLSelectElement).value)}>
              {backends.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </select>
            <input type="search" class="field-input" style={{ width: '200px' }} value={modelFilter} placeholder={zh ? '搜索过滤模型' : 'Filter models'} onInput={(e) => setModelFilter((e.currentTarget as HTMLInputElement).value)} />
            <button
              type="button"
              class="pill-btn"
              disabled={!catalogBackend || busyKey === `probe-enabled:${catalogBackend.name}`}
              onClick={() => { if (catalogBackend) void handleProbeEnabled(catalogBackend.name); }}
            >
              {zh ? '探测已启用模型' : 'Probe Enabled'}
            </button>
          </>
        )}
      >
        <div data-model-catalog>
          {catalogPg.total === 0 ? (
            <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', padding: '8px 0' }}>
              {zh ? '暂无已发现模型。点击后端卡片「测试连接」发现模型，或点击右上角「探测已启用模型」/「全部探测」。' : 'No discovered models yet. Use Test on a backend card or Probe Enabled Models.'}
            </div>
          ) : (
            <div class="wb-scroll-x" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px' }}>
              <table style={{ minWidth: '920px' }}>
                <colgroup>
                  <col style={{ width: '52px' }} />
                  <col />
                  <col style={{ width: '230px' }} />
                  <col style={{ width: '310px' }} />
                  <col style={{ width: '90px' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'center' }}>{zh ? '启用' : 'On'}</th>
                    <th>{zh ? '模型 ID' : 'Model ID'}</th>
                    <th>{zh ? '状态' : 'Status'}</th>
                    <th>{zh ? '快速绑定到能力' : 'Quick Bind to Capability'}</th>
                    <th style={{ textAlign: 'right' }}>{zh ? '操作' : 'Actions'}</th>
                  </tr>
                </thead>
                <tbody>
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
                </tbody>
              </table>
              <PaginationControls p={catalogPg} />
            </div>
          )}
        </div>
      </WorkbenchSection>
      )}

      {editing && (
        <BackendEditorModal
          key={editing.backend?.name ?? editing.preset?.name ?? '__new_backend__'}
          zh={zh}
          backend={editing.backend ?? null}
          preset={editing.preset ?? null}
          drivers={drivers}
          onClose={() => setEditing(null)}
          onSaved={async () => { await loadAll(false, true); onBackendsChanged?.(); }}
        />
      )}
    </div>
  );
}
