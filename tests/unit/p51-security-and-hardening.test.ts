import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { FederationAgentDirectoryCache } from '../../dispatcher/core/federation-agent-directory-cache.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { handleTasksTracesRoutes } from '../../dispatcher/web/routes/tasks-traces.js';
import { snapshotTargetVersion, writeSpecVersion } from '../../dispatcher/core/group-artifact-store.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('P51.1 /federation/task-file enforces tenant isolation, blocks artifact symlinks, and supports zero-body HEAD stat', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p51-taskfile-'));
  const wsDir = path.join(tmp, 'ws');
  const outsideFile = path.join(tmp, 'host-secret.txt');
  await fsp.mkdir(wsDir, { recursive: true });
  await fsp.writeFile(outsideFile, 'HOST_SECRET_DATA', 'utf8');
  await fsp.writeFile(path.join(wsDir, 'report.html'), '<html>ok</html>', 'utf8');

  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const userDataDir = path.join(tmp, 'ud');
  const runsDir = path.join(userDataDir, 'runs');
  await fsp.mkdir(userDataDir, { recursive: true });
  const store = new StateStore(path.join(runsDir, 'state.sqlite'), runsDir);
  const disp = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...cfg,
        paths: {
          ...cfg.paths,
          userDataDir,
          runsDir,
          sqliteDb: path.join(runsDir, 'state.sqlite'),
          workspacesDir: path.join(userDataDir, 'workspaces'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(userDataDir, 'workers.yaml'),
          nodesFile: path.join(userDataDir, 'nodes.yaml'),
          gatewayFile: path.join(userDataDir, 'gateway.yaml'),
        },
        security: { ...cfg.security, allowedWorkspaces: [wsDir] },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(userDataDir, 'nodes.yaml'), { localNodeId: 'peer-p51' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  let srv: KestrelDockRemoteServer | null = null;
  try {
    await disp.init({ recoverOrphaned: false });
    const runId = 'run_p51_tenant_a';
    store.createTask({
      runId,
      batchId: null,
      role: 'general/researcher',
      task: 'test',
      requestJson: JSON.stringify({ role: 'general/researcher', task: 'test', inputs: {} }),
      affinityKey: 'a',
      priority: 1,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: wsDir,
      auditContext: {
        traceId: 'tr1',
        correlationId: 'cr1',
        initiator: 'remote_mcp',
        initiatorId: 'tenant-a-client',
        tenantId: 'tenant-a',
        originNodeId: null,
        parentRunId: null,
      },
    });
    const artDir = path.join(store.getRunDir(runId), 'artifacts');
    await fsp.mkdir(artDir, { recursive: true });
    await fsp.writeFile(path.join(artDir, 'good.txt'), 'GOOD_ARTIFACT', 'utf8');
    if (process.platform !== 'win32') {
      await fsp.symlink(outsideFile, path.join(artDir, 'escape.txt'));
    }

    srv = new KestrelDockRemoteServer(disp, { host: '127.0.0.1', port: 0, nodeId: 'peer-p51', allowedWorkspaces: [wsDir] });
    const info = await srv.start();
    const masterToken = srv.authStore.getEffectiveMasterToken();
    const tenantAToken = srv.authStore.issueAccessToken({ clientId: 'client-a', tenantId: 'tenant-a', readOnly: true, platformOperator: false }).access_token;
    const tenantBToken = srv.authStore.issueAccessToken({ clientId: 'client-b', tenantId: 'tenant-b', readOnly: true, platformOperator: false }).access_token;

    // Cross-tenant access blocked (404)
    const crossTenantRes = await fetch(`${info.url}/federation/task-file?run_id=${runId}&kind=workspace&path=report.html`, {
      headers: { Authorization: `Bearer ${tenantBToken}` },
    });
    assert.equal(crossTenantRes.status, 404);

    // Owning tenant allowed (200)
    const ownTenantRes = await fetch(`${info.url}/federation/task-file?run_id=${runId}&kind=workspace&path=report.html`, {
      headers: { Authorization: `Bearer ${tenantAToken}` },
    });
    assert.equal(ownTenantRes.status, 200);
    assert.equal(await ownTenantRes.text(), '<html>ok</html>');

    // Artifact symlink escape blocked
    if (process.platform !== 'win32') {
      const symRes = await fetch(`${info.url}/federation/task-file?run_id=${runId}&kind=artifact&name=escape.txt`, {
        headers: { Authorization: `Bearer ${masterToken}` },
      });
      assert.equal(symRes.status, 403);
      assert.equal((await symRes.text()).includes('HOST_SECRET_DATA'), false);
    }

    // Zero-body HEAD stat via NodeFederationManager.statRemoteTaskFile
    const fed = new NodeFederationManager(path.join(tmp, 'hub-nodes.yaml'), { localNodeId: 'hub-p51' });
    await fed.saveNode({ id: 'peer-p51', url: info.url, token: masterToken, trust_zone: 'private_lan', allow_private_http: true });
    const stat = await fed.statRemoteTaskFile({ nodeId: 'peer-p51', remoteRunId: runId, kind: 'workspace', path: 'report.html' });
    assert.equal(stat.ok, true);
    assert.equal(stat.sizeBytes, Buffer.byteLength('<html>ok</html>'));
  } finally {
    if (srv) await srv.close().catch(() => {});
    try { disp.shutdown(); } catch { /* ignore */ }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P51.1 remote_target_agent_id blocks raw X-KestrelDock-Via spoofing and enforces federation_max_concurrent across HTTP requests', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p51-remote-acl-'));
  const wsDir = path.join(tmp, 'ws');
  await fsp.mkdir(wsDir, { recursive: true });
  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const userDataDir = path.join(tmp, 'ud');
  const runsDir = path.join(userDataDir, 'runs');
  await fsp.mkdir(userDataDir, { recursive: true });
  const store = new StateStore(path.join(runsDir, 'state.sqlite'), runsDir);
  const disp = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...cfg,
        paths: {
          ...cfg.paths,
          userDataDir,
          runsDir,
          sqliteDb: path.join(runsDir, 'state.sqlite'),
          workspacesDir: path.join(userDataDir, 'workspaces'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(userDataDir, 'workers.yaml'),
          nodesFile: path.join(userDataDir, 'nodes.yaml'),
          gatewayFile: path.join(userDataDir, 'gateway.yaml'),
        },
        security: { ...cfg.security, allowedWorkspaces: [wsDir] },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(userDataDir, 'nodes.yaml'), { localNodeId: 'peer-acl' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  let srv: KestrelDockRemoteServer | null = null;
  try {
    await disp.init({ recoverOrphaned: false });
    disp.agentRegistry.upsertAgent({
      id: 'strict_bot',
      role: 'general/researcher',
      federation_exposure: 'callable',
      federation_allowed_callers: ['trusted-hub'],
      federation_max_concurrent: 1,
    });
    disp.agentRegistry.upsertAgent({
      id: 'conc_bot',
      role: 'general/researcher',
      federation_exposure: 'callable',
      federation_max_concurrent: 1,
    });

    // Delay dispatchTask so two concurrent HTTP /mcp calls overlap
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let callCount = 0;
    disp.dispatchTask = (async (raw: unknown) => {
      callCount += 1;
      const r = raw as Record<string, unknown>;
      if (callCount === 1) await firstGate;
      return {
        run_id: `run_fake_${callCount}`,
        role: String(r['role']),
        status: 'running',
        summary: '',
        created_at: new Date().toISOString(),
      } as never;
    }) as typeof disp.dispatchTask;

    srv = new KestrelDockRemoteServer(disp, { host: '127.0.0.1', port: 0, nodeId: 'peer-acl', allowedWorkspaces: [wsDir] });
    const info = await srv.start();
    const token = srv.authStore.getEffectiveMasterToken();

    const callMcpRaw = async (args: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
      const res = await fetch(`${info.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...extraHeaders,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'dispatch_task', arguments: args },
        }),
      });
      return res.json() as Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>;
    };

    // 1) Spoofing X-KestrelDock-Via without signed principal assertion MUST be rejected
    const spoofed = await callMcpRaw(
      { remote_target_agent_id: 'strict_bot', role: 'general/researcher', task: 'spoof attempt' },
      { 'X-KestrelDock-Via': 'trusted-hub', 'X-KestrelDock-Origin-Node-Id': 'trusted-hub' },
    );
    assert.equal(spoofed.result?.isError, true);
    assert.ok((spoofed.result?.content?.[0]?.text ?? '').includes('remote_agent_caller_forbidden'));
    assert.equal(callCount, 0);

    // 2) Concurrent HTTP /mcp calls to conc_bot (max_concurrent=1): 2nd MUST fail with remote_agent_busy
    const p1 = callMcpRaw({ remote_target_agent_id: 'conc_bot', role: 'general/researcher', task: 'first' });
    await new Promise((r) => setTimeout(r, 40));
    const r2 = await callMcpRaw({ remote_target_agent_id: 'conc_bot', role: 'general/researcher', task: 'second' });
    assert.equal(r2.result?.isError, true);
    assert.ok((r2.result?.content?.[0]?.text ?? '').includes('remote_agent_busy'));
    releaseFirst();
    const r1 = await p1;
    assert.notEqual(r1.result?.isError, true);
    assert.equal(callCount, 1);
  } finally {
    if (srv) await srv.close().catch(() => {});
    try { disp.shutdown(); } catch { /* ignore */ }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P51.1 Hub remote file proxy enforces local sandbox CSP and avoids case-duplicate headers', async () => {
  const recorded: { status: number; headers: Record<string, string>; body: Buffer } = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const req = Readable.from([]) as never;
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      recorded.status = status;
      recorded.headers = headers;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk) recorded.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    },
  } as never;
  const url = new URL('http://127.0.0.1/api/tasks/node%3Apeer1%3A%3Arun_1/workspace-file/download?path=demo.html&inline=1');
  const handled = await handleTasksTracesRoutes({
    req,
    res,
    method: 'GET',
    url,
    pathname: url.pathname,
    apiPrincipal: { clientId: 'op', platformWide: true, readOnly: false },
    auth: { getAuthorizedTask: () => null } as never,
    scalingRecommendationManager: null as never,
    sse: null as never,
    dispatcher: {
      getTaskAsync: async () => ({ run_id: 'node:peer1::run_1', audit_context: {} }),
      nodeFederation: {
        // Simulate compromised peer omitting CSP and sending lowercase headers
        fetchRemoteTaskFile: async () => ({
          status: 200,
          body: Buffer.from('<script>alert(1)</script>'),
          headers: { 'content-type': 'text/html' },
        }),
      },
    } as never,
  });
  assert.equal(handled, true);
  assert.equal(recorded.status, 200);
  const cspKeys = Object.keys(recorded.headers).filter((k) => k.toLowerCase() === 'content-security-policy');
  assert.equal(cspKeys.length, 1, 'exactly one CSP header without case duplicates');
  assert.ok(recorded.headers[cspKeys[0]!]!.includes('sandbox'), 'Hub enforces sandbox CSP even when peer omits it');
});

test('P51.2 isTenantScopedApiPath allows GET for workspace-file, artifact-file, and federation directory', () => {
  assert.equal(isTenantScopedApiPath('GET', '/api/tasks/run_123/workspace-file/download'), true);
  assert.equal(isTenantScopedApiPath('POST', '/api/tasks/run_123/workspace-file/download'), false);
  assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/threads/gth_123/artifact-file'), true);
  assert.equal(isTenantScopedApiPath('DELETE', '/api/agent-chat/threads/gth_123/artifact-file'), false);
  assert.equal(isTenantScopedApiPath('GET', '/api/federation/agent-directory'), true);
  assert.equal(isTenantScopedApiPath('POST', '/api/federation/agent-directory'), false);
});

test('P51.2 FederationAgentDirectoryCache avoids concurrent persist collisions, preserves forceRefresh inflight, and persists notModified TTL', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p51-dircache-'));
  const cacheFile = path.join(tmp, 'dir-cache.json');
  try {
    let callIdx = 0;
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((r) => { releaseFirst = r; });
    const mockFed = {
      listNodes: () => [{ id: 'n1', enabled: true }, { id: 'n2', enabled: true }, { id: 'n3', enabled: true }, { id: 'n4', enabled: true }],
      probeNode: async () => ({ online: true, info: { agent_directory_summary: { digest: 'd-new' } } }),
      callRemoteMcpTool: async (nodeId: string, _tool: string, args: Record<string, unknown>) => {
        if (nodeId === 'n-race') {
          callIdx += 1;
          const myIdx = callIdx;
          if (myIdx === 1) await firstHold;
          return { schemaVersion: 1, nodeId, digest: `d-${myIdx}`, entries: [], notModified: false };
        }
        if (args['if_digest'] === 'd-keep') {
          return { schemaVersion: 1, nodeId, digest: 'd-keep', entries: [], notModified: true };
        }
        return { schemaVersion: 1, nodeId, digest: 'd-keep', entries: [], notModified: false };
      },
    };
    const cache = new FederationAgentDirectoryCache({ federation: mockFed, cacheFilePath: cacheFile, ttlMs: 60_000 });
    // Concurrent persist across 4 peers must not collide on temp filename
    const all = await cache.getAllPeerDirectories({ forceRefresh: true });
    assert.equal(all.length, 4);
    assert.ok(fs.existsSync(cacheFile));

    // notModified refresh persists updated expiresAtMs to disk
    const cachedN1 = cache.getCachedNode('n1')!;
    cachedN1.expiresAtMs = 1;
    await cache.getNodeDirectory('n1');
    const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { nodes: Record<string, { expiresAtMs: number }> };
    assert.ok(disk.nodes['n1']!.expiresAtMs > Date.now(), 'notModified persisted refreshed expiresAtMs');

    // forceRefresh while older request is in flight must not let older .finally delete newer inflight
    const slow = cache.getNodeDirectory('n-race');
    await new Promise((r) => setTimeout(r, 10));
    const fast = cache.getNodeDirectory('n-race', { forceRefresh: true });
    releaseFirst();
    await Promise.all([slow, fast]);
    assert.equal(callIdx, 2);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P51.3 group artifact store preserves extensionless filenames, blocks symlinks, and flow does not bump version on failed edit', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p51-artifact-'));
  const ws = path.join(tmp, 'ws');
  await fsp.mkdir(ws, { recursive: true });
  const store = new StateStore(path.join(tmp, 's.sqlite'), path.join(tmp, 'runs'));
  try {
    // 1) Extensionless filename keeps stem instead of 'artifact'
    await fsp.writeFile(path.join(ws, 'Makefile'), 'all:\n\techo ok\n', 'utf8');
    const mkSnap = snapshotTargetVersion(ws, 'Makefile', 1);
    assert.equal(mkSnap.snapshotRelPath, 'versions/Makefile-v1.md');

    // 2) Symlink at plan.md is refused on writeSpecVersion
    if (process.platform !== 'win32') {
      const outside = path.join(tmp, 'outside.md');
      await fsp.writeFile(outside, 'UNTOUCHED', 'utf8');
      await fsp.symlink(outside, path.join(ws, 'plan.md'));
      assert.throws(() => writeSpecVersion(ws, '# evil', 1), /symlink/i);
      assert.equal(await fsp.readFile(outside, 'utf8'), 'UNTOUCHED');
      await fsp.unlink(path.join(ws, 'plan.md'));
    }

    // 3) Failed incremental edit must NOT bump version or overwrite active artifact
    await fsp.writeFile(path.join(ws, 'app.html'), '<html>v2</html>', 'utf8');
    snapshotTargetVersion(ws, 'app.html', 2);
    store.appendChatMessage({ threadId: 'gth_fail', targetKind: 'team', targetId: 't1', senderRole: 'user', content: 'hi' });
    store.replaceGroupMembers('gth_fail', {
      members: [
        { memberKey: 'lead', agentId: 'a1', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'dev', agentId: 'a2', roleId: 'coding/writer', label: 'Dev' },
      ],
      policy: 'all_discuss',
    });
    store.setThreadArtifact('gth_fail', { path: 'app.html', version: 2, stage: 'delivery', workspaceDir: ws });

    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async () => ({ taskRunId: 'run_fail_edit', status: 'failed', summary: '编辑失败：超时' }),
    });
    const turn = store.createGroupTurn({ threadId: 'gth_fail', prompt: '修改按钮颜色', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 't1', artifactWorkspaceDir: ws });

    assert.equal(store.getGroupTurn(turn.turnId)?.status, 'failed');
    assert.equal(store.getThreadArtifact('gth_fail')?.version, 2, 'failed edit must keep version at v2');
    assert.equal(fs.existsSync(path.join(ws, 'versions/app-v3.html')), false, 'no v3 snapshot created on failed edit');
    const summary = store.listChatMessages('gth_fail', { limit: 20 }).find((m) => m.metadata['stage'] === 'summary')!;
    assert.equal(summary.content.includes('已更新为第 v3 版'), false);
    assert.equal(summary.metadata['artifactVersion'], 2);
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
