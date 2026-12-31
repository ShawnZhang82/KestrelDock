import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFederationMultiHopHeaders,
  NodeQualityLedger,
} from '../../dispatcher/core/federation-quality-routing.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = process.cwd();

test('P44.5 / P54.1: buildFederationMultiHopHeaders appends localNodeId and increments hop instead of overwriting', () => {
  const first = buildFederationMultiHopHeaders({ localNodeId: 'hub', incomingVia: null, incomingHop: 0 });
  assert.deepEqual(first, { via: 'hub', hop: 1 });

  const second = buildFederationMultiHopHeaders({ localNodeId: 'node-a', incomingVia: ['hub'], incomingHop: 1 });
  assert.deepEqual(second, { via: 'hub, node-a', hop: 2 });

  const third = buildFederationMultiHopHeaders({ localNodeId: 'node-b', incomingVia: 'hub, node-a', incomingHop: 2 });
  assert.deepEqual(third, { via: 'hub, node-a, node-b', hop: 3 });

  // Consecutive duplicate self is not doubled
  const dedup = buildFederationMultiHopHeaders({ localNodeId: 'node-a', incomingVia: ['hub', 'node-a'], incomingHop: 1 });
  assert.equal(dedup.via, 'hub, node-a');
  assert.equal(dedup.hop, 2);
});

test('P54.2: NodeQualityLedger adjusts routing scores by reliability/latency and opens cooldown circuit after repeated failures', () => {
  let fakeNow = 100_000;
  const ledger = new NodeQualityLedger({
    failureThreshold: 3,
    cooldownMs: 30_000,
    nowFn: () => fakeNow,
  });

  // Neutral before any history
  assert.equal(ledger.evaluate('peer-a', 'general/researcher').scoreAdjustment, 0);

  // Fast healthy peer gains bonus
  for (let i = 0; i < 4; i += 1) {
    ledger.recordOutcome('peer-fast', true, { roleId: 'general/researcher', latencyMs: 800 });
  }
  const fastEval = ledger.evaluate('peer-fast', 'general/researcher');
  assert.equal(fastEval.eligible, true);
  assert.ok(fastEval.scoreAdjustment >= 15, `expected strong positive adjustment, got ${fastEval.scoreAdjustment}`);

  // Slow unreliable peer gets penalized
  ledger.recordOutcome('peer-flaky', true, { roleId: 'general/researcher', latencyMs: 18_000 });
  ledger.recordOutcome('peer-flaky', false, { roleId: 'general/researcher', latencyMs: 20_000 });
  ledger.recordOutcome('peer-flaky', false, { roleId: 'general/researcher', latencyMs: 20_000 });
  const flakyEval = ledger.evaluate('peer-flaky', 'general/researcher');
  assert.equal(flakyEval.eligible, true);
  assert.ok(flakyEval.scoreAdjustment < 0, `expected negative adjustment, got ${flakyEval.scoreAdjustment}`);

  // 3rd consecutive failure trips circuit breaker
  ledger.recordOutcome('peer-flaky', false, { roleId: 'general/researcher', latencyMs: 20_000 });
  const tripped = ledger.evaluate('peer-flaky', 'general/researcher');
  assert.equal(tripped.eligible, false);
  assert.equal(tripped.circuitOpen, true);
  assert.equal(tripped.reasonCode, 'quality_circuit_open');

  // After cooldown expires, peer becomes eligible again
  fakeNow += 31_000;
  const recovered = ledger.evaluate('peer-flaky', 'general/researcher');
  assert.equal(recovered.eligible, true);
  assert.equal(recovered.circuitOpen, false);
});

