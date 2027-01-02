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

test('P60.2 + P60.3: diagnoseChatError translates common onboarding failures and Simple Mode UI streamlining is cleanly wired', () => {
  const { diagnoseChatError } = loadPureTsModule('web/src/lib/chat-error-recovery.ts');
  const localErr = diagnoseChatError('fetch failed: connect ECONNREFUSED 127.0.0.1:8080', true);
  assert.equal(localErr?.category, 'local_unreachable');
  assert.equal(localErr?.primaryActionKind, 'setup_wizard');

  const authErr = diagnoseChatError('HTTP 401 Unauthorized: invalid_api_key', false);
  assert.equal(authErr?.category, 'auth_failed');
  assert.equal(authErr?.primaryActionKind, 'setup_wizard');

  const rateErr = diagnoseChatError('429 rate_limit exceeded', true);
  assert.equal(rateErr?.category, 'rate_limited');
  assert.equal(rateErr?.primaryActionKind, 'open_models');

  const missingModel = diagnoseChatError('404 model_not_found: local-gguf', false);
  assert.equal(missingModel?.category, 'model_not_found');

  const generic = diagnoseChatError('unexpected failure', true);
  assert.equal(generic?.category, 'generic');
  assert.equal(normalizeBrowserUrl('http://0.0.0.0:8787'), 'http://127.0.0.1:8787/');
  assert.equal(normalizeBrowserUrl('http://[::]:8787/abc'), 'http://127.0.0.1:8787/abc');
  assert.equal(normalizeBrowserUrl('file:///etc/passwd'), null);

  // Verify key structural simplifications exist in UI components
  const repoRoot = path.resolve(process.cwd());
  const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

  assert.ok(read('web/src/components/SetupWizardModal.tsx').includes('data-setup-wizard-modal'));
  assert.ok(read('web/src/components/OnboardingChecklistCard.tsx').includes('data-onboarding-checklist'));
  assert.ok(read('web/src/components/GuidedTourOverlay.tsx').includes('data-guided-tour'));
  assert.ok(read('web/src/components/HelpGuideMenu.tsx').includes('data-help-guide-trigger'));
  assert.ok(read('web/src/features/chat/OmniComposer.tsx').includes('nodes.length > 1'));
  assert.ok(read('web/src/features/chat/OmniComposer.tsx').includes('data-composer-simple-options'));
  assert.ok(read('web/src/features/settings/models/BackendEditorModal.tsx').includes('data-backend-editor-advanced'));
  assert.ok(read('web/src/features/workflows/WorkflowsWorkbench.tsx').includes('data-workflows-unlock-pro'));
});
