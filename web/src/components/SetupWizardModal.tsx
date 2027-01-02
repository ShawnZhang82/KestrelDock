import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  api,
  type DetectedEnvKey,
  type DetectedLocalRuntime,
  type OnboardingProviderPreset,
  type OnboardingQuickSetupResponse,
  type OnboardingStatusSnapshot,
} from '../lib/api';

interface SetupWizardModalProps {
  open: boolean;
  zh: boolean;
  onboarding: OnboardingStatusSnapshot | null;
  loading?: boolean;
  onClose: (markSkipped?: boolean) => void;
  onRescan: () => void | Promise<unknown>;
  onCompleted: (result: OnboardingQuickSetupResponse) => void | Promise<void>;
  onEnableProMode: () => void;
  onStartTour: () => void;
  onAttachProject: () => void;
  onOpenAdvancedModels: () => void;
}

type ScenarioId = 'personal' | 'mcp' | 'fleet';
type ProviderTab = 'cloud' | 'local';

const FALLBACK_CLOUD_PRESETS: OnboardingProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek', isLocal: false, driver: 'openai_compat', baseUrl: 'https://api.deepseek.com/v1', healthCheck: '/v1/models', apiKeyEnv: 'DEEPSEEK_API_KEY', recommendedModels: ['deepseek-chat'], descriptionZh: '高性价比中文与代码模型', descriptionEn: 'Cost-effective reasoning & coding API' },
  { id: 'openai', label: 'OpenAI', isLocal: false, driver: 'openai_compat', baseUrl: 'https://api.openai.com/v1', healthCheck: '/v1/models', apiKeyEnv: 'OPENAI_API_KEY', recommendedModels: ['gpt-4o-mini', 'gpt-4o'], descriptionZh: 'GPT-4o / 4.1 官方接口', descriptionEn: 'Official OpenAI API' },
  { id: 'gemini_cloud', label: 'Google Gemini', isLocal: false, driver: 'openai_compat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', healthCheck: '/v1/models', apiKeyEnv: 'GEMINI_API_KEY', recommendedModels: ['gemini-2.5-flash'], descriptionZh: '长上下文表现出色', descriptionEn: 'Gemini OpenAI-compatible API' },
  { id: 'openrouter', label: 'OpenRouter', isLocal: false, driver: 'openai_compat', baseUrl: 'https://openrouter.ai/api/v1', healthCheck: '/v1/models', apiKeyEnv: 'OPENROUTER_API_KEY', recommendedModels: ['openai/gpt-4o-mini'], descriptionZh: '一个 Key 聚合多厂商模型', descriptionEn: 'Multi-provider gateway' },
];

