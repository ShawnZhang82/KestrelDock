import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GoldenEvalStore } from '../../dispatcher/core/golden-eval-harness.js';
import { distillThreadToWorkflowDraft } from '../../dispatcher/core/agent-workflow-distiller.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { extractWorkspaceCitations, runDeliverableVerification } from '../../dispatcher/core/deliverable-verifiers.js';
import { computeReworkCostLedger } from '../../dispatcher/core/trace-cost-analytics.js';
import { StateStore, type AgentChatMessageRecord } from '../../dispatcher/core/state-store.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = process.cwd();

function makeMsg(
  id: number,
  partial: Partial<AgentChatMessageRecord> & { senderRole: AgentChatMessageRecord['senderRole']; content: string },
): AgentChatMessageRecord {
  return {
    id,
    threadId: 'cht_bug_hardening',
    targetKind: 'team',
    targetId: 'team_alpha',
    title: null,
    senderRole: partial.senderRole,
    senderLabel: partial.senderLabel ?? partial.senderRole,
    content: partial.content,
    metadata: partial.metadata ?? {},
    tenantId: null,
    createdAt: new Date(1_700_000_000_000 + id * 1000).toISOString(),
  };
}

test('BUG-099: GoldenEvalStore strictly isolates platform and tenant eval suites against cross-tenant reads and path traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug099-'));
  try {
    const platformStore = new GoldenEvalStore(tmp, undefined);
    const tenantA = new GoldenEvalStore(tmp, 'tenant-alpha');
    const tenantB = new GoldenEvalStore(tmp, 'tenant-beta');
    const hostileTenant = new GoldenEvalStore(tmp, '../escape/../../etc');

    platformStore.saveSuite({
      schemaVersion: 1,
      suiteId: 'shared_name',
      name: 'Platform Secret Suite',
      description: '',
      cases: [],
    });
    tenantA.saveSuite({
      schemaVersion: 1,
      suiteId: 'shared_name',
      name: 'Tenant A Suite',
      description: '',
      cases: [],
    });
    hostileTenant.saveSuite({
      schemaVersion: 1,
      suiteId: 'hostile_suite',
      name: 'Hostile Tenant Suite',
      description: '',
      cases: [],
    });

    assert.equal(platformStore.listSuites().length, 1);
    assert.equal(platformStore.getSuite('shared_name')?.name, 'Platform Secret Suite');
    assert.equal(tenantA.listSuites().length, 1);
    assert.equal(tenantA.getSuite('shared_name')?.name, 'Tenant A Suite');
    assert.equal(tenantB.listSuites().length, 0);
    assert.equal(tenantB.getSuite('shared_name'), null);

    // Hostile tenant directory must stay strictly under <tmp>/evals/tenants/
    const tenantsDir = path.join(tmp, 'evals', 'tenants');
    assert.ok(fs.existsSync(tenantsDir));
    const entries = fs.readdirSync(tenantsDir);
    assert.ok(entries.some((e) => e.startsWith('t_')));
    assert.equal(hostileTenant.getSuite('hostile_suite')?.name, 'Hostile Tenant Suite');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-100: distillThreadToWorkflowDraft outputs schema-valid DAG passing ProWorkflowPlatformEngine.validateDefinition', () => {
  const engine = new ProWorkflowPlatformEngine();
  const messages: AgentChatMessageRecord[] = [
    makeMsg(1, { senderRole: 'user', content: '分析代码并产出报告' }),
    makeMsg(2, {
      senderRole: 'assistant',
      content: '计划',
      metadata: {
        stage: 'plan',
        plan: [
          { memberKey: 'm_a', subTask: '调研模块', expectedDeliverable: '要点', dependsOn: ['m_b'] },
          { memberKey: 'm_b', subTask: '编写报告', expectedDeliverable: 'report.md', dependsOn: ['m_a'] },
          { memberKey: 'm_b', subTask: '重复成员键测试', expectedDeliverable: 'extra.md', dependsOn: [] },
        ],
      },
    }),
    makeMsg(3, {
      senderRole: 'assistant',
      content: '完成',
      metadata: {
        stage: 'summary',
        deliverableVerification: { ok: true, blockingCount: 0, findingCount: 0 },
        files: [{ name: 'report.md', relativePath: 'report.md', downloadUrl: '/x' }],
      },
    }),
  ];

  const distilled = distillThreadToWorkflowDraft({
    threadId: 'cht_123',
    workflowId: '999_invalid_leading_digit_' + 'x'.repeat(80),
    messages,
    groupMembers: [
      {
        threadId: 'cht_123',
        memberKey: 'm_a',
        agentId: 'scout-agent',
        roleId: 'general/researcher',
        label: '调研员',
        responsibility: null,
        workerRef: null,
        nodeId: null,
        remoteAgentId: null,
        isCoordinator: true,
        sortOrder: 0,
      },
      {
        threadId: 'cht_123',
        memberKey: 'm_b',
        agentId: null,
        roleId: 'coding/writer',
        label: '开发者',
        responsibility: null,
        workerRef: null,
        nodeId: null,
        remoteAgentId: null,
        isCoordinator: false,
        sortOrder: 1,
      },
    ],
  });

  assert.match(distilled.workflowId, /^[a-z][a-z0-9._:-]{0,63}$/);
  // Agent node with agentId must NOT also set roleId
  const mANode = distilled.draft.nodes.find((n) => n.agentId === 'scout-agent');
  assert.ok(mANode);
  assert.equal(mANode.roleId, undefined);
  // Quality gate must have non-empty validator IDs and valid policy
  const gateNode = distilled.draft.nodes.find((n) => n.kind === 'quality_gate');
  assert.ok(gateNode);
  assert.ok((gateNode.qualityGateValidatorIds?.length ?? 0) >= 1);

  const validation = engine.validateDefinition(distilled.draft);
  assert.equal(validation.ok, true, `Expected valid workflow draft, got issues: ${JSON.stringify(validation.issues)}`);
  assert.equal(validation.issues.length, 0);
});

