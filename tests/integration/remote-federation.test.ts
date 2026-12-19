import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { extractPptxBuffer } from '../../dispatcher/adapters/office-ooxml.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import {
  buildDefaultNodeId,
  detectDeviceInfo,
  detectDeviceProfile,
} from '../../dispatcher/core/device-identity.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  assertSafeNodeUrl,
  NodeFederationManager,
  parseFederatedRunId,
} from '../../dispatcher/core/node-federation.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../../dispatcher/core/policy.js';
import { GatewayAuthStore, KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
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
        promptTokens: 50,
        completionTokens: 25,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 75,
      },
    }),
  };
}

async function createIsolatedDispatcher(params: {
  dir: string;
  tag: string;
  pressure?: PressureLevel;
  allowedWorkspaces?: string[];
}): Promise<KestrelDockDispatcher> {
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(params.dir, 'runs');
  const store = new StateStore(path.join(params.dir, 'state.sqlite'), runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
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
          allowedWorkspaces: params.allowedWorkspaces ?? [],
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(params.dir, 'nodes.yaml'), { localNodeId: params.tag }),
      platform: mockPlatform(params.pressure ?? 'normal'),
      backends: new Map([['local_primary', mockBackend(params.tag)]]),
    },
  );
  await d.init();
  return d;
}

