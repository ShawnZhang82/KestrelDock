import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { DockerSandboxProvider } from '../../dispatcher/platforms/docker.js';
import { createPlatformProvider } from '../../dispatcher/platforms/index.js';
import { withSandboxCleanup } from '../../dispatcher/platforms/sandbox-cleanup.js';
import { SandboxPathValidationError } from '../../dispatcher/platforms/sandbox-paths.js';
import {
  buildWindowsJobWrapperScript,
  WindowsRestrictedSandboxProvider,
} from '../../dispatcher/platforms/windows.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

describe('P23 Windows platform provider and windows_restricted sandbox', () => {
  let root = '';
  let workdir = '';
  let runDir = '';

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-win-sandbox-'));
    workdir = path.join(root, 'workspace');
    runDir = path.join(root, 'run');
    await Promise.all([fsp.mkdir(workdir), fsp.mkdir(runDir)]);
  });

  afterEach(async () => {
    if (root) {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('loads windows-generic profile with windows_restricted sandbox_provider', () => {
    const cfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'windows-generic' });
    assert.equal(cfg.profileName, 'windows-generic');
    assert.equal(cfg.platform.os, 'windows');
    assert.equal(cfg.platform.sandbox_provider, 'windows_restricted');
    const provider = createPlatformProvider(cfg);
    assert.equal(provider.sandbox.name, 'windows_restricted');
  });

  it('fails closed on non-win32 platforms without silently downgrading', async () => {
    const sandbox = new WindowsRestrictedSandboxProvider({ platform: 'linux' });
    assert.equal(await sandbox.isAvailable(), false);
    await assert.rejects(
      () =>
        sandbox.wrapCommand('node', ['-v'], {
          profile: 'readonly_local_only',
          workdir,
          runDir,
        }),
      /refusing to silently downgrade sandbox/i,
    );
  });

  it('builds honest windows_job_restricted_host_net wrapper with sanitized env and guaranteed cleanup', async () => {
    const prevSecret = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'sk-test-windows-secret-should-not-leak';
    try {
      const sandbox = new WindowsRestrictedSandboxProvider({
        platform: 'win32',
        powershellBin: 'powershell.exe',
      });
      assert.equal(await sandbox.isAvailable(), true);

      const wrapped = await sandbox.wrapCommand(
        'node',
        ['-e', 'console.log("hi")'],
        {
          profile: 'readonly_local_only',
          workdir,
          runDir,
          env: {
            SAFE_CUSTOM_FLAG: 'yes',
            AWS_SECRET_ACCESS_KEY: 'must-strip',
            KDK_MASTER_TOKEN: 'must-strip-too',
          },
        },
      );

      assert.equal(wrapped.sandboxed, true);
      assert.equal(wrapped.sandboxType, 'windows_job_restricted_host_net:readonly_local_only');
      assert.ok(!wrapped.sandboxType.includes('network_none'));
      assert.equal(wrapped.command, 'powershell.exe');
      assert.ok(wrapped.args.includes('-ExecutionPolicy'));
      assert.ok(wrapped.args.includes('Bypass'));

      const wrapperScriptPath = wrapped.args[wrapped.args.indexOf('-File') + 1]!;
      const sandboxTmpDir = path.dirname(wrapperScriptPath);
      assert.equal(wrapped.env['TMP'], sandboxTmpDir);
      assert.equal(wrapped.env['TEMP'], sandboxTmpDir);
      assert.equal(wrapped.env['TMPDIR'], sandboxTmpDir);
      assert.equal(wrapped.env['KDK_SANDBOX_READONLY_WORKDIR'], '1');
      assert.equal(wrapped.env['SAFE_CUSTOM_FLAG'], 'yes');
      assert.equal(wrapped.env['OPENAI_API_KEY'], undefined);
      assert.equal(wrapped.env['AWS_SECRET_ACCESS_KEY'], undefined);
      assert.equal(wrapped.env['KDK_MASTER_TOKEN'], undefined);

      const scriptText = await fsp.readFile(wrapperScriptPath, 'utf8');
      assert.ok(scriptText.includes('CreateJobObjectW'));
      assert.ok(scriptText.includes('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'));
      assert.ok(scriptText.includes('AssignProcessToJobObject'));
      assert.ok(scriptText.includes('CREATE_SUSPENDED'));
      assert.ok(scriptText.includes('readonly_workdir_violation'));

      const specText = await fsp.readFile(path.join(sandboxTmpDir, 'kdk-job-spec.json'), 'utf8');
      const spec = JSON.parse(specText) as { command: string; args: string[]; profile: string };
      assert.equal(spec.command, 'node');
      assert.deepEqual(spec.args, ['-e', 'console.log("hi")']);
      assert.equal(spec.profile, 'readonly_local_only');

      assert.ok(fs.existsSync(sandboxTmpDir));
      await wrapped.cleanup?.();
      assert.equal(fs.existsSync(sandboxTmpDir), false);
    } finally {
      if (prevSecret === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevSecret;
    }
  });

  it('rejects overlapping or symlinked/junctioned paths before creating sandbox wrapper', async () => {
    const sandbox = new WindowsRestrictedSandboxProvider({
      platform: 'win32',
      powershellBin: 'powershell.exe',
    });

    await assert.rejects(
      () =>
        sandbox.wrapCommand('node', ['-v'], {
          profile: 'readonly_local_only',
          workdir,
          runDir: workdir,
        }),
      (err: unknown) => err instanceof SandboxPathValidationError && err.code === 'overlap',
    );

    const link = path.join(root, 'ws-link');
    fs.symlinkSync(workdir, link, DIR_LINK_TYPE);
    await assert.rejects(
      () =>
        sandbox.wrapCommand('node', ['-v'], {
          profile: 'readonly_local_only',
          workdir: link,
          runDir,
        }),
      (err: unknown) => err instanceof SandboxPathValidationError && err.code === 'final_symlink',
    );
  });

  it('keeps DockerSandboxProvider strictly fail-closed when daemon is unavailable', async () => {
    const docker = new DockerSandboxProvider({
      dockerBin: 'nonexistent-docker-binary-kdk-test',
    });
    assert.equal(await docker.isAvailable(), false);
    await assert.rejects(
      () =>
        docker.wrapCommand('node', ['-v'], {
          profile: 'readonly_local_only',
          workdir,
          runDir,
        }),
      /refusing to silently downgrade sandbox/i,
    );
  });

  it('generates wrapper script with properly escaped spec path', () => {
    const script = buildWindowsJobWrapperScript("C:\\Users\\O'Brien\\tmp\\kdk-job-spec.json");
    assert.ok(script.includes("$specPath = 'C:\\Users\\O''Brien\\tmp\\kdk-job-spec.json'"));
  });

  it(
    'executes command in Win32 Job Object, enforces readonly guard, and kills process tree on termination',
    { skip: process.platform !== 'win32' },
    async () => {
      const sandbox = new WindowsRestrictedSandboxProvider();
      assert.equal(await sandbox.isAvailable(), true);

      // 1. Normal execution + isolated TEMP + cleanup verification
      let observedTmpDir = '';
      const wrappedOk = await sandbox.wrapCommand(
        process.execPath,
        ['-e', 'console.log("WIN_JOB_OK:" + process.env.TEMP)'],
        {
          profile: 'readonly_local_only',
          workdir,
          runDir,
        },
      );
      observedTmpDir = wrappedOk.env['TEMP'] ?? '';
      assert.ok(observedTmpDir && fs.existsSync(observedTmpDir));

      const okRes = await withSandboxCleanup(wrappedOk, async () => {
        return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(wrappedOk.command, wrappedOk.args, {
            cwd: workdir,
            env: wrappedOk.env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
          child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        });
      });
      assert.equal(okRes.code, 0, `stderr=${okRes.stderr}`);
      assert.ok(
        okRes.stdout.includes(`WIN_JOB_OK:${observedTmpDir}`),
        `expected stdout to include WIN_JOB_OK:${observedTmpDir}, got stdout=${JSON.stringify(okRes.stdout)} stderr=${JSON.stringify(okRes.stderr)}`,
      );
      assert.equal(fs.existsSync(observedTmpDir), false, 'sandboxTmpDir must be removed after cleanup');

      // 2. Readonly workdir mutation detection (must exit 126)
      const wrappedRo = await sandbox.wrapCommand(
        process.execPath,
        ['-e', 'require("node:fs").writeFileSync("unauthorized.txt", "mutated")'],
        {
          profile: 'readonly_local_only',
          workdir,
          runDir,
        },
      );
      const roRes = await withSandboxCleanup(wrappedRo, async () => {
        return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
          const child = spawn(wrappedRo.command, wrappedRo.args, {
            cwd: workdir,
            env: wrappedRo.env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stderr }));
        });
      });
      assert.equal(roRes.code, 126);
      assert.ok(roRes.stderr.includes('readonly_workdir_violation'));

      // 3. Job Object process-tree kill verification (grandchild dies when wrapper is killed)
      const wrappedTree = await sandbox.wrapCommand(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process');
           const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
           console.log('GRANDCHILD_PID=' + g.pid);
           setInterval(() => {}, 1000);`,
        ],
        {
          profile: 'worktree_rw_no_net',
          workdir,
          runDir,
        },
      );
      const treeTmpDir = wrappedTree.env['TEMP'] ?? '';
      let grandchildPid = 0;
      await withSandboxCleanup(wrappedTree, async () => {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(wrappedTree.command, wrappedTree.args, {
            cwd: workdir,
            env: wrappedTree.env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let buf = '';
          const timeout = setTimeout(() => {
            child.kill();
            reject(new Error('Timed out waiting for grandchild PID'));
          }, 15_000);
          child.stdout.on('data', (d: Buffer) => {
            buf += d.toString('utf8');
            const m = /GRANDCHILD_PID=(\d+)/.exec(buf);
            if (m && grandchildPid === 0) {
              grandchildPid = Number.parseInt(m[1]!, 10);
              // Kill wrapper -> kernel closes Job handle -> kills worker & grandchild
              child.kill();
            }
          });
          child.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
          child.on('close', () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      });

      assert.ok(grandchildPid > 0, 'Expected grandchild PID to be spawned');
      // Brief pause for Windows kernel process table teardown
      await new Promise((r) => setTimeout(r, 300));
      let grandchildAlive = false;
      try {
        process.kill(grandchildPid, 0);
        grandchildAlive = true;
      } catch {
        grandchildAlive = false;
      }
      assert.equal(grandchildAlive, false, `Grandchild PID ${grandchildPid} should have been terminated by Job Object`);
      assert.equal(fs.existsSync(treeTmpDir), false, 'Job tree sandboxTmpDir should be cleaned up');
    },
  );
});
