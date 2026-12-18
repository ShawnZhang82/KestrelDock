import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildWorkerLogCallback, MAX_STRUCTURED_WORKER_LOG_BYTES } from '../../dispatcher/core/worker-log.js';
import type { WorkerExecutionContext } from '../../dispatcher/core/types.js';

describe('worker log event builder', () => {
  it('attributes agent output from the trusted request and bounds event payloads', () => {
    const events: Array<Record<string, unknown>> = [];
    const ctx = {
      request: { agent_id: 'agent-reviewer', agent_version: '2.3.1' },
      role: { adapter: 'pi_worker' },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    } as unknown as WorkerExecutionContext;

    buildWorkerLogCallback(ctx)('x'.repeat(MAX_STRUCTURED_WORKER_LOG_BYTES + 500));

    assert.equal(events.length, 1);
    assert.equal(events[0]?.['type'], 'worker_log');
    assert.equal(events[0]?.['source'], 'agent');
    assert.equal(events[0]?.['component'], 'pi_worker');
    assert.equal(events[0]?.['level'], 'info');
    assert.equal(Buffer.byteLength(events[0]?.['message'] as string, 'utf8'), MAX_STRUCTURED_WORKER_LOG_BYTES);
    assert.equal(events[0]?.['truncated'], true);
    assert.equal(events[0]?.['agent_id'], 'agent-reviewer');
    assert.equal(events[0]?.['agent_version'], '2.3.1');
  });

  it('keeps multibyte structured messages within the 4 KiB UTF-8 budget', () => {
    const events: Array<Record<string, unknown>> = [];
    const ctx = {
      request: {},
      role: { adapter: 'cli_worker' },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    } as unknown as WorkerExecutionContext;

    buildWorkerLogCallback(ctx)('中'.repeat(3000));

    const message = events[0]?.['message'] as string;
    assert.equal(events[0]?.['truncated'], true);
    assert.ok(Buffer.byteLength(message, 'utf8') <= MAX_STRUCTURED_WORKER_LOG_BYTES);
  });

  it('attributes non-agent output to the worker and skips empty chunks', () => {
    const events: Array<Record<string, unknown>> = [];
    const ctx = {
      request: {},
      role: { adapter: 'cli_worker' },
      onEvent: (event: Record<string, unknown>) => events.push(event),
    } as unknown as WorkerExecutionContext;

    const emit = buildWorkerLogCallback(ctx);
    emit('');
    emit('hello worker\n');

    assert.equal(events.length, 1);
    assert.equal(events[0]?.['source'], 'worker');
    assert.equal(events[0]?.['component'], 'cli_worker');
    assert.equal(events[0]?.['message'], 'hello worker\n');
    assert.equal(events[0]?.['truncated'], undefined);
  });
});
