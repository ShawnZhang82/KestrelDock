import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { LoadedConfig, LifecycleConfig } from '../../dispatcher/core/config.js';
import { LifecycleFleetManager } from '../../dispatcher/core/lifecycle-fleet-manager.js';
import type { ProjectRecord, TaskRecord, NodeWorkerHealthProfile } from '../../dispatcher/core/types.js';

const tempRoots: string[] = [];

function workerHealthProfile(state: 'ready' | 'degraded' = 'ready'): NodeWorkerHealthProfile {
  return {
    schema_version: 1,
    sampled_at: new Date().toISOString(),
    state,
    reason_code: state === 'ready' ? 'healthy' : 'partial_backend_outage',
    process: { state: 'running', pid: 321, uptime_seconds: 50 },
    backend_summary: { state, configured: 1, ready: state === 'ready' ? 1 : 0, unavailable: state === 'ready' ? 0 : 1 },
    backends: [{ name: 'local_llm', state: state === 'ready' ? 'ready' : 'unavailable', latency_ms: 10 }],
    worker_slots: {
      model: { active: 0, limit: 2, available: 2, state: 'ready' },
      tool: { active: 0, limit: 2, available: 2, state: 'ready' },
      queue: { queued: 0, limit: 20, available: 20, state: 'ready' },
    },
    role_readiness: [{ role_id: 'coding/worker', capability: 'coding', backend: 'local_llm', state: state === 'ready' ? 'ready' : 'unavailable', reason_code: state === 'ready' ? 'bound_backend_ready' : 'bound_backend_unavailable' }],
  };
}
const lifecycle: LifecycleConfig = {
  enabled: true,
  dry_run: true,
  scan_interval_hours: 24,
  quarantine_days: 7,
  worker_logs: { max_file_mb: 5, rotate_count: 3, retention_days: 7 },
  events: { max_file_mb: 5, rotate_count: 3, retention_days: 30, compress: true },
  metrics: { retention_days: 30, max_samples: 100_000, gauge_sample_interval_seconds: 60 },
  conversations: { retention_days: 90 },
  task_records: { retention_days: 180 },
  task_artifacts: { retention_days: 30 },
  outputs: { retention_days: 30 },
  protection: {
    running: true,
    pending_approval: true,
    pinned_artifacts: true,
    active_projects: true,
    failed_tasks_days: 14,
  },
  disk: { warning_percent: 70, cleanup_percent: 85, emergency_percent: 92 },
  alerts: { enabled: true, hysteresis_percent: 5, sustained_samples: 2, sample_cooldown_seconds: 300, growth_anomaly_multiplier: 3, minimum_growth_bytes_per_day: 1073741824, dedupe_window_minutes: 60 },
};

function makeTask(runId: string): TaskRecord {
  const now = new Date().toISOString();
  return {
    runId, batchId: null, role: 'general/researcher', status: 'succeeded',
    task: 'task', requestJson: '{}', affinityKey: 'test', priority: 0,
    attempts: 1, maxRetries: 0, timeoutSeconds: 30, pid: null, pgid: null,
    worktreePath: null, sourceWorkspace: '/tmp/test', createdAt: now,
    startedAt: now, finishedAt: now, updatedAt: now, summary: null,
    resultJson: null, errorCode: null, errorMessage: null, auditJson: null,
    metricsJson: null, artifactsJson: null, approvalStatus: null,
    approvalNote: null, approvedAt: null, reviewRunId: null,
  };
}

