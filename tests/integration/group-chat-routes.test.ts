import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';

test('group chat HTTP routes: snapshot init, async send + progressive bubbles, mention direct, concurrency/cancel and member config', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-group-routes-'));
  try {
    const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
    let runSeq = 0;
    let slowGate: Promise<void> | null = null;
    const dispatchPrompts: string[] = [];

    const service = new AgentTeamService({
      stateStore: store,
      memberPollTimeoutMs: 3000,
      dispatchTask: (async (raw: Record<string, unknown>) => {
        const prompt = String(raw['task'] ?? '');
        dispatchPrompts.push(prompt);
        if (slowGate) await slowGate;
        runSeq += 1;
        let summary = `成员交付内容 #${runSeq}`;
        if (prompt.includes('严格只输出一个 JSON 对象')) {
          summary = '{"action":"delegate","assignments":[{"memberKey":"w_m","subTask":"写方案初稿","expectedDeliverable":"方案文档","dependsOn":[]}]}';
        } else if (prompt.includes('调度验收负责人')) {
          summary = '{"verdicts":[{"memberKey":"w_m","approved":true,"issues":"","reworkHint":""}]}';
        } else if (prompt.includes('最终交付结论')) {
          summary = '最终汇总方案正文';
        }
        return { run_id: `run_${runSeq}`, status: 'succeeded', summary };
      }) as any,
      getTaskAsync: async () => null,
      resolveAgentTarget: (id: string) => ({ roleId: 'general/researcher', agentId: id }),
    } as any);

    const team = service.createTeam({
      name: '群聊集成测试团队',
      description: 'test',
      coordinationMode: 'supervisor',
      leadRoleId: 'general/researcher',
      leadAgentId: null,
      members: [
        { memberId: 'lead_m', agentId: null, roleId: 'general/researcher', label: '协调者小K', responsibility: '统筹验收' },
        { memberId: 'w_m', agentId: null, roleId: 'coding/writer', label: '写手续航', responsibility: '写方案' },
        { memberId: 'r_m', agentId: null, roleId: 'coding/reviewer', label: '审查雷达', responsibility: '审查' },
      ] as any,
      sharedInstructions: null,
    });

    const call = async (method: string, urlStr: string, body?: Record<string, unknown>) => {
      const u = new URL(urlStr, 'http://127.0.0.1');
      const req: any = body ? (async function* () { yield Buffer.from(JSON.stringify(body)); })() : {};
      let statusCode = 0;
      let text = '';
      const res: any = {
        writeHead(code: number) { statusCode = code; },
        setHeader() {},
        end(b?: string) { text = b ?? ''; },
      };
      const handled = await handleTeamsRoutes({ req, res, method, url: u, pathname: u.pathname, dispatcher: { agentTeams: service } } as any);
      assert.equal(handled, true, `route must handle ${method} ${u.pathname}`);
      return { statusCode, body: JSON.parse(text || '{}') };
    };

    const pollTurnDone = async (threadId: string, expectedStatus = 'succeeded') => {
      for (let i = 0; i < 100; i++) {
        const r = await call('GET', `/api/agent-chat/threads/${threadId}/group`);
        const g = r.body.group;
        if (!g.activeTurn) {
          assert.equal(g.latestTurn?.status, expectedStatus, `expected turn status ${expectedStatus}, got ${JSON.stringify(g.latestTurn)}`);
          return g;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('group turn timed out');
    };

    // 1. Start group turn via HTTP (202 immediate)
    const s1 = await call('POST', '/api/agent-chat/group/send', { team_id: team.teamId, message: '帮我们设计一个新功能方案' });
    assert.equal(s1.statusCode, 202);
    assert.equal(s1.body.status, 'running');
    const threadId = s1.body.threadId as string;
    await pollTurnDone(threadId);

    const cfg1 = await call('GET', `/api/agent-chat/threads/${threadId}/group`);
    assert.equal(cfg1.body.group.members.length, 3);
    assert.equal(cfg1.body.group.members.find((m: any) => m.isCoordinator).memberKey, 'lead_m', 'coordinator snapshotted from team leadRoleId');
    assert.equal(cfg1.body.group.policy, 'smart_host');

    const t1Msgs = await call('GET', `/api/agent-chat/threads/${threadId}`);
    const aMsgs = t1Msgs.body.messages.filter((m: any) => m.senderRole === 'assistant');
    const stages = aMsgs.map((m: any) => m.metadata.stage);
    assert.deepEqual(stages, ['plan', 'reply', 'review', 'summary']);
    assert.equal(aMsgs[1].senderLabel, '写手续航');
    assert.equal(aMsgs[3].content, '最终汇总方案正文');

    // 2. Mention direct: only mentioned member runs
    dispatchPrompts.length = 0;
    const s2 = await call('POST', '/api/agent-chat/group/send', {
      thread_id: threadId,
      team_id: team.teamId,
      message: '请单独给一句结论',
      mention_member_ids: ['r_m'],
    });
    assert.equal(s2.statusCode, 202);
    await pollTurnDone(threadId);
    assert.equal(dispatchPrompts.length, 1, `expected only 1 member call, got ${dispatchPrompts.length}`);
    assert.ok(dispatchPrompts[0]!.includes('审查雷达'), 'only mentioned member prompt executed');

    // 3. Concurrency 409 + cancel releases turn
    let releaseSlow!: () => void;
    slowGate = new Promise<void>((r) => { releaseSlow = r; });
    const s3 = await call('POST', '/api/agent-chat/group/send', { thread_id: threadId, team_id: team.teamId, message: '请小审再看一次', mention_member_ids: ['r_m'] });
    assert.equal(s3.statusCode, 202);
    const turn3 = s3.body.turnId as string;
    const dup = await call('POST', '/api/agent-chat/group/send', { thread_id: threadId, team_id: team.teamId, message: '重复发送', mention_member_ids: ['r_m'] });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.body.error.code, 'group_turn_in_progress');

    const cancelRes = await call('POST', `/api/agent-chat/group/turns/${turn3}/cancel`);
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.body.cancelled, true);
    slowGate = null;
    releaseSlow();
    await new Promise((r) => setTimeout(r, 100));
    const t3Row = await call('GET', `/api/agent-chat/group/turns/${turn3}/status`);
    assert.equal(t3Row.body.turn.status, 'cancelled');

    // 4. Group config update: add member, change coordinator & policy, validation errors
    const putRes = await call('PUT', `/api/agent-chat/threads/${threadId}/group`, {
      policy: 'coordinator_only',
      members: [
        { memberKey: 'w_m', roleId: 'coding/writer', label: '写手续航', isCoordinator: true },
        { memberKey: 'lead_m', roleId: 'general/researcher', label: '协调者小K', isCoordinator: false },
        { roleId: 'general/researcher', label: '新拉来的成员' },
      ],
    });
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.body.group.policy, 'coordinator_only');
    assert.equal(putRes.body.group.members.length, 3);
    assert.equal(putRes.body.group.members.find((m: any) => m.isCoordinator).memberKey, 'w_m');

    const badPolicy = await call('PUT', `/api/agent-chat/threads/${threadId}/group`, { policy: 'bogus' });
    assert.equal(badPolicy.statusCode, 400);
    const tooMany = await call('PUT', `/api/agent-chat/threads/${threadId}/group`, {
      members: Array.from({ length: 9 }, (_, i) => ({ roleId: 'r/a', label: `m${i}` })),
    });
    assert.equal(tooMany.statusCode, 400);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('group chat aligns mismatched member roleId to canonical Agent role and honors team leadAgentId outside members', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-group-canon-'));
  try {
    const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
    const dispatched: Record<string, unknown>[] = [];
    const agentRoles: Record<string, string> = {
      kimi_code_assistant: 'general/kimi_code_chat',
      'general-assistant': 'general/researcher',
    };
    const service = new AgentTeamService({
      stateStore: store,
      memberPollTimeoutMs: 3000,
      dispatchTask: (async (raw: Record<string, unknown>) => {
        dispatched.push(raw);
        return { run_id: `run_${dispatched.length}`, status: 'succeeded', summary: '直接回答：我们能做调研、写作和代码协作。' };
      }) as any,
      getTaskAsync: async () => null,
      resolveAgentTarget: (id: string) => agentRoles[id] ? { roleId: agentRoles[id]!, agentId: id } : { roleId: id },
    } as any);

    const team = service.createTeam({
      name: '角色归一团队',
      coordinationMode: 'supervisor',
      leadAgentId: 'general-assistant',
      leadRoleId: null,
      members: [
        { memberId: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/researcher', label: '小K CLI' },
      ] as any,
    });
    assert.equal(team.members[0]!.roleId, 'general/kimi_code_chat');
    assert.equal(service.getTeam(team.teamId)!.members[0]!.roleId, 'general/kimi_code_chat');

    const cfg = service.ensureGroupFromTeam('gth_lead_test', team.teamId);
    assert.equal(cfg.members.length, 2);
    const coord = cfg.members.find((m) => m.isCoordinator)!;
    assert.equal(coord.agentId, 'general-assistant');
    assert.equal(coord.roleId, 'general/researcher');

    store.replaceGroupMembers('gth_dirty_test', {
      members: [{ memberKey: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/researcher', label: '小K CLI', isCoordinator: true }],
      policy: 'smart_host',
    });
    const started = service.startGroupTurn({ threadId: 'gth_dirty_test', teamId: team.teamId, message: '你们能干什么' });
    for (let i = 0; i < 100; i++) {
      const t = store.getGroupTurn(started.turnId);
      if (t && t.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(store.getGroupTurn(started.turnId)!.status, 'succeeded');
    assert.ok(dispatched.length >= 1);
    assert.ok(dispatched.every((d) => d['role'] === 'general/kimi_code_chat' && d['agent_id'] === 'kimi_code_assistant'), JSON.stringify(dispatched.map((d) => [d['role'], d['agent_id']])));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
