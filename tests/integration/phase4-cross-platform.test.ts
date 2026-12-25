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
import type { ChatCompletionRequest, InferenceBackend } from '../../dispatcher/core/types.js';
import { buildDockerArgs } from '../../dispatcher/platforms/docker.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { buildBwrapArgs, parseNvidiaSmiCsv } from '../../dispatcher/platforms/linux.js';

const PROJECT_ROOT = path.resolve(process.cwd());

// Valid 1x1 red PNG binary
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

describe('Phase 4: Cross-platform Providers, Researcher, and Multimodal UI Inspector', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-p4-'));
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('constructs strict Linux bubblewrap args for readonly vs writable profiles', async () => {
    const roWorkdir = path.join(tmpDir, 'repo');
    const roRunDir = path.join(tmpDir, 'runs', 'run_1');
    const rwWorkdir = path.join(tmpDir, 'worktree');
    const rwRunDir = path.join(tmpDir, 'runs', 'run_2');
    await Promise.all([
      fsp.mkdir(roWorkdir, { recursive: true }),
      fsp.mkdir(roRunDir, { recursive: true }),
      fsp.mkdir(rwWorkdir, { recursive: true }),
      fsp.mkdir(rwRunDir, { recursive: true }),
    ]);
    const roArgs = buildBwrapArgs('pi', ['--mode', 'json'], {
      profile: 'readonly_local_only',
      workdir: roWorkdir,
      runDir: roRunDir,
    });
    const rwArgs = buildBwrapArgs('npm', ['test'], {
      profile: 'worktree_rw_no_net',
      workdir: rwWorkdir,
      runDir: rwRunDir,
    });
    const testArgs = buildBwrapArgs('npm', ['test'], {
      profile: 'workspace_test_no_net',
      workdir: rwWorkdir,
      runDir: rwRunDir,
    });

    assert.ok(roArgs.includes('--unshare-pid'));
    assert.ok(roArgs.includes('--ro-bind'));
    const roRepoIdx = roArgs.indexOf(fs.realpathSync(roWorkdir));
    assert.equal(roArgs[roRepoIdx - 1], '--ro-bind');
    assert.ok(roArgs.includes('--tmpfs'));
    assert.ok(!roArgs.includes('--unshare-net'));
    assert.ok(rwArgs.includes('--unshare-net'));
    assert.ok(testArgs.includes('--unshare-net'));

    const rwRepoIdx = rwArgs.indexOf(fs.realpathSync(rwWorkdir));
    assert.equal(rwArgs[rwRepoIdx - 1], '--bind');
  });

  it('parses nvidia-smi CSV output accurately across single and multi-GPU hosts', () => {
    const parsed = parseNvidiaSmiCsv('12000, 24576\n22500, 24576\n');
    assert.ok(parsed);
    assert.equal(parsed.gpuCount, 2);
    assert.equal(parsed.usedMiB, 34500);
    assert.equal(parsed.totalMiB, 49152);
    assert.ok(parsed.peakUsedRatio > 0.91);
    assert.equal(parseNvidiaSmiCsv(''), null);
  });

  it('constructs hardened Docker sandbox args (no-net, cap-drop=ALL, readonly mount)', async () => {
    const workdir = path.join(tmpDir, 'docker-repo');
    const runDir = path.join(tmpDir, 'docker-runs', 'r1');
    await Promise.all([
      fsp.mkdir(workdir, { recursive: true }),
      fsp.mkdir(runDir, { recursive: true }),
    ]);
    const args = buildDockerArgs(
      'node',
      ['--test'],
      {
        profile: 'readonly_local_only',
        workdir,
        runDir,
      },
      'node:22-slim',
    );
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--network'));
    assert.ok(args.includes('none'));
    assert.ok(args.some((a) => a.includes('target=/workspace,readonly')));
    assert.ok(args.includes('/tmp:rw,nosuid,nodev,size=256m,mode=1777'));
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      const userIndex = args.indexOf('--user');
      assert.ok(userIndex >= 0);
      assert.equal(args[userIndex + 1], `${process.getuid()}:${process.getgid()}`);
    }
    assert.ok(args.includes('TMPDIR=/tmp'));
    assert.ok(args.includes('TMP=/tmp'));
    assert.ok(args.includes('TEMP=/tmp'));
  });

  it('runs Researcher with pre_pipeline local_rag_retrieve and pure-base GenericAgentAdapter', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let sawRagContext = false;
    const mockBackend: InferenceBackend = {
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
        models: ['mock-base'],
      }),
      chatCompletion: async (req) => {
        const userMsg = req.messages.find((m) => m.role === 'user');
        if (typeof userMsg?.content === 'string' && userMsg.content.includes('Local RAG Retrieved Excerpts')) {
          sawRagContext = true;
        }
        return {
          content: JSON.stringify({
            summary: 'KestrelDock uses a 4-layer pluggable architecture with SQLite WAL.',
            key_points: ['Layer 1 InferenceBackend decouples oMLX/vLLM/llama.cpp'],
            citations: [
              {
                path: 'docs/dev/architecture.md',
                line_start: 1,
                line_end: 40,
                excerpt: 'KestrelDock four-layer pluggable abstraction',
              },
            ],
            gaps: [],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 400,
            completionTokens: 80,
            cachedTokens: 300,
            reasoningTokens: 0,
            totalTokens: 480,
          },
        };
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'researcher',
      task: 'Summarize the four-layer pluggable abstraction in KestrelDock architecture',
      inputs: { workspace: PROJECT_ROOT, paths: ['docs/dev/architecture.md'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(sawRagContext, true);
    assert.ok(view.artifacts.some((a) => a.name === 'rag-context.md'));
    assert.ok(view.artifacts.some((a) => a.name === 'report.md'));
    assert.equal(view.audit?.adapterName, 'generic_agent');
    assert.equal(view.audit?.capability, 'general_research');
  });

  it('runs multimodal UI Inspector locally with base64 image_url and rejects path traversal', async () => {
    const imgWorkspace = path.join(tmpDir, 'ui-ws');
    await fsp.mkdir(imgWorkspace, { recursive: true });
    await fsp.writeFile(
      path.join(imgWorkspace, 'screen.png'),
      Buffer.from(TINY_PNG_BASE64, 'base64'),
    );

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let capturedReq: ChatCompletionRequest | null = null;
    const mockVlmBackend: InferenceBackend = {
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
        models: ['mock-vlm'],
      }),
      chatCompletion: async (req) => {
        capturedReq = req;
        return {
          content: JSON.stringify({
            summary: 'Inspected 1x1 red placeholder screenshot; no layout defects observed.',
            inspected_images: ['screen.png'],
            issues: [],
            detected_text: [],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 320,
            completionTokens: 45,
            cachedTokens: 0,
            reasoningTokens: 0,
            totalTokens: 365,
          },
        };
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockVlmBackend]]),
      },
    );
    await dispatcher.init();

    const okView = await dispatcher.dispatchTask({
      role: 'ui_inspector',
      task: 'Inspect screen.png for visual regressions',
      inputs: { workspace: imgWorkspace, paths: ['screen.png'] },
      wait_seconds: 15,
    });

    assert.equal(okView.status, 'succeeded');
    assert.deepEqual(okView.result?.['inspected_images'], ['screen.png']);
    const userContent = capturedReq!.messages.find((m) => m.role === 'user')?.content;
    assert.ok(Array.isArray(userContent), 'Expected multipart multimodal content array');
    assert.ok(
      userContent.some(
        (p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,'),
      ),
    );

    // Path traversal outside workspace MUST be blocked
    const badView = await dispatcher.dispatchTask({
      role: 'ui_inspector',
      task: 'Try reading image outside workspace',
      inputs: { workspace: imgWorkspace, paths: ['../escape.png'] },
      wait_seconds: 15,
    });
    assert.equal(badView.status, 'failed');
    assert.equal(badView.error?.code, 'invalid_image_path');
  });

  it('hard-blocks ui_inspector from routing sensitive screenshots to non-local cloud backend', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const cloudBackend: InferenceBackend = {
      name: 'local_primary',
      driver: 'openai_compat',
      baseUrl: 'https://cloud.example.com/v1',
      apiKey: 'secret',
      isLocal: false,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: true,
      },
      healthCheck: async () => ({
        ok: true,
        backend: 'local_primary',
        driver: 'openai_compat',
        baseUrl: 'https://cloud.example.com/v1',
        latencyMs: 10,
        models: ['cloud-vlm'],
      }),
      chatCompletion: async () => {
        throw new Error('must never call cloud backend for local_only ui_inspector');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', cloudBackend]]),
      },
    );
    await dispatcher.init();

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'ui_inspector',
          task: 'Inspect sensitive screenshot',
          inputs: { workspace: PROJECT_ROOT, paths: ['screen.png'] },
        }),
      (err: unknown) =>
        err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );
  });
});
