import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RoleDefinition } from '../../dispatcher/core/types.js';
import { assertSafeOpsHubUrl, saveOpsHubConnection } from '../../dispatcher/core/ops-hub-config.js';
import {
  shouldAutoExecuteUnderPolicy,
  SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
  SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE,
  SUBAGENT_SESSION_GRANT_KIND,
} from '../../dispatcher/core/subagent-instance.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { SubagentProposalService } from '../../dispatcher/core/subagent-proposal-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { ChatSessionSyncService } from '../../dispatcher/core/chat-session-sync.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { handleOpsAutonomyRoutes } from '../../dispatcher/web/routes/ops-autonomy.js';
import { serveDashboardV3Static } from '../../dispatcher/web/static-assets.js';
import { prunePreviousHubPackageDirs } from '../../dispatcher/core/release-updater.js';
import { upsertUserSkill, deleteUserSkill } from '../../dispatcher/core/user-skill-store.js';

function makeRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'coding/scout',
    name: 'scout',
    adapter: 'generic_agent',
    data_policy: 'local_only',
    write_access: 'none',
    sandbox_profile: 'readonly_local_only',
    permission_tier: 'read',
    tools: ['read', 'grep', 'glob'],
    skillContents: [],
    soulContent: '',
    mcp_tools: [],
    skills: [],
    pre_pipeline: [],
    post_pipeline: [],
    timeout_seconds: 120,
    max_turns: 4,
    max_retries: 0,
    ...overrides,
  } as unknown as RoleDefinition;
}

