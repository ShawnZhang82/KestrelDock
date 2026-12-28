import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentScheduleService, type ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

function createTempStore(): { store: StateStore; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-preflight-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  return {
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function preflightTaskView(result: Record<string, unknown>): ScheduledTaskView {
  return {
    run_id: `run_${Math.random().toString(36).slice(2, 10)}`,
    role: 'general/tool_runner',
    status: 'succeeded',
    summary: 'preflight done',
    result,
  };
}

test('ops preflight receives _memory, reads stats envelope, persists cursors, and wakes workflow with payload', async () => {
  const { store, cleanup } = createTempStore();
  const memorySnapshots: Array<Record<string, unknown>> = [];
  const workflowInputs: Array<Record<string, unknown>> = [];
  let mode: 'skip' | 'wake' = 'skip';
  let workflowDispatches = 0;
  try {
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async (rawRequest) => {
        const inputs = rawRequest['inputs'] as Record<string, unknown>;
        const toolArgs = inputs['tool_args'] as Record<string, unknown>;
        memorySnapshots.push(toolArgs);
        assert.equal(inputs['tool'], 'ops_fleet_preflight');
        if (mode === 'skip') {
          return preflightTaskView({
            tool: 'ops_fleet_preflight',
            ok: true,
            summary: 'baseline',
            stats: {
              should_wake: false,
              payload: { offline_node_ids: [] },
              cursor_updates: { fleet_signature: 'sig1' },
            },
          });
        }
        return preflightTaskView({
          tool: 'ops_fleet_preflight',
          ok: true,
          summary: 'wake: vps-x offline',
          stats: {
            should_wake: true,
            payload: { offline_node_ids: ['vps-x'] },
            cursor_updates: { fleet_signature: 'sig2' },
          },
        });
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async (_workflowId, options) => {
        workflowDispatches++;
        workflowInputs.push((options as { inputs: Record<string, unknown> }).inputs);
        return { runId: 'wf_run_1', status: 'succeeded', outputs: null } as never;
      },
      defaultWorkspace: () => process.cwd(),
    });

    const sched = svc.createSchedule({
      name: 'Ops Fleet Patrol',
      targetKind: 'workflow',
      targetId: 'ops-fleet-patrol',
      triggerKind: 'interval',
      intervalSeconds: 300,
      memoryNamespace: 'ops-patrol',
      preflightTool: 'ops_fleet_preflight',
      preflightArgs: { probe_timeout_ms: 1500 },
    });

    // Trigger 1: zero-token skip; _memory must be present in preflight tool args.
    const run1 = await svc.triggerNow(sched.scheduleId);
    assert.equal(run1.status, 'preflight_skipped');
    assert.equal(run1.tokensUsed, 0);
    assert.ok(memorySnapshots[0], 'preflight dispatch captured');
    assert.ok(memorySnapshots[0]!['_memory'], '_memory injected for non-custom preflight tool');
    assert.equal((memorySnapshots[0] as Record<string, unknown>)['probe_timeout_ms'], 1500, 'preflightArgs preserved');
    assert.equal(workflowDispatches, 0, 'workflow not woken on skip');
    const cursor = store.getAgentMemoryEntry('ops-patrol', 'fleet_signature');
    assert.equal(cursor?.kind, 'cursor');
    assert.equal(cursor?.value, 'sig1', 'cursor_updates from stats envelope persisted');

    // Trigger 2: preflight must observe the persisted cursor via _memory.cursors.
    const run2 = await svc.triggerNow(sched.scheduleId);
    assert.equal(run2.status, 'preflight_skipped');
    const memory2 = memorySnapshots[1]!['_memory'] as { cursors: Record<string, unknown> };
    assert.equal(memory2.cursors['fleet_signature'], 'sig1', 'second preflight sees persisted cursor');
    assert.equal(workflowDispatches, 0);

    // Trigger 3: should_wake true → payload spreads into workflow inputs top-level.
    mode = 'wake';
    const run3 = await svc.triggerNow(sched.scheduleId);
    assert.equal(workflowDispatches, 1);
    assert.equal(run3.status, 'succeeded');
    assert.deepEqual(workflowInputs[0]!['offline_node_ids'], ['vps-x'], 'payload spread into workflow inputs');
    assert.equal(typeof workflowInputs[0]!['_schedule'], 'object');
    const cursorAfter = store.getAgentMemoryEntry('ops-patrol', 'fleet_signature');
    assert.equal(cursorAfter?.value, 'sig2');
  } finally {
    cleanup();
  }
});

test('preflight stats envelope falls back per-field to top-level keys', async () => {
  const { store, cleanup } = createTempStore();
  try {
    let call = 0;
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async () => {
        call++;
        if (call === 1) {
          // Tool wrapper envelope: ok/summary top-level, everything else in stats.
          return preflightTaskView({
            ok: true,
            summary: 'stats-only envelope',
            stats: { should_wake: false, summary: 'stats-only envelope', cursor_updates: { a: 1 } },
          });
        }
        // Legacy top-level shape keeps working.
        return preflightTaskView({ ok: true, should_wake: false, summary: 'legacy top-level' });
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('not used');
      },
      defaultWorkspace: () => process.cwd(),
    });
    const sched = svc.createSchedule({
      name: 'Envelope Check',
      targetKind: 'workflow',
      targetId: 'wf',
      triggerKind: 'interval',
      intervalSeconds: 300,
      memoryNamespace: 'env-check',
      preflightTool: 'ops_fleet_preflight',
    });
    const run1 = await svc.triggerNow(sched.scheduleId);
    assert.equal(run1.status, 'preflight_skipped');
    assert.equal(run1.summary, 'stats-only envelope', 'summary falls back to stats envelope');
    assert.equal(store.getAgentMemoryEntry('env-check', 'a')?.value, 1, 'cursor_updates read from stats');

    const run2 = await svc.triggerNow(sched.scheduleId);
    assert.equal(run2.status, 'preflight_skipped');
    assert.equal(run2.summary, 'legacy top-level');
  } finally {
    cleanup();
  }
});
