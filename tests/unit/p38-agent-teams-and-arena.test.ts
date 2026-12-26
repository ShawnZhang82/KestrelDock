import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import type { ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { renderAgentStudioClientScript } from '../../dispatcher/web/ui/views/agent-studio.js';
import { renderCommandCenterClientScript } from '../../dispatcher/web/ui/views/command-center.js';

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p38-unit-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  return {
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P38.1 AgentTeamService executes collaborative, pipeline, debate, and supervisor modes', async () => {
  const { store, cleanup } = createTempStore();
  const seenCalls: Array<{ role: string; prompt: string; allowDelegation?: boolean }> = [];
  try {
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async (req, opts) => {
        const role = String(req['role']);
        const prompt = String(req['task']);
        seenCalls.push({ role, prompt, allowDelegation: opts?.allowRuntimeDelegation });
        return {
          run_id: `run_${seenCalls.length}`,
          role,
          status: 'succeeded',
          summary: `${role} completed: ${prompt.slice(0, 60)}`,
          result: { summary: `${role} result #${seenCalls.length}` },
        } as ScheduledTaskView;
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: (id) => ({ roleId: id.includes('/') ? id : 'coding/reviewer', agentId: id.includes('/') ? undefined : id }),
      defaultWorkspace: () => process.cwd(),
    });

    // 1. Collaborative team with Lead synthesizer
    const collabTeam = svc.createTeam({
      name: 'Alpha Collab',
      coordinationMode: 'collaborative',
      leadRoleId: 'coding/reviewer',
      members: [
        { memberId: 'm1', roleId: 'coding/implementer', label: 'Builder' },
        { memberId: 'm2', roleId: 'data-analysis/analyst', label: 'Analyst' },
      ],
    });
    const collabRun = await svc.runTeamTask(collabTeam.teamId, { prompt: 'Design cache layer' });
    assert.equal(collabRun.status, 'succeeded');
    const collabOutcome = collabRun.results[collabTeam.teamId];
    assert.ok(collabOutcome);
    // 2 teammates + 1 lead synthesizer = 3 steps
    assert.equal(collabOutcome.memberResults.length, 3);
    assert.equal(collabOutcome.memberResults[2]?.memberId, 'lead_synthesizer');

    // 2. Pipeline team passes previous stage output forward
    const pipeTeam = svc.createTeam({
      name: 'Beta Pipeline',
      coordinationMode: 'pipeline',
      members: [
        { memberId: 'p1', roleId: 'copywriting/drafter', label: 'Drafter' },
        { memberId: 'p2', roleId: 'copywriting/copy_editor', label: 'Editor' },
      ],
    });
    seenCalls.length = 0;
    const pipeRun = await svc.runTeamTask(pipeTeam.teamId, { prompt: 'Launch announcement' });
    assert.equal(pipeRun.status, 'succeeded');
    assert.equal(seenCalls.length, 2);
    assert.match(seenCalls[1]!.prompt, /Previous Stage Output \(Drafter/);

    // 3. Supervisor team enables allowRuntimeDelegation
    const supTeam = svc.createTeam({
      name: 'Gamma Supervisor',
      coordinationMode: 'supervisor',
      leadRoleId: 'coding/reviewer',
      members: [{ memberId: 's1', roleId: 'coding/implementer', label: 'Coder' }],
    });
    seenCalls.length = 0;
    const supRun = await svc.runTeamTask(supTeam.teamId, { prompt: 'Debug memory leak' });
    assert.equal(supRun.status, 'succeeded');
    assert.equal(seenCalls[0]?.allowDelegation, true);
  } finally {
    cleanup();
  }
});