test('P54.1 & P54.3: Real federated peer streams SSE task events, enforces tenant/loop guards, and serves CAS ETag 304 on task-file', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p54-peer-'));
  const peerDataDir = path.join(tmp, 'peer-data');
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(peerDataDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'report.md'), '# P54 CAS Report\n\nAll green.\n', 'utf8');

  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const peerRunsDir = path.join(peerDataDir, 'runs');
  const peerStore = new StateStore(path.join(peerRunsDir, 'state.sqlite'), peerRunsDir);
  const peerDispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: peerDataDir,
          runsDir: peerRunsDir,
          workspacesDir: path.join(peerDataDir, 'workspaces'),
          projectsDir: path.join(peerDataDir, 'projects'),
          outputsDir: path.join(peerDataDir, 'outputs'),
          sqliteDb: path.join(peerRunsDir, 'state.sqlite'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(peerDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(peerDataDir, 'workers.yaml'),
          nodesFile: path.join(peerDataDir, 'nodes.yaml'),
          gatewayFile: path.join(peerDataDir, 'gateway.yaml'),
        },
        security: {
          ...baseCfg.security,
          allowedWorkspaces: [wsDir, path.join(peerDataDir, 'workspaces')],
        },
      },
      stateStore: peerStore,
      nodeFederation: new NodeFederationManager(path.join(peerDataDir, 'nodes.yaml'), { localNodeId: 'peer-p54' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  let peerServer: KestrelDockRemoteServer | null = null;
  try {
    await peerDispatcher.init({ recoverOrphaned: false });
    peerServer = new KestrelDockRemoteServer(peerDispatcher, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'peer-p54',
      allowedWorkspaces: [wsDir],
    });
    const peerInfo = await peerServer.start();
    const peerMasterToken = peerServer.authStore.getEffectiveMasterToken();
    const peerUrl = `http://127.0.0.1:${peerInfo.port}`;

    const hubFed = new NodeFederationManager(path.join(tmp, 'hub-nodes.yaml'), { localNodeId: 'hub-p54' });
    await hubFed.saveNode({
      id: 'peer-p54',
      url: peerUrl,
      token: peerMasterToken,
      enabled: true,
      allow_private_http: true,
    });

    // Seed a running task on the peer
    const runId = 'run_p54_sse_1';
    peerStore.createTask({
      runId,
      batchId: null,
      role: 'general/researcher',
      task: 'stream test',
      requestJson: JSON.stringify({ role: 'general/researcher', task: 'stream test' }),
      affinityKey: 'k1',
      priority: 0,
      auditContext: {
        traceId: 'tr_p54',
        correlationId: 'corr_p54',
        initiator: 'remote_mcp',
        initiatorId: 'hub-p54',
        tenantId: null,
        platformOperator: true,
        originNodeId: 'hub-p54',
        parentRunId: null,
      },
      maxRetries: 0,
      timeoutSeconds: 120,
      sourceWorkspace: wsDir,
    });
    peerStore.transitionStatus(runId, 'running', {});
    peerStore.appendEvent(runId, 'worker_log', { message: 'step 1 started' });

    // 1. P54.1: Stream SSE events from peer while task completes asynchronously
    const frames: Array<{ event: string; data: unknown }> = [];
    const completeTimer = setTimeout(() => {
      try {
        peerStore.appendEvent(runId, 'worker_log', { message: 'step 2 complete' });
        peerStore.transitionStatus(runId, 'succeeded', { summary: 'done via SSE' });
      } catch { /* ignore if already closed */ }
    }, 180);

    try {
      const streamRes = await hubFed.subscribeRemoteTaskStream({
        nodeId: 'peer-p54',
        remoteRunId: runId,
        timeoutMs: 8_000,
        onFrame: (f) => frames.push(f),
      });
      assert.equal(streamRes.completed, true);
      assert.equal(streamRes.finalStatus, 'succeeded');
      assert.ok(frames.some((f) => f.event === 'snapshot'));
      assert.ok(frames.some((f) => f.event === 'task_event'));
      assert.ok(frames.some((f) => f.event === 'done'));
    } finally {
      clearTimeout(completeTimer);
    }

    // 2. P44.5: Loop protection returns HTTP 508 when X-KestrelDock-Hop >= 2
    const loopRes = await fetch(`${peerUrl}/federation/tasks/${runId}/stream`, {
      headers: {
        Authorization: `Bearer ${peerMasterToken}`,
        'X-KestrelDock-Via': 'hub-p54, relay-1',
        'X-KestrelDock-Hop': '2',
      },
    });
    assert.equal(loopRes.status, 508);

    // 3. P54.3: CAS ETag / SHA-256 on /federation/task-file -> 304 Not Modified on repeat fetch
    const firstFile = await hubFed.fetchRemoteTaskFile({
      nodeId: 'peer-p54',
      remoteRunId: runId,
      kind: 'workspace',
      path: 'report.md',
    });
    assert.equal(firstFile.status, 200);
    assert.ok(firstFile.sha256 && /^[a-f0-9]{64}$/.test(firstFile.sha256), 'must return SHA-256 content hash');
    assert.ok(firstFile.headers['etag']?.includes(firstFile.sha256));
    assert.ok(firstFile.body.toString('utf8').includes('P54 CAS Report'));

    const cachedFile = await hubFed.fetchRemoteTaskFile({
      nodeId: 'peer-p54',
      remoteRunId: runId,
      kind: 'workspace',
      path: 'report.md',
      ifNoneMatch: firstFile.headers['etag'],
    });
    assert.equal(cachedFile.status, 304);
    assert.equal(cachedFile.notModified, true);
    assert.equal(cachedFile.body.byteLength, 0, '304 CAS hit must transfer 0 bytes');
  } finally {
    await peerServer?.close();
    peerDispatcher.shutdown();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P54.2 & P54.3: selectBestNodeForRole honors quality circuit breaker and excludeNodeIds for failover', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p54-sel-'));
  try {
    const fed = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub' });
    await fed.saveNode({ id: 'node-a', url: 'http://127.0.0.1:9001', enabled: true, allow_private_http: true, priority: 10 });
    await fed.saveNode({ id: 'node-b', url: 'http://127.0.0.1:9002', enabled: true, allow_private_http: true, priority: 5 });

    const registry = RoleRegistry.load(PROJECT_ROOT, path.join(PROJECT_ROOT, 'roles', 'registry.yaml'));
    const role = registry.get('general/researcher')!;
    const mkProbe = (id: string, priority: number) => ({
      node: { id, url: `http://127.0.0.1:900${id.endsWith('a') ? '1' : '2'}`, enabled: true, allow_private_http: true, priority, readonly_only: false, trust_zone: 'private_lan', timeout_seconds: 120, tags: [] } as any,
      online: true,
      checkedAt: new Date().toISOString(),
      info: {
        node_id: id,
        pressure_level: 'normal',
        active_model_workers: 0,
        effective_model_limit: 4,
        active_tool_workers: 0,
        max_tool_workers: 4,
        queued_jobs: 0,
        backends_ok: true,
        enabled_roles: [role.id],
        readonly_roles: [role.id],
      } as any,
    });
    (fed as any).probeAllNodes = async () => [mkProbe('node-a', 10), mkProbe('node-b', 5)];

    const localStats = {
      pressureLevel: 'critical' as const,
      activeModelWorkers: 4,
      effectiveModelLimit: 4,
      activeToolWorkers: 0,
      maxToolWorkers: 4,
      queuedJobs: 10,
      backendsOk: false,
    };

    // Baseline: higher-priority node-a wins
    const r1 = await fed.selectBestNodeForRole({ role, localStats });
    assert.equal(r1.target, 'node-a');

    // Exclude node-a (failover) -> selects node-b
    const r2 = await fed.selectBestNodeForRole({ role, localStats, excludeNodeIds: ['node-a'] });
    assert.equal(r2.target, 'node-b');

    // Trip quality circuit on node-a -> selects node-b automatically
    fed.qualityLedger.recordOutcome('node-a', false, { roleId: role.id, latencyMs: 5000 });
    fed.qualityLedger.recordOutcome('node-a', false, { roleId: role.id, latencyMs: 5000 });
    fed.qualityLedger.recordOutcome('node-a', false, { roleId: role.id, latencyMs: 5000 });
    const r3 = await fed.selectBestNodeForRole({ role, localStats });
    assert.equal(r3.target, 'node-b');
    const nodeACand = r3.candidates.find((c) => c.nodeId === 'node-a');
    assert.equal(nodeACand?.eligible, false);
    assert.ok(nodeACand?.reasonCodes.includes('quality_circuit_open'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
