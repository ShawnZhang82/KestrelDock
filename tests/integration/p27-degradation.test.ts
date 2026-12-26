import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, RunAuditRecord } from '../../dispatcher/core/types.js';
import { isBackendUnavailableError } from '../../dispatcher/core/zero-model-fallback.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function offlineBackend(): InferenceBackend {
  return {
    name: 'local_primary', driver: 'omlx_openai', baseUrl: 'http://127.0.0.1:19999/v1', apiKey: 'none', isLocal: true,
    capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
    healthCheck: async () => ({
      ok: false, backend: 'local_primary', driver: 'omlx_openai', baseUrl: 'http://127.0.0.1:19999/v1',
      latencyMs: 1, models: [], error: 'fetch failed with token sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234',
    }),
    chatCompletion: async () => { throw new Error('fetch failed with token sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234'); },
  };
}

describe('P27.5 task fulfillment persistence', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null;
  let store: StateStore;
  let previousPiBin: string | undefined;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p27-fulfillment-'));
    previousPiBin = process.env['KESTRELDOCK_PI_BIN'];
    process.env['KESTRELDOCK_PI_BIN'] = path.join(tmpDir, 'missing-pi');
    dispatcher = null;
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    store = new StateStore(path.join(tmpDir, 'runs', 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmpDir,
          runsDir: path.join(tmpDir, 'runs'),
          workspacesDir: path.join(tmpDir, 'workspaces'),
          userRolesDir: path.join(tmpDir, 'roles'),
          workersFile: path.join(tmpDir, 'workers.yaml'),
          nodesFile: path.join(tmpDir, 'nodes.yaml'),
          mcpServersFile: path.join(tmpDir, 'mcp.yaml'),
          sqliteDb: path.join(tmpDir, 'runs', 'state.sqlite'),
        },
        security: { ...baseCfg.security, allowedWorkspaces: [tmpDir] },
      },
      stateStore: store,
      platform: {
        ...createGenericPlatformProvider(),
        resources: { name: 'normal', sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }) },
      },
      backends: new Map([['local_primary', offlineBackend()]]),
    });
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    if (previousPiBin === undefined) delete process.env['KESTRELDOCK_PI_BIN'];
    else process.env['KESTRELDOCK_PI_BIN'] = previousPiBin;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  async function dispatchPrimary() {
    const result = await dispatcher!.dispatchTask({
      role: 'general/tool_runner',
      task: 'Inspect runtime',
      inputs: { workspace: tmpDir, tool: 'sys_info', tool_args: {} },
      wait_seconds: 10,
    });
    assert.equal(result.status, 'succeeded');
    return result;
  }

  it('maps primary and historical audit records to complete fulfillment', async () => {
    const result = await dispatchPrimary();
    assert.equal(result.fulfillment, 'complete');
    assert.equal(result.execution_mode, 'primary');
    assert.equal(result.degradation_reason, null);
    assert.equal(result.fallback_plan_id, null);
    const cliEntry = path.resolve(process.cwd(), 'dist', 'dispatcher', 'cli', 'index.js');
    const output = execFileSync(process.execPath, [cliEntry, 'tasks'], {
      env: { ...process.env, HOME: tmpDir, KESTRELDOCK_DATA_DIR: tmpDir },
      encoding: 'utf8',
    });
    const row = output.split('\n').find((line) => line.startsWith(result.run_id));
    assert.ok(row, 'task list must include the dispatched run');
    assert.deepEqual(row.trim().split(/\s+/).slice(0, 4), [result.run_id, 'succeeded', 'complete', result.role]);
  });

  it('round-trips degraded fulfillment through existing audit_json', async () => {
    const result = await dispatchPrimary();
    const task = store.getTask(result.run_id);
    assert.ok(task?.auditJson);
    const audit = JSON.parse(task.auditJson!) as RunAuditRecord;
    store.transitionStatus(result.run_id, 'succeeded', {
      audit: {
        ...audit,
        fulfillment: 'partial',
        executionMode: 'degraded',
        degradationReason: 'backend offline',
        fallbackPlanId: 'office.template_ooxml@1.0.0',
      },
    });
    const view = dispatcher!.getTask(result.run_id);
    assert.equal(view?.fulfillment, 'partial');
    assert.equal(view?.execution_mode, 'degraded');
    assert.equal(view?.degradation_reason, 'backend offline');
    assert.equal(view?.fallback_plan_id, 'office.template_ooxml@1.0.0');
  });

  it('classifies Office structured output as complete and templates as partial', async () => {
    const structured = await dispatcher!.dispatchTask({
      role: 'office/slide_designer', task: 'Create a deck',
      inputs: { workspace: tmpDir, extra: { slides: [{ title: 'Verified', bullets: ['Concrete input'] }] } },
      wait_seconds: 10,
    });
    assert.equal(structured.status, 'succeeded');
    assert.equal(structured.fulfillment, 'complete');
    assert.equal(structured.fallback_plan_id, 'office.structured_ooxml@1.0.0');

    const template = await dispatcher!.dispatchTask({
      role: 'office/slide_designer', task: 'Create a generic winter deck',
      inputs: { workspace: tmpDir }, wait_seconds: 10,
    });
    assert.equal(template.status, 'succeeded');
    assert.equal(template.fulfillment, 'partial');
    assert.equal(template.fallback_plan_id, 'office.template_ooxml@1.0.0');

    const emptyStructured = await dispatcher!.dispatchTask({
      role: 'office/slide_designer', task: 'Create a deck from an empty slide list',
      inputs: { workspace: tmpDir, extra: { slides: [] } }, wait_seconds: 10,
    });
    assert.equal(emptyStructured.status, 'succeeded');
    assert.equal(emptyStructured.fulfillment, 'partial');
    assert.equal(emptyStructured.fallback_plan_id, 'office.template_ooxml@1.0.0');
  });

  it('returns Scout local context with context_only fulfillment', async () => {
    const result = await dispatcher!.dispatchTask({
      role: 'coding/scout', task: 'Inspect this repository',
      inputs: { workspace: tmpDir }, wait_seconds: 10,
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.fulfillment, 'context_only');
    assert.equal(result.fallback_plan_id, 'analysis.local_context@1.0.0');
    assert.equal(result.degradation_reason?.includes('sk-proj-1234567890'), false);
    assert.equal(JSON.stringify(store.getEvents(result.run_id, 200)).includes('sk-proj-1234567890'), false);
    assert.ok(result.artifacts.some((artifact) => artifact.name === 'zero-model-context.md'));
  });

  it('allows Writer context fallback without claiming code changes', async () => {
    const repo = path.join(tmpDir, 'writer-repo');
    await fsp.mkdir(repo, { recursive: true });
    await fsp.writeFile(path.join(repo, 'README.md'), '# Writer fallback\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'p27@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'P27 Test'], { cwd: repo });
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: repo, stdio: 'ignore' });
    const result = await dispatcher!.dispatchTask({
      role: 'coding/writer', task: 'Implement an ambiguous feature without model capacity',
      inputs: { workspace: repo, paths: ['README.md'] }, wait_seconds: 10,
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.fulfillment, 'context_only');
    assert.equal(result.fallback_plan_id, 'implementation.context_only@1.0.0');
    assert.deepEqual(result.result?.['changed_files'], []);
    assert.equal(result.result?.['patch_artifact'], null);
  });

  it('marks zero-model Tester diagnosis as partial', async () => {
    await fsp.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'p27-test', private: true, scripts: { test: 'node -e "process.exit(1)"' },
    }), 'utf8');
    const result = await dispatcher!.dispatchTask({
      role: 'coding/tester', task: 'Run tests and diagnose failure',
      inputs: { workspace: tmpDir }, wait_seconds: 30,
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.fulfillment, 'partial');
    assert.equal(result.fallback_plan_id, 'verification.partial@1.0.0');
    assert.equal(result.result?.['passed'], false);
  });

  it('returns null fulfillment for failed tasks without a worker audit record', async () => {
    const failed = await dispatcher!.dispatchTask({
      role: 'general/tool_runner',
      task: 'Run empty command',
      inputs: { workspace: tmpDir, tool: 'shell_exec', tool_args: {} },
      wait_seconds: 10,
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.fulfillment, null);
    assert.equal(failed.audit, null);
    const cliEntry = path.resolve(process.cwd(), 'dist', 'dispatcher', 'cli', 'index.js');
    const output = execFileSync(process.execPath, [cliEntry, 'tasks'], {
      env: { ...process.env, HOME: tmpDir, KESTRELDOCK_DATA_DIR: tmpDir },
      encoding: 'utf8',
    });
    const row = output.split('\n').find((line) => line.startsWith(failed.run_id));
    assert.ok(row, 'task list must include the failed run');
    assert.deepEqual(row.trim().split(/\s+/).slice(0, 4), [failed.run_id, 'failed', '-', failed.role]);
  });

  it('treats wrong-service nginx HTML HTTP 405 as unavailable while keeping JSON API errors fail-closed', () => {
    assert.equal(
      isBackendUnavailableError(
        new Error("InferenceBackend 'local_primary' error (HTTP 405): <html>\n<head><title>405 Not Allowed</title></head>\n<body>nginx</body></html>"),
      ),
      true,
    );
    assert.equal(
      isBackendUnavailableError(
        new Error("InferenceBackend 'cloud_api' error (HTTP 405): <!doctype html><html>405 Not Allowed</html>"),
      ),
      true,
    );
    assert.equal(
      isBackendUnavailableError(new Error("InferenceBackend 'cloud_api' error: Method Not Allowed")),
      false,
    );
    assert.equal(
      isBackendUnavailableError(new Error("InferenceBackend 'cloud_api' error (HTTP 401): Unauthorized")),
      false,
    );
  });
});
