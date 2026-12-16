import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  assertSafeNodeUrl,
  parseFederatedRunId,
} from '../../dispatcher/core/node-federation.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../../dispatcher/core/policy.js';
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

    // 2. Explicit remote dispatch to gpu-a + federated getTaskAsync + getArtifact
    const remoteView = await coord.dispatchTask({
      role: 'copywriting/drafter',
      target_node: 'gpu-a',
      task: 'Draft release note on remote GPU node',
      wait_seconds: 10,
    });
    assert.equal(remoteView.status, 'succeeded');
    assert.equal(remoteView.node_id, 'gpu-a');
    assert.ok(parseFederatedRunId(remoteView.run_id)?.nodeId === 'gpu-a');
    assert.equal(remoteView.result?.['summary'], 'Executed on gpu-a');

    const fetched = await coord.getTaskAsync(remoteView.run_id);
    assert.equal(fetched?.run_id, remoteView.run_id);
    assert.equal(fetched?.status, 'succeeded');

    const reportChunk = await coord.getArtifact(remoteView.run_id, 'report.md');
    assert.ok(reportChunk.content.includes('Executed on gpu-a'));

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
});