test('P38.2 Multi-Team Arena runs competing teams in parallel, scores via Judge, and supports human winner pick', async () => {
  const { store, cleanup } = createTempStore();
  try {
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async (req) => {
        const prompt = String(req['task']);
        if (prompt.includes('impartial Arena Judge')) {
          return {
            run_id: 'run_judge',
            status: 'succeeded',
            summary: 'Team B provided deeper security analysis',
            result: {
              winner_team_id: 'team_b',
              scores: { team_a: 78, team_b: 94 },
              rationale: 'Team B covered race conditions and rollback safety.',
            },
          };
        }
        return {
          run_id: `run_${Math.random().toString(36).slice(2, 8)}`,
          status: 'succeeded',
          summary: prompt.includes('Team B') ? 'Detailed architecture with rollback' : 'Quick MVP outline',
          result: { summary: 'done' },
        };
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: (id) => ({ roleId: id }),
      defaultWorkspace: () => process.cwd(),
    });

    svc.createTeam({
      teamId: 'team_a',
      name: 'Team A Fast',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'a1', roleId: 'coding/implementer' }],
    });
    svc.createTeam({
      teamId: 'team_b',
      name: 'Team B Deep',
      coordinationMode: 'debate',
      members: [
        { memberId: 'b1', roleId: 'coding/implementer' },
        { memberId: 'b2', roleId: 'coding/reviewer' },
      ],
    });

    const arenaRun = await svc.runTeamArena({
      teamIds: ['team_a', 'team_b'],
      prompt: 'Architect multi-region failover',
      rubric: ['Correctness', 'Rollback safety'],
      judgeRoleId: 'coding/reviewer',
    });
    assert.equal(arenaRun.mode, 'arena');
    assert.equal(arenaRun.status, 'succeeded');
    assert.equal(arenaRun.judgeVerdict?.winnerTeamId, 'team_b');
    assert.equal(arenaRun.judgeVerdict?.judgedBy, 'judge_agent');
    assert.equal(arenaRun.judgeVerdict?.scoresByTeamId['team_b'], 94);

    // Human operator overrides/picks Team A
    const picked = svc.pickArenaWinner(arenaRun.teamRunId, 'team_a', 'Simpler and faster to ship');
    assert.equal(picked?.humanWinnerTeamId, 'team_a');
    assert.equal(picked?.judgeVerdict?.judgedBy, 'human_operator');
    assert.equal(picked?.judgeVerdict?.winnerTeamId, 'team_a');
  } finally {
    cleanup();
  }
});

test('P38.3 Conversational chat persists multi-turn history and injects prior context into follow-up turns', async () => {
  const { store, cleanup } = createTempStore();
  const seenPrompts: string[] = [];
  try {
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async (req) => {
        const prompt = String(req['task']);
        seenPrompts.push(prompt);
        return {
          run_id: `chat_run_${seenPrompts.length}`,
          status: 'succeeded',
          summary: `Reply #${seenPrompts.length}`,
          result: { summary: `Reply #${seenPrompts.length}` },
        };
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: (id) => ({ roleId: id }),
      defaultWorkspace: () => process.cwd(),
    });

    const turn1 = await svc.sendChatMessage({
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      message: 'Review the authentication module.',
    });
    assert.ok(turn1.threadId);
    assert.equal(turn1.assistantMessage.content, 'Reply #1');

    const turn2 = await svc.sendChatMessage({
      threadId: turn1.threadId,
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      message: 'Now focus specifically on JWT expiry.',
    });
    assert.equal(turn2.threadId, turn1.threadId);
    assert.match(seenPrompts[1]!, /Recent Conversation Context/);
    assert.match(seenPrompts[1]!, /Review the authentication module/);

    const threads = svc.listChatThreads();
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.messageCount, 4);

    const msgs = svc.listChatMessages(turn1.threadId);
    assert.equal(msgs.length, 4);
  } finally {
    cleanup();
  }
});

test('P38.4 Command Center & upgraded Agent Studio client scripts compile cleanly', () => {
  assert.doesNotThrow(() => new Function(renderCommandCenterClientScript()));
  assert.doesNotThrow(() => new Function(renderAgentStudioClientScript()));
});
