import { useEffect, useState } from 'preact/hooks';
import { confirmAction } from '../../../components/GlobalFeedbackHost';
import {
  api,
  type BackendSummary,
  type RoleGroupSummary,
  type WorkerPresetSummary,
  type WorkerSummary,
} from '../../../lib/api';
import type { Lang } from '../../../lib/i18n';
import { WorkerBindModal } from './WorkerBindModal';
import { WorkerEditorModal } from './WorkerEditorModal';
import { collectWorkerBindings } from './worker-form-model';
import { PaginatedItems } from '../../../components/PaginationBar';

interface WorkersSettingsPanelProps {
  lang: Lang;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
  onAgentCreated?: () => void;
  initialWorkers?: WorkerSummary[];
  onCreateAssistant?: (workerId: string) => Promise<{
    ok: boolean;
    agentId?: string;
    messageZh?: string;
    messageEn?: string;
    error?: string;
  }>;
}

export function WorkersSettingsPanel({
  lang,
  onNotify,
  onAgentCreated,
  initialWorkers,
  onCreateAssistant,
}: WorkersSettingsPanelProps) {
  const zh = lang === 'zh';
  const [workers, setWorkers] = useState<WorkerSummary[]>(initialWorkers ?? []);
  const [presets, setPresets] = useState<WorkerPresetSummary[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [backends, setBackends] = useState<BackendSummary[]>([]);
  const [groups, setGroups] = useState<RoleGroupSummary[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [editing, setEditing] = useState<{ worker?: WorkerSummary | null; preset?: WorkerPresetSummary | null } | null>(null);
  const [bindingTarget, setBindingTarget] = useState<{ worker: WorkerSummary; nonce: number } | null>(null);

  function notify(tone: 'ok' | 'err' | 'accent', text: string) {
    setNotice({ tone, text });
    onNotify?.(tone, text);
  }

  async function loadAll() {
    const [w, b, g] = await Promise.allSettled([api.getWorkers(), api.getBackends(), api.getRoleGroups()]);
    if (w.status === 'fulfilled') {
      setWorkers(w.value.workers ?? []);
      setPresets(w.value.presets ?? []);
      setConfigPath(w.value.config_path ?? '');
    }
    if (b.status === 'fulfilled') setBackends(b.value.backends ?? []);
    if (g.status === 'fulfilled') setGroups(g.value.groups ?? []);
  }

  useEffect(() => {
    if (!initialWorkers) void loadAll();
  }, []);

  async function handleToggleEnabled(w: WorkerSummary) {
    setBusyKey(`toggle:${w.id}`);
    try {
      await api.patchWorkerEnabled(w.id, w.enabled === false);
      await loadAll();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTest(w: WorkerSummary, live: boolean) {
    const key = live ? `wk-l3:${w.id}` : `wk-l12:${w.id}`;
    setBusyKey(key);
    try {
      const res = live ? await api.testWorker(w.id, { live: true }) : await api.testWorker(w.id);
      const ok = res['ok'] === true && (!live || res['liveOk'] !== false);
      let text = '';
      if (ok) {
        if (live) {
          text = `${zh ? 'L3 实测通过' : 'L3 Live OK'} (${String(res['liveLatencyMs'] ?? 0)}ms): ${String(res['liveOutputPreview'] ?? 'OK').slice(0, 160)}`;
        } else {
          const acp = (res['acp'] as { defaultModel?: string } | undefined)?.defaultModel;
          text = `${zh ? 'L1/L2 检查通过' : 'L1/L2 OK'} · ${String(res['resolvedPath'] ?? res['command'] ?? '')} · ${String(res['versionOutput'] ?? 'OK')}${acp ? ` · ACP model=${acp}` : ''}`;
        }
      } else {
        const stTag = res['state'] ? `[${String(res['state'])}] ` : '';
        text = `${live ? 'L3' : 'L1/L2'} ${zh ? '失败' : 'failed'}: ${stTag}${String(res['error'] ?? res['authHint'] ?? (zh ? '测试失败' : 'test failed'))}`;
      }
      setTestResults((prev) => ({ ...prev, [w.id]: { ok, text } }));
      await loadAll();
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [w.id]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateAssistant(w: WorkerSummary) {
    setBusyKey(`asst:${w.id}`);
    try {
      const fn = onCreateAssistant ?? ((id: string) => api.createWorkerAssistant(id));
      const res = await fn(w.id);
      if (res.ok) {
        notify(
          'ok',
          (zh ? res.messageZh : res.messageEn)
            || (zh ? `已为 ${w.id} 创建日常助手 ${res.agentId ?? ''}` : `Created assistant ${res.agentId ?? ''} for ${w.id}`),
        );
        onAgentCreated?.();
      } else {
        notify('err', res.error || (zh ? '创建日常助手失败' : 'Failed to create assistant'));
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(w: WorkerSummary) {
    if (!(await confirmAction({
      title: zh ? '删除外部执行器' : 'Delete worker',
      message: zh ? `确定删除 Worker ${w.id}？（不会删除已绑定它的 Role 配置，但建议先在绑定中解绑）` : `Delete worker ${w.id}?`,
      confirmText: zh ? '删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(`del:${w.id}`);
    try {
      await api.deleteWorker(w.id);
      notify('ok', `${zh ? '已删除 Worker' : 'Deleted worker'} ${w.id}`);
      await loadAll();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div class="field-stack" data-workers-settings-panel style={{ gap: '14px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '外部 CLI / ACP Worker 与预设' : 'External CLI / ACP Workers & Presets'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn primary" onClick={() => setEditing({ worker: null, preset: null })}>+ {zh ? '新增 Worker' : 'New Worker'}</button>
            <button type="button" class="pill-btn" onClick={() => void loadAll()}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
        </div>
        {presets.length > 0 && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }} data-worker-presets>
            {presets.map((p) => (
              <button key={p.id} type="button" class="pill-btn" data-worker-preset={p.id} title={p.description} onClick={() => setEditing({ worker: null, preset: p })}>
                + {p.title || p.id}
              </button>
            ))}
          </div>
        )}
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '8px' }}>
          {zh
            ? '推理模式区分：kdk_backend 使用 KDK 解析的模型绑定；local_backend 由 CLI 直连本地 Backend 模型；self_managed_cloud 使用 CLI 自带订阅/账号（Role 需 cloud_allowed）。L3 真实冒烟会发起一次模型调用，耗时与计费取决于 Worker。'
            : 'Inference modes distinguish KDK-managed, direct local backend, and CLI-owned cloud. L3 runs a real smoke prompt.'}
        </div>
        {configPath && <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>配置文件: {configPath}</div>}
      </div>

      {notice && (
        <div
          class={`status-chip ${notice.tone}`}
          role={notice.tone === 'err' ? 'alert' : 'status'}
          aria-live={notice.tone === 'err' ? 'assertive' : 'polite'}
          data-workers-notice
        >
          {notice.text}
        </div>
      )}

      <div class="grid-cards">
        {workers.length === 0 && (
          <div class="inline-card" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
            {zh ? '尚未注册外部 Worker。可点击上方预设一键预填，或点击「+ 新增 Worker」手动配置。' : 'No external workers registered yet.'}
          </div>
        )}
        <PaginatedItems items={workers} renderItem={(w) => {
          const cb = collectWorkerBindings(w.id, groups);
          const tRes = testResults[w.id];
          const state = w.state || w.auth_state || (w.enabled === false ? 'disabled' : 'configured');
          const badgeTone = state === 'ready' ? 'ok' : (state === 'unavailable' || state === 'auth_failed' || state === 'binary_missing' || state === 'auth_missing') ? 'err' : 'warn';
          const testBusy = busyKey === `wk-l12:${w.id}` || busyKey === `wk-l3:${w.id}`;
          return (
            <div key={w.id} class="entity-card" data-worker-card={w.id}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <div>
                  <strong>{w.title || w.name || w.id}</strong>
                  <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginLeft: '6px' }}>{w.id}</span>
                </div>
                <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <span class={`status-chip ${badgeTone}`}>{state}</span>
                  <label style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <input type="checkbox" checked={w.enabled !== false} disabled={busyKey === `toggle:${w.id}`} onChange={() => void handleToggleEnabled(w)} />
                    <span>{zh ? '启用' : 'Enabled'}</span>
                  </label>
                </div>
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                <span class="status-chip">{w.protocol || 'cli'}</span>{' '}
                <span class="status-chip accent">{w.inference_mode || 'default'}</span>{' '}
                {w.network_policy && <span class="status-chip">{w.network_policy}</span>}
                {Array.isArray(w.capabilities) && w.capabilities.length > 0 && (
                  <> {' '}<span class="status-chip">{w.capabilities.join(' · ')}</span></>
                )}
              </div>
              <div class="mono" style={{ fontSize: '11.5px', overflowWrap: 'anywhere' }}>{w.command} {(w.args ?? []).join(' ')}</div>
              {(w.backend || w.model_id) && (
                <div class="mono" style={{ fontSize: '11.5px' }}>backend: {w.backend || '—'} · model_id: {w.model_id || '—'}</div>
              )}
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh ? '绑定' : 'Bindings'}: {cb.boundGroups.length} {zh ? '组' : 'groups'} · {cb.boundRoles.length} {zh ? '角色' : 'roles'}
                {w.acp_default_model ? ` · ACP default: ${w.acp_default_model}` : ''}
                {w.execution_verification_state ? ` · 验证: ${w.execution_verification_state}` : ''}
              </div>
              {w.auth_hint && <div class="status-chip warn" style={{ fontSize: '11.5px', whiteSpace: 'normal' }}>auth_hint: {w.auth_hint}</div>}
              {w.circuit_expires_at && <div class="status-chip warn" style={{ fontSize: '11px' }}>circuit_expires_at: {w.circuit_expires_at}</div>}
              {tRes && (
                <div class={`status-chip ${tRes.ok ? 'ok' : 'err'}`} data-worker-test-result={w.id} style={{ fontSize: '11.5px', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{tRes.text}</div>
              )}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                <button type="button" class="pill-btn" disabled={testBusy} onClick={() => void handleTest(w, false)}>
                  {busyKey === `wk-l12:${w.id}` ? '… ' : ''}{zh ? 'L1/L2 配置与命令检查' : 'L1/L2 Check'}
                </button>
                <button type="button" class="pill-btn" disabled={testBusy} onClick={() => void handleTest(w, true)}>
                  {busyKey === `wk-l3:${w.id}` ? '… ' : '▶ '}{zh ? 'L3 真实冒烟测试' : 'L3 Live Smoke'}
                </button>
                <button type="button" class="pill-btn" onClick={() => setEditing({ worker: w, preset: null })}>{zh ? '编辑' : 'Edit'}</button>
                <button type="button" class="pill-btn" onClick={() => setBindingTarget({ worker: w, nonce: Date.now() })}>{zh ? '绑定/解绑' : 'Bind'}</button>
                <button
                  type="button"
                  class="pill-btn"
                  data-create-worker-assistant={w.id}
                  disabled={w.enabled === false || busyKey === `asst:${w.id}`}
                  onClick={() => void handleCreateAssistant(w)}
                >
                  {busyKey === `asst:${w.id}` ? '… ' : '🤖 '}{zh ? '建为日常助手' : 'Create Assistant'}
                </button>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busyKey === `del:${w.id}`} onClick={() => void handleDelete(w)}>{zh ? '删除' : 'Delete'}</button>
              </div>
            </div>
          );
        }} />
      </div>

      {editing && (
        <WorkerEditorModal
          key={editing.worker?.id ?? editing.preset?.id ?? '__new_worker__'}
          zh={zh}
          worker={editing.worker ?? null}
          preset={editing.preset ?? null}
          backends={backends}
          onClose={() => setEditing(null)}
          onSaved={async () => { await loadAll(); }}
        />
      )}

      {bindingTarget && (
        <WorkerBindModal
          key={`${bindingTarget.worker.id}:${bindingTarget.nonce}`}
          zh={zh}
          worker={bindingTarget.worker}
          groups={groups}
          onClose={() => setBindingTarget(null)}
          onSaved={async () => { await loadAll(); notify('ok', zh ? '绑定配置已更新' : 'Worker bindings updated'); }}
        />
      )}
    </div>
  );
}
