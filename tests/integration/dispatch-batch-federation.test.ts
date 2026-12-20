import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  NodeFederationManager,
  parseFederatedRunId,
} from '../../dispatcher/core/node-federation.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, PressureLevel } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function mockPlatform(pressure: PressureLevel = 'normal') {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: `mock_${pressure}`,
      sample: async () => ({
        pressureLevel: pressure,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

function mockBackend(tag: string): InferenceBackend {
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
      latencyMs: 1,
      models: [`mock-${tag}`],
    }),
    chatCompletion: async (req) => ({
      content: JSON.stringify({
        summary: `Executed on ${tag}`,
        sections: [{ title: 'Node', content: `Result produced by compute node ${tag}` }],
        notes: [],
      }),
      finishReason: 'stop',
      model: req.model,
      usage: {
        promptTokens: 32,
        completionTokens: 16,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 48,
      },
    }),
  };
}

async function createNodeDispatcher(params: {
  dir: string;
  tag: string;
  pressure?: PressureLevel;
  allowedWorkspaces?: string[];
  activeModelWorkers?: number;
  activeToolWorkers?: number;
}): Promise<KestrelDockDispatcher> {
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(params.dir, 'runs');
  const store = new StateStore(path.join(params.dir, 'state.sqlite'), runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        concurrency: {
          ...baseCfg.concurrency,
          active_model_workers: params.activeModelWorkers ?? 4,
          active_tool_workers: params.activeToolWorkers ?? 4,
          max_queue_size: 64,
        },
        paths: {
          ...baseCfg.paths,
          runsDir,
          workspacesDir: path.join(params.dir, 'workspaces'),
          userRolesDir: path.join(params.dir, 'user-roles'),
          mcpServersFile: path.join(params.dir, 'mcp_servers.yaml'),
          workersFile: path.join(params.dir, 'workers.yaml'),
          nodesFile: path.join(params.dir, 'nodes.yaml'),
          gatewayFile: path.join(params.dir, 'gateway.yaml'),
          sqliteDb: path.join(params.dir, 'state.sqlite'),
        },
        security: {
          ...baseCfg.security,
          allowedWorkspaces: params.allowedWorkspaces ?? [],
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(params.dir, 'nodes.yaml'), {
        localNodeId: params.tag,
      }),
      platform: mockPlatform(params.pressure ?? 'normal'),
      backends: new Map([['local_primary', mockBackend(params.tag)]]),
    },
  );
  await d.init();
  return d;
}

async function callMcpTool(
  mcpUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> } }> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200, `Unexpected HTTP status ${res.status} on ${name}`);
  return (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  };
}