export function SetupWizardModal({
  open,
  zh,
  onboarding,
  loading = false,
  onClose,
  onRescan,
  onCompleted,
  onEnableProMode,
  onStartTour,
  onAttachProject,
  onOpenAdvancedModels,
}: SetupWizardModalProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [scenario, setScenario] = useState<ScenarioId>('personal');
  const [tab, setTab] = useState<ProviderTab>('cloud');
  const [selectedProvider, setSelectedProvider] = useState<string>('deepseek');
  const [customName, setCustomName] = useState('custom_openai');
  const [customUrl, setCustomUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [modelId, setModelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{ message: string; hint?: string } | null>(null);
  const [result, setResult] = useState<OnboardingQuickSetupResponse | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  const presets = onboarding?.presets?.length ? onboarding.presets : FALLBACK_CLOUD_PRESETS;
  const cloudPresets = useMemo(() => presets.filter((p) => !p.isLocal), [presets]);
  const detectedLocals = onboarding?.detectedLocalRuntimes ?? [];
  const detectedEnvKeys = useMemo(
    () => (onboarding?.detectedEnvKeys ?? []).filter((k) => k.present),
    [onboarding?.detectedEnvKeys],
  );

  useEffect(() => {
    if (!open) {
      setApiKey('');
      return;
    }
    setStep(1);
    setErrorState(null);
    setResult(null);
    if (detectedLocals.length > 0 && detectedEnvKeys.length === 0) {
      setTab('local');
    } else if (detectedEnvKeys.length > 0) {
      setTab('cloud');
      setSelectedProvider(detectedEnvKeys[0]!.providerId);
    }
    const timer = window.setTimeout(() => {
      dialogRef.current?.querySelector<HTMLElement>('button, input')?.focus();
    }, 30);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!open) return null;

  const activePreset = cloudPresets.find((p) => p.id === selectedProvider) ?? null;

  async function runQuickSetup(payload: Parameters<typeof api.runOnboardingQuickSetup>[0]) {
    setBusy(true);
    setErrorState(null);
    try {
      const res = await api.runOnboardingQuickSetup(payload);
      if (!res.ok) {
        setErrorState({
          message: res.error || (zh ? '连接失败' : 'Connection failed'),
          hint: zh ? res.hintZh : res.hintEn,
        });
        return;
      }
      setResult(res);
      await onCompleted(res);
      setStep(3);
    } catch (err) {
      setErrorState({
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  function handleQuickLocalAttach(rt: DetectedLocalRuntime) {
    void runQuickSetup({
      provider: rt.presetId,
      name: rt.presetId,
      driver: rt.driver,
      base_url: rt.baseUrl,
      is_local: true,
      model_id: rt.models[0] || undefined,
      overwrite_existing_slots: true,
    });
  }

  function handleQuickEnvAttach(envItem: DetectedEnvKey) {
    void runQuickSetup({
      provider: envItem.providerId,
      name: envItem.providerId,
      api_key_env: envItem.envVar,
      is_local: false,
      overwrite_existing_slots: true,
    });
  }

  function handleCloudSubmit(e: Event) {
    e.preventDefault();
    const isCustom = selectedProvider === 'custom';
    const targetUrl = isCustom ? customUrl.trim() : (activePreset?.baseUrl ?? '');
    const customIsLocal = isCustom && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(targetUrl);
    void runQuickSetup({
      provider: isCustom ? undefined : selectedProvider,
      name: isCustom ? customName.trim() || 'custom_openai' : selectedProvider,
      base_url: targetUrl,
      api_key: apiKey.trim() || undefined,
      model_id: modelId.trim() || undefined,
      is_local: customIsLocal,
      overwrite_existing_slots: true,
    });
  }

  function handleCopyMcpCmd() {
    try {
      void navigator.clipboard.writeText('kdk install mcp');
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div
      class="kdk-modal-backdrop"
      data-setup-wizard-modal
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose(true);
      }}
    >
      <div
        ref={dialogRef}
        class="kdk-modal-card setup-wizard-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kdk-setup-wizard-title"
      >
        <div class="inline-card-head" style={{ alignItems: 'center' }}>
          <div>
            <span class="setup-step-pill">
              {zh ? `快速上手 · 第 ${step} / 3 步` : `Quick Setup · Step ${step} of 3`}
            </span>
            <h2 id="kdk-setup-wizard-title" style={{ margin: '4px 0 0', fontSize: '18px' }}>
              {step === 1
                ? (zh ? '欢迎使用 KestrelDock！先选一个主要场景' : 'Welcome to KestrelDock! Pick your starting workflow')
                : step === 2
                  ? (zh ? '1 步接通大模型（自动测通并绑定）' : 'Connect 1 Model Backend (Auto-Test & Bind)')
                  : (zh ? '🎉 一切就绪，开始你的第一次协作！' : '🎉 All Set — Pick Your First Action')}
            </h2>
          </div>
          <button
            type="button"
            class="pill-btn"
            data-setup-wizard-close
            aria-label={zh ? '关闭向导' : 'Close wizard'}
            onClick={() => onClose(true)}
          >
            ✕
          </button>
        </div>

        <div class="setup-progress-bar" aria-hidden="true">
          <div class={`setup-progress-seg ${step >= 1 ? 'active' : ''}`} />
          <div class={`setup-progress-seg ${step >= 2 ? 'active' : ''}`} />
          <div class={`setup-progress-seg ${step >= 3 ? 'active' : ''}`} />
        </div>

        {step === 1 && (
          <div class="field-stack" style={{ gap: '12px', marginTop: '12px' }}>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)' }}>
              {zh
                ? '不同场景只影响默认界面简洁程度与快捷指引，所有功能后续都可以随时一键切换。'
                : 'Your choice only tunes the initial layout and tips — every feature stays one click away.'}
            </p>
            <div class="setup-scenario-grid">
              <button
                type="button"
                class={`setup-scenario-card ${scenario === 'personal' ? 'selected' : ''}`}
                data-scenario="personal"
                onClick={() => setScenario('personal')}
              >
                <span class="setup-scenario-icon">💬</span>
                <strong>{zh ? '个人 AI 助手与项目协作' : 'Personal AI Workbench'}</strong>
                <span>{zh ? '推荐新手。保留简洁界面，直接用「通用助手」聊天、分析本地代码/文档并支持安全回滚。' : 'Recommended. Clean Simple Mode for everyday chat, project analysis, and safe rollback.'}</span>
              </button>
              <button
                type="button"
                class={`setup-scenario-card ${scenario === 'mcp' ? 'selected' : ''}`}
                data-scenario="mcp"
                onClick={() => setScenario('mcp')}
              >
                <span class="setup-scenario-icon">🔌</span>
                <strong>{zh ? '给云端 AI 装本地手臂 (MCP)' : 'Local MCP Arm for Cloud AI'}</strong>
                <span>{zh ? '把本地工具、沙箱与模型接入 Claude / Cursor / Antigravity / Codex 等客户端。' : 'Connect local sandboxes, roles, and tools to Claude, Cursor, Antigravity, or Codex.'}</span>
              </button>
              <button
                type="button"
                class={`setup-scenario-card ${scenario === 'fleet' ? 'selected' : ''}`}
                data-scenario="fleet"
                onClick={() => setScenario('fleet')}
              >
                <span class="setup-scenario-icon">🖥️</span>
                <strong>{zh ? '多节点 / VPS 跨网运维' : 'Multi-Node Fleet Ops'}</strong>
                <span>{zh ? '开启专业模式，使用「运维管家」巡检、托管升级并调度多台电脑/VPS。' : 'Unlock Pro Mode for fleet health matrix, remote ops shell, and managed upgrades.'}</span>
              </button>
            </div>

            {scenario === 'mcp' && (
              <div class="inline-card" style={{ padding: '10px 12px', background: 'var(--bg-surface-2)' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>
                  {zh ? '一行命令自动接入本地 MCP 客户端：' : 'One command wires local MCP clients:'}
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <code class="mono" style={{ padding: '4px 8px', borderRadius: '6px', background: 'var(--bg-surface)', fontSize: '12.5px' }}>kdk install mcp</code>
                  <button type="button" class="pill-btn" onClick={handleCopyMcpCmd}>
                    {copiedCmd ? (zh ? '✓ 已复制' : '✓ Copied') : (zh ? '复制命令' : 'Copy')}
                  </button>
                  <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                    {zh ? '（执行后重启对应 AI 客户端即可看到 KestrelDock 工具）' : '(Restart your AI client afterward to load tools)'}
                  </span>
                </div>
              </div>
            )}

            <div class="setup-footer">
              <button type="button" class="pill-btn" onClick={() => onClose(true)}>
                {zh ? '稍后再说，先逛逛' : 'Skip for now'}
              </button>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {onboarding?.modelReady && (
                  <button
                    type="button"
                    class="pill-btn"
                    onClick={() => {
                      if (scenario === 'fleet') onEnableProMode();
                      setStep(3);
                    }}
                  >
                    {zh ? '保持当前模型 → 跳过' : 'Keep current model → Skip'}
                  </button>
                )}
                <button
                  type="button"
                  class="pill-btn primary"
                  data-setup-next-step
                  onClick={() => {
                    if (scenario === 'fleet') onEnableProMode();
                    setStep(2);
                  }}
                >
                  {onboarding?.modelReady
                    ? (zh ? '下一步：切换或新增模型 →' : 'Next: Switch or Add Model →')
                    : (zh ? '下一步：1 步接通大模型 →' : 'Next: Connect a Model →')}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 2 && (
          <div class="field-stack" style={{ gap: '12px', marginTop: '12px' }}>
            {(detectedLocals.length > 0 || detectedEnvKeys.length > 0) && (
              <div class="inline-card" data-setup-autodiscovered style={{ borderColor: 'rgba(34, 197, 94, 0.45)', background: 'rgba(34, 197, 94, 0.08)', padding: '10px 12px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 600, marginBottom: '8px' }}>
                  ✨ {zh ? '已自动探测到可直接使用的模型源（点一下即完成配置）' : 'Auto-detected ready model sources (1-click setup)'}
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {detectedLocals.map((rt) => (
                    <button
                      key={rt.presetId}
                      type="button"
                      class="pill-btn primary"
                      disabled={busy}
                      data-quick-local-attach={rt.presetId}
                      onClick={() => handleQuickLocalAttach(rt)}
                    >
                      💻 {rt.label} · {rt.models.length > 0 ? rt.models[0] : (zh ? '已运行' : 'Running')} ({rt.latencyMs}ms)
                    </button>
                  ))}
                  {detectedEnvKeys.map((ek) => (
                    <button
                      key={ek.providerId}
                      type="button"
                      class="pill-btn primary"
                      disabled={busy}
                      data-quick-env-attach={ek.providerId}
                      onClick={() => handleQuickEnvAttach(ek)}
                    >
                      🔑 {ek.label}（已检测到 ${ek.envVar}）
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div class="seg-group" role="tablist" style={{ alignSelf: 'flex-start' }}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'cloud'}
                class={`seg-btn ${tab === 'cloud' ? 'active' : ''}`}
                data-setup-tab="cloud"
                onClick={() => { setTab('cloud'); setErrorState(null); }}
              >
                ☁️ {zh ? '云端 API（推荐最快）' : 'Cloud API (Fastest)'}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'local'}
                class={`seg-btn ${tab === 'local' ? 'active' : ''}`}
                data-setup-tab="local"
                onClick={() => { setTab('local'); setErrorState(null); }}
              >
                💻 {zh ? `本地免费模型 (${detectedLocals.length})` : `Local Runtimes (${detectedLocals.length})`}
              </button>
            </div>

            {errorState && (
              <div class="status-chip err" data-setup-error role="alert" style={{ display: 'block', whiteSpace: 'normal', padding: '10px 12px' }}>
                <div style={{ fontWeight: 600 }}>{errorState.message}</div>
                {errorState.hint && <div style={{ marginTop: '4px', fontSize: '12px', opacity: 0.92 }}>{errorState.hint}</div>}
              </div>
            )}

            {tab === 'cloud' ? (
              <form class="field-stack" style={{ gap: '10px' }} onSubmit={handleCloudSubmit}>
                <div class="setup-provider-pills">
                  {cloudPresets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      class={`pill-btn ${selectedProvider === p.id ? 'primary' : ''}`}
                      data-setup-provider={p.id}
                      onClick={() => {
                        setSelectedProvider(p.id);
                        setModelId('');
                        setErrorState(null);
                      }}
                    >
                      {p.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    class={`pill-btn ${selectedProvider === 'custom' ? 'primary' : ''}`}
                    data-setup-provider="custom"
                    onClick={() => {
                      setSelectedProvider('custom');
                      setModelId('');
                      setErrorState(null);
                    }}
                  >
                    + {zh ? '自定义兼容接口' : 'Custom OpenAI-Compat'}
                  </button>
                </div>

                {activePreset && (
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                    {zh ? activePreset.descriptionZh : activePreset.descriptionEn} · <code class="mono">{activePreset.baseUrl}</code>
                  </div>
                )}

                {selectedProvider === 'custom' && (
                  <div class="agent-form-grid">
                    <label class="field-group">
                      <span class="field-label">{zh ? '后端名称' : 'Backend name'}</span>
                      <input
                        class="field-input mono"
                        value={customName}
                        onInput={(e) => setCustomName((e.currentTarget as HTMLInputElement).value)}
                        placeholder="my_provider"
                        required
                      />
                    </label>
                    <label class="field-group">
                      <span class="field-label">{zh ? 'OpenAI 兼容 API 地址' : 'Base URL'}</span>
                      <input
                        class="field-input mono"
                        value={customUrl}
                        onInput={(e) => setCustomUrl((e.currentTarget as HTMLInputElement).value)}
                        placeholder="https://api.example.com/v1"
                        required
                      />
                    </label>
                  </div>
                )}

                <label class="field-group">
                  <span class="field-label">{zh ? 'API Key（仅保存在本机 ~/.kestreldock/backends.yaml）' : 'API Key (stored locally in ~/.kestreldock/backends.yaml)'}</span>
                  <input
                    type="password"
                    class="field-input mono"
                    data-setup-api-key
                    autoComplete="new-password"
                    value={apiKey}
                    onInput={(e) => setApiKey((e.currentTarget as HTMLInputElement).value)}
                    placeholder={zh ? '粘贴 sk-... 密钥' : 'Paste your sk-... API key'}
                    required={selectedProvider !== 'custom' && !detectedEnvKeys.some((k) => k.providerId === selectedProvider)}
                  />
                </label>

                <details class="wb-compact-details">
                  <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--text-muted)' }}>
                    {zh ? '可选：手动指定模型 ID（留空则自动挑选推荐模型）' : 'Optional: specify model ID (auto-picked if blank)'}
                  </summary>
                  <div style={{ marginTop: '8px' }}>
                    <input
                      class="field-input mono"
                      data-setup-model-id
                      value={modelId}
                      onInput={(e) => setModelId((e.currentTarget as HTMLInputElement).value)}
                      placeholder={activePreset?.recommendedModels[0] || 'gpt-4o-mini / deepseek-chat'}
                    />
                  </div>
                </details>

                <div class="setup-footer">
                  <button type="button" class="pill-btn" onClick={() => setStep(1)}>← {zh ? '上一步' : 'Back'}</button>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button type="button" class="pill-btn" onClick={() => { onClose(true); onOpenAdvancedModels(); }}>
                      {zh ? '高级设置' : 'Advanced'}
                    </button>
                    <button type="submit" class="pill-btn primary" data-setup-submit disabled={busy}>
                      {busy ? (zh ? '正在测通并自动绑定…' : 'Testing & binding…') : (zh ? '⚡ 测试连接并一键启用' : '⚡ Test & Activate')}
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <div class="field-stack" style={{ gap: '10px' }}>
                {detectedLocals.length > 0 ? (
                  <div class="field-stack" style={{ gap: '8px' }}>
                    {detectedLocals.map((rt) => (
                      <div key={rt.presetId} class="inline-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', padding: '10px 12px' }}>
                        <div>
                          <strong>{rt.label}</strong>
                          <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                            <code class="mono">{rt.baseUrl}</code> · {rt.latencyMs}ms · {zh ? `发现 ${rt.models.length} 个模型` : `${rt.models.length} models`}
                            {rt.models[0] ? ` (${rt.models.slice(0, 3).join(', ')})` : ''}
                          </div>
                        </div>
                        <button type="button" class="pill-btn primary" disabled={busy} onClick={() => handleQuickLocalAttach(rt)}>
                          {busy ? (zh ? '接入中…' : 'Connecting…') : (zh ? '一键接入' : 'Connect')}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div class="inline-card" style={{ padding: '12px', background: 'var(--bg-surface-2)' }}>
                    <div style={{ fontWeight: 600, fontSize: '13px', marginBottom: '6px' }}>
                      {zh ? '暂未扫描到正在运行的本机推理服务' : 'No running local inference runtime detected'}
                    </div>
                    <p style={{ margin: '0 0 8px', fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                      {zh
                        ? '我们扫描了本机常用端口：Ollama (11434)、oMLX (8800)、LM Studio (1234)、llama.cpp (8080)、vLLM (8000)。启动任意一个服务后点「重新扫描」，或切换到上方「云端 API」粘贴一个 Key 立即体验。'
                        : 'Scanned local ports: Ollama (11434), oMLX (8800), LM Studio (1234), llama.cpp (8080), vLLM (8000). Start one and rescan, or switch to Cloud API above.'}
                    </p>
                    <button type="button" class="pill-btn" disabled={loading || busy} onClick={() => void onRescan()}>
                      ↻ {loading ? (zh ? '扫描中…' : 'Scanning…') : (zh ? '重新扫描本机端口' : 'Rescan local ports')}
                    </button>
                  </div>
                )}

                <div class="setup-footer">
                  <button type="button" class="pill-btn" onClick={() => setStep(1)}>← {zh ? '上一步' : 'Back'}</button>
                  <button type="button" class="pill-btn" onClick={() => { onClose(true); onOpenAdvancedModels(); }}>
                    {zh ? '手动填写自定义本地地址 →' : 'Configure custom local URL →'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {step === 3 && (
          <div class="field-stack" style={{ gap: '12px', marginTop: '12px' }}>
            <div class="inline-card" style={{ borderColor: 'rgba(34, 197, 94, 0.45)', background: 'rgba(34, 197, 94, 0.08)', padding: '12px' }}>
              <div style={{ fontWeight: 600, fontSize: '13.5px' }}>
                ✓ {zh ? '默认模型已自动接通并绑定核心槽位' : 'Default model connected and bound'}
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                <code class="mono">{result?.backendName ?? onboarding?.activeDefaultBackend} :: {result?.modelId ?? onboarding?.activeDefaultModel}</code>
                {result?.latencyMs ? ` · ${result.latencyMs}ms` : ''}
                {result?.boundSlots?.length ? (zh ? ` · 已绑定 ${result.boundSlots.length} 个能力槽位` : ` · ${result.boundSlots.length} slots bound`) : ''}
              </div>
            </div>

            <div class="setup-scenario-grid">
              <button
                type="button"
                class="setup-scenario-card"
                data-setup-finish-chat
                onClick={() => onClose(true)}
              >
                <span class="setup-scenario-icon">💬</span>
                <strong>{zh ? '直接开始对话' : 'Start Chatting Now'}</strong>
                <span>{zh ? '回到通用助手，点击推荐开场卡或直接输入问题。' : 'Jump straight into General Assistant with starter prompts.'}</span>
              </button>
              <button
                type="button"
                class="setup-scenario-card"
                data-setup-finish-project
                onClick={() => { onClose(true); onAttachProject(); }}
              >
                <span class="setup-scenario-icon">📁</span>
                <strong>{zh ? '挂载一个本地项目' : 'Attach a Local Project'}</strong>
                <span>{zh ? '关联代码库或文档目录，让助手直接阅读分析并支持安全回滚。' : 'Connect a local folder so assistants can inspect and edit safely.'}</span>
              </button>
              <button
                type="button"
                class="setup-scenario-card"
                data-setup-finish-tour
                onClick={() => { onClose(true); onStartTour(); }}
              >
                <span class="setup-scenario-icon">🧭</span>
                <strong>{zh ? '30 秒界面功能导览' : '30-Second Guided Tour'}</strong>
                <span>{zh ? '聚光灯逐一介绍对话目录、输入框、工作台与模式切换。' : 'Quick interactive spotlight walkthrough of key controls.'}</span>
              </button>
            </div>

            <div class="setup-footer">
              <button type="button" class="pill-btn" onClick={() => setStep(2)}>
                ← {zh ? '更换其他模型' : 'Switch another model'}
              </button>
              <button type="button" class="pill-btn primary" onClick={() => onClose(true)}>
                {zh ? '完成并关闭' : 'Done'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
