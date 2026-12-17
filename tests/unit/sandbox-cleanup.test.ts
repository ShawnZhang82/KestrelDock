import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withSandboxCleanup } from '../../dispatcher/platforms/sandbox-cleanup.js';

test('withSandboxCleanup runs cleanup after successful operation', async () => {
  let cleanupCount = 0;
  const result = await withSandboxCleanup(
    { cleanup: async () => { cleanupCount += 1; } },
    async () => 'ok',
  );
  assert.equal(result, 'ok');
  assert.equal(cleanupCount, 1);
});

test('withSandboxCleanup runs cleanup when operation throws', async () => {
  let cleanupCount = 0;
  await assert.rejects(
    withSandboxCleanup(
      { cleanup: async () => { cleanupCount += 1; } },
      async () => { throw new Error('worker failed'); },
    ),
    /worker failed/,
  );
  assert.equal(cleanupCount, 1);
});

test('withSandboxCleanup preserves operation and cleanup errors', async () => {
  await assert.rejects(
    withSandboxCleanup(
      { cleanup: async () => { throw new Error('cleanup failed'); } },
      async () => { throw new Error('worker failed'); },
    ),
    (error: unknown) =>
      error instanceof AggregateError &&
      error.errors.some((item) => item instanceof Error && item.message === 'worker failed') &&
      error.errors.some((item) => item instanceof Error && item.message === 'cleanup failed'),
  );
});