describe('Federated dispatch_batch concurrent fan-out and wait_for_tasks optimization', () => {
  let tmpDir: string;
  let servers: KestrelDockRemoteServer[];
  let dispatchers: KestrelDockDispatcher[];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-batch-fanout-'));
    servers = [];
    dispatchers = [];
  });

  afterEach(async () => {
    for (const s of servers.reverse()) {
      await s.close().catch(() => {});
    }
    for (const d of dispatchers.reverse()) {
      try { d.shutdown(); } catch {}
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function startPeersAndHub(options: { hubPressure?: PressureLevel } = {}) {
    const peerIds = ['peer-a', 'peer-b', 'peer-c'] as const;
    const peerWorkspaces: Record<string, string> = {};

    const hubDir = path.join(tmpDir, 'hub');
    const hubWs = path.join(hubDir, 'repo');
    await fsp.mkdir(hubWs, { recursive: true });
    const hub = await createNodeDispatcher({
      dir: hubDir,
      tag: 'hub-local',
      pressure: options.hubPressure ?? 'normal',
      allowedWorkspaces: [hubWs],
    });
    dispatchers.push(hub);

    for (const peerId of peerIds) {
      const peerDir = path.join(tmpDir, peerId);
      const ws = path.join(peerDir, 'repo');
      await fsp.mkdir(ws, { recursive: true });
      peerWorkspaces[peerId] = ws;

      const disp = await createNodeDispatcher({
        dir: peerDir,
        tag: peerId,
        pressure: 'normal',
        allowedWorkspaces: [ws],
      });
      dispatchers.push(disp);

      const srv = new KestrelDockRemoteServer(disp, {
        host: '127.0.0.1',
        port: 0,
        nodeId: peerId,
        allowedWorkspaces: [ws],
      });
      servers.push(srv);
      const info = await srv.start();

      await hub.nodeFederation.saveNode({
        id: peerId,
        title: `Peer ${peerId}`,
        url: info.url,
        token: srv.authStore.getEffectiveMasterToken(),
        trust_zone: 'private_lan',
        priority: 10,
        default_workspace: ws,
      });
    }

    const hubSrv = new KestrelDockRemoteServer(hub, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'hub-local',
      allowedWorkspaces: [hubWs],
    });
    servers.push(hubSrv);
    const hubInfo = await hubSrv.start();

    return { hub, hubSrv, hubInfo, hubWs, peerIds, peerWorkspaces };
  }

  it('coalesces per-node remote tasks into concurrent dispatch_batch RPCs, preserves order, and avoids serial get_task during wait_for_tasks', async () => {
    const { hub, hubSrv, hubInfo, hubWs, peerIds } = await startPeersAndHub({
      hubPressure: 'normal',
    });

    // Warm probe cache before measuring fan-out latency
    const cluster = await hub.listNodes({ forceRefresh: true });
    assert.equal(cluster.nodes.length, 3);
    assert.ok(cluster.nodes.every((n) => n.online));

    const calls: Array<{ nodeId: string; toolName: string }> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const origCall = hub.nodeFederation.callRemoteMcpTool.bind(hub.nodeFederation);
    hub.nodeFederation.callRemoteMcpTool = (async <T = Record<string, unknown>>(
      nodeId: string,
      toolName: string,
      args: Record<string, unknown>,
      opts?: Parameters<NodeFederationManager['callRemoteMcpTool']>[3],
    ): Promise<T> => {
      calls.push({ nodeId, toolName });
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        if (toolName === 'dispatch_batch' || toolName === 'dispatch_task') {
          await new Promise((r) => setTimeout(r, 120));
        }
        return await origCall<T>(nodeId, toolName, args, opts);
      } finally {
        inFlight--;
      }
    }) as typeof hub.nodeFederation.callRemoteMcpTool;

    // Interleaved 12-task mixed batch: 3 local + 3 per remote peer
    const targets = [
      'peer-a', 'local', 'peer-b', 'peer-c',
      'peer-b', 'peer-c', 'local', 'peer-a',
      'peer-c', 'peer-a', 'peer-b', 'local',
    ];
    const tasks = targets.map((target, idx) => ({
      role: 'copywriting/drafter',
      target_node: target,
      task: `Interleaved task #${idx} for ${target}`,
      inputs: target === 'local' ? { workspace: hubWs } : {},
    }));

    const startMs = Date.now();
    const batch = await hub.dispatchBatch(tasks, 'batch_fanout_test_01');
    const dispatchElapsedMs = Date.now() - startMs;

    assert.equal(batch.batch_id, 'batch_fanout_test_01');
    assert.equal(batch.tasks.length, 12);

    // 1. Each remote peer got exactly 1 coalesced dispatch_batch call (3 total, 0 dispatch_task)
    const dispatchCalls = calls.filter(
      (c) => c.toolName === 'dispatch_batch' || c.toolName === 'dispatch_task',
    );
    assert.equal(dispatchCalls.length, 3);
    assert.ok(dispatchCalls.every((c) => c.toolName === 'dispatch_batch'));
    assert.deepEqual(
      dispatchCalls.map((c) => c.nodeId).sort(),
      [...peerIds].sort(),
    );

    // 2. Fan-out ran concurrently across peers (peakInFlight === 3)
    assert.equal(peakInFlight, 3, `Expected 3 concurrent remote calls, got ${peakInFlight}`);
    assert.ok(
      dispatchElapsedMs < 1100,
      `Expected concurrent fan-out well below serial 9x120ms, took ${dispatchElapsedMs}ms`,
    );

    // 3. Returned tasks preserve exact original interleaved order & federated run IDs
    for (let i = 0; i < targets.length; i++) {
      const expectedTarget = targets[i]!;
      const view = batch.tasks[i]!;
      assert.equal(view.batch_id, 'batch_fanout_test_01');
      if (expectedTarget === 'local') {
        assert.equal(parseFederatedRunId(view.run_id), null);
      } else {
        const fed = parseFederatedRunId(view.run_id);
        assert.ok(fed, `Expected federated run_id at index ${i}`);
        assert.equal(fed.nodeId, expectedTarget);
        assert.equal(view.node_id, expectedTarget);
      }
    }

    // 4. Live MCP wait_for_tasks must NOT invoke serial get_task RPCs per remote run_id
    calls.length = 0;
    const waitRes = await callMcpTool(
      hubInfo.mcpUrl,
      hubSrv.authStore.getEffectiveMasterToken(),
      10,
      'wait_for_tasks',
      {
        run_ids: batch.tasks.map((t) => t.run_id),
        mode: 'all',
        timeout_seconds: 15,
      },
    );
    assert.equal(waitRes.result?.isError, undefined);
    const waitPayload = JSON.parse(waitRes.result?.content?.[0]?.text ?? '{}') as {
      completed: boolean;
      tasks: Array<{ run_id: string; status: string }>;
    };
    assert.equal(waitPayload.completed, true);
    assert.equal(waitPayload.tasks.length, 12);
    assert.ok(waitPayload.tasks.every((t) => t.status === 'succeeded'));

    const getTaskCalls = calls.filter((c) => c.toolName === 'get_task');
    const waitCalls = calls.filter((c) => c.toolName === 'wait_for_tasks');
    assert.equal(getTaskCalls.length, 0, 'wait_for_tasks must not issue serial get_task RPCs');
    assert.equal(waitCalls.length, 3, 'wait_for_tasks should issue 1 parallel RPC per remote peer');
  });

  it('distributes target_node="auto" batches evenly across peers using virtual headroom accounting', async () => {
    const { hub } = await startPeersAndHub({ hubPressure: 'critical' });
    await hub.listNodes({ forceRefresh: true });

    const autoTasks = Array.from({ length: 9 }, (_, i) => ({
      role: 'copywriting/drafter',
      target_node: 'auto',
      task: `Auto-balanced task #${i + 1}`,
    }));

    const batch = await hub.dispatchBatch(autoTasks, 'batch_auto_spread_01');
    assert.equal(batch.tasks.length, 9);

    const countsByNode = new Map<string, number>();
    for (const t of batch.tasks) {
      const nodeId = t.node_id ?? 'local';
      countsByNode.set(nodeId, (countsByNode.get(nodeId) ?? 0) + 1);
    }

    assert.equal(countsByNode.get('peer-a'), 3, `Expected 3 on peer-a, got ${countsByNode.get('peer-a')}`);
    assert.equal(countsByNode.get('peer-b'), 3, `Expected 3 on peer-b, got ${countsByNode.get('peer-b')}`);
    assert.equal(countsByNode.get('peer-c'), 3, `Expected 3 on peer-c, got ${countsByNode.get('peer-c')}`);

    const waited = await hub.waitForTasks(
      batch.tasks.map((t) => t.run_id),
      'all',
      15,
    );
    assert.equal(waited.completed, true);
    assert.ok(waited.tasks.every((t) => t.status === 'succeeded'));
  });

  it('fails closed in Phase 1 before issuing any remote RPCs or local tasks when any item violates policy', async () => {
    const { hub, hubWs } = await startPeersAndHub({ hubPressure: 'normal' });
    await hub.listNodes({ forceRefresh: true });

    let remoteCallCount = 0;
    const origCall = hub.nodeFederation.callRemoteMcpTool.bind(hub.nodeFederation);
    hub.nodeFederation.callRemoteMcpTool = (async (...args: Parameters<typeof origCall>) => {
      remoteCallCount++;
      return origCall(...args);
    }) as typeof hub.nodeFederation.callRemoteMcpTool;

    await assert.rejects(
      () =>
        hub.dispatchBatch([
          { role: 'copywriting/drafter', target_node: 'peer-a', task: 'Valid remote A' },
          { role: 'copywriting/drafter', target_node: 'local', task: 'Valid local', inputs: { workspace: hubWs } },
          { role: 'copywriting/drafter', target_node: 'nonexistent-peer', task: 'Invalid target' },
        ]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'unknown_node',
    );

    assert.equal(remoteCallCount, 0, 'No remote RPCs should be sent when Phase 1 rejects a batch');
    assert.equal(hub.listTasks().length, 0, 'No local tasks should be enqueued when Phase 1 rejects a batch');
  });

  it('falls back to bounded concurrent dispatch_task calls when inheritedCapabilityRequirements is set', async () => {
    const { hub } = await startPeersAndHub({ hubPressure: 'normal' });
    await hub.listNodes({ forceRefresh: true });

    const calls: string[] = [];
    const origCall = hub.nodeFederation.callRemoteMcpTool.bind(hub.nodeFederation);
    hub.nodeFederation.callRemoteMcpTool = (async <T = Record<string, unknown>>(
      nodeId: string,
      toolName: string,
      args: Record<string, unknown>,
      opts?: Parameters<NodeFederationManager['callRemoteMcpTool']>[3],
    ): Promise<T> => {
      calls.push(`${nodeId}:${toolName}`);
      return origCall<T>(nodeId, toolName, args, opts);
    }) as typeof hub.nodeFederation.callRemoteMcpTool;

    const batch = await hub.dispatchBatch(
      [
        { role: 'copywriting/drafter', target_node: 'peer-a', task: 'Cap task 1' },
        { role: 'copywriting/drafter', target_node: 'peer-a', task: 'Cap task 2' },
        { role: 'copywriting/drafter', target_node: 'peer-a', task: 'Cap task 3' },
      ],
      'batch_cap_fallback_01',
      {
        auditContext: { initiator: 'remote_mcp', initiatorId: 'client-cap-test' },
        inheritedCapabilityRequirements: {
          schemaVersion: 1,
          hardRequirements: [],
          softPreferences: [],
        },
      },
    );

    assert.equal(batch.tasks.length, 3);
    assert.deepEqual(calls, [
      'peer-a:dispatch_task',
      'peer-a:dispatch_task',
      'peer-a:dispatch_task',
    ]);
  });

  it('enforces tenant isolation and missing-task fail-closed checks on federated wait_for_tasks without serial get_task calls', async () => {
    const { hub, hubSrv, hubInfo, hubWs } = await startPeersAndHub({ hubPressure: 'normal' });
    await hub.listNodes({ forceRefresh: true });

    const teamAClient = hubSrv.authStore.createOAuthClient({ name: 'team-a-client', tenantId: 'team-a' });
    const teamBClient = hubSrv.authStore.createOAuthClient({ name: 'team-b-client', tenantId: 'team-b' });
    const teamAToken = hubSrv.authStore.issueAccessToken({
      clientId: teamAClient.client_id,
      readOnly: false,
    }).access_token;
    const teamBToken = hubSrv.authStore.issueAccessToken({
      clientId: teamBClient.client_id,
      readOnly: false,
    }).access_token;

    // Team A dispatches a mixed batch (local + peer-a + peer-b) through Hub MCP
    const dispatchRes = await callMcpTool(hubInfo.mcpUrl, teamAToken, 20, 'dispatch_batch', {
      batch_id: 'batch_tenant_a_01',
      tasks: [
        { role: 'copywriting/drafter', target_node: 'local', task: 'Team A local', inputs: { workspace: hubWs } },
        { role: 'copywriting/drafter', target_node: 'peer-a', task: 'Team A peer A' },
        { role: 'copywriting/drafter', target_node: 'peer-b', task: 'Team A peer B' },
      ],
    });
    assert.equal(dispatchRes.result?.isError, undefined);
    const dispatched = JSON.parse(dispatchRes.result?.content?.[0]?.text ?? '{}') as {
      tasks: Array<{ run_id: string }>;
    };
    const teamARunIds = dispatched.tasks.map((t) => t.run_id);
    assert.equal(teamARunIds.length, 3);

    // Team A can wait on all 3 tasks cleanly
    const teamAWait = await callMcpTool(hubInfo.mcpUrl, teamAToken, 21, 'wait_for_tasks', {
      run_ids: teamARunIds,
      mode: 'all',
      timeout_seconds: 15,
    });
    assert.equal(teamAWait.result?.isError, undefined);

    // Team B is rejected on Team A's remote run_ids
    const teamBCrossTenantRemote = await callMcpTool(hubInfo.mcpUrl, teamBToken, 22, 'wait_for_tasks', {
      run_ids: [teamARunIds[1]!],
      mode: 'all',
      timeout_seconds: 5,
    });
    assert.equal(teamBCrossTenantRemote.result?.isError, true);

    // Team A is rejected when any remote run_id does not exist
    const missingRemote = await callMcpTool(hubInfo.mcpUrl, teamAToken, 23, 'wait_for_tasks', {
      run_ids: [teamARunIds[1]!, 'node:peer-a::run_does_not_exist'],
      mode: 'all',
      timeout_seconds: 5,
    });
    assert.equal(missingRemote.result?.isError, true);
  });
});
