import assert from 'node:assert/strict';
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

function mockBackend(isLocal: boolean): InferenceBackend {
  return {
    name: isLocal ? 'local_primary' : 'cloud_primary',
    driver: 'omlx_openai',
    baseUrl: isLocal ? 'http://127.0.0.1:8800/v1' : 'https://api.example.com/v1',
    apiKey: '[REDACTED]',
    isLocal,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'paged_ssd',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: isLocal ? 'local_primary' : 'cloud_primary',
      driver: 'omlx_openai',
      baseUrl: isLocal ? 'http://127.0.0.1:8800/v1' : 'https://api.example.com/v1',
      latencyMs: 2,
      models: ['mock-model'],
    }),
    chatCompletion: async (req) => ({
      content: JSON.stringify({
        summary: `Executed via built-in backend (${isLocal ? 'local' : 'cloud'}).`,
        sections: [{ title: 'Result', content: 'Builtin generic_agent output.' }],
        notes: [],
      }),
      finishReason: 'stop',
      model: req.model,
      usage: {
        promptTokens: 50,
        completionTokens: 20,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 70,
      },
    }),
  };
}

describe('P20: Per-Role Multi-Worker Execution & Network-Scoped Routing', () => {
  let tmpDir: string;
  let workersFile: string;
  let agentsFile: string;
  let userRolesDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-p20-'));
    workersFile = path.join(tmpDir, 'workers.yaml');
    agentsFile = path.join(tmpDir, 'agents.yaml');
    userRolesDir = path.join(tmpDir, 'user-roles');
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeMockCliScript(name: string, label: string, exitCode = 0): Promise<string> {
    const scriptPath = path.join(tmpDir, `${name}.mjs`);
    const body =
      exitCode === 0
        ? `console.log(JSON.stringify({ summary: 'Handled by ${label}', sections: [{ title: 'Worker', content: '${label}' }], notes: [] }));\n`
        : `console.error('Simulated failure from ${label}'); process.exit(${exitCode});\n`;
    await fsp.writeFile(scriptPath, body, 'utf8');
    return scriptPath;
  }

  function createDispatcher(backendIsLocal = true): KestrelDockDispatcher {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    return new KestrelDockDispatcher(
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
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            workersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend(backendIsLocal)]]),
      },
    );
  }

  async function seedRolesAndWorkers(options?: { failLocalCli?: boolean }) {
    const localScript = await writeMockCliScript(
      'local-cli',
      'local_cli',
      options?.failLocalCli ? 1 : 0,
    );
    const cloudScript = await writeMockCliScript('cloud-cli', 'cloud_cli', 0);
    const unlistedScript = await writeMockCliScript('unlisted-cli', 'unlisted_cli', 0);

    await fsp.writeFile(
      workersFile,
      [
        'version: 1',
        'workers:',
        '  local_cli:',
        '    title: Local CLI Worker',
        '    enabled: true',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(localScript)}]`,
        '    prompt_mode: arg',
        '    output_mode: text',
        '    network_policy: local_only',
        '    fallback_to_builtin: false',
        '    fallback_on_error: true',
        '  cloud_cli:',
        '    title: Cloud CLI Worker',
        '    enabled: true',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(cloudScript)}]`,
        '    prompt_mode: arg',
        '    output_mode: text',
        '    network_policy: allow_egress',
        '    fallback_to_builtin: false',
        '    fallback_on_error: false',
        '  unlisted_cli:',
        '    title: Unlisted CLI Worker',
        '    enabled: true',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(unlistedScript)}]`,
        '    prompt_mode: arg',
        '    output_mode: text',
        '    network_policy: local_only',
        '',
      ].join('\n'),
      'utf8',
    );

    // 1. Multi-worker cloud_allowed role
    const multiGroupDir = path.join(userRolesDir, 'p20_multi');
    const flexRoleDir = path.join(multiGroupDir, 'flex');
    await fsp.mkdir(flexRoleDir, { recursive: true });
    await fsp.writeFile(
      path.join(multiGroupDir, 'group.yaml'),
      'title: P20 Multi Worker Group\nenabled: true\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(flexRoleDir, 'role.yaml'),
      [
        'name: flex',
        'description: Flexible role with both local and cloud workers',
        'enabled: true',
        'adapter: generic_agent',
        'capability: coding_deep',
        'data_policy: cloud_allowed',
        'allowed_workers:',
        '  - builtin:generic_agent',
        '  - local_cli',
        '  - cloud_cli',
        'default_worker: cloud_cli',
        'idempotent: true',
        'max_retries: 0',
        'timeout_seconds: 60',
        '',
      ].join('\n'),
      'utf8',
    );
    await fsp.writeFile(path.join(flexRoleDir, 'SOUL.md'), 'You are a test role.\n', 'utf8');

    // 2. Strict local_only role that even lists cloud_cli in allowed_workers (policy must still block!)
    const strictRoleDir = path.join(multiGroupDir, 'strict_local');
    await fsp.mkdir(strictRoleDir, { recursive: true });
    await fsp.writeFile(
      path.join(strictRoleDir, 'role.yaml'),
      [
        'name: strict_local',
        'description: Strict local_only role',
        'enabled: true',
        'adapter: generic_agent',
        'capability: coding_deep',
        'data_policy: local_only',
        'allowed_workers:',
        '  - local_cli',
        '  - cloud_cli',
        'default_worker: local_cli',
        'idempotent: true',
        'max_retries: 0',
        'timeout_seconds: 60',
        '',
      ].join('\n'),
      'utf8',
    );
    await fsp.writeFile(path.join(strictRoleDir, 'SOUL.md'), 'You are a strict local role.\n', 'utf8');

    // 3. Group-level default_allowed_workers inheritance
    const inheritedGroupDir = path.join(userRolesDir, 'p20_inherited');
    const inheritedRoleDir = path.join(inheritedGroupDir, 'member');
    await fsp.mkdir(inheritedRoleDir, { recursive: true });
    await fsp.writeFile(
      path.join(inheritedGroupDir, 'group.yaml'),
      [
        'title: P20 Inherited Group',
        'enabled: true',
        'default_allowed_workers:',
        '  - builtin:generic_agent',
        '  - local_cli',
        'default_worker: local_cli',
        '',
      ].join('\n'),
      'utf8',
    );
    await fsp.writeFile(
      path.join(inheritedRoleDir, 'role.yaml'),
      [
        'name: member',
        'description: Inherits group workers',
        'enabled: true',
        'adapter: generic_agent',
        'capability: coding_deep',
        'data_policy: local_only',
        'idempotent: true',
        'max_retries: 0',
        'timeout_seconds: 60',
        '',
      ].join('\n'),
      'utf8',
    );
    await fsp.writeFile(path.join(inheritedRoleDir, 'SOUL.md'), 'You are an inherited role.\n', 'utf8');
  }

  it('routes the same role across default cloud worker, explicit local CLI worker, and built-in worker with full audit', async () => {
    await seedRolesAndWorkers();
    dispatcher = createDispatcher(true);

    // 1. Default -> cloud_cli
    const defaultRun = await dispatcher.dispatchTask({
      role: 'p20_multi/flex',
      task: 'Run with default worker',
      wait_seconds: 15,
    });
    assert.equal(defaultRun['status'], 'succeeded');
    assert.match(String(defaultRun['summary']), /cloud_cli/);
    const defaultAudit = defaultRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(defaultAudit['adapterName'], 'cli_worker');
    assert.equal(defaultAudit['resolvedWorkerRef'], 'cloud_cli');
    assert.equal(defaultAudit['resolvedWorkerId'], 'cloud_cli');
    assert.equal(defaultAudit['effectiveNetworkPolicy'], 'allow_egress');
    assert.equal(defaultAudit['workerSelectionReason'], 'role_default');

    // 2. Task constraint -> local_cli
    const localRun = await dispatcher.dispatchTask({
      role: 'p20_multi/flex',
      task: 'Run with local CLI worker',
      constraints: { worker: 'local_cli' },
      wait_seconds: 15,
    });
    assert.equal(localRun['status'], 'succeeded');
    assert.match(String(localRun['summary']), /local_cli/);
    const localAudit = localRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(localAudit['adapterName'], 'cli_worker');
    assert.equal(localAudit['resolvedWorkerRef'], 'local_cli');
    assert.equal(localAudit['effectiveNetworkPolicy'], 'local_only');
    assert.equal(localAudit['workerSelectionReason'], 'task_constraint');

    // 3. Task constraint -> builtin:generic_agent
    const builtinRun = await dispatcher.dispatchTask({
      role: 'p20_multi/flex',
      task: 'Run with built-in worker',
      constraints: { worker: 'builtin:generic_agent' },
      wait_seconds: 15,
    });
    assert.equal(builtinRun['status'], 'succeeded');
    assert.match(String(builtinRun['summary']), /built-in backend/);
    const builtinAudit = builtinRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(builtinAudit['adapterName'], 'generic_agent');
    assert.equal(builtinAudit['resolvedWorkerRef'], 'builtin:generic_agent');
    assert.equal(builtinAudit['resolvedWorkerId'], null);
    assert.equal(builtinAudit['effectiveNetworkPolicy'], 'local_only');
    assert.equal(builtinAudit['workerSelectionReason'], 'task_constraint');
  });

  it('enforces tighten-only network_scope (auto-routes to local worker, blocks cloud escalation)', async () => {
    await seedRolesAndWorkers();
    dispatcher = createDispatcher(true);

    // Tightening cloud_allowed role with network_scope=local_only auto-selects first local_only worker
    const tightenedRun = await dispatcher.dispatchTask({
      role: 'p20_multi/flex',
      task: 'Sensitive task requiring local_only execution',
      constraints: { network_scope: 'local_only' },
      wait_seconds: 15,
    });
    assert.equal(tightenedRun['status'], 'succeeded');
    const audit = tightenedRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(audit['effectiveNetworkPolicy'], 'local_only');
    assert.equal(audit['workerSelectionReason'], 'network_scope_fallback');
    assert.equal(audit['resolvedWorkerRef'], 'builtin:generic_agent');

    // Explicitly pinning cloud_cli + network_scope=local_only must fail closed
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'p20_multi/flex',
          task: 'Conflicting cloud worker + local_only scope',
          constraints: { worker: 'cloud_cli', network_scope: 'local_only' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );

    // Attempting to loosen a local_only role via network_scope='any' + cloud_cli must fail closed
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'p20_multi/strict_local',
          task: 'Attempt to bypass local_only role with network_scope=any',
          constraints: { worker: 'cloud_cli', network_scope: 'any' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );
  });

  it('rejects workers outside role.allowed_workers and preserves forbidden raw override keys', async () => {
    await seedRolesAndWorkers();
    dispatcher = createDispatcher(true);

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'p20_multi/flex',
          task: 'Try unlisted worker',
          constraints: { worker: 'unlisted_cli' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'worker_not_allowed',
    );

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'p20_multi/flex',
          task: 'Try raw worker_id override',
          worker_id: 'local_cli',
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'forbidden_override',
    );
  });

  it('inherits group-level default_allowed_workers and default_worker', async () => {
    await seedRolesAndWorkers();
    dispatcher = createDispatcher(true);

    const run = await dispatcher.dispatchTask({
      role: 'p20_inherited/member',
      task: 'Verify group worker inheritance',
      wait_seconds: 15,
    });
    assert.equal(run['status'], 'succeeded');
    assert.match(String(run['summary']), /local_cli/);
    const audit = run['audit'] as unknown as Record<string, unknown>;
    assert.equal(audit['resolvedWorkerRef'], 'local_cli');
    assert.equal(audit['effectiveNetworkPolicy'], 'local_only');
  });

  it('supports Agent preferred_worker and tighten-only network_scope within role allowlist', async () => {
    await seedRolesAndWorkers();
    dispatcher = createDispatcher(true);

    dispatcher.upsertAgent({
      id: 'flex_local_agent',
      owner: 'test-owner',
      role: 'p20_multi/flex',
      description: 'Pins local_cli for flex role',
      preferred_worker: 'local_cli',
    });
    const pinnedRun = await dispatcher.dispatchTask({
      agent_id: 'flex_local_agent',
      task: 'Run via agent preferred_worker',
      wait_seconds: 15,
    });
    assert.equal(pinnedRun['status'], 'succeeded');
    assert.match(String(pinnedRun['summary']), /local_cli/);
    const pinnedAudit = pinnedRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(pinnedAudit['resolvedWorkerRef'], 'local_cli');
    assert.equal(pinnedAudit['workerSelectionReason'], 'agent_preference');

    dispatcher.upsertAgent({
      id: 'flex_local_only_agent',
      owner: 'test-owner',
      role: 'p20_multi/flex',
      description: 'Tightens flex role to local_only',
      network_scope: 'local_only',
    });
    const scopedRun = await dispatcher.dispatchTask({
      agent_id: 'flex_local_only_agent',
      task: 'Run via agent network_scope=local_only',
      wait_seconds: 15,
    });
    assert.equal(scopedRun['status'], 'succeeded');
    const scopedAudit = scopedRun['audit'] as unknown as Record<string, unknown>;
    assert.equal(scopedAudit['effectiveNetworkPolicy'], 'local_only');
    assert.equal(scopedAudit['workerSelectionReason'], 'network_scope_fallback');

    // Agent pointing to a worker outside its role's allowlist must fail closed
    dispatcher.upsertAgent({
      id: 'flex_bad_worker_agent',
      owner: 'test-owner',
      role: 'p20_multi/flex',
      description: 'Invalid worker preference',
      preferred_worker: 'unlisted_cli',
    });
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          agent_id: 'flex_bad_worker_agent',
          task: 'Should fail closed',
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'worker_not_allowed',
    );
  });

  it('blocks runtime fallback_on_error from escalating a local_only worker to a cloud backend', async () => {
    await seedRolesAndWorkers({ failLocalCli: true });
    // Backend is non-local (isLocal = false)
    dispatcher = createDispatcher(false);

    const run = await dispatcher.dispatchTask({
      role: 'p20_multi/flex',
      task: 'Local worker fails; must not fall back to cloud backend',
      constraints: { worker: 'local_cli' },
      wait_seconds: 15,
    });
    assert.equal(run['status'], 'failed');
    assert.doesNotMatch(String(run['summary'] ?? ''), /cloud/);
  });
});
