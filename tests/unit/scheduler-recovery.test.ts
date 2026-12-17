import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskScheduler } from '../../dispatcher/core/scheduler.js';
import type { ResourceMonitor } from '../../dispatcher/core/types.js';

function createScheduler(sample?: () => Promise<void>): TaskScheduler {
  const monitor: ResourceMonitor = {
    name: 'scheduler-recovery-test',
    sample: async () => {
      await sample?.();
      return { pressureLevel: 'normal', timestamp: new Date().toISOString() };
    },
  };
  return new TaskScheduler({
    maxQueueSize: 10,
    activeModelWorkers: 1,
    activeToolWorkers: 1,
    degradeOnWarnTo: 1,
    degradeOnCriticalTo: 0,
    maxStarvationMs: 30_000,
  }, monitor);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('deduplicates duplicate delivery for the same active run id', async () => {
  const scheduler = createScheduler();
  const started = deferred();
  const release = deferred();
  const finished = deferred();
  let calls = 0;
  await scheduler.enqueue({
    runId: 'run_duplicate', kind: 'tool', affinityKey: 'a', priority: 0,
    enqueuedAt: Date.now(), timeoutMs: 5000,
    execute: async () => { calls += 1; started.resolve(); await release.promise; finished.resolve(); },
  });
  await started.promise;
  const duplicate = await scheduler.enqueue({
    runId: 'run_duplicate', kind: 'tool', affinityKey: 'a', priority: 0,
    enqueuedAt: Date.now(), timeoutMs: 5000,
    execute: async () => { calls += 1; },
  });
  assert.equal(duplicate, 0);
  release.resolve();
  await finished.promise;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);
});

test('queues a guarded retry behind the still-cleaning previous attempt without concurrent execution', async () => {
  const scheduler = createScheduler();
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const secondStarted = deferred();
  const releaseSecond = deferred();
  let calls = 0;
  await scheduler.enqueue({
    runId: 'run_retry_same', kind: 'tool', affinityKey: 'a', priority: 0,
    enqueuedAt: Date.now(), timeoutMs: 5000,
    execute: async () => { calls += 1; firstStarted.resolve(); await releaseFirst.promise; },
  });
  await firstStarted.promise;
  let queued = true;
  const position = await scheduler.enqueue({
    runId: 'run_retry_same', kind: 'tool', affinityKey: 'a', priority: 0,
    enqueuedAt: Date.now(), timeoutMs: 5000,
    shouldEnqueue: () => queued,
    execute: async () => { calls += 1; secondStarted.resolve(); await releaseSecond.promise; },
  });
  assert.equal(position, 1);
  assert.equal(calls, 1);
  releaseFirst.resolve();
  await secondStarted.promise;
  assert.equal(calls, 2);
  queued = false;
  releaseSecond.resolve();
});

test('does not admit a retry after persisted task state changed during async admission', async () => {
  const sampleEntered = deferred();
  const releaseSample = deferred();
  const scheduler = createScheduler(async () => {
    sampleEntered.resolve();
    await releaseSample.promise;
  });
  let taskStillQueued = true;
  let calls = 0;
  const enqueue = scheduler.enqueue({
    runId: 'run_cancel_race', kind: 'tool', affinityKey: 'a', priority: 0,
    enqueuedAt: Date.now(), timeoutMs: 5000,
    shouldEnqueue: () => taskStillQueued,
    execute: async () => { calls += 1; },
  });
  await sampleEntered.promise;
  taskStillQueued = false;
  releaseSample.resolve();
  const position = await enqueue;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(position, 0);
  assert.equal(scheduler.getStats().queuedTotal, 0);
  assert.equal(calls, 0);
});