describe('Native Remote Streamable HTTP MCP Gateway, OAuth 2.1 & Multi-Node Compute Federation', () => {
  let tmpDir: string;
  const servers: KestrelDockRemoteServer[] = [];
  const dispatchers: KestrelDockDispatcher[] = [];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-federation-'));
  });

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (dispatchers.length > 0) {
      dispatchers.pop()!.shutdown();
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces allowed_workspaces whitelist and blocks sensitive paths & SSRF node URLs', async () => {
    const allowedDir = path.join(tmpDir, 'allowed-repo');
    const nestedDir = path.join(allowedDir, 'sub');
    const forbiddenDir = path.join(tmpDir, 'outside-secret');
    await fsp.mkdir(nestedDir, { recursive: true });
    await fsp.mkdir(forbiddenDir, { recursive: true });

    if (process.platform !== 'win32') {
      const escapedLink = path.join(allowedDir, 'symlink-escape');
      await fsp.symlink(forbiddenDir, escapedLink, 'dir');
      assert.throws(
        () => assertWorkspaceAllowed(escapedLink, [allowedDir]),
        (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
      );
    }

    assert.doesNotThrow(() => assertWorkspaceAllowed(allowedDir, [allowedDir]));
    assert.doesNotThrow(() => assertWorkspaceAllowed(nestedDir, [allowedDir]));
    assert.throws(
      () => assertWorkspaceAllowed(forbiddenDir, [allowedDir]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );
    assert.throws(
      () => assertWorkspaceAllowed('/etc', ['/']),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );

    // SSRF guards on outbound federation node URLs
    assert.throws(
      () => assertSafeNodeUrl('http://169.254.169.254/latest'),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'ssrf_blocked',
    );
    assert.throws(
      () => assertSafeNodeUrl('http://192.168.1.25:8790'),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'plaintext_lan_blocked',
    );
    assert.doesNotThrow(() => assertSafeNodeUrl('http://192.168.1.25:8790', true));
    assert.doesNotThrow(() => assertSafeNodeUrl('http://100.64.10.5:8790')); // Tailscale CGNAT
    assert.doesNotThrow(() => assertSafeNodeUrl('https://mac-m5.tailxxxx.ts.net'));
    assert.throws(
      () => assertSafeNodeUrl('http://public.example.com:8790'),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'plaintext_public_blocked',
    );
  });

  it('serves OAuth 2.1 PKCE + 2-min pairing code, hard /mcp/ro isolation, 404 admin isolation, and 508 loop detection', async () => {
    const nodeDir = path.join(tmpDir, 'node-auth');
    const wsDir = path.join(nodeDir, 'repo');
    await fsp.mkdir(wsDir, { recursive: true });
    const d = await createIsolatedDispatcher({
      dir: nodeDir,
      tag: 'auth-node',
      allowedWorkspaces: [wsDir],
    });
    dispatchers.push(d);

    const srv = new KestrelDockRemoteServer(d, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'auth-node',
      allowedWorkspaces: [wsDir],
    });
    servers.push(srv);
    const info = await srv.start();

    // 1. Public health works, admin UI is strictly 404
    const healthRes = await fetch(`${info.url}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json() as { node_id: string }).node_id, 'auth-node');
    assert.equal((await fetch(`${info.url}/`)).status, 404);
    assert.equal((await fetch(`${info.url}/ui`)).status, 404);
    assert.equal((await fetch(`${info.url}/api/status`)).status, 404);

    // 2. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauth = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.headers.get('www-authenticate')?.includes('/.well-known/oauth-protected-resource'));

    // 3. OAuth 2.1 Discovery + DCR + PKCE S256 with a read-only 2-minute pairing code
    const metaRes = await fetch(`${info.url}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { registration_endpoint: string; token_endpoint: string };
    assert.ok(meta.registration_endpoint.endsWith('/oauth/register'));

    const regRes = await fetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'test-web-client',
        redirect_uris: ['http://127.0.0.1:9999/cb'],
      }),
    });
    assert.equal(regRes.status, 201);
    const { client_id } = (await regRes.json()) as { client_id: string };

    const pairing = srv.authStore.createPairingCode({ readOnly: true, ttlSeconds: 120 });
    const verifier = 'kestreldock-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
    const challenge = createHash('sha256')
      .update(verifier)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

    const authzRes = await fetch(`${info.url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        state: 'xyz',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        secret: pairing.code,
      }),
    });
    assert.equal(authzRes.status, 302);
    const loc = new URL(authzRes.headers.get('location')!);
    const authCode = loc.searchParams.get('code')!;
    assert.equal(loc.searchParams.get('state'), 'xyz');
    assert.ok(authCode);

    // One-time pairing code cannot be reused!
    const reuseRes = await fetch(`${info.url}/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code }),
    });
    assert.equal(reuseRes.status, 401);

    // Exchange authorization code with PKCE verifier -> access + refresh token
    const tokRes = await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: 'http://127.0.0.1:9999/cb',
        code: authCode,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokJson = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    assert.equal(tokJson.scope, 'mcp:readonly');

    // Refresh token rotates cleanly
    const rotRes = await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokJson.refresh_token,
      }),
    });
    assert.equal(rotRes.status, 200);
    const rotated = (await rotRes.json()) as { access_token: string; scope: string };
    assert.equal(rotated.scope, 'mcp:readonly');

    // 4. Read-only token calling /mcp blocks `coding/writer` with readonly_endpoint_violation
    const writerCall = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rotated.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dispatch_task',
          arguments: {
            role: 'coding/writer',
            task: 'Should be blocked on readonly token',
            inputs: { workspace: wsDir },
          },
        },
      }),
    });
    assert.equal(writerCall.status, 200);
    const writerRpc = (await writerCall.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(writerRpc.result?.isError, true);
    assert.ok(writerRpc.result?.content?.[0]?.text?.includes('readonly_endpoint_violation'));

    // 5. Loop & hop detection returns HTTP 508 Loop Detected
    const masterToken = srv.authStore.getEffectiveMasterToken();
    const loopRes = await fetch(`${info.url}/federation/info`, {
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'X-KestrelDock-Via': 'coord,auth-node',
        'X-KestrelDock-Hop': '1',
      },
    });
    assert.equal(loopRes.status, 508);

    const hopRes = await fetch(`${info.url}/federation/info`, {
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'X-KestrelDock-Via': 'node-a,node-b',
        'X-KestrelDock-Hop': '2',
      },
    });
    assert.equal(hopRes.status, 508);
  });

  it('federates multiple live compute nodes (explicit routing, auto pressure failover, mixed wait_for_tasks, get_artifact & trust_zone guard)', async () => {
    // Peer Node A: GPU compute node (priority 10, normal pressure)
    const dirA = path.join(tmpDir, 'peer-gpu-a');
    const wsA = path.join(dirA, 'repo');
    await fsp.mkdir(wsA, { recursive: true });
    await fsp.writeFile(path.join(wsA, 'hello.txt'), 'hello from gpu-a', 'utf8');
    const dispA = await createIsolatedDispatcher({
      dir: dirA,
      tag: 'gpu-a',
      pressure: 'normal',
      allowedWorkspaces: [wsA],
    });
    dispatchers.push(dispA);
    const srvA = new KestrelDockRemoteServer(dispA, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'gpu-a',
      allowedWorkspaces: [wsA],
    });
    servers.push(srvA);
    const infoA = await srvA.start();

    // Peer Node B: Public cloud node (to verify local_only trust_zone guard)
    const dirB = path.join(tmpDir, 'peer-cloud-b');
    const wsB = path.join(dirB, 'repo');
    await fsp.mkdir(wsB, { recursive: true });
    const dispB = await createIsolatedDispatcher({
      dir: dirB,
      tag: 'cloud-b',
      pressure: 'normal',
      allowedWorkspaces: [wsB],
    });
    dispatchers.push(dispB);
    const srvB = new KestrelDockRemoteServer(dispB, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'cloud-b',
      allowedWorkspaces: [wsB],
    });
    servers.push(srvB);
    const infoB = await srvB.start();

    // Coordinator Node (starts under CRITICAL local pressure so `target_node: "auto"` spills over to gpu-a!)
    const dirCoord = path.join(tmpDir, 'coordinator');
    const wsCoord = path.join(dirCoord, 'repo');
    await fsp.mkdir(wsCoord, { recursive: true });
    const coord = await createIsolatedDispatcher({
      dir: dirCoord,
      tag: 'coord-local',
      pressure: 'critical',
      allowedWorkspaces: [wsCoord],
    });
    dispatchers.push(coord);

    await coord.nodeFederation.saveNode({
      id: 'gpu-a',
      title: 'Remote GPU Node A',
      url: infoA.url,
      token: srvA.authStore.getEffectiveMasterToken(),
      trust_zone: 'private_lan',
      priority: 10,
      default_workspace: wsA,
      tags: ['nvidia', 'vllm'],
    });

    await coord.nodeFederation.saveNode({
      id: 'cloud-b',
      title: 'Public Cloud Peer B',
      url: infoB.url,
      token: srvB.authStore.getEffectiveMasterToken(),
      trust_zone: 'public_cloud',
      priority: 20,
      default_workspace: wsB,
    });

    // 1. listNodes reports live telemetry for both peers
    const cluster = await coord.listNodes({ forceRefresh: true });
    assert.equal(cluster.nodes.length, 2);
    assert.ok(cluster.nodes.every((n) => n.online));

    // 2. Explicit remote dispatch preserves a single trusted correlation context across Hub -> Worker.
    const auditCorrelationId = 'coord-trace-2026-12-18';
    const remoteAgent = coord.agentRegistry.listAgents().find((agent) =>
      agent.role === 'copywriting/drafter' && agent.effective_enabled,
    );
    assert.ok(remoteAgent, 'Hub should expose an enabled Agent alias for the copywriting role');
    const remoteRequest = {
      role: 'copywriting/drafter',
      agent_id: remoteAgent.id,
      target_node: 'gpu-a',
      task: 'Draft release note on remote GPU node',
      wait_seconds: 10,
    };
    const remoteAuditOptions = {
      auditContext: {
        traceId: 'trace-coord-2026-12-18',
        correlationId: auditCorrelationId,
        initiator: 'web_api' as const,
        initiatorId: 'coord-dashboard-test',
        originNodeId: coord.nodeFederation.localNodeId,
        parentRunId: 'parent-run-coord-001',
        workflowId: 'wf_release_001',
        workflowNodeId: 'draft_release',
        agentId: remoteAgent.id,
      },
    };
    const remoteView = await coord.dispatchTask(remoteRequest, remoteAuditOptions);
    const remoteRetry = await coord.dispatchTask(remoteRequest, remoteAuditOptions);
    assert.equal(remoteRetry.run_id, remoteView.run_id, 'retry must return the original execution, not enqueue another task');
    assert.equal(remoteView.agent_id, remoteAgent.id);
    assert.equal(remoteView.agent_route_status, 'pinned');
    await assert.rejects(
      coord.dispatchTask({ ...remoteRequest, task: 'different task under reused correlation' }, remoteAuditOptions),
      /correlation ID is already bound to a different task request/,
    );
    assert.equal(remoteView.status, 'succeeded');
    assert.equal(remoteView.node_id, 'gpu-a');
    assert.ok(parseFederatedRunId(remoteView.run_id)?.nodeId === 'gpu-a');
    assert.equal(remoteView.result?.['summary'], 'Executed on gpu-a');
    assert.equal(remoteView.audit_context?.traceId, 'trace-coord-2026-12-18');
    assert.equal(remoteView.audit_context?.correlationId, auditCorrelationId);
    assert.equal(remoteView.audit_context?.parentRunId, 'parent-run-coord-001');
    assert.equal(remoteView.audit_context?.workflowId, 'wf_release_001');
    assert.equal(remoteView.audit_context?.workflowNodeId, 'draft_release');
    assert.equal(remoteView.audit_context?.agentId, remoteAgent.id);
    assert.equal(remoteView.audit_context?.initiator, 'remote_mcp');
    assert.equal(remoteView.audit_context?.originNodeId, coord.nodeFederation.localNodeId);
    assert.ok(typeof remoteView.audit_context?.initiatorId === 'string' && remoteView.audit_context.initiatorId.length > 0);

    const remoteEvents = await coord.getTaskEvents(remoteView.run_id, 100, 0);
    assert.ok(remoteEvents);
    assert.equal(remoteEvents.has_more, false, 'baseline page must capture the complete remote event set');
    assert.equal(remoteEvents.audit_context?.traceId, 'trace-coord-2026-12-18');
    assert.equal(remoteEvents.audit_context?.correlationId, auditCorrelationId);
    assert.equal(remoteEvents.audit_context?.parentRunId, 'parent-run-coord-001');
    assert.equal(remoteEvents.audit_context?.workflowId, 'wf_release_001');
    assert.equal(remoteEvents.audit_context?.workflowNodeId, 'draft_release');
    assert.equal(remoteEvents.audit_context?.agentId, remoteAgent.id);
    assert.ok(remoteEvents.events.some((event) => event.eventType === 'dispatch_admitted'));
    assert.ok(remoteEvents.events.some((event) => event.eventType === 'task_outcome'));
    assert.ok(remoteEvents.events.every((event) =>
      (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['correlationId'] === auditCorrelationId
        && (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['traceId'] === 'trace-coord-2026-12-18'
        && (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['workflowId'] === 'wf_release_001'
        && (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['agentId'] === remoteAgent.id,
    ));

    const cloudTraceView = await coord.dispatchTask({
      role: 'office/gworkspace_assistant', target_node: 'cloud-b',
      task: 'Prepare a cloud review note for the same distributed trace', wait_seconds: 10,
    }, {
      auditContext: {
        traceId: 'trace-coord-2026-12-18', correlationId: 'coord-cloud-trace-2026-12-18',
        initiator: 'web_api', initiatorId: 'coord-dashboard-test',
        originNodeId: coord.nodeFederation.localNodeId, parentRunId: 'parent-run-cloud-001',
        workflowId: 'wf_release_001', workflowNodeId: 'cloud_review',
      },
    });
    assert.equal(cloudTraceView.status, 'succeeded');

    const federatedTracePage = await coord.getTraceTimeline('trace-coord-2026-12-18', 3);
    assert.equal(federatedTracePage.coverage.complete, true);
    assert.ok(federatedTracePage.coverage.queried_nodes.includes('gpu-a'));
    assert.ok(federatedTracePage.events.length > 0 && federatedTracePage.events.length <= 3);
    assert.ok(federatedTracePage.events.every((event) => ['gpu-a', 'cloud-b'].includes(event.node_id)));
    assert.ok(federatedTracePage.events.some((event) => event.run_id === remoteView.run_id));
    assert.ok(federatedTracePage.runs.some((run) => run['run_id'] === cloudTraceView.run_id));
    assert.ok(federatedTracePage.runs.some((run) => run['node_id'] === 'gpu-a'));
    assert.ok(federatedTracePage.runs.some((run) => run['node_id'] === 'cloud-b'));
    assert.ok(federatedTracePage.next_cursor, 'federated trace pagination must return an opaque vector cursor');
    await assert.rejects(() => coord.getTraceTimeline('trace-coord-2026-12-18', 3, 0, 'malformed-cursor'), /Invalid or stale trace cursor/);
    const federatedRun = federatedTracePage.runs.find((run) => run['run_id'] === remoteView.run_id);
    assert.equal(federatedRun?.['node_id'], 'gpu-a');
    assert.equal(federatedRun?.['parent_node_id'], coord.nodeFederation.localNodeId);
    const lastTraceIds = new Map<string, number>();
    for (const event of federatedTracePage.events) lastTraceIds.set(event.node_id, Math.max(lastTraceIds.get(event.node_id) ?? 0, event.id));

    const fetched = await coord.getTaskAsync(remoteView.run_id);
    assert.equal(fetched?.run_id, remoteView.run_id);
    assert.equal(fetched?.status, 'succeeded');

    const reportChunk = await coord.getArtifact(remoteView.run_id, 'report.md');
    assert.ok(reportChunk.content.includes('Executed on gpu-a'));

    // Network outage policy: the remote node's SQLite/JSONL journal remains authoritative.
    // Hub reads fail explicitly while the peer is offline; after reconnect, the same
    // last-confirmed cursor resumes without a synthetic empty page or duplicated events.
    const cursorPage = await coord.getTaskEvents(remoteView.run_id, 3, 0);
    assert.ok(cursorPage);
    assert.ok(cursorPage.events.length > 0);
    const acknowledgedCursor = cursorPage.next_after_id;
    const expectedRemainder = remoteEvents.events.filter((event) => event.id > acknowledgedCursor);
    assert.equal(
      remoteEvents.events.length,
      cursorPage.events.length + expectedRemainder.length,
      'initial and cursor pages must describe the same completed-task event set',
    );
    assert.equal(cursorPage.events[0]?.id, remoteEvents.events[0]?.id);
    assert.equal(cursorPage.events.at(-1)?.id, remoteEvents.events[cursorPage.events.length - 1]?.id);

    const federatedMetricSubjectId = 'run_federated_metrics_probe_001';
    const federatedMetricSample = (sampledAt: string, value: number) => ({
      schemaVersion: 1 as const, name: 'task.prompt_tokens', kind: 'counter' as const, value, unit: 'tokens' as const,
      subject: { kind: 'task' as const, id: federatedMetricSubjectId }, sampledAt,
      source: 'worker_adapter' as const, confidence: 'measured' as const, attribution: 'direct' as const,
    });
    assert.equal(coord.stateStore.appendMetricSample(federatedMetricSample('2026-12-19T00:00:02.000Z', 20)).status, 'inserted');
    assert.equal(dispA.stateStore.appendMetricSample(federatedMetricSample('2026-12-19T00:00:01.000Z', 10)).status, 'inserted');
    const federatedMetricFirst = await coord.listFederatedMetricSamples({
      name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId, limit: 1,
    });
    assert.equal(federatedMetricFirst.scope, 'federated');
    assert.ok(federatedMetricFirst.samples.every((entry) => entry.sample.name === 'task.prompt_tokens'
      && entry.sample.subject.kind === 'task' && entry.sample.subject.id === federatedMetricSubjectId));
    assert.equal(federatedMetricFirst.coverage.complete, true);
    assert.ok(federatedMetricFirst.coverage.queried_nodes.includes(coord.nodeFederation.localNodeId));
    assert.ok(federatedMetricFirst.coverage.queried_nodes.includes('gpu-a'));
    assert.equal(federatedMetricFirst.samples[0]?.node_id, coord.nodeFederation.localNodeId,
      'newer local sample should be consumed first, leaving the peer vector offset unchanged');
    assert.ok(federatedMetricFirst.next_cursor);
    await assert.rejects(
      () => coord.listFederatedMetricSamples({ name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId, limit: 1 }, 'malformed-cursor'),
      /Invalid or stale federated metric cursor/,
    );
    await assert.rejects(
      () => coord.listFederatedMetricSamples({ name: 'task.prompt_tokens', subjectKind: 'task', subjectId: 'run_federated_metrics_other_001', limit: 1 }, federatedMetricFirst.next_cursor!),
      /Invalid or stale federated metric cursor/,
      'a vector cursor must be bound to the normalized filters',
    );
    const metricFilter = { name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId, limit: 10 };
    const localMetricId = coord.listMetricSamples(metricFilter).samples[0]?.id;
    const peerMetricId = dispA.listMetricSamples(metricFilter).samples[0]?.id;
    assert.ok(localMetricId && peerMetricId);
    const afterIdMetricPage = await coord.listFederatedMetricSamples({
      name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId,
      after_id: Math.max(localMetricId, peerMetricId), limit: 10,
    });
    assert.equal(afterIdMetricPage.samples.length, 0, 'initial after_id must apply consistently to local and remote nodes');
    assert.equal(afterIdMetricPage.coverage.complete, true);

    await srvA.close();
    const closedServerIndex = servers.indexOf(srvA);
    if (closedServerIndex >= 0) servers.splice(closedServerIndex, 1);
    await assert.rejects(
      () => coord.getTaskEvents(remoteView.run_id, 3, acknowledgedCursor),
      (error: unknown) => error instanceof Error && /fetch failed|ECONNREFUSED|EHOSTUNREACH/i.test(error.message),
      'an offline peer must fail with a transport error, not a synthetic empty event page',
    );

    const offlineFederatedMetricPage = await coord.listFederatedMetricSamples({
      name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId, limit: 1,
    }, federatedMetricFirst.next_cursor!);
    assert.equal(offlineFederatedMetricPage.coverage.complete, false);
    assert.ok(offlineFederatedMetricPage.coverage.failures.some((failure) => failure.node_id === 'gpu-a'));
    assert.equal(offlineFederatedMetricPage.has_more, true);
    assert.ok(offlineFederatedMetricPage.next_cursor);

    const offlineTracePage = await coord.getTraceTimeline(
      'trace-coord-2026-12-18', 3, 0, federatedTracePage.next_cursor!,
    );
    assert.equal(offlineTracePage.coverage.complete, false);
    assert.ok(offlineTracePage.coverage.failures.some((failure) => failure.node_id === 'gpu-a'));
    assert.ok(offlineTracePage.coverage.queried_nodes.includes('cloud-b'));
    assert.equal(offlineTracePage.has_more, true);
    for (const event of offlineTracePage.events) lastTraceIds.set(event.node_id, Math.max(lastTraceIds.get(event.node_id) ?? 0, event.id));
    const acknowledgedTraceEventKeys = new Set([...federatedTracePage.events, ...offlineTracePage.events].map((event) => event.event_key));

    const recoveredSrvA = new KestrelDockRemoteServer(dispA, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'gpu-a',
      allowedWorkspaces: [wsA],
    });
    servers.push(recoveredSrvA);
    const recoveredInfoA = await recoveredSrvA.start();
    await coord.nodeFederation.saveNode({
      id: 'gpu-a',
      title: 'Remote GPU Node A',
      url: recoveredInfoA.url,
      token: recoveredSrvA.authStore.getEffectiveMasterToken(),
      trust_zone: 'private_lan',
      priority: 10,
      default_workspace: wsA,
      tags: ['nvidia', 'vllm'],
    });

    const recoveredFederatedMetricPage = await coord.listFederatedMetricSamples({
      name: 'task.prompt_tokens', subjectKind: 'task', subjectId: federatedMetricSubjectId, limit: 1,
    }, offlineFederatedMetricPage.next_cursor!);
    assert.equal(recoveredFederatedMetricPage.coverage.complete, true);
    assert.ok(recoveredFederatedMetricPage.coverage.queried_nodes.includes('gpu-a'));
    assert.ok(recoveredFederatedMetricPage.samples.some((entry) =>
      entry.node_id === 'gpu-a' && entry.sample.sampledAt === '2026-12-19T00:00:01.000Z',
    ), 'recovery must read the peer sample whose offset was not advanced while offline');
    const gpuAOperationsEvents = coord.stateStore.listOperationsEvents({
      category: 'node', resourceKind: 'node', resourceId: 'gpu-a', limit: 100,
    }).items;
    assert.ok(gpuAOperationsEvents.some((item) => item.event.eventType === 'node.unreachable'));
    assert.ok(gpuAOperationsEvents.some((item) => item.event.eventType === 'node.recovered'));
    const federatedMetricKeys = [
      ...federatedMetricFirst.samples.map((entry) => entry.event_key),
      ...offlineFederatedMetricPage.samples.map((entry) => entry.event_key),
      ...recoveredFederatedMetricPage.samples.map((entry) => entry.event_key),
    ];
    assert.equal(new Set(federatedMetricKeys).size, federatedMetricKeys.length, 'federated metric cursor must not duplicate consumed samples');

    const recoveredTracePage = await coord.getTraceTimeline(
      'trace-coord-2026-12-18', 3, 0, offlineTracePage.next_cursor!,
    );
    assert.equal(recoveredTracePage.coverage.complete, true);
    assert.ok(recoveredTracePage.events.every((event) => ['gpu-a', 'cloud-b'].includes(event.node_id)));
    assert.ok(recoveredTracePage.events.every((event) => event.id > (lastTraceIds.get(event.node_id) ?? 0)));
    assert.equal(new Set(recoveredTracePage.events.map((event) => event.event_key)).size, recoveredTracePage.events.length);
    assert.ok(!recoveredTracePage.events.some((event) => acknowledgedTraceEventKeys.has(event.event_key)));

    const resumedEvents: Array<{ id: number; eventType: string }> = [];
    let resumeAfterId = acknowledgedCursor;
    let resumePageCount = 0;
    const maxResumePages = Math.ceil(expectedRemainder.length / 3) + 1;
    while (true) {
      resumePageCount += 1;
      assert.ok(
        resumePageCount <= maxResumePages,
        'remote event pagination must remain bounded by the expected remainder',
      );
      const page = await coord.getTaskEvents(remoteView.run_id, 3, resumeAfterId);
      assert.ok(page);
      resumedEvents.push(...page.events.map((event) => ({ id: event.id, eventType: event.eventType })));
      if (!page.has_more) break;
      assert.ok(page.next_after_id > resumeAfterId, 'remote event cursor must advance');
      resumeAfterId = page.next_after_id;
    }
    assert.deepEqual(
      resumedEvents,
      expectedRemainder.map((event) => ({ id: event.id, eventType: event.eventType })),
    );
    assert.equal(new Set(resumedEvents.map((event) => event.id)).size, resumedEvents.length);

    // 3. Trust-zone guard: local_only role MUST NOT dispatch to public_cloud peer
    await assert.rejects(
      () =>
        coord.dispatchTask({
          role: 'copywriting/drafter',
          target_node: 'cloud-b',
          task: 'Should fail local_only trust zone check',
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );

    // But cloud_allowed role (office/gworkspace_assistant) CAN dispatch to public_cloud peer!
    const cloudView = await coord.dispatchTask({
      role: 'office/gworkspace_assistant',
      target_node: 'cloud-b',
      task: 'Prepare Google Docs outline on cloud-b',
      wait_seconds: 10,
    });
    assert.equal(cloudView.status, 'succeeded');
    assert.equal(cloudView.node_id, 'cloud-b');
    assert.equal(cloudView.result?.['summary'], 'Executed on cloud-b');

    // 4. Auto load-aware routing: local is `critical`, cloud-b is blocked by `local_only`,
    //    so `target_node: "auto"` automatically routes `copywriting/drafter` to healthy `gpu-a`!
    const autoView = await coord.dispatchTask({
      role: 'copywriting/drafter',
      target_node: 'auto',
      task: 'Auto-route away from critical local node',
      wait_seconds: 10,
    });
    assert.equal(autoView.status, 'succeeded');
    assert.equal(autoView.node_id, 'gpu-a');
    assert.equal(autoView.result?.['summary'], 'Executed on gpu-a');

    // 5. Mixed local + remote wait_for_tasks works seamlessly
    const localTool = await coord.dispatchTask({
      role: 'tool_runner',
      target_node: 'local',
      task: 'Snapshot local repo',
      inputs: { workspace: wsCoord, tool: 'repo_snapshot' },
      wait_seconds: 0,
    });
    const remoteTool = await coord.dispatchTask({
      role: 'tool_runner',
      target_node: 'gpu-a',
      task: 'Snapshot remote repo',
      inputs: { tool: 'repo_snapshot' },
      wait_seconds: 0,
    });
    const waited = await coord.waitForTasks([localTool.run_id, remoteTool.run_id], 'all', 10);
    assert.equal(waited.completed, true);
    assert.equal(waited.tasks.length, 2);
    assert.ok(waited.tasks.every((t) => t.status === 'succeeded'));
  });

  it('derives distinct device-specific node_id and hardware profile across devices and regenerates on copied gateway.yaml', async () => {
    // 1. Hardware profile auto-detection across platforms
    assert.equal(
      detectDeviceProfile({ platform: 'darwin', arch: 'arm64', hasNvidiaGpu: false }),
      'mac-m5max-128g-omlx',
    );
    assert.equal(
      detectDeviceProfile({ platform: 'linux', arch: 'x64', hasNvidiaGpu: true }),
      'linux-nvidia-vllm',
    );
    assert.equal(
      detectDeviceProfile({ platform: 'linux', arch: 'x64', hasNvidiaGpu: false }),
      'cross-platform-llamacpp',
    );
    assert.equal(
      detectDeviceProfile({ platform: 'win32', arch: 'x64', hasNvidiaGpu: false }),
      'cross-platform-llamacpp',
    );

    // 2. Identical generic hostnames on two distinct machines MUST generate distinct node IDs
    const nodeA = buildDefaultNodeId({
      hostname: 'ubuntu',
      platform: 'linux',
      arch: 'x64',
      machineId: 'machine-uuid-alpha',
    });
    const nodeB = buildDefaultNodeId({
      hostname: 'ubuntu',
      platform: 'linux',
      arch: 'x64',
      machineId: 'machine-uuid-beta',
    });
    assert.notEqual(nodeA, nodeB);
    assert.match(nodeA, /^ubuntu-[a-f0-9]{6}$/);
    assert.match(nodeB, /^ubuntu-[a-f0-9]{6}$/);

    // 3. Copied gateway.yaml with a foreign device_fingerprint MUST auto-regenerate node_id
    const gwFile = path.join(tmpDir, 'copied-gateway.yaml');
    const store = new GatewayAuthStore(gwFile);
    const foreign = store.ensureInitialized({
      nodeId: 'mac-studio-origin',
      deviceFingerprint: 'deadbeef',
    });
    assert.equal(foreign.node_id, 'mac-studio-origin');
    assert.equal(foreign.device_fingerprint, 'deadbeef');

    // Now boot on current machine without explicit --node-id -> fingerprint mismatch triggers fresh local ID
    const currentFp = detectDeviceInfo().device_fingerprint;
    const localBoot = store.ensureInitialized({ deviceFingerprint: currentFp });
    assert.notEqual(localBoot.node_id, 'mac-studio-origin');
    assert.equal(localBoot.device_fingerprint, currentFp);
    assert.equal(store.peekNodeId(currentFp), localBoot.node_id);
  });

  it('supports OAuth Client ID + Client Secret (client_credentials Basic/Post, confidential authorize, and revoke)', async () => {
    const wsDir = path.join(tmpDir, 'ws-oauth');
    await fsp.mkdir(wsDir, { recursive: true });
    await fsp.writeFile(path.join(wsDir, 'hello.txt'), 'hi', 'utf8');

    const disp = await createIsolatedDispatcher({
      dir: path.join(tmpDir, 'oauth-client-test'),
      tag: 'oauth-client-test',
      pressure: 'normal',
      allowedWorkspaces: [wsDir],
    });
    dispatchers.push(disp);
    const srv = new KestrelDockRemoteServer(disp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'oauth-node',
      allowedWorkspaces: [wsDir],
    });
    servers.push(srv);
    const { url } = await srv.start();

    // 1. /health & /federation/info expose real local device metadata
    const healthJson = (await (await fetch(`${url}/health`)).json()) as {
      node_id: string;
      device?: { hostname: string; device_fingerprint: string; detected_profile: string };
    };
    assert.equal(healthJson.node_id, 'oauth-node');
    assert.ok(healthJson.device?.hostname);
    assert.equal(healthJson.device?.device_fingerprint.length, 8);

    // 2. Create confidential OAuth client (FULL + RO)
    const fullClient = srv.authStore.createOAuthClient({ name: 'gemini-web', readOnly: false });
    const roClient = srv.authStore.createOAuthClient({ name: 'gemini-ro', readOnly: true });
    assert.ok(fullClient.client_id.startsWith('kdk_gemini-web_'));
    assert.ok(fullClient.client_secret.startsWith('kdk_sec_'));
    assert.equal(srv.authStore.listOAuthClients().length, 2);

    // 3. client_credentials via client_secret_post
    const postTokRes = await fetch(`${url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: fullClient.client_id,
        client_secret: fullClient.client_secret,
      }),
    });
    assert.equal(postTokRes.status, 200);
    const postTok = (await postTokRes.json()) as { access_token: string; scope: string };
    assert.ok(postTok.access_token.startsWith('kdk_at_'));
    assert.equal(postTok.scope, 'mcp:full');

    // 4. client_credentials via HTTP Basic (RO client)
    const basicAuth = Buffer.from(`${roClient.client_id}:${roClient.client_secret}`).toString('base64');
    const basicTokRes = await fetch(`${url}/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
    });
    assert.equal(basicTokRes.status, 200);
    const basicTok = (await basicTokRes.json()) as { access_token: string; scope: string };
    assert.equal(basicTok.scope, 'mcp:readonly');

    // 5. Wrong secret returns 401 invalid_client
    const badTokRes = await fetch(`${url}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: fullClient.client_id,
        client_secret: 'wrong-secret',
      }),
    });
    assert.equal(badTokRes.status, 401);

    // 6. Confidential client authorization_code flow WITHOUT PKCE (approved using its own client_secret)
    const authGet = await fetch(
      `${url}/oauth/authorize?client_id=${encodeURIComponent(fullClient.client_id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/callback')}&response_type=code&state=s99`,
    );
    assert.equal(authGet.status, 200);

    const authPost = await fetch(`${url}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fullClient.client_id,
        redirect_uri: 'https://gemini.google.com/callback',
        state: 's99',
        secret: fullClient.client_secret,
      }),
    });
    assert.equal(authPost.status, 302);
    const cbUrl = new URL(authPost.headers.get('location')!);
    const authCode = cbUrl.searchParams.get('code')!;
    assert.ok(authCode);

    const codeTokRes = await fetch(`${url}/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${fullClient.client_id}:${fullClient.client_secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: 'https://gemini.google.com/callback',
      }),
    });
    assert.equal(codeTokRes.status, 200);
    const codeTok = (await codeTokRes.json()) as { access_token: string };
    assert.ok(codeTok.access_token.startsWith('kdk_at_'));

    // 7. Issued Bearer token can call /federation/info
    const infoRes = await fetch(`${url}/federation/info`, {
      headers: { Authorization: `Bearer ${codeTok.access_token}` },
    });
    assert.equal(infoRes.status, 200);
    const federationInfo = await infoRes.json() as {
      storage_capacity?: {
        state: 'ok' | 'unavailable';
        total_bytes: number | null;
        available_bytes: number | null;
        used_percent: number | null;
        pressure_level: string | null;
        sampled_at: string | null;
      };
      worker_health?: {
        schema_version: number;
        sampled_at: string;
        state: 'ready' | 'degraded' | 'unavailable';
        reason_code: string;
        process: { state: 'running'; pid: number; uptime_seconds: number };
        backend_summary: { state: string; configured: number; ready: number; unavailable: number };
        backends: Array<{ name: string; state: string; latency_ms: number | null }>;
        worker_slots: {
          model: { active: number; limit: number; available: number; state: string };
          tool: { active: number; limit: number; available: number; state: string };
          queue: { queued: number; limit: number; available: number; state: string };
        };
        role_readiness: Array<{ role_id: string; capability: string | null; backend: string | null; state: string; reason_code: string }>;
      };
      resource_profile?: {
        schema_version: number;
        state: string;
        sampled_at: string;
        freshness_ttl_ms: number;
        platform: { os: string; architecture: string };
        cpu: { model: string | null; logical_cores: number | null; load_average_1m: number | null };
        memory: { total_bytes: number | null; free_bytes: number | null; used_bytes: number | null; used_percent: number | null };
        disk: { total_bytes: number | null; available_bytes: number | null } | null;
        gpu: { backend_ready: boolean; runtime_metrics_state: string; vram_total_bytes: null; utilization_percent: null };
        workers: { active_model: number; active_tool: number; queued_total: number; model_limit: number; tool_limit: number };
        confidence: { platform: string; cpu: string; memory: string; disk: string; gpu: string; workers: string };
      };
    };
    assert.ok(federationInfo.storage_capacity);
    assert.ok(['ok', 'unavailable'].includes(federationInfo.storage_capacity!.state));
    if (federationInfo.storage_capacity!.state === 'ok') {
      assert.ok((federationInfo.storage_capacity!.total_bytes ?? 0) > 0);
      assert.ok((federationInfo.storage_capacity!.available_bytes ?? -1) >= 0);
      assert.ok(Number.isFinite(Date.parse(federationInfo.storage_capacity!.sampled_at ?? '')));
    } else {
      assert.equal(federationInfo.storage_capacity!.total_bytes, null);
      assert.equal(federationInfo.storage_capacity!.available_bytes, null);
    }

    const workerHealth = federationInfo.worker_health;
    assert.ok(workerHealth);
    assert.equal(workerHealth.schema_version, 1);
    assert.ok(Number.isFinite(Date.parse(workerHealth.sampled_at)));
    assert.ok(['ready', 'degraded', 'unavailable'].includes(workerHealth.state));
    assert.ok(workerHealth.process.pid > 0);
    assert.ok(workerHealth.backend_summary.configured >= workerHealth.backend_summary.ready);
    assert.equal(workerHealth.backend_summary.configured - workerHealth.backend_summary.ready, workerHealth.backend_summary.unavailable);
    assert.ok(Array.isArray(workerHealth.backends));
    assert.ok(Array.isArray(workerHealth.role_readiness));
    assert.ok(workerHealth.worker_slots.model.active >= 0);
    assert.ok(workerHealth.worker_slots.tool.limit >= 0);
    const workerHealthJson = JSON.stringify(workerHealth);
    assert.equal(workerHealthJson.includes('baseUrl'), false);
    assert.equal(workerHealthJson.includes('api_key'), false);
    assert.equal(workerHealthJson.includes('models'), false);

    const resourceProfile = federationInfo.resource_profile;
    assert.ok(resourceProfile);
    assert.equal(resourceProfile.schema_version, 1);
    assert.ok(['ok', 'partial'].includes(resourceProfile.state));
    assert.ok(Number.isFinite(Date.parse(resourceProfile.sampled_at)));
    assert.equal(resourceProfile.freshness_ttl_ms, 30_000);
    assert.ok(resourceProfile.platform.os.length > 0);
    assert.ok(resourceProfile.platform.architecture.length > 0);
    assert.ok(resourceProfile.cpu.logical_cores === null || resourceProfile.cpu.logical_cores > 0);
    assert.ok(resourceProfile.cpu.load_average_1m === null || resourceProfile.cpu.load_average_1m >= 0);
    if (resourceProfile.memory.total_bytes !== null) {
      assert.ok(resourceProfile.memory.total_bytes > 0);
      assert.ok((resourceProfile.memory.free_bytes ?? -1) >= 0);
      assert.ok((resourceProfile.memory.used_bytes ?? -1) >= 0);
      assert.ok((resourceProfile.memory.used_percent ?? -1) >= 0);
    }
    assert.equal(resourceProfile.disk?.available_bytes ?? null, federationInfo.storage_capacity?.available_bytes ?? null);
    assert.equal(resourceProfile.gpu.runtime_metrics_state, 'unavailable');
    assert.equal(resourceProfile.gpu.vram_total_bytes, null);
    assert.equal(resourceProfile.gpu.utilization_percent, null);
    assert.ok(resourceProfile.workers.active_model >= 0);
    assert.ok(resourceProfile.workers.active_tool >= 0);
    assert.ok(resourceProfile.workers.queued_total >= 0);
    assert.ok(resourceProfile.workers.model_limit >= 0);
    assert.ok(resourceProfile.workers.tool_limit >= 0);
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.platform));
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.cpu));
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.memory));
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.disk));
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.gpu));
    assert.ok(['measured', 'derived', 'partial', 'unavailable'].includes(resourceProfile.confidence.workers));

    // 8. Revoking OAuth client invalidates both client_credentials and previously issued tokens
    assert.equal(srv.authStore.revokeOAuthClient(fullClient.client_id), true);
    const afterRevoke = await fetch(`${url}/federation/info`, {
      headers: { Authorization: `Bearer ${codeTok.access_token}` },
    });
    assert.equal(afterRevoke.status, 401);
  });

  it('auto-offloads from a thin hub with offline backend, and runs zero-model OOXML & tool_runner fallback when no backend or peer exists', async () => {
    const wsDir = path.join(tmpDir, 'ws-thin-hub');
    await fsp.mkdir(wsDir, { recursive: true });
    await fsp.writeFile(path.join(wsDir, 'README.md'), '# Winter Notes\nSnow and ice season.', 'utf8');

    const offlineBackend: InferenceBackend = {
      name: 'local_primary',
      driver: 'llamacpp_openai',
      baseUrl: 'http://127.0.0.1:19999/v1',
      apiKey: 'none',
      isLocal: true,
      capabilities: {
        continuous_batching: false,
        prefix_cache: 'slot_ram',
        dynamic_lora: false,
        native_grammar: false,
      },
      healthCheck: async () => ({
        ok: false,
        backend: 'local_primary',
        driver: 'llamacpp_openai',
        baseUrl: 'http://127.0.0.1:19999/v1',
        latencyMs: 2,
        models: [],
        error: 'fetch failed (ECONNREFUSED)',
      }),
      chatCompletion: async () => {
        throw new TypeError('fetch failed');
      },
    };

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const hubDir = path.join(tmpDir, 'thin-hub');
    const store = new StateStore(path.join(hubDir, 'state.sqlite'), path.join(hubDir, 'runs'));
    const thinHub = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(hubDir, 'runs'),
            workspacesDir: path.join(hubDir, 'workspaces'),
            userRolesDir: path.join(hubDir, 'user-roles'),
            mcpServersFile: path.join(hubDir, 'mcp_servers.yaml'),
            workersFile: path.join(hubDir, 'workers.yaml'),
            nodesFile: path.join(hubDir, 'nodes.yaml'),
            gatewayFile: path.join(hubDir, 'gateway.yaml'),
            sqliteDb: path.join(hubDir, 'state.sqlite'),
          },
          security: { allowedWorkspaces: [wsDir] },
        },
        stateStore: store,
        platform: mockPlatform('normal'),
        backends: new Map([['local_primary', offlineBackend]]),
      },
    );
    await thinHub.init();
    dispatchers.push(thinHub);

    // 1. No local LLM + no peers -> office/slide_designer succeeds via zero-model OOXML engine
    const pptTask = await thinHub.dispatchTask({
      role: 'office/slide_designer',
      task: '使用kdk帮我制作一个关于冬天的介绍ppt',
      inputs: { workspace: wsDir },
      wait_seconds: 10,
    });
    assert.equal(pptTask.status, 'succeeded');
    assert.equal(pptTask.audit?.sandboxType, 'zero_model_fallback');
    const pptArtifact = pptTask.artifacts.find((a) => a.name.endsWith('.pptx'));
    assert.ok(pptArtifact, 'Expected a .pptx artifact from zero-model fallback');
    const pptBytes = await fsp.readFile(path.join(hubDir, 'runs', pptTask.run_id, pptArtifact!.relativePath));
    const parsedPpt = extractPptxBuffer(pptBytes);
    assert.ok(parsedPpt.markdown.includes('冬天'), 'Generated PPTX should contain topic content');

    // 2. Direct deterministic tool_runner office_create_pptx with custom cloud-authored slides (0 model calls)
    const directPpt = await thinHub.dispatchTask({
      role: 'tool_runner',
      task: 'Build custom winter deck',
      inputs: {
        workspace: wsDir,
        tool: 'office_create_pptx',
        tool_args: {
          filename: 'winter-custom.pptx',
          title: '冬日漫游',
          slides: [
            { title: '冬日漫游', subtitle: '雪景与节气', notes: '开场白' },
            { title: '冰雪活动', bullets: ['滑雪', '温泉', '围炉煮茶'] },
          ],
        },
      },
      wait_seconds: 10,
    });
    assert.equal(directPpt.status, 'succeeded');
    assert.equal(directPpt.metrics?.modelCalls, 0);
    assert.ok(directPpt.artifacts.some((a) => a.name === 'winter-custom.pptx'));

    // 3. Read-only analysis role (coding/scout) degrades gracefully to zero-model context handoff
    const scoutTask = await thinHub.dispatchTask({
      role: 'coding/scout',
      task: 'Inspect workspace in thin-hub mode',
      inputs: { workspace: wsDir },
      wait_seconds: 10,
    });
    assert.equal(scoutTask.status, 'succeeded');
    assert.equal(scoutTask.audit?.sandboxType, 'zero_model_fallback');
    assert.ok(scoutTask.artifacts.some((a) => a.name === 'zero-model-context.md'));

    // 4. Attach a healthy federated compute peer -> omitted target_node automatically offloads!
    const peerWs = path.join(tmpDir, 'ws-peer-auto');
    await fsp.mkdir(peerWs, { recursive: true });
    const peerDisp = await createIsolatedDispatcher({
      dir: path.join(tmpDir, 'peer-auto'),
      tag: 'peer-auto',
      pressure: 'normal',
      allowedWorkspaces: [peerWs],
    });
    dispatchers.push(peerDisp);
    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'peer-auto',
      allowedWorkspaces: [peerWs],
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();

    await thinHub.nodeFederation.saveNode({
      id: 'peer-auto',
      title: 'Healthy Peer Auto-Offload',
      url: peerInfo.url,
      token: peerSrv.authStore.getEffectiveMasterToken(),
      trust_zone: 'private_lan',
      priority: 10,
      default_workspace: peerWs,
    });

    // Omit target_node completely -> thin hub detects local backend down & auto-offloads to peer-auto!
    const offloaded = await thinHub.dispatchTask({
      role: 'copywriting/drafter',
      task: 'Draft intro without specifying target_node',
      wait_seconds: 10,
    });
    assert.equal(offloaded.status, 'succeeded');
    assert.equal(offloaded.node_id, 'peer-auto');
    assert.equal(offloaded.result?.['summary'], 'Executed on peer-auto');
  });

  it('keeps OAuth refresh tokens valid for 30 days even after the 24h access token expires', async () => {
    const gwFile = path.join(tmpDir, 'refresh-30d-gateway.yaml');
    const store = new GatewayAuthStore(gwFile);
    const issued = store.issueAccessToken({ clientId: 'chatgpt-test', readOnly: false });
    assert.equal(issued.expires_in, 24 * 3600);
    assert.equal(issued.refresh_expires_in, 30 * 24 * 3600);

    // Simulate access token expiring after 24h while refresh_expires_at is still ~29 days away
    const raw = await fsp.readFile(gwFile, 'utf8');
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const expiredAccessYaml = raw.replace(/expires_at: .*/, `expires_at: ${pastIso}`);
    await fsp.writeFile(gwFile, expiredAccessYaml, 'utf8');

    // Expired access token MUST be rejected on Bearer check
    assert.equal(store.verifyBearerToken(issued.access_token).valid, false);

    // Unrelated write (e.g. creating a pairing code) MUST NOT prune a still-refreshable session
    store.createPairingCode();

    // Refresh token MUST still succeed and rotate cleanly into a fresh 24h access + 30d refresh pair
    const rotated = store.refreshAccessToken(issued.refresh_token);
    assert.ok(rotated, 'Expected 30-day refresh token to remain valid after 24h access expiry');
    assert.notEqual(rotated!.access_token, issued.access_token);
    assert.notEqual(rotated!.refresh_token, issued.refresh_token);
    assert.equal(store.verifyBearerToken(rotated!.access_token).valid, true);
    // Old refresh token is single-use (rotated)
    assert.equal(store.refreshAccessToken(issued.refresh_token), null);
  });
});