test('BUG-102: extractWorkspaceCitations and runDeliverableVerification tolerate unescaped percent signs in file:// URLs', () => {
  const report = '完成进度 100%，详见 file:///tmp/progress_100%_final.html 和 file:///tmp/a%ZZb.md。';
  assert.doesNotThrow(() => extractWorkspaceCitations(report));
  const citations = extractWorkspaceCitations(report);
  assert.equal(citations.length, 2);
  const res = runDeliverableVerification({ reportText: report, workspaceDir: null });
  assert.equal(res.ok, true);
});

test('BUG-103 & BUG-109: federation SSE returns 400 on malformed runId and client parses CRLF SSE frames', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug103-'));
  const peerRunsDir = path.join(tmp, 'runs');
  const store = new StateStore(path.join(peerRunsDir, 'state.sqlite'), peerRunsDir);
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const peerDispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmp,
          runsDir: peerRunsDir,
          workspacesDir: path.join(tmp, 'workspaces'),
          projectsDir: path.join(tmp, 'projects'),
          outputsDir: path.join(tmp, 'outputs'),
          sqliteDb: path.join(peerRunsDir, 'state.sqlite'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(tmp, 'mcp_servers.yaml'),
          workersFile: path.join(tmp, 'workers.yaml'),
          nodesFile: path.join(tmp, 'nodes.yaml'),
          gatewayFile: path.join(tmp, 'gateway.yaml'),
        },
        security: {
          ...baseCfg.security,
          allowedWorkspaces: [tmp],
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'peer-103' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  let peerServer: KestrelDockRemoteServer | null = null;

  // Also spin up a tiny CRLF SSE mock server for BUG-109
  const crlfServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('event: snapshot\r\ndata: {"status":"running"}\r\n\r\n');
    res.write('event: done\r\ndata: {"status":"succeeded"}\r\n\r\n');
    res.end();
  });
  await new Promise<void>((resolve) => crlfServer.listen(0, '127.0.0.1', () => resolve()));

  try {
    await peerDispatcher.init({ recoverOrphaned: false });
    peerServer = new KestrelDockRemoteServer(peerDispatcher, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'peer-103',
      allowedWorkspaces: [tmp],
    });
    const peerInfo = await peerServer.start();
    const peerMasterToken = peerServer.authStore.getEffectiveMasterToken();
    const badResp = await fetch(`http://127.0.0.1:${peerInfo.port}/federation/tasks/%E0%A4%A/stream`, {
      headers: { Authorization: `Bearer ${peerMasterToken}` },
    });
    assert.equal(badResp.status, 400);

    const crlfPort = (crlfServer.address() as AddressInfo).port;
    const fed = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-local' });
    await fed.saveNode({
      id: 'crlf-peer',
      url: `http://127.0.0.1:${crlfPort}/mcp`,
      token: 'tok-crlf-1234567890',
      enabled: true,
      allow_private_http: true,
      trust_zone: 'private_lan',
      readonly_only: false,
      priority: 1,
      timeout_seconds: 10,
      tags: [],
    });
    const frames: Array<{ event: string; data: unknown }> = [];
    const streamRes = await fed.subscribeRemoteTaskStream({
      nodeId: 'crlf-peer',
      remoteRunId: 'run_crlf',
      timeoutMs: 5000,
      onFrame: (f) => frames.push(f),
    });
    assert.equal(streamRes.completed, true);
    assert.equal(streamRes.finalStatus, 'succeeded');
    assert.equal(frames.length, 2);
  } finally {
    if (peerServer) await peerServer.close();
    await new Promise<void>((resolve) => crlfServer.close(() => resolve()));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-104: FTS5 memory cleans expired rows and backfills legacy pre-FTS entries automatically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug104-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    store.putAgentMemoryEntry({
      namespace: 'agent:fts-hygiene',
      entryKey: 'temp_ephemeral',
      kind: 'episodic',
      value: { note: 'expiring banana token' },
      summary: 'expiring banana',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const pruned = store.pruneExpiredAgentMemory('2026-01-01T00:00:00.000Z');
    assert.equal(pruned, 1);

    // Inspect raw FTS table directly to verify zero orphaned rows remain
    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    const ftsRemaining = db
      .prepare("SELECT COUNT(*) AS cnt FROM agent_memory_fts WHERE namespace = 'agent:fts-hygiene'")
      .get() as { cnt: number };
    assert.equal(Number(ftsRemaining.cnt), 0);

    // Simulate a legacy row inserted prior to FTS5 upgrade (present in entries, absent in FTS)
    db.prepare(
      `INSERT INTO agent_memory_entries (
        tenant_scope, namespace, entry_key, kind, status, value_json, summary, tenant_id, updated_at, expires_at
      ) VALUES ('', 'agent:fts-hygiene', 'legacy_key', 'semantic', 'active', '{"fact":"quantum_legacy_fact"}', 'quantum legacy summary', NULL, '2025-01-01T00:00:00.000Z', NULL)`,
    ).run();
    // Add one new row so FTS5 has data and wouldn't accidentally fall back to lexical if backfill was missing
    store.putAgentMemoryEntry({
      namespace: 'agent:fts-hygiene',
      entryKey: 'fresh_key',
      kind: 'semantic',
      value: { fact: 'fresh_other_fact' },
      summary: 'fresh summary',
    });

    const hits = store.searchAgentMemory('agent:fts-hygiene', { query: 'quantum_legacy_fact', limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.entry.entryKey, 'legacy_key');
    assert.equal(hits[0]!.matchSource, 'fts5');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-105 & BUG-106: multi-turn ledger sums turnBudget tokens across turns and steerTurn preserves team targetId', async () => {
  // BUG-105: Multi-turn token summation
  const multiTurnMsgs: AgentChatMessageRecord[] = [
    makeMsg(1, { senderRole: 'assistant', content: 'Turn 1', metadata: { groupTurnId: 'gt_1', stage: 'summary', turnBudget: { tokensUsed: 12000, earlyStopped: false } } }),
    makeMsg(2, { senderRole: 'assistant', content: 'Turn 2', metadata: { groupTurnId: 'gt_2', stage: 'summary', turnBudget: { tokensUsed: 8000, earlyStopped: true } } }),
  ];
  const ledger = computeReworkCostLedger({ threadId: 'cht_bug_hardening', messages: multiTurnMsgs });
  assert.equal(ledger.totalTokens, 20000);
  assert.equal(ledger.earlyStoppedTurns, 1);

  // BUG-106: steerTurn preserves team targetId instead of overwriting with threadId
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug106-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const threadId = 'cht_steer_target';
    const teamId = 'team_real_id';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'coord', roleId: 'general/researcher', label: '协调者', isCoordinator: true },
        { memberKey: 'm1', roleId: 'general/researcher', label: '执行者', isCoordinator: false },
      ],
      policy: 'smart_host',
    });
    const turn = store.createGroupTurn({
      threadId,
      prompt: '执行任务',
      mentionMemberIds: [],
      mode: 'host_plan',
      tenantId: null,
    });

    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'plan') {
          orch.steerTurn(turn.turnId, '优先保留原有接口');
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'direct',
              directReply: '已完成并保留原有接口',
              assignments: [],
            }),
          };
        }
        return { taskRunId: null, status: 'succeeded', summary: 'done' };
      },
    });

    await orch.runTurn(turn.turnId, { targetId: teamId, workspace: tmp, tenantId: null });

    const msgs = store.listChatMessages(threadId, { limit: 50 });
    const steerMsg = msgs.find((m) => (m.metadata as Record<string, unknown>)['stage'] === 'steering');
    assert.ok(steerMsg);
    assert.equal(steerMsg.targetId, teamId);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-101, BUG-107, BUG-108 & BUG-100 UI: source regression guards', () => {
  const root = process.cwd();
  const fedSrc = fs.readFileSync(path.join(root, 'dispatcher/core/node-federation.ts'), 'utf8');
  const rawErrBlock = fedSrc.slice(fedSrc.indexOf('if (raw.isError)'), fedSrc.indexOf('if (trackQuality) {', fedSrc.indexOf('if (raw.isError)')));
  assert.ok(!rawErrBlock.includes('qualityLedger.recordOutcome'), 'BUG-101: raw.isError block must not double-record quality failure');

  const plannerSrc = fs.readFileSync(path.join(root, 'dispatcher/core/dispatcher/execution/dispatch-planner.ts'), 'utf8');
  assert.ok(plannerSrc.includes("if (fallback.target === 'local')") && plannerSrc.includes('executeLocalPlannedDispatch'), 'BUG-107: failover must support local fallback');

  const modalSrc = fs.readFileSync(path.join(root, 'web/src/features/work/TaskDetailModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('.sort((a, b) => a.tsMs - b.tsMs)'), 'BUG-108: TaskDetailModal timeline points must be sorted');

  const appSrc = fs.readFileSync(path.join(root, 'web/src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('res.savedDraft?.error'), 'BUG-100 UI: App.tsx must surface savedDraft.error on failure');
});
