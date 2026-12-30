import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateDispatchRequest, PolicyViolationError } from '../../dispatcher/core/policy.js';
import { OmlxBackend } from '../../dispatcher/backends/omlx.js';
import type { ReasoningMode, RoleDefinition } from '../../dispatcher/core/types.js';

function makeRole(): RoleDefinition {
  return {
    id: 'general/researcher',
    name: 'researcher',
    adapter: 'generic_agent',
    permission_tier: 'read',
    write_access: 'artifacts_only',
    timeout_seconds: 600,
    tools: [],
  } as unknown as RoleDefinition;
}

test('validateDispatchRequest accepts and preserves valid reasoning_mode and rejects invalid values', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-rm-pol-'));
  const role = makeRole();
  try {
    for (const mode of ['off', 'low', 'medium', 'high'] as const) {
      const res = validateDispatchRequest({ role: role.id, task: 't', reasoning_mode: mode }, role, { defaultWorkspace: tmp, maxWaitSeconds: 25 });
      assert.equal(res.request.reasoning_mode, mode);
    }
    const noMode = validateDispatchRequest({ role: role.id, task: 't' }, role, { defaultWorkspace: tmp, maxWaitSeconds: 25 });
    assert.equal(noMode.request.reasoning_mode, undefined);

    for (const bad of ['ultra', 123, null, {}]) {
      assert.throws(
        () => validateDispatchRequest({ role: role.id, task: 't', reasoning_mode: bad }, role, { defaultWorkspace: tmp, maxWaitSeconds: 25 }),
        (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_request',
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

class ExposedOmlx extends OmlxBackend {
  public callTranslate(mode?: ReasoningMode) {
    return this.translateReasoningParams(mode);
  }
}

test('OmlxBackend translates reasoning_mode to reasoning_effort and enable_thinking', () => {
  const b = new ExposedOmlx('local', { driver: 'omlx_openai', base_url: 'http://127.0.0.1:8800', api_key: 'x' } as never);
  assert.deepEqual(b.callTranslate('off'), { chat_template_kwargs: { enable_thinking: false } });
  assert.deepEqual(b.callTranslate(undefined), {});
  for (const mode of ['low', 'medium', 'high'] as const) {
    const out = b.callTranslate(mode);
    assert.equal(out['reasoning_effort'], mode);
    assert.deepEqual(out['chat_template_kwargs'], { enable_thinking: true, reasoning_effort: mode });
  }
});
