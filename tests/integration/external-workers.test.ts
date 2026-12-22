import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function mockNormalPlatform() {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: 'mock_normal',
      sample: async () => ({
        pressureLevel: 'normal' as const,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

function mockLocalBackend(): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'paged_ssd',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      latencyMs: 2,
      models: ['mock-qwen'],
    }),
    chatCompletion: async (req) => ({
      content: JSON.stringify({
        summary: 'Completed via built-in generic_agent fallback.',
        sections: [{ title: 'Fallback', content: 'Executed safely without external CLI binary.' }],
        notes: [],
      }),
      finishReason: 'stop',
      model: req.model,
      usage: {
        promptTokens: 100,
        completionTokens: 40,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 140,
      },
    }),
  };
}

describe('Pluggable External CLI Agent Workers (Claude Code, Codex, Kimi, Hermes, custom)', () => {
  let tmpDir: string;
  let workersFile: string;
  let userRolesDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-ext-workers-'));
    workersFile = path.join(tmpDir, 'workers.yaml');
    userRolesDir = path.join(tmpDir, 'user-roles');
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    delete process.env['MOCK_CLAUDE_KEY'];
    delete process.env['MOCK_HOST_SECRET_TOKEN'];
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  function createDispatcher(withMockBackend = true): KestrelDockDispatcher {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    return new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            workersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        ...(withMockBackend ? { backends: new Map([['local_primary', mockLocalBackend()]]) } : {}),
      },
    );
  }

  it('executes mock Claude Code (claude_json) and Codex (stdin + output_file) CLI workers end-to-end', async () => {
    process.env['MOCK_CLAUDE_KEY'] = 'claude-secret-token';
    process.env['MOCK_HOST_SECRET_TOKEN'] = 'must-not-reach-cli-worker';

    // 1. Mock Claude Code script (arg prompt + claude_json stdout)
    const mockClaudeScript = path.join(tmpDir, 'mock-claude.mjs');
    await fsp.writeFile(
      mockClaudeScript,
      `
const args = process.argv.slice(2);
const sysIdx = args.indexOf('--append-system-prompt');
const sysText = sysIdx >= 0 ? args[sysIdx + 1] : '';
const userPrompt = args[args.length - 1] || '';
const resultJson = JSON.stringify({
  summary: 'Claude Code worker analyzed task successfully.',
  sections: [
    { title: 'EnvCheck', content: 'key=' + (process.env.MOCK_CLAUDE_KEY || 'missing') + ' inherited=' + (process.env.MOCK_HOST_SECRET_TOKEN || 'missing') },
    { title: 'PromptCheck', content: 'hasSoul=' + sysText.includes('Claude Specialist') + ' hasTask=' + userPrompt.includes('Audit API') }
  ],
  notes: []
});
console.log(JSON.stringify({ result: resultJson, usage: { input_tokens: 150, output_tokens: 60 } }));
`,
      'utf8',
    );

    // 2. Mock Codex script (stdin prompt + --output-last-message {output_file})
    const mockCodexScript = path.join(tmpDir, 'mock-codex.mjs');
    await fsp.writeFile(
      mockCodexScript,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outIdx = args.indexOf('--output-last-message');
const outFile = outIdx >= 0 ? args[outIdx + 1] : '';
let stdinText = '';
for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
const payload = JSON.stringify({
  summary: 'Codex worker completed stdin task.',
  sections: [{ title: 'Stdin', content: 'received=' + stdinText.includes('Generate spec') }],
  notes: []
});
fs.writeFileSync(outFile, payload, 'utf8');
`,
      'utf8',
    );

    dispatcher = createDispatcher();
    await dispatcher.init();

    // Verify all 5 built-in presets exist
    const presetIds = dispatcher.workerRegistry.listPresets().map((p) => p.id);
    for (const id of ['claude_code', 'codex', 'kimi_code', 'hermes', 'gemini_cli']) {
      assert.ok(presetIds.includes(id), `Missing preset ${id}`);
    }

    await dispatcher.workerRegistry.saveWorker({
      id: 'claude_code',
      title: 'Claude Code',
      command: process.execPath,
      args: [mockClaudeScript, '-p', '--output-format', 'json', '--append-system-prompt', '{system_prompt}', '{prompt}'],
      prompt_mode: 'arg',
      output_mode: 'claude_json',
      env: { MOCK_CLAUDE_KEY: '${MOCK_CLAUDE_KEY}' },
      network_policy: 'allow_egress',
    });

    // Secret must stay unexpanded in YAML on disk
    const rawYaml = fs.readFileSync(workersFile, 'utf8');
    assert.ok(rawYaml.includes('${MOCK_CLAUDE_KEY}'));
    assert.ok(!rawYaml.includes('claude-secret-token'));

    await dispatcher.workerRegistry.saveWorker({
      id: 'codex',
      title: 'OpenAI Codex',
      command: process.execPath,
      args: [mockCodexScript, 'exec', '--output-last-message', '{output_file}', '-'],
      prompt_mode: 'stdin',
      output_mode: 'text',
      network_policy: 'allow_egress',
    });

    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'claude_architect',
      adapter: 'cli_worker',
      worker_id: 'claude_code',
      capability: null,
      data_policy: 'cloud_allowed',
      soulContent: '# Role: Claude Specialist\nPerform architectural audits.',
    });
    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'codex_builder',
      adapter: 'cli_worker',
      worker_id: 'codex',
      capability: null,
      data_policy: 'cloud_allowed',
      soulContent: '# Role: Codex Builder\nWrite clear specs.',
    });
    dispatcher.reloadRegistry();

    const r1 = await dispatcher.dispatchTask({
      role: 'coding/claude_architect',
      task: 'Audit API design',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(r1.status, 'succeeded');
    assert.equal(r1.audit?.sandboxType, 'external_cli_worker:claude_code');
    const r1Sections = (r1.result?.['sections'] as Array<{ content: string }>) ?? [];
    const envCheck = r1Sections.find((section) => section.content.includes('key=claude-secret-token'));
    assert.ok(envCheck, 'explicit worker environment override should still be passed');
    assert.ok(
      !envCheck.content.includes('must-not-reach-cli-worker'),
      'host process secret must not be inherited by an external CLI worker',
    );
    assert.ok(r1Sections.some((s) => s.content.includes('hasSoul=true hasTask=true')));

    const r2 = await dispatcher.dispatchTask({
      role: 'coding/codex_builder',
      task: 'Generate spec document',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(r2.status, 'succeeded');
    const r2Sections = (r2.result?.['sections'] as Array<{ content: string }>) ?? [];
    assert.ok(r2Sections.some((s) => s.content.includes('received=true')));
  });

  it('auto-falls back to built-in generic_agent when external worker binary (e.g. kimi/hermes) is missing', async () => {
    dispatcher = createDispatcher();
    await dispatcher.init();

    await dispatcher.workerRegistry.saveWorker({
      id: 'hermes',
      title: 'Hermes Agent',
      command: 'definitely-not-installed-hermes-bin-xyz',
      args: ['chat', '-Q', '-q', '{prompt}'],
      prompt_mode: 'arg',
      output_mode: 'text',
      network_policy: 'local_only',
      fallback_to_builtin: true,
    });

    await dispatcher.roleManager.saveRole({
      group: 'general',
      name: 'hermes_assistant',
      adapter: 'cli_worker',
      worker_id: 'hermes',
      capability: null,
      data_policy: 'local_only',
      soulContent: '# Hermes Assistant',
    });
    dispatcher.reloadRegistry();

    const view = await dispatcher.dispatchTask({
      role: 'general/hermes_assistant',
      task: 'Summarize project goals',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(view.status, 'succeeded');
    assert.equal(view.audit?.sandboxType, 'fallback_generic_agent_workspace_scoped');
    const events = dispatcher.stateStore.getEvents(view.run_id, 50);
    assert.ok(events.some((e) => e.eventType === 'worker_fallback'));
  });

  it('enforces local_only vs allow_egress policy, blocks worker_id override, and serves /api/workers + valid UI JS', async () => {
    // Verify Dashboard HTML inline script compiles cleanly
    const html = renderDashboardHtml();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1]);
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));
    assert.ok(html.includes('id="navWorkers"'));
    assert.ok(html.includes('Worker 引擎'));

    dispatcher = createDispatcher();
    await dispatcher.init();

    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const info = await web.start();

    // PUT /api/workers/kimi_code (with explicit KIMI_API_KEY satisfying P25 L2 auth_check)
    const putRes = await fetch(`${info.url}/api/workers/kimi_code`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Kimi Code CLI',
        command: process.execPath,
        args: ['-e', 'console.log("ok")'],
        env: { KIMI_API_KEY: 'test-kimi-key' },
        network_policy: 'allow_egress',
      }),
    });
    assert.equal(putRes.status, 200);

    // POST /api/workers/kimi_code/test
    const testRes = await fetch(`${info.url}/api/workers/kimi_code/test`, { method: 'POST' });
    assert.equal(testRes.status, 200);
    const testData = (await testRes.json()) as { ok: boolean; resolvedPath: string };
    assert.equal(testData.ok, true);
    assert.ok(testData.resolvedPath);

    // Attempting to bind allow_egress worker to a local_only role via Web API fails with 400
    const badRole = await fetch(`${info.url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'coding',
        name: 'kimi_leaky',
        adapter: 'cli_worker',
        worker_id: 'kimi_code',
        capability: null,
        data_policy: 'local_only',
        soulContent: '# Leaky',
      }),
    });
    assert.equal(badRole.status, 400);
    assert.equal(dispatcher.registry.get('coding/kimi_leaky'), undefined);

    // Attempting to inject worker_id in dispatch request is hard-blocked
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'coding/scout',
          task: 'Override worker',
          inputs: { workspace: PROJECT_ROOT, extra: { worker_id: 'kimi_code' } },
        }),
      (err: unknown) =>
        err instanceof PolicyViolationError && err.code === 'forbidden_override',
    );
  });

  it('respects opt-in fallback_on_error switch for runtime worker errors (and blocks non-idempotent roles)', async () => {
    const failingScript = path.join(tmpDir, 'failing-worker.mjs');
    await fsp.writeFile(
      failingScript,
      `console.error('HTTP 429 Rate limit exceeded'); process.exit(1);\n`,
      'utf8',
    );

    dispatcher = createDispatcher();
    await dispatcher.init();

    // 1. Default fallback_on_error=false -> fails explicitly without silent fallback
    await dispatcher.workerRegistry.saveWorker({
      id: 'strict_claude',
      title: 'Strict Claude',
      command: process.execPath,
      args: [failingScript],
      network_policy: 'allow_egress',
      fallback_on_error: false,
    });
    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'strict_role',
      adapter: 'cli_worker',
      worker_id: 'strict_claude',
      capability: null,
      data_policy: 'cloud_allowed',
      idempotent: true,
      max_retries: 0,
      soulContent: '# Strict Role',
    });

    // 2. Opt-in fallback_on_error=true on idempotent role -> falls back to built-in generic_agent
    await dispatcher.workerRegistry.saveWorker({
      id: 'resilient_claude',
      title: 'Resilient Claude',
      command: process.execPath,
      args: [failingScript],
      network_policy: 'allow_egress',
      fallback_on_error: true,
    });
    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'resilient_role',
      adapter: 'cli_worker',
      worker_id: 'resilient_claude',
      capability: null,
      data_policy: 'cloud_allowed',
      idempotent: true,
      max_retries: 0,
      soulContent: '# Resilient Role',
    });

    // 3. Opt-in fallback_on_error=true on non-idempotent role -> safely skipped
    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'non_idempotent_role',
      adapter: 'cli_worker',
      worker_id: 'resilient_claude',
      capability: null,
      data_policy: 'cloud_allowed',
      idempotent: false,
      max_retries: 0,
      soulContent: '# Non-Idempotent Role',
    });
    dispatcher.reloadRegistry();

    const strictRes = await dispatcher.dispatchTask({
      role: 'coding/strict_role',
      task: 'Run strict worker',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(strictRes.status, 'failed');
    assert.ok(strictRes.error?.message.includes('429 Rate limit'));

    const resilientRes = await dispatcher.dispatchTask({
      role: 'coding/resilient_role',
      task: 'Run resilient worker',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(resilientRes.status, 'succeeded');
    assert.equal(
      resilientRes.audit?.sandboxType,
      'fallback_on_error_generic_agent:resilient_claude',
    );
    const fbEvents = dispatcher.stateStore.getEvents(resilientRes.run_id, 50);
    assert.ok(
      fbEvents.some(
        (e) =>
          e.eventType === 'worker_fallback' &&
          e.payload['reason'] === 'worker_runtime_error',
      ),
    );

    const nonIdemRes = await dispatcher.dispatchTask({
      role: 'coding/non_idempotent_role',
      task: 'Run non-idempotent worker',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });
    assert.equal(nonIdemRes.status, 'failed');
    const skipEvents = dispatcher.stateStore.getEvents(nonIdemRes.run_id, 50);
    assert.ok(
      skipEvents.some(
        (e) =>
          e.eventType === 'worker_fallback_skipped' &&
          e.payload['reason'] === 'non_idempotent_role',
      ),
    );
  });
});
