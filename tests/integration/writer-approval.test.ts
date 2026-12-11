import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  InferenceBackend,
  WorkerAdapter,
  WorkerAdapterName,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

async function createTempGitRepo(rootDir: string): Promise<string> {
  const repoDir = path.join(rootDir, 'sample-repo');
  await fsp.mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@kestreldock.local'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'KestrelDock Test'], { cwd: repoDir });

  await fsp.writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'sample-repo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'utf8',
  );
  await fsp.writeFile(
    path.join(repoDir, 'discount.mjs'),
    `export function applyDiscount(price, pct) {\n  return price + (price * pct) / 100;\n}\n`,
    'utf8',
  );
  await fsp.writeFile(
    path.join(repoDir, 'discount.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount } from './discount.mjs';\ntest('applies 20% discount', () => {\n  assert.equal(applyDiscount(100, 20), 80);\n});\n`,
    'utf8',
  );
  await fsp.writeFile(path.join(repoDir, 'unrelated.txt'), 'keep me untouched\n', 'utf8');

  await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

function mockBackend(): InferenceBackend {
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
      models: ['mock'],
    }),
    chatCompletion: async () => ({
      content: '{}',
      finishReason: 'stop',
      model: 'mock',
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
      },
    }),
  };
}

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

describe('Phase 3: Writer isolated worktree, post_pipeline verification & human approval', () => {
  let tmpDir: string;
  let repoDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-writer-'));
    repoDir = await createTempGitRepo(tmpDir);
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  function createTestDispatcher(writerAdapter: WorkerAdapter): KestrelDockDispatcher {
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
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([['pi_worker', writerAdapter]]),
      },
    );
  }

  it('isolates Writer in git worktree, verifies patch+tests, and applies only upon human approval via Web API', async () => {
    const mockWriter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        assert.notEqual(ctx.workspace.workdir, repoDir, 'Writer must run in isolated worktree');
        await fsp.writeFile(
          path.join(ctx.workspace.workdir, 'discount.mjs'),
          `export function applyDiscount(price, pct) {\n  return price - (price * pct) / 100;\n}\n`,
          'utf8',
        );
        return {
          rawText: 'Fixed sign bug in discount.mjs so discount is subtracted.',
          artifacts: [],
          metrics: { runtimeMs: 40, turns: 2, toolCalls: 2, modelCalls: 2 },
          sandboxed: true,
          sandboxType: 'mock_worktree',
        };
      },
    };

    dispatcher = createTestDispatcher(mockWriter);
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();

    const view = await dispatcher.dispatchTask({
      role: 'writer',
      task: 'Fix applyDiscount sign bug',
      inputs: { workspace: repoDir, paths: ['discount.mjs'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(view.approval_status, 'pending_approval');
    assert.ok(view.worktree_path && fs.existsSync(view.worktree_path));
    assert.deepEqual(view.result?.['changed_files'], ['discount.mjs']);
    assert.equal((view.result?.['verification'] as Record<string, unknown>)?.['patch_scope_ok'], true);
    assert.equal((view.result?.['verification'] as Record<string, unknown>)?.['lint_and_test_ok'], true);

    // Main repo MUST still have the unfixed code prior to human approval!
    const mainBefore = await fsp.readFile(path.join(repoDir, 'discount.mjs'), 'utf8');
    assert.ok(mainBefore.includes('price + (price * pct)'));

    // Inspect diff via Web API
    const diffRes = await fetch(`${url}/api/tasks/${view.run_id}/diff`);
    assert.equal(diffRes.status, 200);
    const diffJson = (await diffRes.json()) as {
      approval_status: string;
      patch_diff: string;
      changed_files: string[];
    };
    assert.equal(diffJson.approval_status, 'pending_approval');
    assert.deepEqual(diffJson.changed_files, ['discount.mjs']);
    assert.ok(diffJson.patch_diff.includes('-  return price + (price * pct) / 100;'));
    assert.ok(diffJson.patch_diff.includes('+  return price - (price * pct) / 100;'));

    // Approve & merge via Web API
    const approveRes = await fetch(`${url}/api/tasks/${view.run_id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'LGTM' }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = (await approveRes.json()) as {
      applied: boolean;
      task: { approval_status: string; worktree_path: string | null };
    };
    assert.equal(approveJson.applied, true);
    assert.equal(approveJson.task.approval_status, 'approved');
    assert.equal(approveJson.task.worktree_path, null);

    // Main repo now has the approved fix AND worktree has been cleaned up!
    const mainAfter = await fsp.readFile(path.join(repoDir, 'discount.mjs'), 'utf8');
    assert.ok(mainAfter.includes('price - (price * pct)'));
    assert.equal(fs.existsSync(view.worktree_path!), false);
  });

  it('rejects out-of-scope file modifications in post_pipeline (patch_scope_violation)', async () => {
    const sneakyWriter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        await fsp.writeFile(
          path.join(ctx.workspace.workdir, 'discount.mjs'),
          `export function applyDiscount(price, pct) {\n  return price - (price * pct) / 100;\n}\n`,
          'utf8',
        );
        await fsp.writeFile(
          path.join(ctx.workspace.workdir, 'unrelated.txt'),
          'out of scope mutation!\n',
          'utf8',
        );
        return {
          rawText: 'Edited discount.mjs and unrelated.txt',
          artifacts: [],
          metrics: { runtimeMs: 20, turns: 1, toolCalls: 2, modelCalls: 1 },
          sandboxed: true,
          sandboxType: 'mock',
        };
      },
    };

    dispatcher = createTestDispatcher(sneakyWriter);
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'writer',
      task: 'Fix discount.mjs only',
      inputs: { workspace: repoDir, paths: ['discount.mjs'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'failed');
    assert.equal(view.error?.code, 'patch_scope_violation');
    assert.equal(view.worktree_path, null);
    assert.ok(view.artifacts.some((a) => a.name === 'patch.diff'));
    const mainUnrelated = await fsp.readFile(path.join(repoDir, 'unrelated.txt'), 'utf8');
    assert.equal(mainUnrelated, 'keep me untouched\n');
  });

  it('fails post_pipeline when project_lint_and_test fails after Writer edits', async () => {
    const brokenWriter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        await fsp.writeFile(
          path.join(ctx.workspace.workdir, 'discount.mjs'),
          `export function applyDiscount(price, pct) {\n  return price * 999;\n}\n`,
          'utf8',
        );
        return {
          rawText: 'Changed discount.mjs',
          artifacts: [],
          metrics: { runtimeMs: 20, turns: 1, toolCalls: 1, modelCalls: 1 },
          sandboxed: true,
          sandboxType: 'mock',
        };
      },
    };

    dispatcher = createTestDispatcher(brokenWriter);
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'writer',
      task: 'Break applyDiscount',
      inputs: { workspace: repoDir, paths: ['discount.mjs'] },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'failed');
    assert.equal(view.error?.code, 'post_pipeline_failed');
    assert.ok(view.artifacts.some((a) => a.name === 'post-check.log'));
  });

  it('isolates two concurrent Writers in distinct worktrees and cleanly discards rejected patches', async () => {
    const seenWorkdirs: string[] = [];
    const concurrentWriter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        seenWorkdirs.push(ctx.workspace.workdir);
        await fsp.writeFile(
          path.join(ctx.workspace.workdir, 'discount.mjs'),
          `export function applyDiscount(price, pct) {\n  return price - (price * pct) / 100;\n}\n`,
          'utf8',
        );
        await new Promise((r) => setTimeout(r, 60));
        return {
          rawText: 'Fixed discount.mjs in isolated worktree',
          artifacts: [],
          metrics: { runtimeMs: 60, turns: 1, toolCalls: 1, modelCalls: 1 },
          sandboxed: true,
          sandboxType: 'mock',
        };
      },
    };

    dispatcher = createTestDispatcher(concurrentWriter);
    await dispatcher.init();

    const batch = await dispatcher.dispatchBatch([
      { role: 'writer', task: 'Fix attempt A', inputs: { workspace: repoDir, paths: ['discount.mjs'] } },
      { role: 'writer', task: 'Fix attempt B', inputs: { workspace: repoDir, paths: ['discount.mjs'] } },
    ]);
    const waited = await dispatcher.waitForTasks(
      batch.tasks.map((t) => t.run_id),
      'all',
      15,
    );

    assert.equal(waited.completed, true);
    assert.equal(seenWorkdirs.length, 2);
    assert.notEqual(seenWorkdirs[0], seenWorkdirs[1], 'Concurrent Writers must use distinct worktrees');

    // Reject both and verify main repo stays untouched & worktrees are deleted
    for (const t of waited.tasks) {
      assert.equal(t.status, 'succeeded');
      const wt = t.worktree_path!;
      const rejected = await dispatcher.rejectPatch(t.run_id, { note: 'Discarding test patch' });
      assert.equal(rejected.approval_status, 'rejected');
      assert.equal(rejected.worktree_path, null);
      assert.equal(fs.existsSync(wt), false);
    }

    const mainStillUntouched = await fsp.readFile(path.join(repoDir, 'discount.mjs'), 'utf8');
    assert.ok(mainStillUntouched.includes('price + (price * pct)'));
  });
});
