import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDeclaredAgentCapabilityProfile } from '../../dispatcher/core/agent-capability-profile.js';
import type { AgentRegistryEntry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { validateNodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { RoleManager } from '../../dispatcher/core/role-manager.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const REPO_ROOT = process.cwd();
const BUILTIN_ROLES_DIR = path.join(REPO_ROOT, 'roles');

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('P20.3: AgentCapabilityProfile exposes allowed_workers, default_worker, and verified eligible_workers', async () => {
  const tmpHome = await makeTempDir('kdk-p20-3-profile-');
  const prevHome = process.env['KDK_HOME'];
  process.env['KDK_HOME'] = tmpHome;
  try {
    const config = loadConfig();
    const dispatcher = new KestrelDockDispatcher(config);
    await dispatcher.init();
    await dispatcher.workerRegistry.saveWorker({
      id: 'kimi_code',
      title: 'Kimi Code',
      enabled: true,
      description: 'Test external worker',
      command: process.execPath,
      args: ['-e', 'console.log("ok")'],
      env: { KIMI_API_KEY: 'test-kimi-key' },
      prompt_mode: 'arg',
      output_mode: 'text',
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 60,
    });

    await dispatcher.roleManager.bindWorkerToGroup(
      { groupId: 'coding', workerRef: 'kimi_code', setDefault: false },
      dispatcher.workerRegistry,
    );
    dispatcher.reloadRegistry();

    const scoutRole = dispatcher.registry.get('coding/scout');
    assert.ok(scoutRole, 'coding/scout role should exist');
    assert.ok(scoutRole.allowed_workers?.includes('kimi_code'));

    const fakeAgent: AgentRegistryEntry = {
      id: 'coding.scout',
      version: '1.0.0',
      role: 'coding/scout',
      owner: 'builtin',
      enabled: true,
      role_enabled: true,
      effective_enabled: true,
      compatible: true,
      compatibility_reason: null,
      description: 'Scout agent',
      compatibility: { platforms: ['linux', 'darwin'], architectures: ['x64', 'arm64'] },
      source: 'builtin_role',
      preferred_worker: 'kimi_code',
      network_scope: 'local_only',
    };
    const declaredProfile = buildDeclaredAgentCapabilityProfile(fakeAgent, scoutRole, null);
    assert.deepEqual(declaredProfile.declared.worker.allowed_workers, ['builtin:pi_worker', 'kimi_code']);
    assert.equal(declaredProfile.declared.worker.default_worker, 'builtin:pi_worker');
    assert.equal(declaredProfile.declared.worker.agent_preferred_worker, 'kimi_code');
    assert.equal(declaredProfile.declared.worker.agent_network_scope, 'local_only');

    // Verified profile via dispatcher: coding/scout is local_only by default so allow_egress worker reports policy denial
    const scoutAgent = dispatcher.listAgents({ enabledOnly: false }).find((a) => a.role === 'coding/scout');
    assert.ok(scoutAgent, 'coding/scout agent alias should exist');
    const verified = await dispatcher.getAgentCapabilityProfile(scoutAgent.id, { verify: true });
    assert.ok(verified, 'verified profile should exist');
    assert.ok(verified.verified.worker.eligible_workers, 'eligible_workers should be populated');
    const piEntry = verified.verified.worker.eligible_workers!.find((w) => w.worker_ref === 'builtin:pi_worker');
    const kimiEntry = verified.verified.worker.eligible_workers!.find((w) => w.worker_ref === 'kimi_code');
    assert.ok(piEntry && piEntry.available && piEntry.effective_network_policy === 'local_only');
    assert.ok(kimiEntry && kimiEntry.worker_id === 'kimi_code');
    assert.equal(kimiEntry.effective_network_policy, 'allow_egress');
    assert.equal(kimiEntry.reason_code, 'role_data_policy_forbids_egress');

    // Verify a cloud_allowed role marks kimi_code as eligible with reason_code === null
    await dispatcher.roleManager.saveRole({
      group: 'coding',
      name: 'cloud_scout',
      description: 'Cloud allowed scout',
      enabled: true,
      adapter: 'pi_worker',
      capability: 'coding_fast',
      data_policy: 'cloud_allowed',
      sandbox_profile: 'readonly_local_only',
      write_access: 'none',
      permission_tier: 'read',
      tools: ['read'],
      soulContent: '# Cloud Scout',
    });
    dispatcher.reloadRegistry();
    const cloudScoutAgent = dispatcher.listAgents({ enabledOnly: false }).find((a) => a.role === 'coding/cloud_scout');
    assert.ok(cloudScoutAgent, 'coding/cloud_scout agent alias should exist');
    const verifiedCloud = await dispatcher.getAgentCapabilityProfile(cloudScoutAgent.id, { verify: true });
    assert.ok(verifiedCloud, 'verified cloud profile should exist');
    const cloudKimi = verifiedCloud.verified.worker.eligible_workers!.find((w) => w.worker_ref === 'kimi_code');
    assert.ok(cloudKimi);
    assert.equal(cloudKimi.available, true);
    assert.equal(cloudKimi.enabled, true);
    assert.equal(cloudKimi.reason_code, null);
  } finally {
    if (prevHome === undefined) delete process.env['KDK_HOME'];
    else process.env['KDK_HOME'] = prevHome;
    await fsp.rm(tmpHome, { recursive: true, force: true });
  }
});

test('P20.3: NodeCapabilitySnapshot emits external worker and role allowed_workers facts', () => {
  const sampledAt = '2026-12-20T10:00:00.000Z';
  const health = buildNodeWorkerHealthProfile({
    backends: [
      { backend: 'local_mlx', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:8000', ok: true, latencyMs: 12, models: ['qwen3.5'] },
    ],
    roles: [
      {
        id: 'coding/scout',
        enabled: true,
        adapter: 'pi_worker',
        capability: 'coding_fast',
        allowed_workers: ['builtin:pi_worker', 'kimi_code'],
        default_worker: 'builtin:pi_worker',
      },
    ],
    externalWorkers: [
      { id: 'kimi_code', enabled: true, available: true, network_policy: 'allow_egress' },
      { id: 'offline_cli', enabled: false, available: false, network_policy: 'local_only' },
    ],
    capabilityBindings: { coding_fast: { backend: 'local_mlx' } },
    scheduler: {
      activeModel: 0,
      effectiveModelLimit: 2,
      activeTool: 0,
      activeToolLimit: 4,
      queuedTotal: 0,
      maxQueueSize: 32,
    },
    sampledAt,
  });

  const snapshot = buildNodeCapabilitySnapshotFromSources({
    nodeId: 'mac-m5',
    trustZone: 'private_lan',
    producerVersion: '0.5.0',
    probeVersion: '1.0.0',
    sourceMode: 'local',
    collectedAt: sampledAt,
    workerHealth: health,
  });

  assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true, 'snapshot must pass strict V1 schema validation');
  const byKey = new Map(snapshot.capabilities.map((fact) => [fact.key, fact]));

  assert.equal(byKey.get('worker.external.kimi_code.available')?.value, true);
  assert.equal(byKey.get('worker.external.kimi_code.network_policy')?.value, 'allow_egress');
  assert.equal(byKey.get('worker.external.offline_cli.available')?.value, false);
  assert.equal(byKey.get('worker.external.offline_cli.network_policy')?.value, 'local_only');
  assert.deepEqual(byKey.get('worker.role.coding_scout.allowed_workers')?.value, ['builtin:pi_worker', 'kimi_code']);
  assert.equal(byKey.get('worker.role.coding_scout.default_worker')?.value, 'builtin:pi_worker');
});

test('P20.4: RoleManager bulk bind/unbind writes user overlay only and preserves built-in roles', async () => {
  const tmpHome = await makeTempDir('kdk-p20-4-bind-');
  const prevHome = process.env['KDK_HOME'];
  process.env['KDK_HOME'] = tmpHome;
  try {
    const config = loadConfig();
    const workerRegistry = new WorkerRegistry(path.join(tmpHome, 'workers.yaml'));
    await workerRegistry.saveWorker({
      id: 'kimi_code',
      title: 'Kimi Code',
      enabled: true,
      description: 'Kimi CLI',
      command: process.execPath,
      args: ['-v'],
      env: { KIMI_API_KEY: 'test-kimi-key' },
      prompt_mode: 'arg',
      output_mode: 'text',
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 120,
    });

    const userRolesDir = config.paths.userRolesDir;
    const roleManager = new RoleManager(config);

    const bindRes = await roleManager.bindWorkerToTargets(
      {
        workerRef: 'kimi_code',
        groups: ['coding'],
        roles: ['general/researcher'],
        setDefault: false,
      },
      workerRegistry,
    );
    assert.equal(bindRes.action, 'bind');
    assert.equal(bindRes.updated_groups.length, 1);
    assert.equal(bindRes.updated_roles.length, 1);
    assert.ok(fs.existsSync(path.join(userRolesDir, 'coding', 'group.yaml')));
    assert.ok(fs.existsSync(path.join(userRolesDir, 'general', 'researcher', 'role.yaml')));

    const regAfterBind = roleManager.loadRegistry();
    const scout = regAfterBind.get('coding/scout') as RoleDefinition;
    const researcher = regAfterBind.get('general/researcher') as RoleDefinition;
    assert.ok(scout.allowed_workers?.includes('kimi_code'));
    assert.equal(scout.default_worker, 'builtin:pi_worker');
    assert.ok(researcher.allowed_workers?.includes('kimi_code'));

    // Unbind cleanly
    const unbindRes = await roleManager.bindWorkerToTargets(
      {
        workerRef: 'kimi_code',
        groups: ['coding'],
        roles: ['general/researcher'],
        unbind: true,
      },
      workerRegistry,
    );
    assert.equal(unbindRes.action, 'unbind');
    const regAfterUnbind = roleManager.loadRegistry();
    assert.ok(!regAfterUnbind.get('coding/scout')?.allowed_workers?.includes('kimi_code'));
    assert.ok(!regAfterUnbind.get('general/researcher')?.allowed_workers?.includes('kimi_code'));
  } finally {
    if (prevHome === undefined) delete process.env['KDK_HOME'];
    else process.env['KDK_HOME'] = prevHome;
    await fsp.rm(tmpHome, { recursive: true, force: true });
  }
});

test('P20.4: POST /api/workers/:id/bind updates roles/groups and dashboard UI script parses cleanly', async () => {
  const html = renderDashboardHtml();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? '');
  assert.ok(scripts.length > 0, 'dashboard HTML should contain script blocks');
  for (const src of scripts) {
    assert.doesNotThrow(() => new Function(src), 'dashboard client JS must have valid syntax');
  }
  assert.ok(html.includes('/bind'), 'dashboard UI should wire /api/workers/:id/bind');

  const tmpHome = await makeTempDir('kdk-p20-4-web-');
  const prevHome = process.env['KDK_HOME'];
  process.env['KDK_HOME'] = tmpHome;
  let webServer: KestrelDockWebServer | null = null;
  try {
    const config = loadConfig();
    const dispatcher = new KestrelDockDispatcher(config);
    webServer = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await webServer.start();
    const headers = { 'Content-Type': 'application/json' };

    const putRes = await fetch(`${url}/api/workers/kimi_code`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        title: 'Kimi Code',
        command: process.execPath,
        args: ['-v'],
        env: { KIMI_API_KEY: 'test-kimi-key' },
        network_policy: 'allow_egress',
      }),
    });
    assert.equal(putRes.status, 200);

    const bindRes = await fetch(`${url}/api/workers/kimi_code/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ groups: ['coding'], set_default: false }),
    });
    assert.equal(bindRes.status, 200);
    const bindJson = (await bindRes.json()) as {
      action: string;
      updated_groups: Array<{ id: string; default_allowed_workers: string[] }>;
    };
    assert.equal(bindJson.action, 'bind');
    assert.equal(bindJson.updated_groups[0]?.id, 'coding');
    assert.ok(bindJson.updated_groups[0]?.default_allowed_workers.includes('kimi_code'));

    const groupsRes = await fetch(`${url}/api/groups`, { headers });
    assert.equal(groupsRes.status, 200);
    const groupsJson = (await groupsRes.json()) as {
      groups: Array<{ id: string; roles: Array<{ id: string; allowed_workers: string[] | null }> }>;
    };
    const codingGroup = groupsJson.groups.find((g) => g.id === 'coding');
    const scout = codingGroup?.roles.find((r) => r.id === 'coding/scout');
    assert.ok(scout?.allowed_workers?.includes('kimi_code'));
  } finally {
    if (webServer) await webServer.close().catch(() => {});
    if (prevHome === undefined) delete process.env['KDK_HOME'];
    else process.env['KDK_HOME'] = prevHome;
    await fsp.rm(tmpHome, { recursive: true, force: true });
  }
});
