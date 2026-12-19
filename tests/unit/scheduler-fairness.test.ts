import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskScheduler } from '../../dispatcher/core/scheduler.js';
import type { ResourceMonitor } from '../../dispatcher/core/types.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function createScheduler(options: { modelSlots?: number; maxStarvationMs?: number } = {}) {
  const monitor: ResourceMonitor = {
    name: 'scheduler-fairness-test',
    sample: async () => ({ pressureLevel: 'normal', timestamp: new Date().toISOString() }),
  };
  return new TaskScheduler({
    maxQueueSize: 20,
    activeModelWorkers: options.modelSlots ?? 1,
    activeToolWorkers: 1,
    degradeOnWarnTo: options.modelSlots ?? 1,
    degradeOnCriticalTo: 0,
    maxStarvationMs: options.maxStarvationMs ?? 60_000,
  }, monitor);
}

function job(params: {
  runId: string;
  roleKey: string;
  priority?: number;
  roleConcurrencyLimit?: number | null;
  started: () => void;
  wait?: Promise<void>;
}) {
  return {
    runId: params.runId,
    kind: 'model' as const,
    affinityKey: params.roleKey,
    priority: params.priority ?? 0,
    roleKey: params.roleKey,
    roleConcurrencyLimit: params.roleConcurrencyLimit ?? null,
    enqueuedAt: Date.now(),
    timeoutMs: 5000,
    execute: async () => {
      params.started();
      await params.wait;
    },
  };
}