async function makeFixture() {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-lifecycle-fleet-'));
  tempRoots.push(userDataDir);
  const paths = {
    userDataDir,
    runsDir: path.join(userDataDir, 'runs'),
    outputsDir: path.join(userDataDir, 'outputs'),
    conversationsDir: path.join(userDataDir, 'conversations'),
    projectsDir: path.join(userDataDir, 'projects'),
    projectsFile: path.join(userDataDir, 'projects.yaml'),
    workspacesDir: path.join(userDataDir, 'workspaces'),
    rolesRegistry: path.join(userDataDir, 'roles.yaml'),
    userRolesDir: path.join(userDataDir, 'roles'),
    mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
    workersFile: path.join(userDataDir, 'workers.yaml'),
    nodesFile: path.join(userDataDir, 'nodes.yaml'),
    gatewayFile: path.join(userDataDir, 'gateway.yaml'),
    customToolsDir: path.join(userDataDir, 'tools'),
    sqliteDb: path.join(userDataDir, 'runs', 'state.sqlite'),
  };
  await Promise.all([
    fs.mkdir(paths.runsDir, { recursive: true }),
    fs.mkdir(paths.outputsDir, { recursive: true }),
    fs.mkdir(paths.conversationsDir, { recursive: true }),
  ]);

  const remoteNode = {
    id: 'remote-a',
    title: 'Remote A',
    enabled: true,
    url: 'https://remote-a.example',
    readonly_only: false,
    trust_zone: 'private_lan',
    allow_private_http: false,
    priority: 0,
    tags: [],
    timeout_seconds: 5,
  };
  const disabledNode = { ...remoteNode, id: 'remote-disabled', enabled: false };
  const calls: Array<{ nodeId: string; toolName: string; args: Record<string, unknown> }> = [];
  const fakeFederation = {
    localNodeId: 'hub-node',
    listNodes: () => [remoteNode, disabledNode],
    probeNode: async (nodeId: string) => ({
      node: nodeId === remoteNode.id ? remoteNode : disabledNode,
      online: nodeId === remoteNode.id,
      latencyMs: 3,
      checkedAt: new Date().toISOString(),
      ...(nodeId === remoteNode.id ? {
        info: { worker_health: workerHealthProfile() },
        health: {
          state: 'ready', reason_code: 'health_ready', sampled_at: new Date().toISOString(),
          checked_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), heartbeat_state: 'fresh',
        },
      } : { error: 'not reachable' }),
    }),
    callRemoteMcpTool: async (nodeId: string, toolName: string, args: Record<string, unknown>) => {
      calls.push({ nodeId, toolName, args });
      if (toolName === 'retention_status') {
        return {
          enabled: true,
          dryRunByDefault: true,
          roots: {
            runs: { path: '/remote/runs', files: 20, bytes: 2048 },
            outputs: { path: '/remote/outputs', files: 4, bytes: 1024 },
            conversations: { path: '/remote/conversations', files: 3, bytes: 256 },
          },
          filesystem: {
            probePath: '/remote/kestreldock',
            totalBytes: 100000,
            capacityUsedBytes: 74100,
            freeBytes: 25900,
            availableBytes: 25900,
            usedPercent: 74.1,
            level: 'warning',
            thresholds: { warningPercent: 70, cleanupPercent: 85, emergencyPercent: 92 },
          },
          quarantineJobs: 1,
          quarantineDays: 7,
          warnings: [],
        };
      }
      if (toolName === 'retention_plan') {
        return { candidateCount: 2, candidateBytes: 8192, candidates: [], warnings: [] };
      }
      if (toolName === 'retention_get_policy') {
        return {
          version: 1,
          updatedAt: new Date().toISOString(),
          updatedByNodeId: 'hub-node',
          policy: { worker_logs: { retention_days: 12 } },
        };
      }
      if (toolName === 'retention_set_policy') {
        return { version: 1, updatedByNodeId: 'hub-node', policy: args['policy'] };
      }
      if (toolName === 'retention_clear_policy') {
        return { cleared: true };
      }
      throw new Error('unexpected tool ' + toolName);
    },
  };

  const records = new Map<string, TaskRecord>();
  const projects: ProjectRecord[] = [];
  let localHealthState: 'ready' | 'degraded' = 'ready';
  const managerOptions = {
    config: { paths, lifecycle } as Pick<LoadedConfig, 'paths' | 'lifecycle'>,
    stateStore: { getTask: (id: string) => records.get(id) ?? null } as never,
    projectManager: {
      listProjects: () => projects,
      isLocalProject: (project: ProjectRecord) => project.node_id === 'local',
    } as never,
    nodeFederation: fakeFederation as never,
    getLocalWorkerHealth: async () => workerHealthProfile(localHealthState),
  };
  const manager = new LifecycleFleetManager(managerOptions);
  return {
    userDataDir, paths, manager, calls,
    createManager: () => new LifecycleFleetManager(managerOptions),
    setLocalHealthState: (state: 'ready' | 'degraded') => { localHealthState = state; },
  };
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('Lifecycle fleet manager', () => {
  it('aggregates local and online/offline remote status without invoking cleanup', async () => {
    const fixture = await makeFixture();
    const result = await fixture.manager.status();
    assert.equal(result.localNodeId, 'hub-node');
    assert.equal(result.local.dryRunByDefault, true);
    assert.equal(result.nodes.length, 2);
    assert.equal(result.nodes[0]?.online, true);
    assert.equal(result.nodes[1]?.online, false);
    assert.equal(result.localHealth.state, 'ready');
    assert.equal(result.localWorkerHealth?.schema_version, 1);
    assert.equal(result.nodes[0]?.health.state, 'ready');
    assert.equal(result.nodes[0]?.workerHealth?.backend_summary.ready, 1);
    assert.equal(result.nodes[1]?.health.state, 'disabled');
    const remoteStatus = result.nodes[0]?.status as { filesystem: { usedPercent: number; level: string } };
    assert.equal(remoteStatus.filesystem.usedPercent, 74.1);
    assert.equal(remoteStatus.filesystem.level, 'warning');
    assert.equal(fixture.calls.some((call) => call.toolName.includes('apply') || call.toolName.includes('purge')), false);
  });

  it('records local health transitions across new manager instances', async () => {
    const fixture = await makeFixture();
    const initial = await fixture.manager.status();
    assert.equal(initial.localHealth.state, 'ready');
    fixture.setLocalHealthState('degraded');
    const next = await fixture.createManager().status();
    assert.equal(next.localHealth.state, 'degraded');
    assert.equal(next.localHealth.transition?.from, 'ready');
    assert.equal(next.localHealth.transition?.to, 'degraded');
  });

  it('aggregates read-only plans from enabled remote nodes', async () => {
    const fixture = await makeFixture();
    const result = await fixture.manager.plan();
    assert.equal(result.localNodeId, 'hub-node');
    assert.equal(result.local.candidateCount, 0);
    assert.equal(result.nodes[0]?.online, true);
    assert.equal(
      (result.nodes[0]?.plan as { candidateCount: number }).candidateCount,
      2,
    );
    assert.equal(result.nodes[1]?.online, false);
    assert.ok(fixture.calls.some((call) => call.toolName === 'retention_plan'));
  });

  it('pushes a policy to a registered remote node but never asks it to clean or purge', async () => {
    const fixture = await makeFixture();
    const result = await fixture.manager.setPolicy('remote-a', {
      worker_logs: { retention_days: 12 },
    });
    assert.deepEqual((result as { policy: unknown }).policy, {
      worker_logs: { retention_days: 12 },
    });
    assert.deepEqual(
      fixture.calls.filter((call) => call.toolName === 'retention_set_policy').map((call) => call.nodeId),
      ['remote-a'],
    );
    assert.equal(
      fixture.calls.some((call) => ['retention_run', 'retention_purge', 'retention_apply'].includes(call.toolName)),
      false,
    );
  });

  it('stores local policies and delegates get/clear to the correct node', async () => {
    const fixture = await makeFixture();
    await fixture.manager.setPolicy('hub-node', { events: { retention_days: 44 } });
    const localPolicy = await fixture.manager.getPolicy('hub-node') as {
      policy: { events: { retention_days: number } };
    };
    assert.equal(localPolicy.policy.events.retention_days, 44);

    const remotePolicy = await fixture.manager.getPolicy('remote-a') as {
      policy: { worker_logs: { retention_days: number } };
    };
    assert.equal(remotePolicy.policy.worker_logs.retention_days, 12);

    assert.deepEqual(await fixture.manager.clearPolicy('hub-node'), { cleared: true });
    assert.deepEqual(await fixture.manager.clearPolicy('remote-a'), { cleared: true });
  });

  it('refuses policy changes on an unknown or disabled remote node', async () => {
    const fixture = await makeFixture();
    await assert.rejects(
      fixture.manager.setPolicy('missing-node', { events: { retention_days: 20 } }),
      /Unknown compute node/,
    );
    await assert.rejects(
      fixture.manager.setPolicy('remote-disabled', { events: { retention_days: 20 } }),
      /disabled node/,
    );
    assert.equal(fixture.calls.length, 0);
  });
});
