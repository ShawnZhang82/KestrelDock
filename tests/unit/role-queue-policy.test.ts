import assert from 'node:assert/strict';
import test from 'node:test';
import { RoleEntrySchema } from '../../dispatcher/core/registry.js';

const base = { adapter: 'generic_agent' as const };

test('defaults role priority to zero and per-node concurrency to uncapped', () => {
  const parsed = RoleEntrySchema.parse(base);
  assert.equal(parsed.queue_priority, 0);
  assert.equal(parsed.max_concurrent_tasks, null);
});

test('accepts inclusive priority and concurrency boundaries', () => {
  assert.equal(RoleEntrySchema.parse({ ...base, queue_priority: -10 }).queue_priority, -10);
  assert.equal(RoleEntrySchema.parse({ ...base, queue_priority: 10 }).queue_priority, 10);
  assert.equal(RoleEntrySchema.parse({ ...base, max_concurrent_tasks: 1 }).max_concurrent_tasks, 1);
  assert.equal(RoleEntrySchema.parse({ ...base, max_concurrent_tasks: 64 }).max_concurrent_tasks, 64);
  assert.equal(RoleEntrySchema.parse({ ...base, max_concurrent_tasks: null }).max_concurrent_tasks, null);
});

test('rejects out-of-range role priority and concurrency values', () => {
  assert.throws(() => RoleEntrySchema.parse({ ...base, queue_priority: -11 }));
  assert.throws(() => RoleEntrySchema.parse({ ...base, queue_priority: 11 }));
  assert.throws(() => RoleEntrySchema.parse({ ...base, max_concurrent_tasks: 0 }));
  assert.throws(() => RoleEntrySchema.parse({ ...base, max_concurrent_tasks: 65 }));
});