async function waitFor(promise: Promise<void>, ms = 1500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('round-robins equal-priority roles while keeping FIFO order within each role', async () => {
  const scheduler = createScheduler({ modelSlots: 1 });
  const anchorStarted = deferred();
  const releaseAnchor = deferred();
  const a1Started = deferred();
  const releaseA1 = deferred();
  const b1Started = deferred();
  const releaseB1 = deferred();
  const a2Started = deferred();
  const releaseA2 = deferred();
  const order: string[] = [];

  await scheduler.enqueue(job({ runId: 'anchor', roleKey: 'anchor', started: () => anchorStarted.resolve(), wait: releaseAnchor.promise }));
  await waitFor(anchorStarted.promise);
  await scheduler.enqueue(job({ runId: 'a1', roleKey: 'role-a', started: () => { order.push('role-a-1'); a1Started.resolve(); }, wait: releaseA1.promise }));
  await scheduler.enqueue(job({ runId: 'b1', roleKey: 'role-b', started: () => { order.push('role-b-1'); b1Started.resolve(); }, wait: releaseB1.promise }));
  await scheduler.enqueue(job({ runId: 'a2', roleKey: 'role-a', started: () => { order.push('role-a-2'); a2Started.resolve(); }, wait: releaseA2.promise }));

  releaseAnchor.resolve();
  await waitFor(a1Started.promise);
  releaseA1.resolve();
  await waitFor(b1Started.promise);
  releaseB1.resolve();
  await waitFor(a2Started.promise);
  assert.deepEqual(order, ['role-a-1', 'role-b-1', 'role-a-2']);
  releaseA2.resolve();
});

test('dispatches higher-priority work before lexically earlier lower-priority roles', async () => {
  const scheduler = createScheduler({ modelSlots: 1, maxStarvationMs: 5000 });
  const anchorStarted = deferred();
  const releaseAnchor = deferred();
  const highStarted = deferred();
  const releaseHigh = deferred();
  const lowStarted = deferred();
  const releaseLow = deferred();
  let lowCalls = 0;

  await scheduler.enqueue(job({ runId: 'anchor', roleKey: 'anchor', started: () => anchorStarted.resolve(), wait: releaseAnchor.promise }));
  await waitFor(anchorStarted.promise);
  await scheduler.enqueue(job({ runId: 'low', roleKey: 'a-low', priority: -10, started: () => { lowCalls += 1; lowStarted.resolve(); }, wait: releaseLow.promise }));
  await scheduler.enqueue(job({ runId: 'high', roleKey: 'z-high', priority: 10, started: () => highStarted.resolve(), wait: releaseHigh.promise }));
  releaseAnchor.resolve();
  await waitFor(highStarted.promise);
  assert.equal(lowCalls, 0, 'lower-priority role must wait while higher-priority work is not starved');
  releaseHigh.resolve();
  await waitFor(lowStarted.promise);
  assert.equal(lowCalls, 1);
  releaseLow.resolve();
});

test('starvation threshold lets a waiting lower-priority role run before a high-priority backlog', async () => {
  const scheduler = createScheduler({ modelSlots: 1, maxStarvationMs: 15 });
  const anchorStarted = deferred();
  const releaseAnchor = deferred();
  const high1Started = deferred();
  const releaseHigh1 = deferred();
  const lowStarted = deferred();
  const releaseLow = deferred();
  const high2Started = deferred();
  const releaseHigh2 = deferred();
  const order: string[] = [];

  await scheduler.enqueue(job({ runId: 'anchor', roleKey: 'anchor', started: () => anchorStarted.resolve(), wait: releaseAnchor.promise }));
  await waitFor(anchorStarted.promise);
  await scheduler.enqueue(job({ runId: 'high-1', roleKey: 'priority-high', priority: 10, started: () => { order.push('high-1'); high1Started.resolve(); }, wait: releaseHigh1.promise }));
  await scheduler.enqueue(job({ runId: 'high-2', roleKey: 'priority-high', priority: 10, started: () => { order.push('high-2'); high2Started.resolve(); }, wait: releaseHigh2.promise }));
  await scheduler.enqueue(job({ runId: 'low-1', roleKey: 'priority-low', priority: -5, started: () => { order.push('low-1'); lowStarted.resolve(); }, wait: releaseLow.promise }));
  await new Promise((resolve) => setTimeout(resolve, 35));

  releaseAnchor.resolve();
  await waitFor(high1Started.promise);
  releaseHigh1.resolve();
  await waitFor(lowStarted.promise);
  assert.deepEqual(order, ['high-1', 'low-1']);
  releaseLow.resolve();
  await waitFor(high2Started.promise);
  releaseHigh2.resolve();
});

test('enforces per-role concurrency without blocking other roles and reports role queue stats', async () => {
  const scheduler = createScheduler({ modelSlots: 2 });
  const a1Started = deferred();
  const releaseA1 = deferred();
  const a2Started = deferred();
  const releaseA2 = deferred();
  let a2Calls = 0;
  const b1Started = deferred();
  const releaseB1 = deferred();

  await scheduler.enqueue(job({ runId: 'a1', roleKey: 'role-a', roleConcurrencyLimit: 1, started: () => a1Started.resolve(), wait: releaseA1.promise }));
  await waitFor(a1Started.promise);
  await scheduler.enqueue(job({ runId: 'a2', roleKey: 'role-a', roleConcurrencyLimit: 1, started: () => { a2Calls += 1; a2Started.resolve(); }, wait: releaseA2.promise }));
  await scheduler.enqueue(job({ runId: 'b1', roleKey: 'role-b', started: () => b1Started.resolve(), wait: releaseB1.promise }));
  await waitFor(b1Started.promise);

  assert.equal(a2Calls, 0, 'role-a must not exceed its configured concurrency limit');
  const roleA = scheduler.getStats().roleQueues.find((entry) => entry.roleKey === 'role-a');
  assert.deepEqual(roleA && {
    active: roleA.active,
    queued: roleA.queued,
    concurrencyLimit: roleA.concurrencyLimit,
  }, { active: 1, queued: 1, concurrencyLimit: 1 });
  assert.equal(scheduler.getStats().fairnessPolicy, 'priority_then_role_round_robin');
  assert.equal(scheduler.getStats().maxStarvationMs, 60_000);

  releaseA1.resolve();
  await waitFor(a2Started.promise);
  assert.equal(a2Calls, 1);
  releaseA2.resolve();
  releaseB1.resolve();
});

test('applies bounded runtime role concurrency overrides and wakes queued work', async () => {
  const scheduler = createScheduler({ modelSlots: 2 });
  const a1Started = deferred();
  const releaseA1 = deferred();
  const a2Started = deferred();
  const releaseA2 = deferred();
  await scheduler.enqueue(job({ runId: 'override-a1', roleKey: 'general/tool_runner', roleConcurrencyLimit: 1, started: () => a1Started.resolve(), wait: releaseA1.promise }));
  await waitFor(a1Started.promise);
  await scheduler.enqueue(job({ runId: 'override-a2', roleKey: 'general/tool_runner', roleConcurrencyLimit: 1, started: () => a2Started.resolve(), wait: releaseA2.promise }));

  assert.equal(scheduler.getRoleConcurrencyOverride('general/tool_runner'), null);
  const previous = scheduler.setRoleConcurrencyOverride('general/tool_runner', 2);
  assert.equal(previous, null);
  await waitFor(a2Started.promise);
  const roleQueue = scheduler.getStats().roleQueues.find((entry) => entry.roleKey === 'general/tool_runner');
  assert.deepEqual(roleQueue && { active: roleQueue.active, queued: roleQueue.queued, concurrencyLimit: roleQueue.concurrencyLimit }, {
    active: 2, queued: 0, concurrencyLimit: 2,
  });
  assert.equal(scheduler.getRoleConcurrencyOverride('general/tool_runner'), 2);

  assert.equal(scheduler.setRoleConcurrencyOverride('general/tool_runner', 1), 2);
  assert.equal(scheduler.getStats().roleQueues.find((entry) => entry.roleKey === 'general/tool_runner')?.active, 2,
    'lowering the limit does not preempt active jobs');
  assert.equal(scheduler.setRoleConcurrencyOverride('general/tool_runner', null), 1);
  assert.equal(scheduler.getRoleConcurrencyOverride('general/tool_runner'), null);
  assert.throws(() => scheduler.setRoleConcurrencyOverride('general/tool_runner', 0), RangeError);
  assert.throws(() => scheduler.setRoleConcurrencyOverride('general/tool_runner', 65), RangeError);
  assert.throws(() => scheduler.setRoleConcurrencyOverride('general/../tool_runner', 2), RangeError);
  releaseA1.resolve();
  releaseA2.resolve();
});

test('validates task priority and role concurrency limits at queue admission', async () => {
  const scheduler = createScheduler();
  let invalidSequence = 0;
  const makeInvalid = (overrides: Record<string, unknown>) => ({
    runId: `invalid-${++invalidSequence}`,
    kind: 'model' as const,
    affinityKey: 'role',
    priority: 0,
    roleKey: 'role',
    enqueuedAt: Date.now(),
    timeoutMs: 5000,
    execute: async () => {},
    ...overrides,
  });
  await assert.rejects(() => scheduler.enqueue(makeInvalid({ priority: 11 }) as never), RangeError);
  await assert.rejects(() => scheduler.enqueue(makeInvalid({ roleConcurrencyLimit: 0 }) as never), RangeError);
  await assert.rejects(() => scheduler.enqueue(makeInvalid({ roleKey: ' ' }) as never), RangeError);
});
