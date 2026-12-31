import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { distillThreadToWorkflowDraft } from '../../dispatcher/core/agent-workflow-distiller.js';
import { NodeQualityLedger } from '../../dispatcher/core/federation-quality-routing.js';
import { GoldenEvalStore } from '../../dispatcher/core/golden-eval-harness.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { encodeFederatedRunId } from '../../dispatcher/core/node-federation.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { handleP55EvalDistillRoutes } from '../../dispatcher/web/routes/p55-eval-distill.js';
import { handleTasksTracesRoutes } from '../../dispatcher/web/routes/tasks-traces.js';

function makeMockReqRes(method: string, bodyObj?: unknown): {
  req: IncomingMessage;
  res: ServerResponse;
  getResult: () => { status: number; json: Record<string, unknown> };
} {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as IncomingMessage;
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(data?: string | Buffer) {
      if (data) chunks.push(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    },
  } as unknown as ServerResponse;
  return {
    req,
    res,
    getResult: () => ({
      status,
      json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
    }),
  };
}

test('BUG-111: /review, /approve, /reject enforce getAuthorizedTask and /tasks/:runId + /events support federated runs', async () => {
  let reviewCalled = false;
  let approveCalled = false;
  let rejectCalled = false;
  const fedRunId = encodeFederatedRunId('tokyo-vps', 'run_fed_111');
  let eventsAuditTenant: string | undefined;

  const fakeDispatcher = {
    requestReviewForWriter: async () => { reviewCalled = true; return { run_id: 'rev' }; },
    approveAndMerge: async () => { approveCalled = true; return { applied: true }; },
    rejectPatch: async () => { rejectCalled = true; return { status: 'rejected' }; },
    getTaskAsync: async (rid: string) =>
      rid === fedRunId
        ? { run_id: fedRunId, status: 'succeeded', audit_context: { tenantId: 'tenant_a' } }
        : null,
    getTaskEvents: async (rid: string, _limit?: number, _after?: number, audit?: { tenantId?: string }) => {
      eventsAuditTenant = audit?.tenantId;
      return rid === fedRunId
        ? { run_id: fedRunId, node_id: 'tokyo-vps', events: [{ id: 1, ts: '2026-12-31T00:00:00.000Z', eventType: 'task_dispatched', payload: {} }], next_after_id: 1, has_more: false }
        : null;
    },
    stateStore: { getEvents: () => [] },
  };
  const fakeAuth = {
    getAuthorizedTask: () => null,
  };

  const tenantBPrincipal = { platformWide: false, tenantId: 'tenant_b', clientId: 'c_b', scopes: ['*'] };
  for (const suffix of ['review', 'approve', 'reject'] as const) {
    const io = makeMockReqRes('POST', { note: 'hijack' });
    const handled = await handleTasksTracesRoutes({
      req: io.req,
      res: io.res,
      method: 'POST',
      pathname: `/api/tasks/run_tenant_a/${suffix}`,
      url: new URL(`http://127.0.0.1/api/tasks/run_tenant_a/${suffix}`),
      apiPrincipal: tenantBPrincipal,
      dispatcher: fakeDispatcher,
      auth: fakeAuth,
    } as never);
    assert.equal(handled, true);
    assert.equal(io.getResult().status, 404, `/${suffix} must 404 when unauthorized`);
  }
  assert.equal(reviewCalled, false);
  assert.equal(approveCalled, false);
  assert.equal(rejectCalled, false);

  // Tenant B blocked on federated /events & /tasks/:runId
  const fedBlockedIo = makeMockReqRes('GET');
  await handleTasksTracesRoutes({
    req: fedBlockedIo.req,
    res: fedBlockedIo.res,
    method: 'GET',
    pathname: `/api/tasks/${encodeURIComponent(fedRunId)}/events`,
    url: new URL(`http://127.0.0.1/api/tasks/${encodeURIComponent(fedRunId)}/events`),
    apiPrincipal: tenantBPrincipal,
    dispatcher: fakeDispatcher,
    auth: fakeAuth,
  } as never);
  assert.equal(fedBlockedIo.getResult().status, 404);

  // Tenant A succeeds on federated /events and /tasks/:runId
  const tenantAPrincipal = { platformWide: false, tenantId: 'tenant_a', clientId: 'c_a', scopes: ['*'] };
  const fedEventsIo = makeMockReqRes('GET');
  await handleTasksTracesRoutes({
    req: fedEventsIo.req,
    res: fedEventsIo.res,
    method: 'GET',
    pathname: `/api/tasks/${encodeURIComponent(fedRunId)}/events`,
    url: new URL(`http://127.0.0.1/api/tasks/${encodeURIComponent(fedRunId)}/events`),
    apiPrincipal: tenantAPrincipal,
    dispatcher: fakeDispatcher,
    auth: fakeAuth,
  } as never);
  assert.equal(fedEventsIo.getResult().status, 200);
  assert.equal(eventsAuditTenant, 'tenant_a');

  const fedTaskIo = makeMockReqRes('GET');
  await handleTasksTracesRoutes({
    req: fedTaskIo.req,
    res: fedTaskIo.res,
    method: 'GET',
    pathname: `/api/tasks/${encodeURIComponent(fedRunId)}`,
    url: new URL(`http://127.0.0.1/api/tasks/${encodeURIComponent(fedRunId)}`),
    apiPrincipal: tenantAPrincipal,
    dispatcher: fakeDispatcher,
    auth: fakeAuth,
  } as never);
  assert.equal(fedTaskIo.getResult().status, 200);
  assert.equal((fedTaskIo.getResult().json['task'] as { run_id: string }).run_id, fedRunId);
});

