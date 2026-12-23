import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { RunAuditRecord } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P27.5 task fulfillment persistence', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null;
  let store: StateStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p27-fulfillment-'));
    dispatcher = null;
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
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
          mcpServersFile: path.join(tmpDir, 'mcp.yaml'),
          sqliteDb: path.join(tmpDir, 'state.sqlite'),
        },
        security: { ...baseCfg.security, allowedWorkspaces: [tmpDir] },
      },
      stateStore: store,
      platform: {
        ...createGenericPlatformProvider(),
        resources: { name: 'normal', sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }) },
      },
    });
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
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
});
