import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { resolveAllowlistedTestCommand } from '../../dispatcher/adapters/hybrid-two-stage.js';
import { createDefaultAdapters } from '../../dispatcher/adapters/index.js';
import { resolveExecutable } from '../../dispatcher/adapters/pi-worker.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  ChatCompletionRequest,
  InferenceBackend,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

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

describe('Automatic pi_worker -> built-in generic_agent fallback', () => {
  let tmpDir: string;
  let repoDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-pi-fallback-'));
    repoDir = path.join(tmpDir, 'sample-repo');
    await fsp.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fsp.writeFile(
      path.join(repoDir, 'src', 'hello.ts'),
      'export function greet(name: string) {\n  return `Hi ${name}`;\n}\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'sample-repo',
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
      'utf8',
    );
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('resolves existing executables and returns null for missing binaries', () => {
    assert.ok(resolveExecutable(process.execPath));
    assert.equal(resolveExecutable('definitely-not-installed-kdk-pi-xyz-999'), null);
  });

  it('auto-falls back coding/scout to built-in read-only workspace tools when pi is absent', async () => {
    const seenRequests: ChatCompletionRequest[] = [];
    let turn = 0;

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
        models: ['mock-qwen'],
      }),
      chatCompletion: async (req) => {
        seenRequests.push(req);
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            model: req.model,
            toolCalls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: 'src/hello.ts' }) },
              },
              {
                id: 'c2',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: '../../etc/passwd' }) },
              },
              {
                id: 'c3',
                type: 'function',
                function: { name: 'write', arguments: JSON.stringify({ path: 'src/evil.ts', content: 'x' }) },
              },
            ],
            usage: { promptTokens: 100, completionTokens: 30, cachedTokens: 0, reasoningTokens: 0, totalTokens: 130 },
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Found greet function in src/hello.ts via automatic fallback.',
            findings: [{ path: 'src/hello.ts', symbol: 'greet', reason: 'Exports greet()' }],
            open_questions: [],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: { promptTokens: 180, completionTokens: 40, cachedTokens: 90, reasoningTokens: 0, totalTokens: 220 },
        };
      },
    };

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const adapters = createDefaultAdapters(store, {
      piBinary: 'definitely-not-installed-kdk-pi-xyz-999',
    });

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir: path.join(tmpDir, 'user-roles'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
        adapters,
      },
    );
    await dispatcher.init();

    // Verify status accurately reports pi missing + fallback enabled
    const status = await dispatcher.getStatus();
    assert.equal(status.workerRuntimes.pi.available, false);
    assert.equal(status.workerRuntimes.pi.fallbackEnabled, true);
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const nodeMetricSamples = store.listMetricSamples({ subjectKind: 'node', subjectId: localNodeId, limit: 100 });
    const queueMetricSamples = store.listMetricSamples({ subjectKind: 'queue', subjectId: `${localNodeId}:scheduler`, limit: 100 });
    assert.ok(nodeMetricSamples.some((sample) => sample.sample.name === 'node.memory.total_bytes'));
    assert.ok(nodeMetricSamples.every((sample) => sample.sample.source === 'node_probe'));
    assert.ok(nodeMetricSamples.every((sample) => sample.sample.context?.nodeId === localNodeId));
    assert.ok(nodeMetricSamples.every((sample) => sample.sample.freshnessTtlMs === status.resource_profile.freshness_ttl_ms));
    assert.ok(queueMetricSamples.some((sample) => sample.sample.name === 'queue.depth'));
    assert.ok(queueMetricSamples.some((sample) => sample.sample.name === 'queue.limit'));
    assert.ok(queueMetricSamples.every((sample) => sample.sample.source === 'scheduler'));

    const view = await dispatcher.dispatchTask({
      role: 'coding/scout',
      task: 'Locate greet function in src/hello.ts',
      inputs: { workspace: repoDir },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(view.audit?.sandboxType, 'fallback_generic_agent_workspace_scoped');
    const workspaceToolId = (await import('../../dispatcher/core/metrics.js')).stableMetricSubjectId('workspace_tool', 'read');
    const workspaceToolSamples = store.listMetricSamples({ subjectKind: 'tool', subjectId: workspaceToolId, limit: 50 });
    assert.ok(workspaceToolSamples.some((sample) => sample.sample.name === 'tool.invocation_count'));
    assert.ok(workspaceToolSamples.some((sample) => sample.sample.name === 'tool.execution_ms'));
    assert.ok(workspaceToolSamples.every((sample) => sample.sample.source === 'tool_executor'));
    const backendId = (await import('../../dispatcher/core/metrics.js')).stableMetricSubjectId('backend', 'local_primary');
    const backendSamples = store.listMetricSamples({ subjectKind: 'backend', subjectId: backendId, limit: 50 });
    assert.ok(backendSamples.some((sample) => sample.sample.name === 'backend.request_count'));
    assert.ok(backendSamples.some((sample) => sample.sample.name === 'backend.latency_ms'));
    assert.ok(backendSamples.every((sample) => sample.sample.source === 'model_backend'));
    // Scout only receives read-only workspace tools (never write/edit/bash)
    assert.deepEqual(
      seenRequests[0]!.tools?.map((t) => t.function.name),
      ['find', 'grep', 'ls', 'read'],
    );

    const toolMsgs = seenRequests[1]!.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 3);
    assert.ok(String(toolMsgs[0]!.content).includes('export function greet'));
    assert.ok(String(toolMsgs[1]!.content).includes('escapes workspace boundary'));
    assert.ok(String(toolMsgs[2]!.content).includes('Unauthorized or unknown tool'));

    // Verify worker_fallback event recorded in audit trail
    const events = store.getEvents(view.run_id, 100);
    assert.ok(events.some((e) => e.eventType === 'worker_fallback'));
  });

  it('auto-falls back coding/writer inside isolated worktree with edit tool & post_pipeline approval flow', async () => {
    const seenRequests: ChatCompletionRequest[] = [];
    let turn = 0;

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
        models: ['mock-qwen'],
      }),
      chatCompletion: async (req) => {
        seenRequests.push(req);
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            model: req.model,
            toolCalls: [
              {
                id: 'w1',
                type: 'function',
                function: {
                  name: 'edit',
                  arguments: JSON.stringify({
                    path: 'src/hello.ts',
                    old_text: 'return `Hi ${name}`;',
                    new_text: 'return `Hello, ${name}!`;',
                  }),
                },
              },
            ],
            usage: { promptTokens: 120, completionTokens: 35, cachedTokens: 0, reasoningTokens: 0, totalTokens: 155 },
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Updated greet message in src/hello.ts via fallback writer.',
          }),
          finishReason: 'stop',
          model: req.model,
          usage: { promptTokens: 200, completionTokens: 30, cachedTokens: 100, reasoningTokens: 0, totalTokens: 230 },
        };
      },
    };

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const adapters = createDefaultAdapters(store, {
      piBinary: 'definitely-not-installed-kdk-pi-xyz-999',
    });

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir: path.join(tmpDir, 'user-roles'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
        adapters,
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'coding/writer',
      task: 'Change Hi to Hello in src/hello.ts',
      inputs: { workspace: repoDir, paths: ['src/hello.ts'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(view.approval_status, 'pending_approval');
    assert.equal(view.audit?.sandboxType, 'fallback_generic_agent_workspace_scoped');
    // Writer fallback exposes edit/write inside isolated worktree, but NEVER bash
    const exposedTools = seenRequests[0]!.tools?.map((t) => t.function.name) ?? [];
    assert.ok(exposedTools.includes('edit'));
    assert.ok(exposedTools.includes('write'));
    assert.ok(!exposedTools.includes('bash'));

    // Main repo is untouched before approval
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'hello.ts'), 'utf8').includes('Hi ${name}'));

    // Human approval merges the patch cleanly
    await dispatcher.approveAndMerge(view.run_id, { note: 'Verified fallback patch' });
    assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'hello.ts'), 'utf8').includes('Hello, ${name}!'));
  });

  it('injects writer mid-run pacing nudge when read-only turns exceed 40% without edits, and resolves project .venv pytest cleanly', async () => {
    // 1. Test resolveAllowlistedTestCommand prefers sourceWorkspace .venv/bin/pytest
    const srcRepo = path.join(tmpDir, 'py-src');
    const wtRepo = path.join(tmpDir, 'py-worktree');
    await fsp.mkdir(path.join(srcRepo, '.venv', 'bin'), { recursive: true });
    await fsp.mkdir(wtRepo, { recursive: true });
    await fsp.writeFile(path.join(wtRepo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
    const venvPytest = path.join(srcRepo, '.venv', 'bin', 'pytest');
    await fsp.writeFile(venvPytest, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const fakeCtx = {
      role: { tool_command_profile: 'project_test' },
      request: { role: 'writer', task: 't', inputs: {} },
      workspace: { workdir: wtRepo, sourcePath: srcRepo },
      toolCommandProfiles: baseCfg.toolCommandProfiles,
    } as unknown as WorkerExecutionContext;

    const resolvedPytest = resolveAllowlistedTestCommand(fakeCtx);
    assert.equal(resolvedPytest.command, venvPytest);

    // 2. Placeholder npm test script ("no test specified") is ignored instead of failing
    const noTestNodeDir = path.join(tmpDir, 'node-notest');
    await fsp.mkdir(noTestNodeDir, { recursive: true });
    await fsp.writeFile(
      path.join(noTestNodeDir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      'utf8',
    );
    assert.throws(
      () =>
        resolveAllowlistedTestCommand({
          ...fakeCtx,
          workspace: { workdir: noTestNodeDir, sourcePath: noTestNodeDir },
        } as unknown as WorkerExecutionContext),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'command_not_detected',
    );

    // 3. Writer pacing nudge triggers after 40% read-only turns and nudges model to edit
    let callNum = 0;
    let sawPacingNudge = false;
    const mockPacingBackend: InferenceBackend = {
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
        models: ['mock-qwen4'],
      }),
      chatCompletion: async (req) => {
        callNum += 1;
        if (
          req.messages.some(
            (m) => typeof m.content === 'string' && m.content.includes('[Pacing Reminder]'),
          )
        ) {
          sawPacingNudge = true;
        }
        // Keep reading until pacing nudge arrives, then immediately edit!
        if (!sawPacingNudge && callNum <= 10) {
          return {
            content: '',
            toolCalls: [
              {
                id: `call_read_${callNum}`,
                type: 'function',
                function: {
                  name: 'read',
                  arguments: JSON.stringify({ path: 'src/hello.ts' }),
                },
              },
            ],
            finishReason: 'tool_calls',
            model: req.model,
            usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 50, reasoningTokens: 0, totalTokens: 120 },
          };
        }
        if (sawPacingNudge && callNum <= 11) {
          return {
            content: '',
            toolCalls: [
              {
                id: `call_edit_${callNum}`,
                type: 'function',
                function: {
                  name: 'edit',
                  arguments: JSON.stringify({
                    path: 'src/hello.ts',
                    old_text: 'return `Hi ${name}`;',
                    new_text: 'return `Hey ${name}`;',
                  }),
                },
              },
            ],
            finishReason: 'tool_calls',
            model: req.model,
            usage: { promptTokens: 150, completionTokens: 30, cachedTokens: 80, reasoningTokens: 0, totalTokens: 180 },
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Applied edit after pacing reminder.',
            changed_files: ['src/hello.ts'],
            verification: { patch_scope_ok: true, lint_and_test_ok: true, notes: 'ok' },
            patch_artifact: 'patch.diff',
            approval_status: 'pending_approval',
            notes: [],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: { promptTokens: 180, completionTokens: 40, cachedTokens: 90, reasoningTokens: 0, totalTokens: 220 },
        };
      },
    };

    const store = new StateStore(path.join(tmpDir, 'state-pacing.sqlite'), path.join(tmpDir, 'runs-pacing'));
    const adapters = createDefaultAdapters(store, {
      piBinary: 'definitely-not-installed-kdk-pi-xyz-999',
    });
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs-pacing'),
            workspacesDir: path.join(tmpDir, 'workspaces-pacing'),
            userRolesDir: path.join(tmpDir, 'user-roles-pacing'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            sqliteDb: path.join(tmpDir, 'state-pacing.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockPacingBackend]]),
        adapters,
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'coding/writer',
      task: 'Change Hi to Hey in src/hello.ts',
      inputs: { workspace: repoDir, paths: ['src/hello.ts'] },
      wait_seconds: 15,
    });
    assert.equal(view.status, 'succeeded');
    assert.equal(sawPacingNudge, true, 'Expected writer pacing nudge to be injected');
    const events = store.getEvents(view.run_id);
    assert.ok(events.some((e) => e.eventType === 'writer_pacing_nudge'));
  });
});
