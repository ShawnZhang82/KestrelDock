import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry, type AgentRegistryEntry } from '../../dispatcher/core/agent-registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import {
  buildLocalFederationAgentDirectory,
  computeAgentDirectoryDigest,
} from '../../dispatcher/core/federation-agent-directory.js';
import { FederationAgentDirectoryCache } from '../../dispatcher/core/federation-agent-directory-cache.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('P50.1 federation_exposure defaults off and persists via local upsertAgent and system overlay', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p50-cfg-'));
  try {
    const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const roles = RoleRegistry.load(PROJECT_ROOT, cfg.paths.rolesRegistry, { userRolesDir: path.join(dir, 'roles') });
    const reg = new AgentRegistry(roles, path.join(dir, 'agents.yaml'), { overlaysPath: path.join(dir, 'agent-overlays.yaml') });
    reg.upsertAgent({ id: 'plain_a', role: 'general/researcher', description: 'plain' });
    assert.equal(reg.getAgent('plain_a')?.federation_exposure ?? 'off', 'off');

    reg.upsertAgent({
      id: 'remote_coder',
      role: 'general/researcher',
      description: 'Coder',
      federation_exposure: 'callable',
      federation_allowed_callers: ['caller-node-1'],
      federation_max_concurrent: 2,
    });
    const c = reg.getAgent('remote_coder')!;
    assert.equal(c.federation_exposure, 'callable');
    assert.deepEqual(c.federation_allowed_callers, ['caller-node-1']);
    assert.equal(c.federation_max_concurrent, 2);

    reg.upsertAgentOverlay('general-assistant', { federation_exposure: 'metadata_only', federation_max_concurrent: 1 });
    assert.equal(reg.getAgent('general-assistant')?.federation_exposure, 'metadata_only');
    reg.upsertAgentOverlay('general-assistant', { federation_exposure: null, federation_max_concurrent: null });
    assert.equal(reg.getAgent('general-assistant')?.federation_exposure ?? 'off', 'off');

    assert.throws(() => reg.upsertAgent({ id: 'bad_agent', role: 'general/researcher', federation_exposure: 'open_all' as never }));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function mockAgent(partial: Partial<AgentRegistryEntry> & { id: string }): AgentRegistryEntry {
  return {
    version: '1.0.0',
    owner: 'local',
    role: 'coding/reviewer',
    enabled: true,
    effective_enabled: true,
    role_enabled: true,
    compatible: true,
    compatibility_reason: null,
    source: 'local_registry',
    description: 'desc',
    ...partial,
  } as AgentRegistryEntry;
}

test('P50.2 directory excludes off/disabled agents, sanitizes URLs and paths, and has stable digest', () => {
  const role = { id: 'coding/reviewer', group: 'coding', data_policy: 'local_only', permission_tier: 'read', default_worker: null, capability: 'coding_deep' } as unknown as RoleDefinition;
  const deps = (list: AgentRegistryEntry[]) => ({
    nodeId: 'node-a',
    agents: list,
    getRole: () => role,
    getModelSummary: () => ({ modelId: 'local-model-1', isLocal: true, reasoningMode: 'medium' }),
  });
  const agents = [
    mockAgent({ id: 'off_agent', federation_exposure: 'off' }),
    mockAgent({ id: 'disabled_agent', enabled: false, effective_enabled: false, federation_exposure: 'callable' }),
    mockAgent({ id: 'meta_agent', federation_exposure: 'metadata_only', display_name: 'Meta Agent' }),
    mockAgent({ id: 'call_agent', federation_exposure: 'callable', focus_bias: ['security', 'review'], nickname: '安全审查员 http://leak.example', description: '路径 /Users/admin/private 不应泄露' }),
  ];
  const d1 = buildLocalFederationAgentDirectory(deps(agents));
  const d2 = buildLocalFederationAgentDirectory(deps([...agents].reverse()));
  assert.deepEqual(d1.entries.map((e) => e.agentId), ['call_agent', 'meta_agent']);
  assert.equal(d1.digest, d2.digest, 'digest independent of input order');
  const dump = JSON.stringify(d1);
  assert.equal(dump.includes('http://'), false, 'no URLs leaked');
  assert.equal(dump.includes('/Users/'), false, 'no local paths leaked');
  assert.equal(d1.entries[0]!.federationExposure, 'callable');
  assert.equal(d1.entries[1]!.federationExposure, 'metadata_only');
});

test('P50.3 cache serves within TTL without re-fetching, single-flights cold fetch, backs off on failure, persists to disk', async () => {
  let mcpCalls = 0;
  let offline = false;
  let failNext = false;
    let currentDigest = 'd1';
  const sampleAgents = [
    { agentId: 'a1', version: '1.0.0', displayName: 'A1', description: '', roleId: 'r/a', roleGroup: 'r', focusTags: [], skills: [], preferredWorker: null, model: { modelId: 'm', isLocal: true }, dataPolicy: 'local_only' as const, permissionTier: 'read' as const, networkScope: null, federationExposure: 'callable' as const, maxConcurrent: null },
  ];
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p50-cache-'));
  const file = path.join(dir, 'dir-cache.json');
  try {
    const mockFed = {
      listNodes: () => [{ id: 'peer-x', enabled: true }],
      probeNode: async () => ({ online: !offline, info: { agent_directory_summary: { digest: currentDigest } } }),
      callRemoteMcpTool: async (_id: string, tool: string) => {
        if (tool !== 'list_agent_directory') throw new Error('unexpected tool');
        await new Promise((r) => setTimeout(r, 20));
        mcpCalls += 1;
        if (failNext) throw new Error('peer boom');
        return { schemaVersion: 1, nodeId: 'peer-x', digest: 'd1', entries: sampleAgents, notModified: false };
      },
    };
    const cache = new FederationAgentDirectoryCache({ federation: mockFed, cacheFilePath: file, ttlMs: 60_000 });
    const first = await cache.getNodeDirectory('peer-x');
    assert.equal(first.agents.length, 1);
    assert.equal(first.source, 'live');
    assert.equal(mcpCalls, 1);

    const [r1, r2, r3] = await Promise.all([
      cache.getNodeDirectory('peer-x'),
      cache.getNodeDirectory('peer-x'),
      cache.getNodeDirectory('peer-x'),
    ]);
    assert.ok(!r1.stale && !r2.stale && !r3.stale);
    assert.equal(mcpCalls, 1, 'TTL cache hit must not re-fetch MCP directory');

    // Cold single-flight for another node: concurrent calls should trigger only 1 MCP fetch
    const coldResults = await Promise.all([cache.getNodeDirectory('peer-y'), cache.getNodeDirectory('peer-y'), cache.getNodeDirectory('peer-y')]);
    void coldResults;
    assert.equal(mcpCalls, 2, 'single-flight deduplicates concurrent cold fetches per node');

    // Failure keeps old entries with stale=true and backoff prevents repeated immediate fetches
    const rec = cache.getCachedNode('peer-x')!;
    rec.expiresAtMs = 0;
    failNext = true;
    currentDigest = 'd2';
    const failed = await cache.getNodeDirectory('peer-x');
    assert.equal(failed.stale, true);
    assert.equal(failed.agents.length, 1, 'stale entries retained on refresh failure');
    assert.ok(failed.error, 'failure reason surfaced');
    const callsAfterFail = mcpCalls;
    await cache.getNodeDirectory('peer-x');
    assert.equal(mcpCalls, callsAfterFail, 'failure backoff prevents hammering failed peer');

    // Offline after restart reads persisted snapshot from disk
    const cache2 = new FederationAgentDirectoryCache({ federation: { ...mockFed, probeNode: async () => ({ online: false }) }, cacheFilePath: file, ttlMs: 60_000 });
    const persisted = await cache2.getNodeDirectory('peer-x');
    assert.equal(persisted.online, false);
    assert.equal(persisted.stale, true);
    assert.equal(persisted.agents.length, 1, 'persisted agents loaded from disk cache');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('P50.2/P50.3 real peer MCP directory, if_digest, remote_target_agent_id execution & Peer callable/ACL revocation checks', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p50-e2e-'));
  const peerDir = path.join(tmp, 'peer');
  const wsDir = path.join(peerDir, 'ws');
  await fsp.mkdir(wsDir, { recursive: true });
  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const userDataDir = path.join(peerDir, 'ud');
  const runsDir = path.join(userDataDir, 'runs');
  await fsp.mkdir(userDataDir, { recursive: true });
  const store = new StateStore(path.join(runsDir, 'state.sqlite'), runsDir);
  const peerDisp = new KestrelDockDispatcher(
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
          userRolesDir: path.join(peerDir, 'user-roles'),
          mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(userDataDir, 'workers.yaml'),
          nodesFile: path.join(userDataDir, 'nodes.yaml'),
          gatewayFile: path.join(userDataDir, 'gateway.yaml'),
        },
        security: { ...cfg.security, allowedWorkspaces: [wsDir] },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(userDataDir, 'nodes.yaml'), { localNodeId: 'peer-node-p50' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );

  let peerSrv: KestrelDockRemoteServer | null = null;
  try {
    await peerDisp.init({ recoverOrphaned: false });
    peerDisp.agentRegistry.upsertAgent({
      id: 'peer_callable_bot',
      role: 'general/researcher',
      description: 'Peer callable specialist',
      federation_exposure: 'callable',
      federation_allowed_callers: ['caller-hub-p50'],
      federation_max_concurrent: 1,
    });
    peerDisp.agentRegistry.upsertAgent({
      id: 'peer_meta_bot',
      role: 'general/researcher',
      description: 'Metadata only bot',
      federation_exposure: 'metadata_only',
    });
    peerDisp.agentRegistry.upsertAgent({ id: 'peer_secret_bot', role: 'general/researcher', description: 'Private bot' });

    peerSrv = new KestrelDockRemoteServer(peerDisp, { host: '127.0.0.1', port: 0, nodeId: 'peer-node-p50', allowedWorkspaces: [wsDir] });
    const peerInfo = await peerSrv.start();
    const peerToken = peerSrv.authStore.getEffectiveMasterToken();

    // Wrap peer local dispatchTask to observe exact agent_id passed to peer executor without needing an LLM
    const dispatchedReqs: Array<Record<string, unknown>> = [];
    const origDispatch = peerDisp.dispatchTask.bind(peerDisp);
    peerDisp.dispatchTask = (async (raw: unknown, opts?: unknown) => {
      const r = raw as Record<string, unknown>;
      if (r['agent_id'] || r['remote_target_agent_id']) {
        dispatchedReqs.push(r);
        return {
          run_id: 'run_peer_fake_exec_1', role: String(r['role']), status: 'succeeded',
          summary: 'peer agent executed with its own identity', created_at: new Date().toISOString(),
        } as never;
      }
      return origDispatch(raw, opts as never);
    }) as typeof peerDisp.dispatchTask;

    const fed = new NodeFederationManager(path.join(tmp, 'caller-nodes.yaml'), { localNodeId: 'caller-hub-p50' });
    await fed.saveNode({ id: 'peer-node-p50', url: peerInfo.url, token: peerToken, trust_zone: 'private_lan', allow_private_http: true });

    // 1. MCP list_agent_directory exposes callable + metadata_only, hides 'off'
    const dir = await fed.callRemoteMcpTool<{ digest: string; entries: Array<{ agentId: string; federationExposure: string }> }>('peer-node-p50', 'list_agent_directory', {});
    const ids = dir.entries.map((e) => e.agentId);
    assert.ok(ids.includes('peer_callable_bot'));
    assert.ok(ids.includes('peer_meta_bot'));
    assert.equal(ids.includes('peer_secret_bot'), false, 'off agent never appears in directory');

    // 2. if_digest returns notModified with empty entries
    const unchanged = await fed.callRemoteMcpTool<{ notModified: boolean; entries: unknown[] }>('peer-node-p50', 'list_agent_directory', { if_digest: dir.digest });
    assert.equal(unchanged.notModified, true);
    assert.equal(unchanged.entries.length, 0);

    // 3. remote_target_agent_id executes via peer's real agent_id and role (caller ACL matches signed origin_node_id)
    const execView = await fed.callRemoteMcpTool<{ run_id: string; status: string }>(
      'peer-node-p50',
      'dispatch_task',
      { remote_target_agent_id: 'peer_callable_bot', role: 'general/researcher', task: 'run cross node work', wait_seconds: 0 },
      { auditContext: { initiator: 'web_api', initiatorId: 'operator-user', originNodeId: 'caller-hub-p50' }, timeoutMs: 15_000 },
    );
    assert.equal(execView.run_id, 'run_peer_fake_exec_1');
    assert.equal(dispatchedReqs.length, 1);
    assert.equal(dispatchedReqs[0]!['agent_id'], 'peer_callable_bot');
    assert.equal(dispatchedReqs[0]!['target_node'], undefined, 'peer executes locally rather than forwarding again');

    // 4. metadata_only and off agents cannot be invoked remotely
    await assert.rejects(
      () => fed.callRemoteMcpTool('peer-node-p50', 'dispatch_task', { remote_target_agent_id: 'peer_meta_bot', role: 'general/researcher', task: 'x' }, { auditContext: { initiator: 'web_api', initiatorId: 'op' }, timeoutMs: 10_000 }),
      /remote_agent_not_callable|callable/,
    );
    await assert.rejects(
      () => fed.callRemoteMcpTool('peer-node-p50', 'dispatch_task', { remote_target_agent_id: 'peer_secret_bot', role: 'general/researcher', task: 'x' }, { auditContext: { initiator: 'web_api', initiatorId: 'op' }, timeoutMs: 10_000 }),
      /remote_agent_not_callable|callable/,
    );

    // 5. Cache pulls directory from peer, then serves within TTL without re-fetching MCP directory
    const cache = new FederationAgentDirectoryCache({ federation: fed, ttlMs: 60_000 });
    const nodeDir1 = await cache.getNodeDirectory('peer-node-p50');
    assert.equal(nodeDir1.online, true);
    assert.ok(nodeDir1.agents.some((a) => a.agentId === 'peer_callable_bot'));

    // 6. Revoke callable on peer -> digest changes -> directory updated & immediate peer call rejected even before TTL expires
    peerDisp.agentRegistry.upsertAgent({ id: 'peer_callable_bot', role: 'general/researcher', federation_exposure: 'off' });
    const dirAfter = peerDisp.getLocalFederationAgentDirectory();
    assert.notEqual(dirAfter.digest, dir.digest, 'digest changes when exposure config changes');
    await fed.probeNode('peer-node-p50', { forceRefresh: true });
    const nodeDir2 = await cache.getNodeDirectory('peer-node-p50');
    assert.equal(nodeDir2.agents.some((a) => a.agentId === 'peer_callable_bot'), false, 'digest mismatch refreshes cache and drops revoked agent');
    await assert.rejects(
      () => fed.callRemoteMcpTool('peer-node-p50', 'dispatch_task', { remote_target_agent_id: 'peer_callable_bot', role: 'general/researcher', task: 'x' }, { auditContext: { initiator: 'web_api', initiatorId: 'op' }, timeoutMs: 10_000 }),
      /remote_agent_not_callable|callable/,
    );

    await peerSrv.close();
    peerSrv = null;
    peerDisp.shutdown();
  } finally {
    if (peerSrv) await peerSrv.close().catch(() => {});
    try { peerDisp.shutdown(); } catch { /* ignore */ }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('group runMember with member.remoteAgentId dispatches remote_target_agent_id to member.nodeId without local agent_id', async () => {
  const { AgentTeamService } = await import('../../dispatcher/core/agent-team-service.js');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p50-grp-remote-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  const seenReqs: Array<Record<string, unknown>> = [];
  const svc = new AgentTeamService({
    stateStore: store,
    completeText: async ({ prompt }: { prompt: string }) => {
      if (prompt.includes('严格只输出')) return '{"action":"delegate","assignments":[{"memberKey":"rm","subTask":"写游戏","dependsOn":[]}]}';
      if (prompt.includes('调度验收')) return '{"verdicts":[{"memberKey":"rm","approved":true}]}';
      return '群聊跨节点交付完成';
    },
    dispatchTask: async (req: Record<string, unknown>) => {
      seenReqs.push(req);
      return { run_id: 'run_fake_remotetask', role: String(req['role']), status: 'succeeded', summary: '远端 peer Agent 执行完毕 match3.html' } as never;
    },
    getTaskAsync: async () => ({ run_id: 'run_fake_remotetask', role: 'general/researcher', status: 'succeeded', summary: '远端 peer Agent 执行完毕 match3.html' }) as never,
    resolveAgentTarget: (id: string) => ({ roleId: 'general/researcher', agentId: id }),
    defaultWorkspace: () => dir,
  });
  try {
    svc.createTeam({ teamId: 'team_p50_g', name: '跨节点远端群', members: [{ memberId: 'lead', roleId: 'general/researcher', agentId: 'lead_local' } as never] });
    const st = svc.startGroupTurn({
      teamId: 'team_p50_g',
      message: '跨节点做游戏',
      members: [
        { memberKey: 'lead', agentId: 'lead_local', roleId: 'general/researcher', label: '本地协调', isCoordinator: true },
        { memberKey: 'rm', agentId: null, remoteAgentId: 'peer_callable_bot', nodeId: 'peer-node-p50', roleId: 'general/researcher', label: '远端机器人', isCoordinator: false },
      ],
    });
    for (let i = 0; i < 200; i++) {
      if (store.getGroupTurn(st.turnId)?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(store.getGroupTurn(st.turnId)!.status, 'succeeded');
    assert.equal(seenReqs.length, 1);
    assert.equal(seenReqs[0]!['remote_target_agent_id'], 'peer_callable_bot');
    assert.equal(seenReqs[0]!['target_node'], 'peer-node-p50');
    assert.equal(seenReqs[0]!['agent_id'], undefined);
    const cfg = svc.getGroupConfig(st.threadId);
    const rm = cfg.members.find((m) => m.memberKey === 'rm')!;
    assert.equal(rm.remoteAgentId, 'peer_callable_bot');
    assert.equal(rm.agentId, null);
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('P50.1 web agent form payload roundtrips federation_exposure without touching pure text fields', async () => {
  const ts = (await import('typescript')).default;
  const fs = await import('node:fs');
  const vm = (await import('node:vm')).default;
  const filename = path.resolve(process.cwd(), 'web/src/features/agents/agent-form-payload.ts');
  const js = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 }, fileName: filename }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new vm.Script(js).runInContext(vm.createContext({ module: mod, exports: mod.exports, require: () => ({}) }));
  const m = mod.exports as Record<string, (...args: unknown[]) => Record<string, unknown>>;
  const vals = m['agentDetailToFormValues']!({ id: 'x_agent', role: 'general/researcher', federation_exposure: 'callable', federation_max_concurrent: 3 } as never, 'assistant');
  assert.equal(vals['federation_exposure'], 'callable');
  const body = m['formValuesToUpsertBody']!(vals as never, true);
  assert.equal(body['federation_exposure'], 'callable');
  assert.equal(body['federation_max_concurrent'], 3);
  assert.ok(!('federation_allowed_callers' in body));
});
