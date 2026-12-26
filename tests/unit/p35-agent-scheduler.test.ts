import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentScheduleService, type ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import {
  computeNextCronDate,
  parseCronExpression,
  validateCronExpression,
} from '../../dispatcher/core/cron-parser.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { renderSchedulesClientScript } from '../../dispatcher/web/ui/views/schedules.js';

function createTempStore(): { store: StateStore; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p35-unit-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  return {
    store,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTaskView(overrides: Partial<ScheduledTaskView> = {}): ScheduledTaskView {
  return {
    run_id: `run_${Math.random().toString(36).slice(2, 10)}`,
    role: 'coding/reviewer',
    status: 'succeeded',
    summary: 'Completed check',
    result: { summary: 'Completed check', usage: { total_tokens: 400 } },
    ...overrides,
  };
}

test('P35.1 cron parser handles expressions, aliases, timezones, and rejects invalid syntax', () => {
  const parsed = parseCronExpression('*/15 9-17 * * 1-5');
  assert.deepEqual([...parsed.minutes], [0, 15, 30, 45]);
  assert.equal(parsed.hours.has(9), true);
  assert.equal(parsed.hours.has(18), false);

  const from = new Date('2026-12-26T08:50:00.000Z');
  const nextUtc = computeNextCronDate('0 9 * * *', from, 'UTC');
  assert.equal(nextUtc.toISOString(), '2026-12-26T09:00:00.000Z');

  // 09:00 Asia/Shanghai == 01:00 UTC next day
  const nextShanghai = computeNextCronDate('0 9 * * *', from, 'Asia/Shanghai');
  assert.equal(nextShanghai.toISOString(), '2026-12-27T01:00:00.000Z');

  const alias = computeNextCronDate('@daily', from, 'UTC');
  assert.equal(alias.toISOString(), '2026-12-27T00:00:00.000Z');

  assert.equal(validateCronExpression('invalid cron', 'UTC').valid, false);
  assert.equal(validateCronExpression('61 * * * *', 'UTC').valid, false);
  assert.equal(validateCronExpression('0 9 * * *', 'Mars/Phobos').valid, false);
});

test('P35.2 zero-token preflight skips LLM wake, updates cursors, and preserves daily budget', async () => {
  const { store, cleanup } = createTempStore();
  let dispatchCount = 0;
  try {
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async () => {
        dispatchCount++;
        return makeTaskView();
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('not used');
      },
      defaultWorkspace: () => process.cwd(),
      runPreflight: async () => ({
        shouldWake: false,
        summary: 'No new commits since abc123',
        cursorUpdates: { last_checked_sha: 'abc123' },
      }),
    });

    const sched = svc.createSchedule({
      name: 'Nightly Auditor',
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      triggerKind: 'interval',
      intervalSeconds: 300,
      preflightTool: 'custom:git_delta_check',
      maxDailyRuns: 1,
    });

    const run1 = await svc.triggerNow(sched.scheduleId);
    assert.equal(run1.status, 'preflight_skipped');
    assert.equal(run1.tokensUsed, 0);
    assert.equal(dispatchCount, 0);

    const cursor = store.getAgentMemoryEntry(sched.memoryNamespace, 'last_checked_sha');
    assert.equal(cursor?.kind, 'cursor');
    assert.equal(cursor?.value, 'abc123');

    // Preflight skip must NOT exhaust maxDailyRuns=1
    const run2 = await svc.triggerNow(sched.scheduleId, { skipPreflight: true });
    assert.equal(run2.status, 'succeeded');
    assert.equal(dispatchCount, 1);

    // Second real wake on same day must be budget_blocked
    const run3 = await svc.triggerNow(sched.scheduleId, { skipPreflight: true });
    assert.equal(run3.status, 'budget_blocked');
    assert.equal(dispatchCount, 1);
  } finally {
    cleanup();
  }
});

