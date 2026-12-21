import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_MAX_SHELL_EXEC_TIMEOUT_SECONDS,
  DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS,
  resolveShellExecTimeoutSeconds,
} from '../../dispatcher/adapters/tool-worker.js';
import {
  CustomToolRegistry,
  DEFAULT_MAX_CUSTOM_TOOL_TIMEOUT_SECONDS,
} from '../../dispatcher/core/custom-tools.js';

describe('shell_exec & custom_tool timeout bounds', () => {
  it('keeps 30s default for shell_exec while honoring role-aligned ceiling (600s default)', () => {
    assert.equal(resolveShellExecTimeoutSeconds(undefined), DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS);
    assert.equal(resolveShellExecTimeoutSeconds(300), 300);
    assert.equal(resolveShellExecTimeoutSeconds(600), 600);
    assert.equal(resolveShellExecTimeoutSeconds(9999), DEFAULT_MAX_SHELL_EXEC_TIMEOUT_SECONDS);
  });

  it('clamps shell_exec timeout to caller-supplied role timeout_seconds and guards invalid inputs', () => {
    assert.equal(resolveShellExecTimeoutSeconds(300, 180), 180);
    assert.equal(resolveShellExecTimeoutSeconds(750, 900), 750);
    assert.equal(resolveShellExecTimeoutSeconds(1200, 900), 900);
    assert.equal(resolveShellExecTimeoutSeconds(0, 600), 1);
    assert.equal(resolveShellExecTimeoutSeconds(-5, 600), 1);
    assert.equal(resolveShellExecTimeoutSeconds(Number.NaN, 600), DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS);
    assert.equal(resolveShellExecTimeoutSeconds(Number.POSITIVE_INFINITY, 600), DEFAULT_SHELL_EXEC_TIMEOUT_SECONDS);
    assert.equal(resolveShellExecTimeoutSeconds(300, 0), 300);
  });

  describe('CustomToolRegistry timeout alignment', () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-custom-tool-timeout-'));
    });

    afterEach(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    it('allows custom tool timeouts up to 600s by default and respects max_timeout_seconds', async () => {
      const reg = new CustomToolRegistry(tmpDir);
      const t300 = await reg.createTool({
        name: 'long_runner',
        description: 'Long running custom tool',
        runtime: 'node',
        code: 'console.log("ok");\n',
        timeout_seconds: 300,
      });
      assert.equal(t300.timeout_seconds, 300);

      const tClampedDefault = await reg.createTool({
        name: 'too_long_default',
        description: 'Clamped to default cap',
        runtime: 'node',
        code: 'console.log("ok");\n',
        timeout_seconds: 9999,
      });
      assert.equal(tClampedDefault.timeout_seconds, DEFAULT_MAX_CUSTOM_TOOL_TIMEOUT_SECONDS);

      const tClampedRole = await reg.createTool({
        name: 'role_capped',
        description: 'Clamped to role cap',
        runtime: 'node',
        code: 'console.log("ok");\n',
        timeout_seconds: 500,
        max_timeout_seconds: 240,
      });
      assert.equal(tClampedRole.timeout_seconds, 240);
    });
  });
});