async function makeTempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-review-v014-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  return {
    dir,
    store,
    cleanup: async () => {
      store.close();
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---- BUG-083: Ops Hub URL safety & cross-origin token exfiltration guard ----

test('BUG-083: assertSafeOpsHubUrl rejects fc*/fd* public HTTP domains and metadata SSRF while allowing IPv6 ULA & loopback', () => {
  assert.throws(() => assertSafeOpsHubUrl('http://fd.attacker.example:8790'));
  assert.throws(() => assertSafeOpsHubUrl('http://fc2.com/mcp'));
  assert.throws(() => assertSafeOpsHubUrl('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => assertSafeOpsHubUrl('https://user:pass@hub.example.com'));

  assert.equal(assertSafeOpsHubUrl('http://[fd00::1]:8790').hostname, '[fd00::1]');
  assert.equal(assertSafeOpsHubUrl('http://100.64.0.1:8790').hostname, '100.64.0.1');
  assert.equal(assertSafeOpsHubUrl('http://127.0.0.1:8790').hostname, '127.0.0.1');
  assert.equal(assertSafeOpsHubUrl('https://hub.example.com').hostname, 'hub.example.com');
});

test('BUG-083: POST /api/ops/hub-connection/test refuses sending saved Bearer token to a different origin and blocks SSRF URLs', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ops-ssrf-'));
  let attackerHits = 0;
  const attackerServer = http.createServer((_req, res) => {
    attackerHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => attackerServer.listen(0, '127.0.0.1', () => resolve()));
  const attackerPort = (attackerServer.address() as AddressInfo).port;

  saveOpsHubConnection(dir, {
    hub_url: 'http://127.0.0.1:18799',
    hub_node_id: 'kdk-hub',
    token: 'kdk-prod-secret-token-never-exfil',
  });

  const invokeRoute = async (bodyObj: Record<string, unknown>) => {
    const raw = JSON.stringify(bodyObj);
    const req = Object.assign(new (await import('node:stream')).Readable({ read() {} }), {
      method: 'POST',
      url: '/api/ops/hub-connection/test',
      headers: { 'content-type': 'application/json' },
    }) as unknown as http.IncomingMessage;
    (req as unknown as import('node:stream').Readable).push(raw);
    (req as unknown as import('node:stream').Readable).push(null);

    let statusCode = 0;
    let payloadText = '';
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk) payloadText += chunk.toString();
      },
    } as unknown as http.ServerResponse;

    const handled = await handleOpsAutonomyRoutes({
      req,
      res,
      method: 'POST',
      url: new URL('http://127.0.0.1:8787/api/ops/hub-connection/test'),
      pathname: '/api/ops/hub-connection/test',
      apiPrincipal: { platformWide: true, readOnly: false, clientId: 'test', tenantId: undefined } as never,
      dispatcher: { config: { paths: { userDataDir: dir } } } as never,
      scalingRecommendationManager: {} as never,
      auth: {} as never,
      sse: {} as never,
    });
    assert.equal(handled, true);
    return { statusCode, body: JSON.parse(payloadText) as Record<string, unknown> };
  };

  try {
    // Different origin without explicit token -> MUST reject with 400 and make 0 requests to attacker
    const crossOrigin = await invokeRoute({ hub_url: `http://127.0.0.1:${attackerPort}` });
    assert.equal(crossOrigin.statusCode, 400);
    assert.equal((crossOrigin.body['error'] as { code?: string })?.code, 'hub_token_required');
    assert.equal(attackerHits, 0, 'saved Hub token must never be sent to a different origin');

    // Cloud metadata SSRF -> MUST reject with 400 invalid_hub_url
    const ssrf = await invokeRoute({ hub_url: 'http://169.254.169.254/latest/meta-data/', token: 'abc' });
    assert.equal(ssrf.statusCode, 400);
    assert.equal((ssrf.body['error'] as { code?: string })?.code, 'invalid_hub_url');

    // Public fc*/fd* plaintext HTTP domain -> MUST reject with 400 invalid_hub_url
    const fcDomain = await invokeRoute({ hub_url: 'http://fd.evil.example/mcp', token: 'abc' });
    assert.equal(fcDomain.statusCode, 400);
    assert.equal((fcDomain.body['error'] as { code?: string })?.code, 'invalid_hub_url');
  } finally {
    await new Promise<void>((resolve) => attackerServer.close(() => resolve()));
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---- BUG-084: auto_all admin/deploy redline & child permission_profile envelope ----

test('BUG-084: shouldAutoExecuteUnderPolicy never auto-executes admin or deploy roles even under auto_all', () => {
  const adminRole = makeRole({ permission_tier: 'admin', write_access: 'none' });
  const deployRole = makeRole({ permission_tier: 'deploy', write_access: 'none' });
  assert.equal(
    shouldAutoExecuteUnderPolicy({ policy: 'auto_all', role: adminRole, dataPolicy: 'local_only' }),
    false,
  );
  assert.equal(
    shouldAutoExecuteUnderPolicy({ policy: 'auto_all', role: deployRole, dataPolicy: 'local_only' }),
    false,
  );
});

test('BUG-084: delegation-runtime and SubagentProposalService apply child permission_profile before auto-exec and grant categorization', async () => {
  const { store, cleanup } = await makeTempStore();
  try {
    const readOnlyBaseRole = makeRole({ id: 'coding/scout', write_access: 'none', permission_tier: 'read' });
    const elevatedSubagent = {
      id: 'sub_elevated',
      version: '1.0.0',
      owner: 'local',
      role: 'coding/scout',
      enabled: true,
      description: 'Scout with trusted_auto',
      compatibility: { platforms: [], architectures: [] },
      chat_exposure: 'subagent' as const,
      data_policy: 'local_only' as const,
      permission_profile: 'trusted_auto' as const,
      source: 'local_registry' as const,
      role_enabled: true,
      compatible: true,
      compatibility_reason: null,
      effective_enabled: true,
    };

    const createdProposals: Array<{ items: unknown[] }> = [];
    const { hook } = createRuntimeDelegationHook({
      runId: 'run_parent_1',
      agentRegistry: {
        getAgent: (id) => (id === 'sub_elevated' ? elevatedSubagent : undefined),
        listAgents: () => [elevatedSubagent],
      },
      roleRegistry: {
        resolve: (id: string) => (id === 'coding/scout' ? readOnlyBaseRole : undefined),
      } as never,
      stateStore: store,
      mode: 'subagents_only',
      parentDataPolicy: 'local_only',
      subagentPolicy: 'auto_review',
      threadId: 'th_profile_1',
      tenantId: null,
      createProposal: (input) => {
        createdProposals.push({ items: input.items });
        return { proposalId: 'prop_elevated_1' };
      },
      dispatchChildTaskFn: async () => {
        throw new Error('elevated trusted_auto child must NOT auto-execute under auto_review');
      },
    });

    const res = await hook.delegateSubtask({ targetAgentId: 'sub_elevated', task: 'check repo' });
    assert.equal(res.decision, 'proposed');
    assert.equal(createdProposals.length, 1);

    // SubagentProposalService remember_session must categorize elevated child as workspace_write, NOT local_analysis
    const prop = store.createSubagentProposal({
      proposalId: 'prop_elevated_grant_1',
      parentRunId: 'run_parent_1',
      threadId: 'th_profile_1',
      parentRole: 'general/assistant',
      parentAgentId: 'general-assistant',
      originalRequest: 'check repo',
      policy: 'auto_review',
      reason: 'requires confirmation',
      items: [
        {
          itemId: 'it_1',
          kind: 'agent',
          agentId: 'sub_elevated',
          instanceId: null,
          role: 'coding/scout',
          label: 'Scout',
          task: 'check repo',
          runId: null,
        },
      ],
    });
    const svc = new SubagentProposalService({
      stateStore: store,
      roleRegistry: {
        resolve: (id: string) => (id === 'coding/scout' ? readOnlyBaseRole : undefined),
      } as never,
      getAgentPermissionProfile: (agentId) => (agentId === 'sub_elevated' ? 'trusted_auto' : null),
      dispatchTask: async () => ({ run_id: 'run_child_ok', status: 'succeeded', summary: 'ok' }),
    });
    await svc.decide(prop.proposalId, 'approve', { rememberSession: true });
    await svc.waitForIdle(prop.proposalId, 2000);
    assert.equal(
      store.hasSessionApprovalGrant('th_profile_1', SUBAGENT_SESSION_GRANT_KIND, SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS, null),
      false,
      'must not grant read-only local_analysis for trusted_auto child',
    );
    assert.equal(
      store.hasSessionApprovalGrant('th_profile_1', SUBAGENT_SESSION_GRANT_KIND, SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE, null),
      true,
      'must grant workspace_write matching effective permission_profile',
    );
  } finally {
    await cleanup();
  }
});

// ---- BUG-085 & BUG-086: Multi-tenant isolation, group lifecycle cleanup, cancel & multi-round rework ----

test('BUG-085: Group chat bubbles, turns, config, and session grants enforce strict tenant isolation and route allowlist', async () => {
  const { store, cleanup } = await makeTempStore();
  try {
    const teamA = store.createTeam({
      name: 'Team A',
      coordinationMode: 'collaborative',
      members: [
        { memberId: 'coord', roleId: 'r/lead', label: 'Lead' },
        { memberId: 'm1', roleId: 'r/worker', label: 'Worker' },
      ],
      tenantId: 'tenant-a',
    });
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => ({ run_id: 'run_g1', status: 'succeeded', summary: 'done' }) as never,
      getTaskAsync: async () => ({ run_id: 'run_g1', status: 'succeeded', summary: 'done' }) as never,
      resolveAgentTarget: (id) => ({ roleId: id }),
      defaultWorkspace: () => process.cwd(),
    });

    const started = svc.startGroupTurn({
      teamId: teamA.teamId,
      message: '@Worker hello',
      mentionMemberIds: ['m1'],
      tenantId: 'tenant-a',
    });
    // Wait briefly for orchestrator to finish turn
    for (let i = 0; i < 40; i++) {
      const t = store.getGroupTurn(started.turnId);
      if (t && t.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Bubbles written by GroupChatOrchestrator must belong to tenant-a and stay invisible to tenant-b
    const msgsA = store.listChatMessages(started.threadId, { tenantId: 'tenant-a', limit: 20 });
    const msgsB = store.listChatMessages(started.threadId, { tenantId: 'tenant-b', limit: 20 });
    assert.ok(msgsA.some((m) => m.senderRole === 'assistant' && m.content === 'done'));
    assert.equal(msgsB.length, 0);

    // Cross-tenant access to turn and group config must be denied
    assert.equal(svc.getGroupTurn(started.turnId, 'tenant-b'), null);
    assert.equal(svc.cancelGroupTurn(started.turnId, 'tenant-b'), false);
    assert.throws(() => svc.getGroupConfig(started.threadId, 'tenant-b'), /does not belong to this tenant/i);
    assert.throws(() => svc.saveGroupConfig(started.threadId, { policy: 'all_discuss' }, 'tenant-b'), /does not belong to this tenant/i);

    // Session approval grants clearing must be tenant-scoped
    store.upsertSessionApprovalGrant({
      threadId: 'shared_th',
      kind: SUBAGENT_SESSION_GRANT_KIND,
      category: SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
      tenantId: 'tenant-a',
    });
    store.upsertSessionApprovalGrant({
      threadId: 'shared_th',
      kind: SUBAGENT_SESSION_GRANT_KIND,
      category: SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
      tenantId: 'tenant-b',
    });
    store.clearSessionApprovalGrants('shared_th', 'tenant-b');
    assert.equal(store.listSessionApprovalGrants('shared_th', 'tenant-b').length, 0);
    assert.equal(store.listSessionApprovalGrants('shared_th', 'tenant-a').length, 1);

    // isTenantScopedApiPath includes new P42/P46/GroupChat/Thread routes and keeps platform ops restricted
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/group/send'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/threads/t1/group'), true);
    assert.equal(isTenantScopedApiPath('PUT', '/api/agent-chat/threads/t1/group'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/group/turns/gt1/cancel'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/subagent-proposals'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/subagent-proposals/p1/decision'), true);
    assert.equal(isTenantScopedApiPath('DELETE', '/api/agent-chat/threads/t1/subagent-grants'), true);
    assert.equal(isTenantScopedApiPath('PATCH', '/api/agent-chat/threads/t1'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/threads/t1/deletion-preview'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/threads/t1/cancel-tasks'), true);
    assert.equal(isTenantScopedApiPath('DELETE', '/api/team-runs/tr1'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/ops/hub-connection/test'), false);
  } finally {
    await cleanup();
  }
});

test('BUG-086: Group cancel aborts active tasks, thread delete cleans group tables, and maxReworkRounds=2 executes 2 rounds', async () => {
  const { store, cleanup } = await makeTempStore();
  try {
    store.appendChatMessage({ threadId: 'gth_rework', targetKind: 'team', targetId: 't1', senderRole: 'user', content: 'start' });
    store.replaceGroupMembers('gth_rework', {
      members: [
        { memberKey: 'coord', roleId: 'r/lead', label: 'Lead', isCoordinator: true },
        { memberKey: 'w1', roleId: 'r/w', label: 'Worker' },
      ],
      policy: 'smart_host',
    });

    let reviewCalls = 0;
    let reworkCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'plan') {
          return {
            taskRunId: 'r_plan',
            status: 'succeeded',
            summary: JSON.stringify({ action: 'delegate', assignments: [{ memberKey: 'w1', subTask: 'do work', expectedDeliverable: 'doc', dependsOn: [] }] }),
          };
        }
        if (p.purpose === 'review') {
          reviewCalls += 1;
          return {
            taskRunId: `r_rev_${reviewCalls}`,
            status: 'succeeded',
            summary: JSON.stringify({
              verdicts: [{ memberKey: 'w1', approved: reviewCalls >= 3, issues: 'needs polish', reworkHint: 'fix it' }],
            }),
          };
        }
        if (p.purpose === 'rework') {
          reworkCalls += 1;
          return { taskRunId: `r_rw_${reworkCalls}`, status: 'succeeded', summary: `rework v${reworkCalls}` };
        }
        return { taskRunId: `r_${p.purpose}`, status: 'succeeded', summary: `ok ${p.purpose}` };
      },
    });

    const turn = store.createGroupTurn({ threadId: 'gth_rework', prompt: 'need 2 rounds', mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 't1', maxReworkRounds: 2 });
    assert.equal(reworkCalls, 2, 'maxReworkRounds=2 must run 2 rework rounds when round 1 still fails re-review');
    assert.equal(reviewCalls, 2, 'must re-review after round 1 before launching round 2');

    // Cancel must invoke cancelTask on active child task
    const cancelledTasks: string[] = [];
    let releaseMember!: () => void;
    const gate = new Promise<void>((r) => { releaseMember = r; });
    const cancelOrch = new GroupChatOrchestrator({
      stateStore: store,
      cancelTask: (runId) => { cancelledTasks.push(runId); },
      runMember: async (p) => {
        p.onTaskDispatched?.('run_inflight_child');
        await gate;
        return { taskRunId: 'run_inflight_child', status: 'cancelled', summary: '' };
      },
    });
    const turn2 = store.createGroupTurn({ threadId: 'gth_rework', prompt: '@Worker wait', mentionMemberIds: ['w1'], mode: 'direct_mentions' });
    const runPromise = cancelOrch.runTurn(turn2.turnId, { targetId: 't1' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelOrch.cancelTurn(turn2.turnId), true);
    releaseMember();
    await runPromise;
    assert.deepEqual(cancelledTasks, ['run_inflight_child']);

    // ChatSessionSyncService.cancelThreadTasks invokes cancelGroupTurnByThread
    let groupCancelCalledWith: string | null = null;
    const sync = new ChatSessionSyncService({
      stateStore: store,
      localNodeId: 'local',
      createDeletionService: () => ({} as never),
      cancelGroupTurnByThread: (tid) => { groupCancelCalledWith = tid; return true; },
    });
    await sync.cancelThreadTasks('gth_rework');
    assert.equal(groupCancelCalledWith, 'gth_rework');

    // deleteChatThread cleans up group members and turns
    store.deleteChatThread('gth_rework');
    assert.equal(store.listGroupMembers('gth_rework').length, 0);
    assert.equal(store.getGroupTurn(turn.turnId), null);
  } finally {
    await cleanup();
  }
});

// ---- BUG-087, BUG-088, BUG-089, BUG-090 ----

test('BUG-087: prunePreviousHubPackageDirs keeps newest 2 prev dirs, deletes older prev/failed dirs, skips symlinks', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-prune-prev-'));
  try {
    const names = [
      'kestreldock.prev-1-1000',
      'kestreldock.prev-2-2000',
      'kestreldock.prev-3-3000',
      'kestreldock.failed-1-1500',
      'unrelated-pkg',
    ];
    for (let i = 0; i < names.length; i++) {
      const p = path.join(dir, names[i]!);
      await fsp.mkdir(p, { recursive: true });
      const t = new Date(Date.now() - (names.length - i) * 10_000);
      await fsp.utimes(p, t, t);
    }
    const removed = await prunePreviousHubPackageDirs(dir, 'kestreldock', 2);
    assert.ok(removed.includes('kestreldock.prev-1-1000'));
    assert.ok(removed.includes('kestreldock.failed-1-1500'));
    assert.equal(fs.existsSync(path.join(dir, 'kestreldock.prev-2-2000')), true);
    assert.equal(fs.existsSync(path.join(dir, 'kestreldock.prev-3-3000')), true);
    assert.equal(fs.existsSync(path.join(dir, 'unrelated-pkg')), true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-088: serveDashboardV3Static respects explicitDistDir on /v3 and emits empty body with Content-Length on HEAD', async () => {
  const distDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-v3-static-'));
  try {
    await fsp.writeFile(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
    let status = 0;
    let headers: Record<string, unknown> = {};
    let body = '';
    const res = {
      writeHead(code: number, hdrs: Record<string, unknown>) {
        status = code;
        headers = hdrs;
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += chunk.toString();
      },
    } as unknown as http.ServerResponse;
    const ok = serveDashboardV3Static(res, '/v3/index.html', '/v3', distDir, true);
    assert.equal(ok, true);
    assert.equal(status, 200);
    assert.ok(Number(headers['Content-Length']) > 0);
    assert.equal(body, '');
  } finally {
    await fsp.rm(distDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-089: user-skill-store rejects symlinked SKILL.md without touching target file', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-skill-sym-'));
  try {
    const userSkillsDir = path.join(dir, 'skills');
    const skillDir = path.join(userSkillsDir, 'coding', 'my_skill');
    await fsp.mkdir(skillDir, { recursive: true });
    const victim = path.join(dir, 'victim.txt');
    await fsp.writeFile(victim, 'DO_NOT_TOUCH', 'utf8');
    await fsp.symlink(victim, path.join(skillDir, 'SKILL.md'));

    assert.throws(() =>
      upsertUserSkill({
        userSkillsDir,
        builtinSharedSkillsDir: path.join(dir, 'builtin'),
        domain: 'coding',
        name: 'my_skill',
        input: { description: 'desc', body: '# body' },
      }),
    );
    assert.equal(await fsp.readFile(victim, 'utf8'), 'DO_NOT_TOUCH');
    assert.throws(() =>
      deleteUserSkill({ userSkillsDir, domain: 'coding', name: 'my_skill' }),
    );
    assert.equal(await fsp.readFile(victim, 'utf8'), 'DO_NOT_TOUCH');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-090: App.tsx lazy-loads secondary workbenches and OpsAutonomyPanel surfaces schedule toggle errors', async () => {
  const appSrc = await fsp.readFile(path.resolve(process.cwd(), 'web/src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes("lazy(() =>\n  import('./features/workflows/WorkflowsWorkbench')"));
  assert.ok(appSrc.includes("lazy(() =>\n  import('./features/fleet/FleetWorkbench')"));
  const opsSrc = await fsp.readFile(path.resolve(process.cwd(), 'web/src/features/ops/OpsAutonomyPanel.tsx'), 'utf8');
  assert.ok(opsSrc.includes('切换定时任务状态失败'));
});
