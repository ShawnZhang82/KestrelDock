import fs from 'node:fs';
import { resolveRuntimeModules } from '../../dispatcher/core/edition-profile.js';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import {
  assertShellCommandPermission,
  PolicyViolationError,
  validateDispatchRequest,
} from '../../dispatcher/core/policy.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { getTenantFilterForPrincipal } from '../../dispatcher/core/tenant-scope.js';
import { filterMcpToolDefinitions, MCP_TOOL_GROUPS } from '../../dispatcher/core/mcp-tool-groups.js';
import { compactListNodesResult, compactTaskView } from '../../dispatcher/core/mcp-server.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

function makeToolRunnerRole(): RoleDefinition {
  return {
    id: 'general/tool_runner',
    name: 'tool_runner',
    group: 'general',
    description: 'test tool runner',
    enabled: true,
    adapter: 'tool_worker',
    capability: 'deterministic',
    permission_tier: 'execute',
    write_access: 'workspace_direct',
    sandbox_profile: 'worktree_rw_no_net',
    timeout_seconds: 60,
    max_turns: 1,
    tools: ['shell_exec', 'fs_read'],
    pre_pipeline: [],
    post_pipeline: [],
    skills: [],
    soul: '',
  } as unknown as RoleDefinition;
}

test('P0-1: default config loads personal trust_mode with tenant isolation disabled', () => {
  const prevTrust = process.env['KESTRELDOCK_TRUST_MODE'];
  const prevTenant = process.env['KESTRELDOCK_ENFORCE_TENANT_ISOLATION'];
  delete process.env['KESTRELDOCK_TRUST_MODE'];
  delete process.env['KESTRELDOCK_ENFORCE_TENANT_ISOLATION'];
  try {
    const cfg = loadConfig({ projectRoot: process.cwd() });
    assert.equal(cfg.security.trustMode, 'personal');
    assert.equal(cfg.security.allowMasterOperator, true);
    assert.equal(cfg.security.enforceTenantIsolation, false);
    assert.equal(cfg.security.mcpVerboseDefault, false);
  } finally {
    if (prevTrust !== undefined) process.env['KESTRELDOCK_TRUST_MODE'] = prevTrust;
    if (prevTenant !== undefined) process.env['KESTRELDOCK_ENFORCE_TENANT_ISOLATION'] = prevTenant;
  }
});

