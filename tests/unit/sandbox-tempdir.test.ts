import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { LinuxBwrapSandboxProvider } from '../../dispatcher/platforms/linux.js';
import { MacOSSandboxProvider } from '../../dispatcher/platforms/macos.js';

const execFileAsync = promisify(execFile);

const options = (workdir: string, runDir: string) => ({
  profile: 'worktree_rw_no_net' as const,
  workdir,
  runDir,
});

describe('Worker sandbox temporary directories', () => {
  it(
    'keeps macOS TMPDIR outside task run storage and grants only its per-run directory',
    { skip: process.platform !== 'darwin' },
    async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-sandbox-test-'));
    const workdir = path.join(root, 'workspace');
    const runDir = path.join(root, '.kestreldock', 'runs', 'run-test');
    await fs.mkdir(workdir, { recursive: true });
    await fs.mkdir(runDir, { recursive: true });

    try {
      const provider = new MacOSSandboxProvider();
      provider.isAvailable = async () => true;
      const wrapped = await provider.wrapCommand('node', ['--version'], options(workdir, runDir));
      const tmpDir = wrapped.env.TMPDIR;

      assert.ok(tmpDir);
      assert.equal(wrapped.env.TMP, tmpDir);
      assert.equal(wrapped.env.TEMP, tmpDir);
      assert.ok(!tmpDir.startsWith(`${runDir}${path.sep}`));
      const protectedRunsDir = path.join(os.homedir(), '.kestreldock', 'runs');
      assert.ok(!tmpDir.startsWith(`${protectedRunsDir}${path.sep}`));
      assert.ok(tmpDir.startsWith(await fs.realpath(os.tmpdir())));
      assert.equal(tmpDir, await fs.realpath(tmpDir));
      const tmpStat = await fs.stat(tmpDir);
      assert.equal(tmpStat.mode & 0o777, 0o700);
      assert.ok(wrapped.sandboxType.includes('loopback_only'));

      const profilePath = wrapped.args[1];
      assert.ok(profilePath);
      const profile = await fs.readFile(profilePath, 'utf8');
      assert.ok(profile.includes(`(subpath "${tmpDir}")`));

      // Execute a real sandbox-exec mkdtemp check to verify canonical path matching
      // under macOS symlinks such as /var -> /private/var.
      const realProbe = await provider.wrapCommand(
        process.execPath,
        [
          '-e',
          'const fs=require("node:fs"),os=require("node:os"),p=require("node:path");const d=fs.mkdtempSync(p.join(os.tmpdir(),"kdk-sb-write-"));fs.writeFileSync(p.join(d,"ok"),"1");fs.rmSync(d,{recursive:true,force:true});console.log("OK");',
        ],
        options(workdir, runDir),
      );
      try {
        const { stdout } = await execFileAsync(realProbe.command, realProbe.args, {
          env: realProbe.env,
          timeout: 10000,
        });
        assert.equal(stdout.trim(), 'OK');
      } finally {
        await realProbe.cleanup?.();
      }

      assert.equal(typeof wrapped.cleanup, 'function');
      await wrapped.cleanup?.();
      await assert.rejects(fs.access(tmpDir));
      await assert.rejects(fs.access(profilePath));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('requires a working namespace probe instead of trusting the bwrap version', { skip: process.platform !== 'linux' }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-bwrap-probe-test-'));
    const fakeBwrap = path.join(root, 'bwrap');

    try {
      await fs.writeFile(
        fakeBwrap,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexit 1\n',
        'utf8',
      );
      await fs.chmod(fakeBwrap, 0o755);
      const provider = new LinuxBwrapSandboxProvider(fakeBwrap);
      assert.equal(await provider.isAvailable(), false);

      const probeArgsPath = path.join(root, 'probe-args.txt');
      await fs.writeFile(
        fakeBwrap,
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${probeArgsPath}'\nexit 0\n`,
        'utf8',
      );
      await fs.chmod(fakeBwrap, 0o755);
      assert.equal(await provider.isAvailable(), true);
      const probeArgs = await fs.readFile(probeArgsPath, 'utf8');
      assert.ok(probeArgs.includes('--unshare-net'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses bubblewrap private tmpfs /tmp for Linux worker temp files', { skip: process.platform !== 'linux' }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-bwrap-test-'));
    const workdir = path.join(root, 'workspace');
    const runDir = path.join(root, '.kestreldock', 'runs', 'run-test');
    await fs.mkdir(workdir, { recursive: true });
    await fs.mkdir(runDir, { recursive: true });

    try {
      const provider = new LinuxBwrapSandboxProvider();
      provider.isAvailable = async () => true;
      const wrapped = await provider.wrapCommand('node', ['--version'], options(workdir, runDir));
      assert.equal(wrapped.env.TMPDIR, '/tmp');
      assert.equal(wrapped.env.TMP, '/tmp');
      assert.equal(wrapped.env.TEMP, '/tmp');
      assert.ok(wrapped.sandboxType.includes('network_none'));
      assert.ok(wrapped.args.some((arg, index) => arg === '--tmpfs' && wrapped.args[index + 1] === '/tmp'));

      const wrappedLoopback = await provider.wrapCommand('node', ['--version'], {
        ...options(workdir, runDir),
        allowLoopbackPort: 8080,
      });
      assert.ok(wrappedLoopback.sandboxType.includes('loopback_local_backend'));
      assert.equal(wrappedLoopback.args.includes('--unshare-net'), false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
