import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateToolWorkerToolArgs } from '../../dispatcher/core/tool-args-validation.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { classifyTaskFailure } from '../../dispatcher/core/task-recovery.js';
import { ToolWorkerAdapter } from '../../dispatcher/adapters/tool-worker.js';

test('validateToolWorkerToolArgs checks required tool arguments', () => {
  assert.equal(validateToolWorkerToolArgs('fs_write', { path: 'a.html', content: '' }), null);
  assert.match(validateToolWorkerToolArgs('fs_write', { path: 'a.html' }) ?? '', /fs_write requires string tool_args\.content/);
  assert.match(validateToolWorkerToolArgs('fs_write', { content: '<html/>' }) ?? '', /fs_write requires tool_args\.path/);
  assert.equal(validateToolWorkerToolArgs('fs_edit', { path: 'a', target: 'x', replacement: '' }), null);
  assert.match(validateToolWorkerToolArgs('fs_edit', { path: 'a' }) ?? '', /fs_edit requires/);
  assert.match(validateToolWorkerToolArgs('shell_exec', {}) ?? '', /shell_exec|Shell command/);
  assert.match(validateToolWorkerToolArgs('fs_read', {}) ?? '', /fs_read requires/);
  assert.match(validateToolWorkerToolArgs('fs_mkdir', {}) ?? '', /fs_mkdir requires/);
  assert.match(validateToolWorkerToolArgs('rg_search', {}) ?? '', /rg_search requires/);
  assert.equal(validateToolWorkerToolArgs('custom_tool_run', undefined), null);
});

test('invalid tool arguments throw PolicyViolationError and are not retried', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-tool-val-'));
  try {
    const adapter = new ToolWorkerAdapter({} as never);
    await assert.rejects(
      () => adapter.execute({
        runId: 'run_test_val',
        role: { name: 'tool_runner', tools: ['fs_write'], permission_tier: 'execute' },
        request: { task: 'write', inputs: { tool: 'fs_write', tool_args: { path: 'x.html' } } },
        workspace: { workdir: dir },
        signal: new AbortController().signal,
        onEvent: () => {},
      } as never),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_request',
    );
    assert.equal(fs.existsSync(path.join(dir, 'x.html')), false);

    const classified = classifyTaskFailure({
      errorCode: 'policy_violation',
      cancelled: false,
      timedOut: false,
      policyViolation: true,
      idempotent: true,
      attempt: 1,
      maxRetries: 1,
      dispatcherClosed: false,
    });
    assert.equal(classified.decision, 'fail');
    assert.equal(classified.retryable, false);
    assert.equal(classified.reasonCode, 'policy_violation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
