import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import {
  classifySetupError,
  detectCloudEnvKeys,
  detectOnboardingState,
  pickRecommendedModel,
  runOnboardingQuickSetup,
  scanLocalInferenceRuntimes,
} from '../../dispatcher/core/onboarding-service.js';
import { formatDoctorReport, normalizeBrowserUrl, runDoctorCheck } from '../../dispatcher/cli/onboarding-commands.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  new vm.Script(output, { filename }).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  return mod.exports;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P60.1: detectOnboardingState fixes False-Ready placeholder trap and detects cloud env keys without leaking secrets', async () => {
  const tmpDataDir = makeTempDir('kdk-p60-state-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDataDir;

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    // 1. Fresh install with unreachable profile placeholder local_primary must NOT report ready: true
    const snap = await detectOnboardingState(dispatcher, {
      scanLocalRuntimes: false,
      probeConfiguredBackends: true,
      env: { DEEPSEEK_API_KEY: 'sk-super-secret-value-12345' },
    });

    assert.equal(snap.modelReady, false, 'unreachable profile placeholder must not be treated as ready');
    assert.equal(snap.needsSetup, true);
    assert.equal(snap.modelStatus, 'profile_placeholder_unreachable');

    // 2. Cloud env keys return presence boolean only, never secret content
    const serialized = JSON.stringify(snap.detectedEnvKeys);
    assert.ok(!serialized.includes('sk-super-secret-value-12345'), 'must never leak raw env secret');
    const ds = snap.detectedEnvKeys.find((k) => k.providerId === 'deepseek');
    assert.equal(ds?.present, true);

    const envKeys = detectCloudEnvKeys({ OPENAI_API_KEY: 'sk-xyz', GEMINI_API_KEY: '' });
    assert.equal(envKeys.find((k) => k.providerId === 'openai')?.present, true);
    assert.equal(envKeys.find((k) => k.providerId === 'gemini_cloud')?.present, false);

    // 3. scanLocalInferenceRuntimes discovers healthy local OpenAI-compatible runtime via mocked fetch
    const discovered = await scanLocalInferenceRuntimes({
      timeoutMs: 300,
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes('11434')) {
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5:14b' }, { id: 'llama3.2:latest' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.presetId, 'ollama');
    assert.deepEqual(discovered[0]?.models, ['qwen2.5:14b', 'llama3.2:latest']);
  } finally {
    dispatcher.shutdown();
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('P60.1 + P60.4: 1-step atomic quick-setup API & HTTP endpoints reject bad keys without dirty writes and bind all 4 core slots on success, updating kdk doctor', async () => {
  const tmpDataDir = makeTempDir('kdk-p60-api-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDataDir;

  // Mock OpenAI-compatible provider server
  const mockServer = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer sk-good-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '401 Unauthorized: invalid_api_key' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }],
    }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = (mockServer.address() as { port: number }).port;
  const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });
  const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
  const info = await web.start();

  try {
    // 1. Doctor before setup warns about placeholder
    const docBefore = await runDoctorCheck(dispatcher, {
      scanLocalRuntimes: false,
      probeConfiguredBackends: true,
      checkPorts: false,
      homeDir: tmpDataDir,
    });
    assert.equal(docBefore.ok, false);
    const formattedBefore = formatDoctorReport(docBefore);
    assert.ok(formattedBefore.includes('kdk setup'));

    // 2. GET /api/onboarding/status reports needsSetup=true
    const statusRes = await fetch(`${info.url}/api/onboarding/status?scan_local=0`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { needsSetup: boolean; modelReady: boolean };
    assert.equal(statusJson.needsSetup, true);
    assert.equal(statusJson.modelReady, false);

    // 3. POST /api/onboarding/quick-setup with bad key fails cleanly WITHOUT saving dirty backend
    const badRes = await fetch(`${info.url}/api/onboarding/quick-setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'deepseek',
        base_url: mockBaseUrl,
        api_key: 'sk-bad-key',
        is_local: false,
      }),
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { ok: boolean; errorCategory?: string; hintZh?: string };
    assert.equal(badJson.ok, false);
    assert.equal(badJson.errorCategory, 'auth_failed');
    assert.ok(badJson.hintZh && badJson.hintZh.length > 0);
    assert.equal(
      dispatcher.backendStore.getPublicSnapshot().backends.some((b) => b.name === 'deepseek'),
      false,
      'failed quick-setup must not persist dirty backend',
    );

    // 4. Reject invalid api_key_env & unset env var cleanly with 400 (no 500)
    const badEnvRes = await runOnboardingQuickSetup(dispatcher, {
      provider: 'deepseek',
      base_url: mockBaseUrl,
      api_key_env: 'BAD;ENV',
      is_local: false,
    });
    assert.equal(badEnvRes.ok, false);
    assert.equal(badEnvRes.errorCategory, 'invalid_input');

    const missingKeyRes = await runOnboardingQuickSetup(dispatcher, {
      provider: 'deepseek',
      base_url: mockBaseUrl,
      is_local: false,
    });
    assert.equal(missingKeyRes.ok, false);
    assert.equal(missingKeyRes.errorCategory, 'invalid_input');

    // 5. POST /api/onboarding/quick-setup with valid key atomically saves backend, picks recommended deepseek-chat, and binds 4 core slots
    const goodRes = await fetch(`${info.url}/api/onboarding/quick-setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'deepseek',
        base_url: mockBaseUrl,
        api_key: 'sk-good-key',
        is_local: false,
      }),
    });
    assert.equal(goodRes.status, 200);
    const goodJson = (await goodRes.json()) as {
      ok: boolean;
      backendName?: string;
      modelId?: string;
      boundSlots?: string[];
    };
    assert.equal(goodJson.ok, true);
    assert.equal(goodJson.backendName, 'deepseek');
    assert.equal(goodJson.modelId, 'deepseek-chat');
    assert.equal(goodJson.boundSlots?.length, 4);

    // 5. Onboarding status & doctor now report READY!
    const afterRes = await fetch(`${info.url}/api/onboarding/status?scan_local=0`);
    const afterJson = (await afterRes.json()) as {
      modelReady: boolean;
      needsSetup: boolean;
      activeDefaultBackend: string | null;
      activeDefaultModel: string | null;
    };
    assert.equal(afterJson.modelReady, true);
    assert.equal(afterJson.needsSetup, false);
    assert.equal(afterJson.activeDefaultBackend, 'deepseek');
    assert.equal(afterJson.activeDefaultModel, 'deepseek-chat');

    const docAfter = await runDoctorCheck(dispatcher, {
      scanLocalRuntimes: false,
      probeConfiguredBackends: true,
      checkPorts: false,
      homeDir: tmpDataDir,
    });
    assert.equal(docAfter.ok, true);
    assert.ok(formatDoctorReport(docAfter).includes('Status: READY'));

    // Also verify helper edge cases
    assert.equal(pickRecommendedModel(undefined, ['m1', 'm2']), 'm1');
    assert.equal(classifySetupError('connect ECONNREFUSED 127.0.0.1:11434', true).category, 'connection_refused');
    const invalidRes = await runOnboardingQuickSetup(dispatcher, { name: '123bad', base_url: 'not-a-url' });
    assert.equal(invalidRes.ok, false);
    assert.equal(invalidRes.errorCategory, 'invalid_input');
  } finally {
    await web.close();
    dispatcher.shutdown();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('P60.2 + P60.3: behavioral contracts for error recovery, SetupWizard, Checklist, HelpGuide, OmniComposer, BackendEditor, and WorkflowsWorkbench', () => {
  const loader = createWebModuleLoader({
    mocks: {
      'lib/api': {
        api: {
          runOnboardingQuickSetup: async () => ({ ok: true, backendName: 'deepseek', modelId: 'deepseek-chat', boundSlots: ['general_research'] }),
          getBackends: async () => ({ backends: [], capability_bindings: {} }),
          getWorkers: async () => ({ workers: [] }),
        },
        artifactDownloadUrl: (id: string, name: string) => `/api/tasks/${id}/artifacts/${name}`,
      },
      GlobalFeedbackHost: { confirmAction: async () => true, showToast: () => {} },
    },
  });

  // 1. Pure error diagnosis & browser URL normalization
  const { diagnoseChatError } = loader.load('web/src/lib/chat-error-recovery.ts');
  assert.equal(diagnoseChatError('fetch failed: connect ECONNREFUSED 127.0.0.1:8080', true)?.category, 'local_unreachable');
  assert.equal(diagnoseChatError('fetch failed: connect ECONNREFUSED 127.0.0.1:8080', true)?.primaryActionKind, 'setup_wizard');
  assert.equal(diagnoseChatError('HTTP 401 Unauthorized: invalid_api_key', false)?.category, 'auth_failed');
  assert.equal(diagnoseChatError('429 rate_limit exceeded', true)?.primaryActionKind, 'open_models');
  assert.equal(diagnoseChatError('404 model_not_found: local-gguf', false)?.category, 'model_not_found');
  assert.equal(diagnoseChatError('unexpected failure', true)?.category, 'generic');
  assert.equal(normalizeBrowserUrl('http://0.0.0.0:8787'), 'http://127.0.0.1:8787/');
  assert.equal(normalizeBrowserUrl('http://[::]:8787/abc'), 'http://127.0.0.1:8787/abc');
  assert.equal(normalizeBrowserUrl('file:///etc/passwd'), null);

  // 2. OnboardingChecklistCard: renders progress, fires onDismiss, and hides when 4/4 done
  const { OnboardingChecklistCard } = loader.load('web/src/components/OnboardingChecklistCard.tsx');
  let dismissedCalls = 0;
  const baseOnboarding = {
    modelReady: false,
    modelStatus: 'profile_placeholder_unreachable',
    needsSetup: true,
    configuredBackendsCount: 1,
    usableBackendsCount: 0,
    boundCoreSlotsCount: 0,
    activeDefaultBackend: null,
    activeDefaultModel: null,
    detectedLocalRuntimes: [{ presetId: 'ollama', label: 'Ollama (本地)', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen2.5:14b'], latencyMs: 12 }],
    detectedEnvKeys: [],
    checklist: { modelReady: false, hasFirstChat: false, hasProject: false, hasMcpOrCustomAgent: false },
    localNodeOnly: true,
    presets: [],
  };
  const cl = loader.mount(OnboardingChecklistCard, {
    zh: true,
    onboarding: baseOnboarding,
    hasThreads: false,
    hasProjects: false,
    hasToolsOrCustomAgents: false,
    collapsed: false,
    dismissed: false,
    onToggleCollapse: () => {},
    onDismiss: () => { dismissedCalls += 1; },
    onOpenWizard: () => {},
    onTryFirstPrompt: () => {},
    onOpenAttachProject: () => {},
    onOpenMcpSetup: () => {},
    onStartTour: () => {},
  });
  assert.ok(cl.query('[data-onboarding-checklist]'), 'checklist renders when incomplete');
  assert.ok(cl.text().includes('0/4'));
  cl.click('[data-dismiss-onboarding-checklist]');
  assert.equal(dismissedCalls, 1);
  cl.rerender({
    zh: true,
    onboarding: { ...baseOnboarding, modelReady: true, checklist: { modelReady: true, hasFirstChat: true, hasProject: true, hasMcpOrCustomAgent: true } },
    hasThreads: true,
    hasProjects: true,
    hasToolsOrCustomAgents: true,
    collapsed: false,
    dismissed: false,
    onToggleCollapse: () => {},
    onDismiss: () => {},
    onOpenWizard: () => {},
    onTryFirstPrompt: () => {},
    onOpenAttachProject: () => {},
    onOpenMcpSetup: () => {},
    onStartTour: () => {},
  });
  assert.equal(cl.query('[data-onboarding-checklist]'), null, 'checklist auto-hides once all 4 items complete');
  cl.unmount();

  // 3. SetupWizardModal: Step 1 -> Step 2 works even when modelReady=true, and shows auto-detected local runtime
  const { SetupWizardModal } = loader.load('web/src/components/SetupWizardModal.tsx');
  const wiz = loader.mount(SetupWizardModal, {
    open: true,
    zh: true,
    onboarding: { ...baseOnboarding, modelReady: true, needsSetup: false },
    onClose: () => {},
    onRescan: () => {},
    onCompleted: () => {},
    onEnableProMode: () => {},
    onStartTour: () => {},
    onAttachProject: () => {},
    onOpenAdvancedModels: () => {},
  });
  assert.ok(wiz.query('[data-setup-wizard-modal]'));
  wiz.click('[data-setup-next-step]');
  assert.ok(wiz.query('[data-setup-autodiscovered]'), 'Step 2 displays auto-discovered local runtime');
  assert.ok(wiz.query('[data-quick-local-attach="ollama"]'));
  wiz.unmount();

  // 4. HelpGuideMenu toggles menu popover on click & ConceptsQuickRefModal renders 4 concept cards
  const { HelpGuideMenu, ConceptsQuickRefModal } = loader.load('web/src/components/HelpGuideMenu.tsx');
  const help = loader.mount(HelpGuideMenu, {
    zh: true,
    onOpenWizard: () => {},
    onStartTour: () => {},
    onOpenConcepts: () => {},
    onOpenCommandPalette: () => {},
  });
  assert.equal(help.query('[data-help-guide-menu]'), null);
  help.click('[data-help-guide-trigger]');
  assert.ok(help.query('[data-help-guide-menu]'));
  assert.equal(help.queryAll('[role="menuitem"]').length, 4);
  help.unmount();

  const concepts = loader.mount(ConceptsQuickRefModal, {
    open: true,
    zh: true,
    onClose: () => {},
    onStartTour: () => {},
    onOpenWizard: () => {},
  });
  assert.ok(concepts.query('[data-concepts-modal]'));
  assert.ok(concepts.text().includes('日常助手') && concepts.text().includes('工作流'));
  concepts.unmount();

  // 5. OmniComposer hides node dropdown on single-node and tucks Simple Mode options behind popover
  const { OmniComposer } = loader.load('web/src/features/chat/OmniComposer.tsx');
  const compSimple = loader.mount(OmniComposer, {
    lang: 'zh',
    uiMode: 'simple',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmit: () => {},
    mode: 'agent',
    onModeChange: () => {},
    teamId: '',
    onTeamChange: () => {},
    arenaTeamIds: [],
    onArenaTeamsChange: () => {},
  });
  assert.equal(compSimple.query('select[aria-label]')?.props?.value === 'auto', false, 'single-node hides node dropdown');
  assert.ok(compSimple.query('[data-composer-simple-options]'), 'Simple Mode tucks delegation & reasoning into options popover');
  compSimple.rerender({
    lang: 'zh',
    uiMode: 'pro',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }, { id: 'tokyo-vps' }],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmit: () => {},
    mode: 'agent',
    onModeChange: () => {},
    teamId: '',
    onTeamChange: () => {},
    arenaTeamIds: [],
    onArenaTeamsChange: () => {},
  });
  assert.equal(compSimple.query('[data-composer-simple-options]'), null, 'Pro Mode shows toolbar options inline');
  assert.ok(compSimple.query('[data-allow-delegation="1"]'));
  assert.ok(compSimple.queryAll('option').some((o) => o.props?.value === 'tokyo-vps'), 'multi-node shows node selector');
  compSimple.unmount();

  // 6. BackendEditorModal collapses advanced options by default for new backends, opens for pooled-key edits
  const { BackendEditorModal } = loader.load('web/src/features/settings/models/BackendEditorModal.tsx');
  const bkNew = loader.mount(BackendEditorModal, {
    zh: true,
    backend: null,
    preset: null,
    drivers: ['openai_compat'],
    onClose: () => {},
    onSaved: () => {},
  });
  assert.equal(Boolean(bkNew.query('[data-backend-editor-advanced]')?.props?.open), false);
  bkNew.unmount();

  const bkEdit = loader.mount(BackendEditorModal, {
    zh: true,
    backend: { name: 'deepseek', driver: 'openai_compat', base_url: 'https://api.deepseek.com/v1', api_keys: [{ id: 'k1', enabled: true }] },
    preset: null,
    drivers: ['openai_compat'],
    onClose: () => {},
    onSaved: () => {},
  });
  assert.equal(Boolean(bkEdit.query('[data-backend-editor-advanced]')?.props?.open), true);
  bkEdit.unmount();

  // 7. WorkflowsWorkbench shows 2 tabs in Simple Mode vs 4 tabs in Pro Mode
  const { WorkflowsWorkbench } = loader.load('web/src/features/workflows/WorkflowsWorkbench.tsx');
  const wfWb = loader.mount(WorkflowsWorkbench, {
    lang: 'zh',
    uiMode: 'simple',
    onEnableProMode: () => {},
    workflows: [],
    runs: [],
    teams: [],
    roleGroups: [],
    onPreviewArtifact: () => {},
    onRefresh: () => {},
  });
  assert.equal(wfWb.queryAll('[role="tab"]').length, 2, 'Simple Mode shows 2 workflow tabs');
  assert.ok(wfWb.query('[data-workflows-unlock-pro]'));
  wfWb.rerender({
    lang: 'zh',
    uiMode: 'pro',
    workflows: [],
    runs: [],
    teams: [],
    roleGroups: [],
    onPreviewArtifact: () => {},
    onRefresh: () => {},
  });
  assert.equal(wfWb.queryAll('[role="tab"]').length, 4, 'Pro Mode shows all 4 workflow tabs');
  wfWb.unmount();
});
