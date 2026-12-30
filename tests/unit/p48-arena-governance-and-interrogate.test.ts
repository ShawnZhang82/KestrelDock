import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import {
  buildBlindedArenaPrompt,
  evaluateCrossVendorJudge,
  filterAndMergeInterrogateFindings,
  inferModelVendor,
  scoreArenaOutcomeDeterministically,
} from '../../dispatcher/core/arena-governance.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p48-arena-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  return {
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P48.1 inferModelVendor and evaluateCrossVendorJudge group same-vendor families accurately', () => {
  assert.equal(inferModelVendor('claude-opus-5-5-xhigh-fast'), 'anthropic');
  assert.equal(inferModelVendor('claude-fable-5-2-high'), 'anthropic');
  assert.equal(inferModelVendor('gemini-4-neon-xhigh'), 'google');
  assert.equal(inferModelVendor('gpt-5-codex'), 'openai');

  // Fable and Claude share the anthropic vendor family
  const sameVendor = evaluateCrossVendorJudge('claude-fable-5-2-high', ['claude-opus-5-5']);
  assert.equal(sameVendor.status, 'same_vendor_warning');
  assert.equal(sameVendor.judgeVendor, 'anthropic');

  const crossVendor = evaluateCrossVendorJudge('gemini-4-neon', ['claude-opus-5-5', 'gpt-5']);
  assert.equal(crossVendor.status, 'verified');
  assert.equal(crossVendor.judgeVendor, 'google');
  assert.deepEqual(crossVendor.participantVendors, ['anthropic', 'openai']);
});

test('P48.1 blinded Arena strips team identity, removes length bias, detects swap-order bias, and supports Pick+Graft', async () => {
  const { store, cleanup } = createTempStore();
  try {
    let judgeCall = 0;
    const seenJudgePrompts: string[] = [];

    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async (req) => {
        const prompt = String(req['task']);
        if (prompt.includes('impartial Arena Judge')) {
          seenJudgePrompts.push(prompt);
          judgeCall += 1;
          // In the first run (no swap), pick Candidate B; in swap test, always pick Candidate A to trigger position bias
          return {
            run_id: `run_judge_${judgeCall}`,
            status: 'succeeded',
            summary: 'Evaluated anonymized candidates',
            result: {
              winner_label: judgeCall === 1 ? 'Candidate B' : 'Candidate A',
              scores: { 'Candidate A': 75, 'Candidate B': 92 },
              rationale: 'Selected based on rubric adherence.',
            },
          };
        }
        if (prompt.includes('Arena Phase E (Pick + Graft)')) {
          return {
            run_id: 'run_graft',
            status: 'succeeded',
            summary: 'Grafted base with fallback check',
            result: {
              summary: 'Coherent Base architecture + grafted idempotency guard from Alternative 1.',
              grafted_points: ['Added idempotency key check'],
              rejected_points: ['Skipped extra caching layer'],
            },
          };
        }
        const isTeamB = prompt.includes('Team B');
        return {
          run_id: `run_${Math.random().toString(36).slice(2, 8)}`,
          status: 'succeeded',
          summary: isTeamB ? 'Concise accurate design.' : 'x'.repeat(2500),
          result: { summary: 'ok', verified: true },
        };
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: (id) => ({ roleId: id }),
      defaultWorkspace: () => process.cwd(),
    });

    svc.createTeam({
      teamId: 'team_alpha',
      name: 'Alpha Verbose Secret Name',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'a1', roleId: 'coding/writer', workerRef: 'claude-opus-5-5' }],
    });
    svc.createTeam({
      teamId: 'team_beta',
      name: 'Beta Concise Secret Name',
      coordinationMode: 'debate',
      members: [{ memberId: 'b1', roleId: 'coding/reviewer', workerRef: 'gpt-5' }],
    });

    // 1. Blinded Arena + Cross-vendor + Pick+Graft
    const arenaRun = await svc.runTeamArena({
      teamIds: ['team_alpha', 'team_beta'],
      prompt: 'Design retry queue',
      rubric: ['Correctness', 'Simplicity'],
      judgeRoleId: 'coding/reviewer',
      judgeVendorHint: 'gemini-4-neon',
      blinded: true,
      graft: true,
    });

    assert.equal(seenJudgePrompts.length, 1);
    assert.ok(seenJudgePrompts[0]!.includes('Candidate A'));
    assert.ok(seenJudgePrompts[0]!.includes('Candidate B'));
    assert.ok(!seenJudgePrompts[0]!.includes('Alpha Verbose Secret Name'));
    assert.ok(!seenJudgePrompts[0]!.includes('team_alpha'));
    assert.ok(!seenJudgePrompts[0]!.includes('duration:'));

    assert.equal(arenaRun.judgeVerdict?.blinded, true);
    assert.equal(arenaRun.judgeVerdict?.crossVendorStatus, 'verified');
    assert.equal(arenaRun.judgeVerdict?.winnerTeamId, 'team_beta');
    assert.match(arenaRun.judgeVerdict?.graftSummary ?? '', /grafted idempotency guard/i);
    assert.deepEqual(arenaRun.judgeVerdict?.graftedFromTeamIds, ['team_alpha']);

    // 2. Deterministic fallback scoring must NOT reward verbosity
    const shortScore = scoreArenaOutcomeDeterministically({
      teamId: 'short',
      teamName: 'Short',
      coordinationMode: 'collaborative',
      status: 'succeeded',
      finalSummary: 'Concise fix.',
      finalOutput: { ok: true },
      durationMs: 100,
      memberResults: [
        {
          memberId: 'm1',
          label: 'M1',
          agentId: null,
          roleId: 'coding/reviewer',
          responsibility: null,
          taskRunId: 'r1',
          status: 'succeeded',
          summary: 'ok',
          output: { ok: true },
          durationMs: 100,
        },
      ],
    });
    const verboseScore = scoreArenaOutcomeDeterministically({
      teamId: 'verbose',
      teamName: 'Verbose',
      coordinationMode: 'collaborative',
      status: 'succeeded',
      finalSummary: 'bloat '.repeat(1000),
      finalOutput: { ok: true },
      durationMs: 100,
      memberResults: [
        {
          memberId: 'm1',
          label: 'M1',
          agentId: null,
          roleId: 'coding/reviewer',
          responsibility: null,
          taskRunId: 'r2',
          status: 'succeeded',
          summary: 'ok',
          output: { ok: true },
          durationMs: 100,
        },
      ],
    });
    assert.equal(shortScore, verboseScore);

    // 3. Swap-order position bias detection (judge always picks first slot "Candidate A")
    const swapRun = await svc.runTeamArena({
      teamIds: ['team_alpha', 'team_beta'],
      prompt: 'Compare cache eviction',
      judgeRoleId: 'coding/reviewer',
      blinded: true,
      swapOrder: true,
    });
    assert.equal(swapRun.judgeVerdict?.swapOrderChecked, true);
    assert.equal(swapRun.judgeVerdict?.positionBiasDetected, true);
    assert.equal(swapRun.judgeVerdict?.winnerTeamId, null);

    // Sanity check reverseOrder mapping
    const rev = buildBlindedArenaPrompt({
      taskPrompt: 't',
      outcomes: [
        arenaRun.results['team_alpha']!,
        arenaRun.results['team_beta']!,
      ],
      rubric: [],
      reverseOrder: true,
    });
    assert.equal(rev.labelToTeamId['Candidate A'], 'team_beta');
    assert.equal(rev.labelToTeamId['Candidate B'], 'team_alpha');
  } finally {
    cleanup();
  }
});

