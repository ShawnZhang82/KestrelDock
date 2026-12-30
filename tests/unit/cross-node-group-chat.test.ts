import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager, encodeFederatedRunId, parseFederatedRunId } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { normalizeGroupMemberNodeId } from '../../dispatcher/core/store/team-repository.js';
import { buildFederatedTaskFileAttachments } from '../../dispatcher/core/chat-file-attachments.js';
import { GroupChatOrchestrator, type GroupRunMemberParams } from '../../dispatcher/core/group-chat-orchestrator.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('group member nodeId normalization, persistence and safe node id validation', async () => {
  assert.equal(normalizeGroupMemberNodeId('auto'), 'auto');
  assert.equal(normalizeGroupMemberNodeId('local'), 'local');
  assert.equal(normalizeGroupMemberNodeId('tokyo-vps'), 'tokyo-vps');
  assert.equal(normalizeGroupMemberNodeId('http://evil.example'), null);
  assert.equal(normalizeGroupMemberNodeId('bad name with spaces'), null);
  assert.equal(normalizeGroupMemberNodeId(''), null);
  assert.equal(normalizeGroupMemberNodeId(null), null);

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p49-db-'));
  try {
    const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
    store.replaceGroupMembers('gth_p49', {
      members: [
        { memberKey: 'm1', agentId: 'a1', roleId: 'r/1', label: 'A', isCoordinator: true, nodeId: 'tokyo-vps' },
        { memberKey: 'm2', agentId: 'a2', roleId: 'r/2', label: 'B', nodeId: 'auto' },
        { memberKey: 'm3', agentId: 'a3', roleId: 'r/3', label: 'C', nodeId: 'http://bad' },
      ],
      policy: 'smart_host',
    });
    store.close();
    const reopened = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
    try {
      const members = reopened.listGroupMembers('gth_p49');
      assert.equal(members[0]!.nodeId, 'tokyo-vps');
      assert.equal(members[1]!.nodeId, 'auto');
      assert.equal(members[2]!.nodeId, null);
    } finally {
      reopened.close();
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('orchestrator dispatches each member to its own nodeId and merges remote files into summary bubble', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p49-orch-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  try {
    store.replaceGroupMembers('gth_nodes', {
      members: [
        { memberKey: 'coord', agentId: 'lead', roleId: 'r/lead', label: '调度', isCoordinator: true, nodeId: null },
        { memberKey: 'm1', agentId: 'a1', roleId: 'r/1', label: 'M1', nodeId: 'tokyo-vps' },
        { memberKey: 'm2', agentId: 'a2', roleId: 'r/2', label: 'M2', nodeId: 'auto' },
        { memberKey: 'm3', agentId: 'a3', roleId: 'r/3', label: 'M3', nodeId: null },
      ],
      policy: 'smart_host',
    });
    const memberNodes: Array<{ mk: string; targetNode: string | null | undefined }> = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p: GroupRunMemberParams) => {
        if (p.purpose === 'plan') {
          return {
            taskRunId: null, status: 'succeeded',
            summary: '{"action":"delegate","assignments":[' +
              '{"memberKey":"m1","subTask":"s1","dependsOn":[]},' +
              '{"memberKey":"m2","subTask":"s2","dependsOn":[]},' +
              '{"memberKey":"m3","subTask":"s3","dependsOn":[]}]}',
          };
        }
        if (p.purpose === 'execute') {
          memberNodes.push({ mk: p.member.memberKey, targetNode: p.targetNode });
          const f = [{
            name: `${p.member.memberKey}.html`, source: 'workspace' as const, runId: `node:${p.member.memberKey}::run_x`,
            relativePath: `${p.member.memberKey}.html`,
            downloadUrl: `/api/tasks/node%3A${p.member.memberKey}%3A%3Arun_x/workspace-file/download?path=${p.member.memberKey}.html`,
          }];
          return { taskRunId: `node:${p.member.memberKey}::run_x`, status: 'succeeded', summary: `done ${p.member.memberKey}`, files: f };
        }
        if (p.purpose === 'review') return { taskRunId: null, status: 'succeeded', summary: '{"verdicts":[]}' };
        return { taskRunId: null, status: 'succeeded', summary: '汇总所有跨节点交付' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_nodes', prompt: '跨节点协作任务', mentionMemberIds: [], mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', targetNode: 'shanghai-vps', progressIntervalMs: 5000 });
    const m1 = memberNodes.find((x) => x.mk === 'm1')!;
    const m2 = memberNodes.find((x) => x.mk === 'm2')!;
    const m3 = memberNodes.find((x) => x.mk === 'm3')!;
    assert.equal(m1.targetNode, 'tokyo-vps', 'member nodeId overrides turn targetNode');
    assert.equal(m2.targetNode, 'auto', 'member auto preserved for federation routing');
    assert.equal(m3.targetNode, 'shanghai-vps', 'member without nodeId inherits turn targetNode');
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
    const msgs = store.listChatMessages('gth_nodes', { limit: 50 });
    const summary = msgs.find((m) => m.metadata['stage'] === 'summary')!;
    const files = summary.metadata['files'] as Array<{ name: string }>;
    assert.equal(files.length, 3, 'summary bubble aggregates all 3 cross-node member file cards');
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('buildFederatedTaskFileAttachments emits safe Hub proxy URLs and rejects traversal candidates', async () => {
  const fedId = encodeFederatedRunId('tokyo-vps', 'run_remote1');
  assert.deepEqual(parseFederatedRunId(fedId), { nodeId: 'tokyo-vps', remoteRunId: 'run_remote1' });
  const files = await buildFederatedTaskFileAttachments({
    runId: fedId,
    artifacts: [{ name: 'bundle.zip', sizeBytes: 100 }, { name: 'report.md', sizeBytes: 10 }],
    summary: '已完成游戏 `match3.html`，另外伪造路径 `../../etc/passwd` 与 `/etc/hosts` 不可作为卡片',
    verifyWorkspaceFile: async (rel) => (rel === 'match3.html' ? { ok: true, sizeBytes: 321 } : { ok: false }),
  });
  const names = files.map((f) => f.name);
  assert.ok(names.includes('bundle.zip'));
  assert.ok(names.includes('match3.html'));
  assert.ok(!names.includes('passwd'));
  assert.ok(!names.includes('hosts'));
  assert.ok(!names.includes('report.md'));
  const htmlCard = files.find((f) => f.name === 'match3.html')!;
  assert.equal(htmlCard.sizeBytes, 321);
  assert.ok(htmlCard.downloadUrl.startsWith(`/api/tasks/${encodeURIComponent(fedId)}/workspace-file/download?path=`));
  assert.ok(htmlCard.previewUrl?.includes('inline=1'));
});

test('buildFederatedTaskFileAttachments never emits phantom text-mentioned files missing on remote workspace', async () => {
  const fedId = encodeFederatedRunId('gcp-us', 'run_remote_phantom');
  const phantomText = '结合群里 Kimi 已完成的 `tetris.html`，我再讨论设计；真正产出的是 `game.html`。';

  const verified = await buildFederatedTaskFileAttachments({
    runId: fedId,
    artifacts: [{ name: 'notes.pdf', sizeBytes: 50 }],
    summary: phantomText,
    result: { files: ['game.html'] },
    verifyWorkspaceFile: async (rel) => (rel === 'game.html' ? { ok: true, sizeBytes: 2048 } : { ok: false }),
  });
  assert.ok(verified.some((f) => f.name === 'notes.pdf' && f.source === 'artifact'));
  const gameCard = verified.find((f) => f.name === 'game.html');
  assert.ok(gameCard, 'real remote workspace file should be emitted');
  assert.equal(gameCard!.sizeBytes, 2048);
  assert.ok(!verified.some((f) => f.name === 'tetris.html'), 'mentioned-but-missing tetris.html must not produce a card');

  const failClosed = await buildFederatedTaskFileAttachments({
    runId: fedId,
    artifacts: [{ name: 'notes.pdf', sizeBytes: 50 }],
    summary: '产出 `tetris.html`',
  });
  assert.ok(failClosed.some((f) => f.name === 'notes.pdf'));
  assert.ok(!failClosed.some((f) => f.name === 'tetris.html'), 'without verifier workspace cards must fail closed');

  const verifierThrows = await buildFederatedTaskFileAttachments({
    runId: fedId,
    summary: '产出 `tetris.html`',
    verifyWorkspaceFile: async () => { throw new Error('network down'); },
  });
  assert.equal(verifierThrows.length, 0, 'verifier errors must not produce cards');
});

test('real federated peer server: get_task via MCP and signed /federation/task-file transfer with path & auth guards', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p49-e2e-'));
  const peerDir = path.join(tmp, 'peer');
  const wsDir = path.join(peerDir, 'ws');
  await fsp.mkdir(wsDir, { recursive: true });
  await fsp.writeFile(path.join(wsDir, 'match3.html'), '<html><body>P2P_GAME_OK</body></html>', 'utf8');
  await fsp.writeFile(path.join(peerDir, 'outside-secret.txt'), 'SHOULD_NOT_LEAK', 'utf8');

  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(peerDir, 'runs');
  const store = new StateStore(path.join(peerDir, 'state.sqlite'), runsDir);
  const peerDisp = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          runsDir,
          workspacesDir: path.join(peerDir, 'workspaces'),
          userRolesDir: path.join(peerDir, 'user-roles'),
          mcpServersFile: path.join(peerDir, 'mcp_servers.yaml'),
          workersFile: path.join(peerDir, 'workers.yaml'),
          nodesFile: path.join(peerDir, 'nodes.yaml'),
          gatewayFile: path.join(peerDir, 'gateway.yaml'),
          sqliteDb: path.join(peerDir, 'state.sqlite'),
        },
        security: { ...baseCfg.security, allowedWorkspaces: [wsDir] },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(peerDir, 'nodes.yaml'), { localNodeId: 'peer-node-1' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );

  let peerSrv: KestrelDockRemoteServer | null = null;
  try {
    await peerDisp.init({ recoverOrphaned: false });
    peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1', port: 0, nodeId: 'peer-node-1', allowedWorkspaces: [wsDir],
    });
    const peerInfo = await peerSrv.start();
    const peerToken = peerSrv.authStore.getEffectiveMasterToken();

    store.createTask({
      runId: 'run_peer_task1', role: 'kimi_code_writer', task: 'build game', requestJson: '{}', batchId: null,
      affinityKey: 'a', priority: 0, maxRetries: 0, timeoutSeconds: 600, sourceWorkspace: wsDir,
    });
    store.transitionStatus('run_peer_task1', 'succeeded', { summary: '游戏已生成 `match3.html`，可直接打开运行。' });

    const fed = new NodeFederationManager(path.join(tmp, 'hub-nodes.yaml'), { localNodeId: 'mac-m5' });
    await fed.saveNode({ id: 'peer-node-1', url: peerInfo.url, token: peerToken, trust_zone: 'private_lan', allow_private_http: true });

    // 1. Remote get_task over MCP returns summary
    const remoteTask = await fed.callRemoteMcpTool<{ status: string; summary: string }>('peer-node-1', 'get_task', { run_id: 'run_peer_task1', verbose: true });
    assert.equal(remoteTask.status, 'succeeded');
    assert.ok(remoteTask.summary.includes('match3.html'));

    // 2. Authenticated workspace file proxy returns exact bytes + CSP headers
    const fetched = await fed.fetchRemoteTaskFile({ nodeId: 'peer-node-1', remoteRunId: 'run_peer_task1', kind: 'workspace', path: 'match3.html', inline: true });
    assert.equal(fetched.status, 200);
    assert.ok(fetched.body.toString('utf8').includes('P2P_GAME_OK'));
    assert.ok(fetched.headers['content-type']?.includes('text/html'));
    assert.ok(fetched.headers['content-security-policy']?.includes('sandbox'));

    // 2b. Federated attachment cards verified against real remote workspace: only match3.html card, not mentioned tetris.html
    const fedRunId = encodeFederatedRunId('peer-node-1', 'run_peer_task1');
    const cards = await buildFederatedTaskFileAttachments({
      runId: fedRunId,
      summary: '已在工作区生成 `match3.html`，群里讨论的 `tetris.html` 不是本任务产出。',
      verifyWorkspaceFile: async (relPath) => {
        try {
          const r = await fed.fetchRemoteTaskFile({ nodeId: 'peer-node-1', remoteRunId: 'run_peer_task1', kind: 'workspace', path: relPath, inline: true });
          return { ok: true, sizeBytes: r.body.byteLength };
        } catch {
          return { ok: false };
        }
      },
    });
    assert.deepEqual(cards.map((c) => c.name), ['match3.html']);
    assert.ok(cards[0]!.previewUrl?.startsWith(`/api/tasks/${encodeURIComponent(fedRunId)}/workspace-file/download?path=`));

    // 3. Path traversal outside workspace rejected
    await assert.rejects(
      () => fed.fetchRemoteTaskFile({ nodeId: 'peer-node-1', remoteRunId: 'run_peer_task1', kind: 'workspace', path: '../outside-secret.txt' }),
      /unavailable|HTTP/i,
    );

    // 4. Unauthenticated direct hit to peer endpoint returns 401/403 (not file bytes)
    const unauth = await fetch(`${peerInfo.url}/federation/task-file?run_id=run_peer_task1&kind=workspace&path=match3.html`);
    assert.ok(unauth.status === 401 || unauth.status === 403, `unauthenticated request must be rejected, got ${unauth.status}`);
    await unauth.body?.cancel();

    await peerSrv.close();
    peerSrv = null;
    peerDisp.shutdown();
  } finally {
    if (peerSrv) await peerSrv.close().catch(() => {});
    try { peerDisp.shutdown(); } catch { /* ignore */ }
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('AgentTeamService group startGroupTurn persists member nodeId and passes auto target_node into task dispatch', async () => {
  const { AgentTeamService } = await import('../../dispatcher/core/agent-team-service.js');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p49-auto-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  const seenTargetNodes: Array<unknown> = [];
  const svc = new AgentTeamService({
    stateStore: store,
    completeText: async ({ prompt }: { prompt: string }) => {
      if (prompt.includes('严格只输出')) return '{"action":"delegate","assignments":[{"memberKey":"m1","subTask":"做s1","dependsOn":[]}]}';
      if (prompt.includes('调度验收')) return '{"verdicts":[{"memberKey":"m1","approved":true}]}';
      return '跨节点总结完成';
    },
    dispatchTask: async (req: Record<string, unknown>) => {
      seenTargetNodes.push((req as Record<string, unknown>)['target_node']);
      return { run_id: 'run_auto_local', role: 'r', status: 'succeeded', summary: 's1 done' } as never;
    },
    getTaskAsync: async () => ({ run_id: 'run_auto_local', role: 'r', status: 'succeeded', summary: 's1 done' }) as never,
    resolveAgentTarget: (id: string) => ({ roleId: 'general/researcher', agentId: id }),
    defaultWorkspace: () => dir,
  });
  try {
    svc.createTeam({ teamId: 'team_p49_auto', name: '跨节点auto测试', members: [{ memberId: 'm1', roleId: 'general/researcher', agentId: 'a1' } as never] });
    const started = svc.startGroupTurn({
      teamId: 'team_p49_auto',
      message: '跨节点任务',
      members: [{ memberKey: 'm1', agentId: 'a1', roleId: 'general/researcher', label: 'M1', isCoordinator: true, nodeId: 'auto' }],
    });
    for (let i = 0; i < 200; i++) {
      if (store.getGroupTurn(started.turnId)?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(store.getGroupTurn(started.turnId)!.status, 'succeeded');
    assert.ok(seenTargetNodes.includes('auto'), `expected target_node='auto' in dispatch request, got ${JSON.stringify(seenTargetNodes)}`);
    assert.equal(svc.getGroupConfig(started.threadId).members[0]!.nodeId, 'auto');
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