test('P35.3 persistent memory injects into prompt, persists updates, redacts secrets, and enforces size cap', async () => {
  const { store, cleanup } = createTempStore();
  let seenPrompt = '';
  try {
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async (req) => {
        seenPrompt = String(req['task'] ?? '');
        return makeTaskView({
          result: {
            summary: 'Audited 3 commits',
            cursor_updates: { last_reviewed_sha: 'def456' },
            memory_updates: { known_rule: 'Ignore generated dist/ diffs' },
            usage: { total_tokens: 1250 },
          },
        });
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('not used');
      },
      defaultWorkspace: () => process.cwd(),
    });

    const sched = svc.createSchedule({
      name: 'Repo Reviewer',
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      triggerKind: 'cron',
      cronExpr: '0 2 * * *',
      memoryNamespace: 'agent:repo-reviewer',
      taskPrompt: 'Audit commits since last cursor.',
    });

    store.putAgentMemoryEntry({
      namespace: 'agent:repo-reviewer',
      entryKey: 'last_reviewed_sha',
      kind: 'cursor',
      value: 'aaa111',
    });

    // Secret redaction check
    const secretEntry = store.putAgentMemoryEntry({
      namespace: 'agent:repo-reviewer',
      entryKey: 'note_with_secret',
      kind: 'semantic',
      value: 'Token was sk-1234567890abcdefghijklmnopqrstuvwxyz',
    });
    assert.equal(String(secretEntry.value).includes('sk-1234567890'), false);

    // Oversized entry rejected
    assert.throws(() => {
      store.putAgentMemoryEntry({
        namespace: 'agent:repo-reviewer',
        entryKey: 'too_big',
        kind: 'semantic',
        value: 'x'.repeat(20_000),
      });
    }, /exceeds max size/);

    const run = await svc.triggerNow(sched.scheduleId);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.tokensUsed, 1250);
    assert.match(seenPrompt, /Persistent Agent Memory/);
    assert.match(seenPrompt, /aaa111/);
    assert.match(seenPrompt, /Audit commits since last cursor/);

    const updatedCursor = store.getAgentMemoryEntry('agent:repo-reviewer', 'last_reviewed_sha');
    assert.equal(updatedCursor?.value, 'def456');
    const rule = store.getAgentMemoryEntry('agent:repo-reviewer', 'known_rule');
    assert.equal(rule?.kind, 'semantic');
    assert.equal(rule?.value, 'Ignore generated dist/ diffs');
    const episodic = store.getAgentMemoryEntry('agent:repo-reviewer', 'last_run_summary');
    assert.equal(episodic?.kind, 'episodic');
  } finally {
    cleanup();
  }
});

test('P35.4 consecutive failure circuit breaker trips, blocks runs, and resets cleanly', async () => {
  const { store, cleanup } = createTempStore();
  let failMode = true;
  try {
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async () => {
        if (failMode) {
          return makeTaskView({ status: 'failed', error: { code: 'err', message: 'Backend down' } });
        }
        return makeTaskView({ status: 'succeeded' });
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('not used');
      },
      defaultWorkspace: () => process.cwd(),
    });

    const sched = svc.createSchedule({
      name: 'Fleet Health Probe',
      targetKind: 'agent',
      targetId: 'ops/deployer',
      triggerKind: 'interval',
      intervalSeconds: 60,
      maxConsecutiveFailures: 2,
    });

    const r1 = await svc.triggerNow(sched.scheduleId);
    assert.equal(r1.status, 'failed');
    assert.equal(svc.getSchedule(sched.scheduleId)?.circuitState, 'closed');

    const r2 = await svc.triggerNow(sched.scheduleId);
    assert.equal(r2.status, 'failed');
    assert.equal(svc.getSchedule(sched.scheduleId)?.circuitState, 'open');

    // Subsequent trigger blocked by open circuit
    const r3 = await svc.triggerNow(sched.scheduleId);
    assert.equal(r3.status, 'circuit_open');

    // Reset circuit and succeed
    const reset = svc.resetCircuit(sched.scheduleId);
    assert.equal(reset?.circuitState, 'closed');
    assert.equal(reset?.consecutiveFailures, 0);

    failMode = false;
    const r4 = await svc.triggerNow(sched.scheduleId);
    assert.equal(r4.status, 'succeeded');
  } finally {
    cleanup();
  }
});

test('P35.5 overlap policy skips concurrent wake and event triggers fire matching schedules', async () => {
  const { store, cleanup } = createTempStore();
  let releaseFirst!: () => void;
  const firstHold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let receivedEventType = '';
  try {
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async (req) => {
        const inputs = (req['inputs'] as Record<string, unknown>) ?? {};
        const extra = (inputs['extra'] as Record<string, unknown>) ?? inputs;
        const ev = extra['_event'] as Record<string, unknown> | undefined;
        if (ev?.['eventType']) {
          receivedEventType = String(ev['eventType']);
          return makeTaskView({ summary: 'Handled event' });
        }
        await firstHold;
        return makeTaskView({ summary: 'Slow run finished' });
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('not used');
      },
      defaultWorkspace: () => process.cwd(),
    });

    const slowSched = svc.createSchedule({
      name: 'Slow Job',
      targetKind: 'agent',
      targetId: 'general/researcher',
      triggerKind: 'interval',
      intervalSeconds: 60,
      overlapPolicy: 'skip',
    });

    const p1 = svc.triggerNow(slowSched.scheduleId);
    // Allow p1 to register inFlight
    await new Promise((r) => setTimeout(r, 20));
    const p2 = await svc.triggerNow(slowSched.scheduleId);
    assert.equal(p2.status, 'overlap_skipped');
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 'succeeded');

    const eventSched = svc.createSchedule({
      name: 'Degraded Node Watchdog',
      targetKind: 'agent',
      targetId: 'ops/deployer',
      triggerKind: 'event',
      eventType: 'node.degraded',
    });
    assert.equal(eventSched.nextRunAt, null);

    const eventRuns = await svc.emitEvent('node.degraded', { nodeId: 'tokyo-vps' });
    assert.equal(eventRuns.length, 1);
    assert.equal(eventRuns[0]?.status, 'succeeded');
    assert.equal(receivedEventType, 'node.degraded');
  } finally {
    cleanup();
  }
});

test('P35.6 schedules Dashboard client script compiles cleanly', () => {
  const script = renderSchedulesClientScript();
  assert.doesNotThrow(() => new Function(script));
});