test('BUG-112 & BUG-113 & BUG-115: Eval workspaceFixture allowlist guard, bad suiteId 400, strict timeline principal guard, and team token summing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug112-'));
  const allowedWs = path.join(tmp, 'allowed_ws');
  const forbiddenWs = path.join(tmp, 'secret_dir');
  fs.mkdirSync(allowedWs, { recursive: true });
  fs.mkdirSync(forbiddenWs, { recursive: true });
  fs.writeFileSync(path.join(forbiddenWs, 'secret.ts'), 'export const SECRET = 1;\n', 'utf8');

  try {
    const taskMetricsByRunId: Record<string, { metricsJson: string }> = {
      run_m1: { metricsJson: JSON.stringify({ promptTokens: 400, completionTokens: 250 }) },
      run_m2: { metricsJson: JSON.stringify({ totalTokens: 350 }) },
    };

    const fakeDispatcher = {
      config: {
        paths: {
          userDataDir: tmp,
          workspacesDir: allowedWs,
          projectsDir: allowedWs,
          outputsDir: allowedWs,
        },
        security: {
          allowedWorkspaces: [allowedWs],
        },
      },
      stateStore: {
        getTask: (rid: string) => taskMetricsByRunId[rid] ?? null,
        getEvents: () => [],
      },
      agentTeams: {
        runTeamTask: async (teamId: string) => ({
          status: 'succeeded',
          results: {
            [teamId]: {
              finalSummary: '团队最终报告通过',
              memberResults: [
                { memberId: 'm1', label: 'M1', agentId: null, roleId: 'general/researcher', responsibility: null, taskRunId: 'run_m1', status: 'succeeded', summary: 'ok', output: null, durationMs: 10 },
                { memberId: 'm2', label: 'M2', agentId: null, roleId: 'coding/reviewer', responsibility: null, taskRunId: 'run_m2', status: 'succeeded', summary: 'ok', output: null, durationMs: 10 },
              ],
            },
          },
        }),
      },
      getTaskAsync: async () => ({
        run_id: 'run_m1',
        status: 'succeeded',
        created_at: '2026-12-31T00:00:00.000Z',
        finished_at: '2026-12-31T00:00:02.000Z',
        audit_context: { tenantId: 'tenant_x' },
      }),
      getTaskEvents: async () => ({ events: [] }),
    };

    const platformPrincipal = { platformWide: true, clientId: 'admin', scopes: ['*'] };

    // BUG-112a: POST /api/evals/suites blocks disallowed workspaceFixture with 403
    const badSaveIo = makeMockReqRes('POST', {
      schemaVersion: 1,
      suiteId: 'forbidden_suite',
      name: 'Forbidden',
      cases: [
        {
          caseId: 'c_bad',
          title: 'Probe secret dir',
          prompt: 'read secret.ts',
          targetKind: 'agent',
          targetId: 'general-assistant',
          workspaceFixture: forbiddenWs,
        },
      ],
    });
    await handleP55EvalDistillRoutes({
      req: badSaveIo.req,
      res: badSaveIo.res,
      method: 'POST',
      pathname: '/api/evals/suites',
      url: new URL('http://127.0.0.1/api/evals/suites'),
      apiPrincipal: platformPrincipal,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(badSaveIo.getResult().status, 403);
    assert.equal((badSaveIo.getResult().json['error'] as { code: string }).code, 'workspace_not_allowed');

    // BUG-112b: Even if a suite file on disk already had a disallowed workspaceFixture,
    // running it must reject before probing disk (workspaceDir stays null so verifier doesn't inspect secret_dir).
    const evalStore = new GoldenEvalStore(tmp, undefined);
    evalStore.saveSuite({
      schemaVersion: 1,
      suiteId: 'disk_probe',
      name: 'Disk Probe',
      cases: [
        {
          caseId: 'c_probe',
          title: 'Probe',
          prompt: 'Cite `secret.ts:1`',
          targetKind: 'agent',
          targetId: 'general-assistant',
          workspaceFixture: forbiddenWs,
        },
      ],
    });
    const probeRunIo = makeMockReqRes('POST', { label: 'probe' });
    await handleP55EvalDistillRoutes({
      req: probeRunIo.req,
      res: probeRunIo.res,
      method: 'POST',
      pathname: '/api/evals/suites/disk_probe/run',
      url: new URL('http://127.0.0.1/api/evals/suites/disk_probe/run'),
      apiPrincipal: platformPrincipal,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(probeRunIo.getResult().status, 200);
    const probeReport = probeRunIo.getResult().json['report'] as { results: Array<{ passed: boolean; failures: string[]; verification?: { passedChecks: string[] } }> };
    assert.equal(probeReport.results[0]!.passed, false);
    assert.ok(probeReport.results[0]!.failures.some((f) => f.includes('status_not_succeeded:failed')));
    assert.ok(!probeReport.results[0]!.verification?.passedChecks.some((c) => c.startsWith('verified_citations:')));

    // BUG-113a: Invalid suiteId on /run returns 400 instead of unhandled throw
    const badIdIo = makeMockReqRes('POST', {});
    await handleP55EvalDistillRoutes({
      req: badIdIo.req,
      res: badIdIo.res,
      method: 'POST',
      pathname: '/api/evals/suites/bad!suite/run',
      url: new URL('http://127.0.0.1/api/evals/suites/bad!suite/run'),
      apiPrincipal: platformPrincipal,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(badIdIo.getResult().status, 400);
    assert.equal((badIdIo.getResult().json['error'] as { code: string }).code, 'invalid_eval_suite_id');

    // BUG-113b: Non-platform principal missing tenantId cannot read /api/tasks/:runId/timeline
    const badTenantPrincipal = { platformWide: false, tenantId: undefined, clientId: 'broken', scopes: ['*'] };
    const tlIo = makeMockReqRes('GET');
    await handleP55EvalDistillRoutes({
      req: tlIo.req,
      res: tlIo.res,
      method: 'GET',
      pathname: '/api/tasks/run_m1/timeline',
      url: new URL('http://127.0.0.1/api/tasks/run_m1/timeline'),
      apiPrincipal: badTenantPrincipal,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(tlIo.getResult().status, 404);

    // BUG-115: Team eval run sums member tokens (650 + 350 = 1000) and enforces maxTokens
    evalStore.saveSuite({
      schemaVersion: 1,
      suiteId: 'team_tokens',
      name: 'Team Tokens',
      cases: [
        {
          caseId: 'c_tok',
          title: 'Team token budget',
          prompt: '产出报告',
          targetKind: 'team',
          targetId: 'team_alpha',
          assertions: { mustContain: ['团队最终报告'], maxTokens: 900, deterministicVerify: false },
        },
      ],
    });
    const tokIo = makeMockReqRes('POST', { label: 'tok_check' });
    await handleP55EvalDistillRoutes({
      req: tokIo.req,
      res: tokIo.res,
      method: 'POST',
      pathname: '/api/evals/suites/team_tokens/run',
      url: new URL('http://127.0.0.1/api/evals/suites/team_tokens/run'),
      apiPrincipal: platformPrincipal,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(tokIo.getResult().status, 200);
    const tokReport = tokIo.getResult().json['report'] as { avgTokens: number; results: Array<{ tokensUsed: number; passed: boolean; failures: string[] }> };
    assert.equal(tokReport.avgTokens, 1000);
    assert.equal(tokReport.results[0]!.tokensUsed, 1000);
    assert.equal(tokReport.results[0]!.passed, false);
    assert.ok(tokReport.results[0]!.failures.some((f) => f.includes('tokens_exceeded:1000>900')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-114: Federated rework re-pulls updated remote HTML before v2 verification and snapshots fixed output', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug114-'));
  const wsDir = path.join(tmp, 'group-ws');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    const store = new StateStore(path.join(tmp, 'state.db'), path.join(tmp, 'runs'));
    const threadId = 'chat_bug114';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'coord', agentId: null, roleId: 'general/researcher', label: '协调者', responsibility: '协调', isCoordinator: true },
        { memberKey: 'remote_dev', agentId: null, roleId: 'coding/writer', label: '远端开发', responsibility: '编写动画', nodeId: 'tokyo-vps', remoteAgentId: 'remote_coder' },
      ],
      policy: 'all_discuss',
    });
    store.appendChatMessage({
      threadId,
      senderRole: 'user',
      targetKind: 'team',
      targetId: 'team_bug114',
      content: '做一个动态 SVG 动画网页 anim.html',
      tenantId: null,
    });
    fs.writeFileSync(path.join(wsDir, 'plan.md'), '# 动画方案\n动态展示行星轨迹', 'utf8');
    store.setThreadArtifact(threadId, { path: 'plan.md', version: 1, stage: 'discussion', workspaceDir: wsDir }, null);

    const fedExecId = encodeFederatedRunId('tokyo-vps', 'run_exec_v1');
    const fedReworkId = encodeFederatedRunId('tokyo-vps', 'run_rework_v2');
    const fetchedRuns: string[] = [];

    const orchestrator = new GroupChatOrchestrator({
      stateStore: store,
      fetchRemoteWorkspaceFile: async ({ remoteRunId }) => {
        fetchedRuns.push(remoteRunId);
        if (remoteRunId === 'run_exec_v1') {
          return { body: Buffer.from('<!doctype html><html><body>BROKEN_V1</body></html>', 'utf8') };
        }
        return { body: Buffer.from('<!doctype html><html><body><svg id="fixed-v2"></svg></body></html>', 'utf8') };
      },
      verifyHtmlArtifact: async (absPath) => {
        const html = fs.readFileSync(absPath, 'utf8');
        const fixed = html.includes('fixed-v2');
        return {
          ok: fixed,
          hasCanvasOrSvg: fixed,
          motionDetected: fixed,
          blankPage: false,
          horizontalOverflow: false,
          pageErrors: fixed ? [] : ['ReferenceError: anim is not defined'],
          details: fixed ? 'fixed-v2 ok' : 'broken v1',
        };
      },
      runMember: async ({ purpose }) => {
        if (purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              directReply: '分派远端开发',
              targetFileName: 'anim.html',
              assignments: [{ memberKey: 'remote_dev', subTask: '制作 anim.html', expectedDeliverable: 'anim.html', dependsOn: [] }],
            }),
          };
        }
        if (purpose === 'execute') {
          return {
            taskRunId: fedExecId,
            status: 'succeeded',
            summary: '已在远端生成 anim.html',
            files: [{ name: 'anim.html', relativePath: 'anim.html', sizeBytes: 50, mimeType: 'text/html', downloadUrl: `/api/tasks/${fedExecId}/workspace-file/download?path=anim.html`, source: 'workspace' as const, runId: fedExecId }],
          };
        }
        if (purpose === 'rework') {
          return {
            taskRunId: fedReworkId,
            status: 'succeeded',
            summary: '已在远端修复 anim.html',
            files: [{ name: 'anim.html', relativePath: 'anim.html', sizeBytes: 70, mimeType: 'text/html', downloadUrl: `/api/tasks/${fedReworkId}/workspace-file/download?path=anim.html`, source: 'workspace' as const, runId: fedReworkId }],
          };
        }
        return { taskRunId: null, status: 'succeeded', summary: '交付完成。' };
      },
    });

    const turn = store.createGroupTurn({
      threadId,
      prompt: '直接按方案交付 anim.html',
      mentionMemberIds: [],
      mode: 'all_discuss',
      tenantId: null,
    });
    await orchestrator.runTurn(turn.turnId, {
      targetId: 'team_bug114',
      discussionRounds: 1,
      artifactWorkspaceDir: wsDir,
    });

    assert.deepEqual(fetchedRuns, ['run_exec_v1', 'run_rework_v2'], 'Must pull both initial remote artifact and reworked remote artifact');
    const finalHtml = fs.readFileSync(path.join(wsDir, 'anim.html'), 'utf8');
    assert.ok(finalHtml.includes('fixed-v2'), 'Hub workspace must hold the reworked remote HTML');

    const msgs = store.listChatMessages(threadId, { limit: 30 });
    const summaryMsg = [...msgs].reverse().find((m) => m.metadata?.['stage'] === 'summary');
    const delivVerif = summaryMsg?.metadata?.['deliverableVerification'] as { ok?: boolean; reworked?: boolean } | undefined;
    assert.equal(delivVerif?.reworked, true);
    assert.equal(delivVerif?.ok, true, 'v2 verification must pass after re-pulling reworked remote HTML');
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-116, BUG-117 & BUG-119: Single-agent distill preserves agentId, role circuit triggers callback, and proposed rules deduplicate without downgrading active', () => {
  // BUG-116: Single-agent distillation preserves actual agentId and passes ProWorkflowPlatformEngine validation
  const distilled = distillThreadToWorkflowDraft({
    threadId: 'chat_ops_single',
    messages: [
      {
        id: 1,
        threadId: 'chat_ops_single',
        title: null,
        senderRole: 'user',
        senderLabel: 'User',
        targetKind: 'agent',
        targetId: 'ops-agent',
        content: '检查全网节点磁盘使用率并输出告警摘要',
        metadata: {},
        createdAt: '2026-12-31T00:00:00.000Z',
        tenantId: null,
      },
      {
        id: 2,
        threadId: 'chat_ops_single',
        title: null,
        senderRole: 'assistant',
        senderLabel: 'Ops Agent',
        targetKind: 'agent',
        targetId: 'ops-agent',
        content: '已完成巡检，所有节点磁盘健康。',
        metadata: {},
        createdAt: '2026-12-31T00:00:02.000Z',
        tenantId: null,
      },
    ],
  });
  assert.equal(distilled.sourceKind, 'single_agent');
  assert.equal(distilled.draft.nodes[0]!.agentId, 'ops-agent');
  assert.equal(distilled.draft.nodes[0]!.roleId, undefined);
  const engine = new ProWorkflowPlatformEngine();
  const validation = engine.validateDefinition(distilled.draft);
  assert.equal(validation.ok, true, `Distilled single-agent workflow must validate: ${JSON.stringify(validation.issues)}`);

  // BUG-117: Role-specific circuit breaker emits onCircuitOpened when '*' did not open in the same call
  const opened: Array<{ nodeId: string; roleKey: string }> = [];
  const ledger = new NodeQualityLedger({
    failureThreshold: 2,
    cooldownMs: 30_000,
    onCircuitOpened: (info) => opened.push({ nodeId: info.nodeId, roleKey: info.roleKey }),
  });
  ledger.recordOutcome('peer-a', false, { roleId: 'coding/writer' });
  ledger.recordOutcome('peer-a', true, { roleId: 'general/researcher' }); // resets '*' consecutiveFailures to 0
  ledger.recordOutcome('peer-a', false, { roleId: 'coding/writer' }); // opens 'coding/writer' circuit while '*' has only 1 failure
  assert.equal(ledger.evaluate('peer-a', 'coding/writer').circuitOpen, true);
  assert.equal(ledger.evaluate('peer-a', '*').circuitOpen, false);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], { nodeId: 'peer-a', roleKey: 'coding/writer' });

  // BUG-119: Proposing identical rule text deduplicates and never downgrades an active rule
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug119-'));
  try {
    const store = new StateStore(path.join(tmp, 'state.db'), path.join(tmp, 'runs'));
    const p1 = store.proposeAgentRuleMemory({ namespace: 'team:demo', ruleText: 'Always reply in concise Chinese.' });
    const p2 = store.proposeAgentRuleMemory({ namespace: 'team:demo', ruleText: '  always   reply in concise Chinese. ' });
    assert.equal(p1.entryKey, p2.entryKey, 'Duplicate rule text should hash to the same entryKey');
    assert.equal(store.listAgentMemoryEntries('team:demo').length, 1);

    const confirmed = store.confirmAgentRuleMemory('team:demo', p1.entryKey);
    assert.equal(confirmed?.status, 'active');

    const p3 = store.proposeAgentRuleMemory({ namespace: 'team:demo', ruleText: 'Always reply in concise Chinese.', autoConfirm: false });
    assert.equal(p3.entryKey, p1.entryKey);
    assert.equal(p3.status, 'active', 'Re-proposing an already-confirmed rule must not downgrade it to proposed');
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