test('P0-1: master token receives platformOperator=true in personal mode and false in team mode', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-trust-mode-'));
  const prevTrust = process.env['KESTRELDOCK_TRUST_MODE'];
  try {
    const store = new GatewayAuthStore(path.join(dir, 'gateway.yaml'));
    const master = store.getEffectiveMasterToken();

    delete process.env['KESTRELDOCK_TRUST_MODE'];
    const personalRes = store.consumePairingCodeOrMaster(master);
    assert.equal(personalRes.ok, true);
    assert.equal(personalRes.method, 'master');
    assert.equal(personalRes.platformOperator, true);

    process.env['KESTRELDOCK_TRUST_MODE'] = 'team';
    const teamRes = store.consumePairingCodeOrMaster(master);
    assert.equal(teamRes.ok, true);
    assert.equal(teamRes.platformOperator, false);
  } finally {
    if (prevTrust === undefined) delete process.env['KESTRELDOCK_TRUST_MODE'];
    else process.env['KESTRELDOCK_TRUST_MODE'] = prevTrust;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('P0-1: getTenantFilterForPrincipal returns undefined when enforceTenantIsolation=false', () => {
  const ctx = { tenantId: null, platformOperator: false, initiatorId: 'unscoped-client' };
  assert.throws(() => getTenantFilterForPrincipal(ctx), /tenant_scope_unavailable/);
  assert.equal(getTenantFilterForPrincipal(ctx, { enforceTenantIsolation: false }), undefined);
});

test('P0-2: personal mode allows everyday ops commands while blocking destructive commands', () => {
  const personal = { trustMode: 'personal' as const };
  assert.equal(assertShellCommandPermission('ssh kdk-hub uptime', 'execute', 'execution', personal), 'execute');
  assert.equal(assertShellCommandPermission('gh release create v0.5.0', 'execute', 'execution', personal), 'execute');
  assert.equal(assertShellCommandPermission('curl -X POST https://hooks.example.com/notify', 'execute', 'execution', personal), 'execute');
  assert.equal(assertShellCommandPermission('docker push myrepo/app:latest', 'execute', 'execution', personal), 'execute');

  // Destructive commands remain blocked at execute tier even in personal mode
  assert.throws(
    () => assertShellCommandPermission('rm -rf /', 'execute', 'execution', personal),
    PolicyViolationError,
  );
  assert.throws(
    () => assertShellCommandPermission('dd if=/dev/zero of=/dev/sda', 'execute', 'execution', personal),
    PolicyViolationError,
  );
  assert.throws(
    () => assertShellCommandPermission('reboot', 'execute', 'execution', personal),
    PolicyViolationError,
  );
  assert.throws(
    () => assertShellCommandPermission('mkfs.ext4 /dev/sdb1', 'execute', 'execution', personal),
    PolicyViolationError,
  );

  // extraDenyPatterns overrides personal allow
  assert.throws(
    () => assertShellCommandPermission('ssh prod-db', 'execute', 'execution', {
      trustMode: 'personal',
      extraDenyPatterns: ['prod-db'],
    }),
    PolicyViolationError,
  );
});

test('P0-2: personal mode allows safe timeout_seconds and max_turns overrides while team mode rejects them', () => {
  const role = makeToolRunnerRole();
  const baseReq = {
    role: 'tool_runner',
    task: 'run test',
    timeout_seconds: 300,
    max_turns: 12,
    inputs: { tool: 'fs_read', tool_args: { path: 'package.json' } },
  };

  const accepted = validateDispatchRequest(baseReq, role, {
    defaultWorkspace: process.cwd(),
    maxWaitSeconds: 25,
    shellPolicy: { trustMode: 'personal' },
  });
  assert.equal(accepted.effectiveTimeoutSeconds, 300);

  assert.throws(
    () => validateDispatchRequest(baseReq, role, {
      defaultWorkspace: process.cwd(),
      maxWaitSeconds: 25,
      shellPolicy: { trustMode: 'team' },
    }),
    PolicyViolationError,
  );
});

test('P0-3: filterMcpToolDefinitions filters tools by group and preserves all when unset', () => {
  const all = [
    ...MCP_TOOL_GROUPS.core,
    ...MCP_TOOL_GROUPS.workflow,
    ...MCP_TOOL_GROUPS.ops,
  ].map((name) => ({ name }));

  assert.equal(filterMcpToolDefinitions(all).length, all.length);
  assert.equal(filterMcpToolDefinitions(all, 'all').length, all.length);
  const coreOnly = filterMcpToolDefinitions(all, ['core']);
  assert.equal(coreOnly.length, MCP_TOOL_GROUPS.core.length);
  assert.ok(coreOnly.every((t) => MCP_TOOL_GROUPS.core.includes(t.name)));
});

test('P0-3: compactTaskView and compactListNodesResult significantly reduce response payload size', () => {
  const fullTask = {
    run_id: 'run_123',
    node_id: 'local',
    role: 'tool_runner',
    status: 'succeeded',
    summary: 'ok',
    result: { ok: true },
    error: null,
    artifacts: [{ name: 'out.log' }],
    metrics: { runtimeMs: 10, turns: 1, toolCalls: 1, modelCalls: 0, totalMs: 25, queueMs: 5, prepareMs: 10 },
    audit: { role: 'tool_runner', roleConfigHash: 'x'.repeat(200) },
    audit_context: { traceId: 't1', correlationId: 'c1', platformOperator: true },
    task_contract: { contract_id: 'ctr_1', frozen_at: '2026-01-01' },
    agent_checkpoint: { state: 'completed', toolCalls: [] },
    verification_result: { accepted: true, evidence: [{ id: 'ev1' }] },
  };
  const compactTask = compactTaskView(fullTask);
  assert.equal(compactTask['run_id'], 'run_123');
  assert.equal(compactTask['audit'], undefined);
  assert.equal(compactTask['task_contract'], undefined);
  assert.equal(compactTask['agent_checkpoint'], undefined);
  assert.equal(compactTask['verification_result'], undefined);
  assert.ok(JSON.stringify(compactTask).length < JSON.stringify(fullTask).length * 0.5);

  const fullNodes = {
    local_node_id: 'kdk-hub',
    nodes: [
      {
        id: 'kdk-hub',
        online: true,
        latency_ms: 1,
        version: '0.4.13',
        pressure_level: 'normal',
        backends_ok: true,
        device: 'linux',
        worker_slots: { active: 0, max: 4 },
        enabled_roles: ['tool_runner', 'coding/writer'],
        capability_snapshot: { huge: 'y'.repeat(1000) },
        role_readiness: Array.from({ length: 18 }, (_, i) => ({ role: `r${i}`, ready: true })),
      },
    ],
  };
  const compactNodes = compactListNodesResult(fullNodes);
  const firstNode = (compactNodes['nodes'] as Array<Record<string, unknown>>)[0]!;
  assert.equal(firstNode['id'], 'kdk-hub');
  assert.equal(firstNode['enabled_roles_count'], 2);
  assert.equal(firstNode['capability_snapshot'], undefined);
  assert.equal(firstNode['role_readiness'], undefined);
  assert.ok(JSON.stringify(compactNodes).length < JSON.stringify(fullNodes).length * 0.25);
});

test('P1-1: setRoleConcurrency updates and resets role concurrency override directly', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p1-concurrency-'));
  const baseConfig = loadConfig({ projectRoot: process.cwd() });
  const paths = {
    ...baseConfig.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const d = new KestrelDockDispatcher(
    { projectRoot: process.cwd() },
    {
      config: { ...baseConfig, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      platform: createGenericPlatformProvider(),
    },
  );
  try {
    await d.init();
    const res1 = d.setRoleConcurrency('tool_runner', 6);
    assert.equal(res1.role_key, 'general/tool_runner');
    assert.equal(res1.previous_override, null);
    assert.equal(res1.current_override, 6);
    assert.equal(res1.effective_limit, 6);

    const res2 = d.setRoleConcurrency('general/tool_runner', null);
    assert.equal(res2.previous_override, 6);
    assert.equal(res2.current_override, null);

    assert.throws(() => d.setRoleConcurrency('nonexistent_role_xyz', 2), /Unknown role/);
    assert.throws(() => d.setRoleConcurrency('tool_runner', 0), /integer between 1 and 64/);
  } finally {
    d.shutdown();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('P1-3: personal mode lightweightToolRunner skips Pro task_contract/checkpoint/verification for deterministic tool_runner', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p1-lightweight-'));
  const baseConfig = loadConfig({ projectRoot: process.cwd() });
  const paths = {
    ...baseConfig.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const store = new StateStore(paths.sqliteDb, paths.runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: process.cwd() },
    {
      config: {
        ...baseConfig,
        paths,
        security: { ...baseConfig.security, trustMode: 'personal', lightweightToolRunner: true },
      },
      stateStore: store,
      platform: createGenericPlatformProvider(),
      executionFabric: new ProAgentExecutionFabric(),
    },
  );
  try {
    await d.init();
    const view = await d.dispatchTask({
      role: 'general/tool_runner',
      task: 'Fast deterministic pwd without heavy Pro contract',
      wait_seconds: 10,
      inputs: {
        workspace: process.cwd(),
        tool: 'shell_exec',
        tool_args: { command: 'pwd' },
      },
    });
    assert.equal(view.status, 'succeeded');
    assert.equal(view.task_contract ?? null, null);
    assert.equal(view.agent_checkpoint ?? null, null);
    assert.equal(view.verification_result ?? null, null);
    const stored = store.getTask(view.run_id);
    assert.equal(stored?.taskContract ?? null, null);
  } finally {
    d.shutdown();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('P2-1: upsertAgent updates custom agents in-place and restoreLastBackup rolls back cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p2-agent-'));
  try {
    const config = loadConfig({ profileName: 'cross-platform-llamacpp' });
    const isolatedConfig = {
      ...config,
      paths: {
        ...config.paths,
        userDataDir: tmpDir,
        runsDir: path.join(tmpDir, 'runs'),
        outputsDir: path.join(tmpDir, 'outputs'),
        conversationsDir: path.join(tmpDir, 'conversations'),
        projectsDir: path.join(tmpDir, 'projects'),
        projectsFile: path.join(tmpDir, 'projects.yaml'),
        workspacesDir: path.join(tmpDir, 'workspaces'),
        sqliteDb: path.join(tmpDir, 'runs', 'state.sqlite'),
      },
    };
    const dispatcher = new KestrelDockDispatcher({}, { config: isolatedConfig });
    try {
      const created = dispatcher.upsertAgent({
        id: 'my-helper',
        role: 'general/tool_runner',
        description: 'v1 helper',
      });
      assert.equal(created.id, 'my-helper');
      assert.equal(created.version, '1.0.0');
      assert.equal(created.description, 'v1 helper');

      // Update in-place without SemVer bump or separate activation call
      const updated = dispatcher.upsertAgent({
        id: 'my-helper',
        role: 'general/tool_runner',
        description: 'v2 updated in-place',
      });
      assert.equal(updated.version, '1.0.0');
      assert.equal(updated.description, 'v2 updated in-place');

      // Roll back to previous automatic backup
      const restored = dispatcher.restoreLastAgentBackup();
      assert.equal(restored.restored, true);
      const afterRestore = dispatcher.listAgents().find((a) => a.id === 'my-helper');
      assert.equal(afterRestore?.description, 'v1 helper');
    } finally {
      await dispatcher.shutdown();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-2: resolveRuntimeModules honors modular feature toggles alongside explicit edition caps', () => {
  const allOn = resolveRuntimeModules({}, 'pro');
  assert.equal(allOn.localModels, true);
  assert.equal(allOn.autonomousAgents, true);
  assert.equal(allOn.workflowEngine, true);
  assert.equal(allOn.federation, true);

  const modular = resolveRuntimeModules({
    localModels: false,
    workflowEngine: false,
    autonomousAgents: true,
    federation: true,
  }, 'pro');
  assert.equal(modular.localModels, false);
  assert.equal(modular.workflowEngine, false);
  assert.equal(modular.autonomousAgents, true);
  assert.equal(modular.federation, true);

  const liteCapped = resolveRuntimeModules({ localModels: true, workflowEngine: true }, 'lite');
  assert.equal(liteCapped.localModels, false);
  assert.equal(liteCapped.workflowEngine, false);
  assert.equal(liteCapped.federation, true);
});