test('P48.1 runTeamInterrogate keeps only evidence-proven findings and merges shared root causes', async () => {
  const { store, cleanup } = createTempStore();
  try {
    let callIdx = 0;
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            run_id: 'run_adv_1',
            status: 'succeeded',
            summary: 'Found 2 issues',
            result: {
              findings: [
                {
                  title: 'Race on concurrent cancel',
                  severity: 'high',
                  command: 'node --test tests/cancel.test.js',
                  observed_output: 'AssertionError: expected cancelled, got running',
                  expected_behavior: 'Cancel must transition running -> cancelled atomically',
                  root_cause: 'Missing state guard in cancel handler',
                  location: 'dispatcher/core/workflow-coordinator.ts:412',
                },
                {
                  title: 'Variable naming style nitpick',
                  severity: 'low',
                  command: '',
                  observed_output: '',
                  expected_behavior: 'Cleaner name',
                },
              ],
            },
          };
        }
        return {
          run_id: 'run_adv_2',
          status: 'succeeded',
          summary: 'Confirmed race with higher severity',
          result: {
            findings: [
              {
                title: 'Cancel race loses state',
                severity: 'critical',
                command: 'npm test -- cancel',
                observed_output: 'FAIL: stale running status persisted',
                expected_behavior: 'Terminal cancel state must win',
                root_cause: 'Missing state guard in cancel handler',
                location: 'dispatcher/core/workflow-coordinator.ts:412',
              },
            ],
          },
        };
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: (id) => ({ roleId: id }),
      defaultWorkspace: () => process.cwd(),
    });

    svc.createTeam({
      teamId: 'adv_1',
      name: 'Adversary 1',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm1', roleId: 'coding/reviewer' }],
    });
    svc.createTeam({
      teamId: 'adv_2',
      name: 'Adversary 2',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm2', roleId: 'coding/tester' }],
    });

    const { teamRun, report } = await svc.runTeamInterrogate({
      teamIds: ['adv_1', 'adv_2'],
      intent: 'Ensure workflow cancellation is race-free',
      targetDescription: 'Diff touching workflow-coordinator.ts cancel path',
    });

    assert.equal(teamRun.mode, 'interrogate');
    assert.equal(teamRun.status, 'succeeded');
    assert.equal(report.totalRawFindings, 3);
    assert.equal(report.totalDroppedFindings, 1);
    assert.equal(report.droppedCountsByReviewer['adv_1'], 1);
    assert.equal(report.totalVerifiedFindings, 1);
    assert.equal(report.verifiedFindings[0]?.severity, 'critical');
    assert.deepEqual(report.verifiedFindings[0]?.reportedBy, ['adv_1', 'adv_2']);

    // Direct pure-function check when zero findings pass
    const emptyReport = filterAndMergeInterrogateFindings({
      intent: 'No regressions',
      submissions: [
        { reviewerId: 'r1', rawFindings: [{ title: 'Speculative guess', command: 'echo ok' }] },
      ],
    });
    assert.equal(emptyReport.totalVerifiedFindings, 0);
    assert.equal(emptyReport.totalDroppedFindings, 1);
  } finally {
    cleanup();
  }
});
