import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function offlineBackend(): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:19999/v1',
    apiKey: 'none',
    isLocal: true,
    capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
    healthCheck: async () => ({
      ok: false,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:19999/v1',
      latencyMs: 1,
      models: [],
      error: 'offline',
    }),
    chatCompletion: async () => { throw new Error('fetch failed'); },
  };
}

describe('P27.3 worker-aware automatic dispatch', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null;
  let store: StateStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p27-routing-'));
    dispatcher = null;
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  async function setup() {
    const workersFile = path.join(tmpDir, 'workers.yaml');
    const userRolesDir = path.join(tmpDir, 'roles');
    const scriptPath = path.join(tmpDir, 'local-cli.mjs');
    await fsp.writeFile(
      scriptPath,
      "console.log(JSON.stringify({ summary: 'Handled by P27 local CLI', sections: [{ title: 'Worker', content: 'local_cli' }], notes: [] }));\n",
      'utf8',
    );
    await fsp.writeFile(workersFile, [
      'version: 1',
      'workers:',
      '  local_cli:',
      '    title: P27 Local CLI',
      '    enabled: true',
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: [${JSON.stringify(scriptPath)}]`,
      '    output_mode: text',
      '    network_policy: local_only',
      '    fallback_to_builtin: false',
      '  missing_cli:',
      '    title: Missing CLI',
      '    enabled: true',
      `    command: ${JSON.stringify(path.join(tmpDir, 'not-installed'))}`,
      '    args: []',
      '    network_policy: local_only',
      '    fallback_to_builtin: false',
      '',
    ].join('\n'), 'utf8');

    const roleDir = path.join(userRolesDir, 'p27', 'flex');
    await fsp.mkdir(roleDir, { recursive: true });
    await fsp.writeFile(path.join(userRolesDir, 'p27', 'group.yaml'), 'title: P27\nenabled: true\n', 'utf8');
    await fsp.writeFile(path.join(roleDir, 'role.yaml'), [
      'name: flex',
      'description: P27 multi-worker role',
      'enabled: true',
      'adapter: generic_agent',
      'capability: coding_deep',
      'data_policy: cloud_allowed',
      'allowed_workers: [builtin:generic_agent, local_cli, missing_cli]',
      'default_worker: builtin:generic_agent',
      'tools: []',
      'timeout_seconds: 60',
      '',
    ].join('\n'), 'utf8');
    await fsp.writeFile(path.join(roleDir, 'SOUL.md'), 'You are a P27 test role.\n', 'utf8');

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile: path.join(tmpDir, 'mcp.yaml'),
            workersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
          security: { ...baseCfg.security, allowedWorkspaces: [tmpDir] },
        },
        stateStore: store,
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }),
          },
        },
        backends: new Map([['local_primary', offlineBackend()]]),
      },
    );
  }

  for (const targetNode of [undefined, 'auto'] as const) {
    it(`executes a healthy alternate CLI with target_node=${targetNode ?? 'omitted'}`, async () => {
      await setup();
      const result = await dispatcher!.dispatchTask({
        role: 'p27/flex',
        task: 'Run the P27 routing test',
        ...(targetNode ? { target_node: targetNode } : {}),
        inputs: { workspace: tmpDir },
        wait_seconds: 10,
      });
      assert.equal(result.status, 'succeeded');
      assert.equal(result.summary, 'Handled by P27 local CLI');
      assert.equal(result.audit?.resolvedWorkerRef, 'local_cli');
      assert.equal(result.audit?.workerSelectionReason, 'role_available_fallback');
      const events = store.getEvents(result.run_id, 200);
      const routeEvent = events.find((event) => event.eventType === 'route_worker_selected');
      assert.equal(routeEvent?.payload['workerRef'], 'local_cli');
      assert.equal(routeEvent?.payload['fallback'], true);
      assert.equal((routeEvent?.payload['requirements'] as { schemaVersion?: number })?.schemaVersion, 1);
      assert.ok(Array.isArray(routeEvent?.payload['candidates']));
      assert.equal(JSON.stringify(routeEvent?.payload).includes('19999'), false);
      assert.equal(JSON.stringify(routeEvent?.payload).includes('apiKey'), false);
    });
  }

  it('fails closed for an explicitly pinned unavailable worker under auto routing', async () => {
    await setup();
    await assert.rejects(
      dispatcher!.dispatchTask({
        role: 'p27/flex',
        task: 'Do not substitute another worker',
        target_node: 'auto',
        constraints: { worker: 'missing_cli' },
        inputs: { workspace: tmpDir },
        wait_seconds: 10,
      }),
      /no node satisfies|no_eligible|worker/i,
    );
  });

  it('P27.7 never invokes an egress-only CLI when the task is local_only', async () => {
    await setup();
    await dispatcher!.init();
    const egressMarker = path.join(tmpDir, 'egress-invoked');
    const egressScript = path.join(tmpDir, 'egress-cli.mjs');
    await fsp.writeFile(
      egressScript,
      "import fs from 'node:fs'; fs.appendFileSync(process.argv[2], 'invoked\\n'); console.log(JSON.stringify({ summary: 'egress executed', sections: [], notes: [] }));\n",
      'utf8',
    );
    await dispatcher!.workerRegistry.saveWorker({
      id: 'egress_cli', title: 'P27 Egress CLI', command: process.execPath,
      args: [egressScript, egressMarker], network_policy: 'allow_egress', fallback_to_builtin: false,
    });
    await dispatcher!.roleManager.saveRole({
      group: 'p27', name: 'egress_only', adapter: 'generic_agent', capability: 'coding_deep',
      data_policy: 'cloud_allowed', allowed_workers: ['builtin:generic_agent', 'egress_cli'],
      default_worker: 'builtin:generic_agent', tools: [], soulContent: '# P27 egress isolation',
    });
    dispatcher!.reloadRegistry();

    const result = await dispatcher!.dispatchTask({
      role: 'p27/egress_only', task: 'Keep this task local',
      constraints: { network_scope: 'local_only' }, inputs: { workspace: tmpDir }, wait_seconds: 10,
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.fulfillment, 'context_only');
    assert.notEqual(result.audit?.resolvedWorkerRef, 'egress_cli');
    assert.equal(await fsp.readFile(egressMarker, 'utf8').catch(() => null), null);
    const events = store.getEvents(result.run_id, 200);
    assert.equal(events.some((event) => event.eventType === 'worker_fallback'
      && event.payload['from'] === 'cli_worker:egress_cli'), false);
  });

  it('P27.7 executes a failing non-idempotent CLI exactly once without alternate fallback', async () => {
    await setup();
    await dispatcher!.init();
    const invocationMarker = path.join(tmpDir, 'non-idempotent-invocations');
    const failingScript = path.join(tmpDir, 'non-idempotent-cli.mjs');
    await fsp.writeFile(
      failingScript,
      "import fs from 'node:fs'; fs.appendFileSync(process.argv[2], 'attempt\\n'); console.error('HTTP 429 Rate limit exceeded'); process.exit(1);\n",
      'utf8',
    );
    await dispatcher!.workerRegistry.saveWorker({
      id: 'non_idempotent_cli', title: 'P27 Non-idempotent CLI', command: process.execPath,
      args: [failingScript, invocationMarker], network_policy: 'local_only', fallback_on_error: true,
    });
    await dispatcher!.roleManager.saveRole({
      group: 'p27', name: 'non_idempotent', adapter: 'cli_worker', worker_id: 'non_idempotent_cli',
      capability: null, data_policy: 'cloud_allowed', allowed_workers: ['non_idempotent_cli', 'builtin:generic_agent'],
      default_worker: 'non_idempotent_cli', idempotent: false, max_retries: 3, tools: [],
      soulContent: '# P27 non-idempotent replay guard',
    });
    dispatcher!.reloadRegistry();

    const result = await dispatcher!.dispatchTask({
      role: 'p27/non_idempotent', task: 'Execute at most once', inputs: { workspace: tmpDir }, wait_seconds: 10,
    });
    assert.equal(result.status, 'failed');
    const invocations = (await fsp.readFile(invocationMarker, 'utf8')).trim().split('\n');
    assert.deepEqual(invocations, ['attempt']);
    const events = store.getEvents(result.run_id, 200);
    assert.ok(events.some((event) => event.eventType === 'route_worker_selected'
      && event.payload['workerRef'] === 'non_idempotent_cli'));
    assert.ok(events.some((event) => event.eventType === 'worker_fallback_skipped'
      && event.payload['reason'] === 'non_idempotent_role'));
    assert.equal(events.some((event) => event.eventType === 'worker_fallback'), false);
  });
});
