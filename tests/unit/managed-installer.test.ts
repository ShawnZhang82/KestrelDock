import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatUnmanagedAgentNodeGuidance,
  initReleasePointer,
  readReleasePointer,
  stagePendingRelease,
} from '../../dispatcher/core/release-pointer.js';
import { resolveBuildGitCommit } from '../../dispatcher/core/remote-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const INSTALL_SERVICE_SH = path.join(REPO_ROOT, 'scripts', 'linux', 'install-service.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const INSTALL_SERVICE_PS1 = path.join(REPO_ROOT, 'scripts', 'windows', 'install-service.ps1');

const IS_POSIX = process.platform !== 'win32';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function createFakeReleaseArchive(
  outDir: string,
  tag: string,
  options: {
    cliScript?: string;
    commit?: string;
    includeSymlink?: boolean;
    tamperChecksum?: boolean;
    writeManifest?: boolean;
  } = {},
): { archivePath: string; sha256: string } {
  const version = tag.replace(/^v/, '');
  const commit = options.commit ?? 'a'.repeat(40);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-fake-rel-'));
  try {
    const pkgDir = path.join(work, 'package');
    const cliDir = path.join(pkgDir, 'dist', 'dispatcher', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'kestreldock', version, type: 'module' }, null, 2) + '\n',
    );
    fs.writeFileSync(
      path.join(pkgDir, 'build-info.json'),
      JSON.stringify({ schemaVersion: 1, package: 'kestreldock', version, gitCommit: commit }, null, 2) + '\n',
    );
    const cliBody =
      options.cliScript ??
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        `if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }`,
        'if (args[0] === "env-dump") { console.log(JSON.stringify({ root: process.env.KDK_INSTALL_ROOT, rel: process.env.KDK_RELEASE_DIR })); process.exit(0); }',
        'process.exit(0);',
      ].join('\n') + '\n';
    fs.writeFileSync(path.join(cliDir, 'index.js'), cliBody, { mode: 0o755 });

    if (options.includeSymlink) {
      fs.symlinkSync('/etc/passwd', path.join(pkgDir, 'evil-link'));
    }

    fs.mkdirSync(outDir, { recursive: true });
    const artifactName = `kestreldock-${tag}-universal.tar.gz`;
    const archivePath = path.join(outDir, artifactName);
    const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', work, 'package'], { encoding: 'utf8' });
    assert.equal(tarRes.status, 0, `tar create failed: ${tarRes.stderr}`);

    const digest = sha256File(archivePath);
    const recorded = options.tamperChecksum ? '0'.repeat(64) : digest;
    const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
    const existingLines = fs.existsSync(sumsPath)
      ? fs.readFileSync(sumsPath, 'utf8').split('\n').filter((l) => l.trim() && !l.endsWith(` ${artifactName}`))
      : [];
    existingLines.push(`${recorded}  ${artifactName}`);
    fs.writeFileSync(sumsPath, existingLines.join('\n') + '\n');

    if (options.writeManifest) {
      fs.writeFileSync(
        `${archivePath}.manifest.json`,
        JSON.stringify({
          schemaVersion: 1,
          package: 'kestreldock',
          version,
          gitCommit: commit,
          artifact: artifactName,
          sha256: digest,
        }, null, 2) + '\n',
      );
    }

    return { archivePath, sha256: digest };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

describe('P26.8 managed installer, Watchdog launcher, service helper & build-info resolution', () => {
  it('P26.8.1: install.sh supports dry-run, managed install, same-version skip, and upgrade retaining previous', { skip: !IS_POSIX }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p268-install-'));
    try {
      const fromDir = path.join(tmp, 'artifacts');
      const installRoot = path.join(tmp, 'managed-root');
      const binDir = path.join(tmp, 'bin');
      createFakeReleaseArchive(fromDir, 'v0.9.3', { writeManifest: true });
      createFakeReleaseArchive(fromDir, 'v0.9.4', { writeManifest: true });

      // 1. Dry-run makes zero filesystem mutations
      const dryRes = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', fromDir, '--version', 'v0.9.3', '--install-root', installRoot, '--bin-dir', binDir, '--no-auto-node', '--dry-run'],
        { encoding: 'utf8' },
      );
      assert.equal(dryRes.status, 0, dryRes.stderr);
      assert.match(dryRes.stdout, /\[dry-run\] Would install kestreldock-v0\.9\.3-universal\.tar\.gz/);
      assert.equal(fs.existsSync(installRoot), false);
      assert.equal(fs.existsSync(path.join(binDir, 'kdk')), false);

      // 2. Fresh managed install (without --install-service -> port 8790 not opened)
      const inst1 = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', fromDir, '--version', 'v0.9.3', '--install-root', installRoot, '--bin-dir', binDir, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.equal(inst1.status, 0, `${inst1.stdout}\n${inst1.stderr}`);
      assert.match(inst1.stdout, /Gateway service was NOT started/);

      const ptr1 = readReleasePointer(installRoot);
      assert.ok(ptr1);
      assert.equal(ptr1.active, 'v0.9.3');
      assert.equal(ptr1.pending, null);
      assert.equal(ptr1.previous, null);
      assert.equal(fs.existsSync(path.join(installRoot, 'run-kdk-serve.sh')), true);
      assert.equal(fs.existsSync(path.join(binDir, 'kdk')), true);
      assert.equal(fs.existsSync(path.join(binDir, 'kestreldock')), true);

      // Verify CLI shim resolves active-release.json and injects KDK_INSTALL_ROOT / KDK_RELEASE_DIR
      const verRes = spawnSync(path.join(binDir, 'kdk'), ['--version'], { encoding: 'utf8' });
      assert.equal(verRes.status, 0, verRes.stderr);
      assert.equal(verRes.stdout.trim(), '0.9.3');

      const envRes = spawnSync(path.join(binDir, 'kdk'), ['env-dump'], { encoding: 'utf8' });
      assert.equal(envRes.status, 0, envRes.stderr);
      assert.deepEqual(JSON.parse(envRes.stdout.trim()), { root: installRoot, rel: 'v0.9.3' });

      // 3. Same-version re-run skips cleanly without mutating pointer
      const updatedBefore = ptr1.updated_at;
      const skipRes = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', fromDir, '--version', 'v0.9.3', '--install-root', installRoot, '--bin-dir', binDir, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.equal(skipRes.status, 0, skipRes.stderr);
      assert.match(skipRes.stdout, /already at the target version \(v0\.9\.3\)/);
      assert.equal(readReleasePointer(installRoot)?.updated_at, updatedBefore);

      // 4. Upgrade to v0.9.4 retains previous release on disk
      const upgRes = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', fromDir, '--version', 'v0.9.4', '--install-root', installRoot, '--bin-dir', binDir, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.equal(upgRes.status, 0, `${upgRes.stdout}\n${upgRes.stderr}`);
      const ptr2 = readReleasePointer(installRoot);
      assert.ok(ptr2);
      assert.equal(ptr2.active, 'v0.9.4');
      assert.equal(ptr2.previous, 'v0.9.3');
      assert.equal(ptr2.last_switch_status, 'promoted');
      assert.equal(fs.existsSync(path.join(installRoot, 'releases', 'v0.9.3', 'dist', 'dispatcher', 'cli', 'index.js')), true);

      const ver2 = spawnSync(path.join(binDir, 'kdk'), ['--version'], { encoding: 'utf8' });
      assert.equal(ver2.status, 0);
      assert.equal(ver2.stdout.trim(), '0.9.4');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P26.8.1: install.sh rejects tampered SHA-256, archive symlinks, and pre-existing SSH current symlinks', { skip: !IS_POSIX }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p268-sec-'));
    try {
      // 1. Tampered SHA-256
      const badShaDir = path.join(tmp, 'bad-sha');
      const root1 = path.join(tmp, 'root1');
      const bin1 = path.join(tmp, 'bin1');
      createFakeReleaseArchive(badShaDir, 'v0.9.3', { tamperChecksum: true });
      const resSha = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', badShaDir, '--version', 'v0.9.3', '--install-root', root1, '--bin-dir', bin1, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.notEqual(resSha.status, 0);
      assert.match(resSha.stderr, /SHA-256 checksum mismatch/);
      assert.equal(fs.existsSync(path.join(root1, 'active-release.json')), false);

      // 2. Archive containing symlink
      const symDir = path.join(tmp, 'sym-art');
      const root2 = path.join(tmp, 'root2');
      const bin2 = path.join(tmp, 'bin2');
      createFakeReleaseArchive(symDir, 'v0.9.3', { includeSymlink: true });
      const resSym = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', symDir, '--version', 'v0.9.3', '--install-root', root2, '--bin-dir', bin2, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.notEqual(resSym.status, 0);
      assert.match(resSym.stderr, /symlink|hardlink/i);
      assert.equal(fs.existsSync(path.join(root2, 'active-release.json')), false);

      // 3. Pre-existing SSH symlink layout (<install_root>/current -> releases/v0.9.2)
      const okDir = path.join(tmp, 'ok-art');
      const root3 = path.join(tmp, 'root3');
      const bin3 = path.join(tmp, 'bin3');
      createFakeReleaseArchive(okDir, 'v0.9.3');
      fs.mkdirSync(path.join(root3, 'releases', 'v0.9.2'), { recursive: true });
      fs.symlinkSync(path.join(root3, 'releases', 'v0.9.2'), path.join(root3, 'current'));
      const resSsh = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', okDir, '--version', 'v0.9.3', '--install-root', root3, '--bin-dir', bin3, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.notEqual(resSsh.status, 0);
      assert.match(resSsh.stderr, /SSH symlink layout/i);
      assert.equal(fs.lstatSync(path.join(root3, 'current')).isSymbolicLink(), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P26.8.1: run-kdk-serve.sh promotes pending, rolls back after crash budget or missing entry, switches on exit 42, and forwards SIGTERM', { skip: !IS_POSIX }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p268-wd-'));
    try {
      const fromDir = path.join(tmp, 'art');
      const installRoot = path.join(tmp, 'root');
      const binDir = path.join(tmp, 'bin');

      // Install base v0.9.3 via install.sh to generate the real run-kdk-serve.sh Watchdog
      createFakeReleaseArchive(fromDir, 'v0.9.3');
      const baseInstall = spawnSync(
        'bash',
        [INSTALL_SH, '--from-dir', fromDir, '--version', 'v0.9.3', '--install-root', installRoot, '--bin-dir', binDir, '--no-auto-node'],
        { encoding: 'utf8' },
      );
      assert.equal(baseInstall.status, 0, baseInstall.stderr);

      const watchdog = path.join(installRoot, 'run-kdk-serve.sh');
      const fastEnv = {
        ...process.env,
        KDK_INSTALL_ROOT: installRoot,
        KDK_WATCHDOG_SWITCH_DELAY_SEC: '0',
        KDK_WATCHDOG_CRASH_DELAY_SEC: '0',
        KDK_WATCHDOG_RAPID_BACKOFF_SEC: '0',
      };

      const writeReleaseCli = (rel: string, code: string) => {
        const cliDir = path.join(installRoot, 'releases', rel, 'dist', 'dispatcher', 'cli');
        fs.mkdirSync(cliDir, { recursive: true });
        fs.writeFileSync(path.join(cliDir, 'index.js'), code, { mode: 0o755 });
      };

      // Case A: exit code 42 switch -> pending startup promotion
      writeReleaseCli(
        'v0.9.3',
        `import fs from 'node:fs'; import path from 'node:path';
         const ptrPath = path.join(process.env.KDK_INSTALL_ROOT, 'active-release.json');
         const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
         ptr.pending = 'v0.9.4'; ptr.pending_attempts = 0; ptr.last_switch_status = 'pending';
         fs.writeFileSync(ptrPath, JSON.stringify(ptr, null, 2) + '\\n');
         process.exit(42);\n`,
      );
      writeReleaseCli(
        'v0.9.4',
        `import fs from 'node:fs'; import path from 'node:path';
         const ptrPath = path.join(process.env.KDK_INSTALL_ROOT, 'active-release.json');
         const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
         if (ptr.pending === process.env.KDK_RELEASE_DIR) {
           ptr.previous = ptr.active; ptr.active = ptr.pending; ptr.pending = null;
           ptr.pending_attempts = 0; ptr.last_switch_status = 'promoted';
           fs.writeFileSync(ptrPath, JSON.stringify(ptr, null, 2) + '\\n');
         }
         process.exit(0);\n`,
      );

      const resSwitch = spawnSync('bash', [watchdog], { encoding: 'utf8', env: fastEnv, timeout: 10_000 });
      assert.equal(resSwitch.status, 0, `${resSwitch.stdout}\n${resSwitch.stderr}`);
      const ptrAfterSwitch = readReleasePointer(installRoot);
      assert.equal(ptrAfterSwitch?.active, 'v0.9.4');
      assert.equal(ptrAfterSwitch?.previous, 'v0.9.3');
      assert.equal(ptrAfterSwitch?.pending, null);
      assert.equal(ptrAfterSwitch?.last_switch_status, 'promoted');

      // Case B: crash-budget auto-rollback (pending crashes twice -> rollback to v0.9.4)
      const crashLog = path.join(tmp, 'crash-runs.log');
      writeReleaseCli(
        'v0.9.5-bad',
        `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(crashLog)}, 'bad\\n'); process.exit(1);\n`,
      );
      writeReleaseCli(
        'v0.9.4',
        `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(crashLog)}, 'good\\n'); process.exit(0);\n`,
      );
      stagePendingRelease(installRoot, 'v0.9.5-bad', { maxAttempts: 2, reason: 'test_crash' });

      const resRollback = spawnSync('bash', [watchdog], { encoding: 'utf8', env: fastEnv, timeout: 10_000 });
      assert.equal(resRollback.status, 0, `${resRollback.stdout}\n${resRollback.stderr}`);
      const ptrRolled = readReleasePointer(installRoot);
      assert.equal(ptrRolled?.active, 'v0.9.4');
      assert.equal(ptrRolled?.pending, null);
      assert.equal(ptrRolled?.last_switch_status, 'rolled_back');
      assert.match(ptrRolled?.last_switch_reason ?? '', /v0\.9\.5-bad/);
      assert.deepEqual(fs.readFileSync(crashLog, 'utf8').trim().split('\n'), ['bad', 'bad', 'good']);

      // Case C: missing pending entrypoint triggers immediate rollback
      stagePendingRelease(installRoot, 'v0.9.6-missing', { maxAttempts: 2, reason: 'missing_test' });
      const resMissing = spawnSync('bash', [watchdog], { encoding: 'utf8', env: fastEnv, timeout: 10_000 });
      assert.equal(resMissing.status, 0, resMissing.stderr);
      const ptrMissing = readReleasePointer(installRoot);
      assert.equal(ptrMissing?.active, 'v0.9.4');
      assert.equal(ptrMissing?.last_switch_status, 'rolled_back');
      assert.match(ptrMissing?.last_switch_reason ?? '', /pending_entrypoint_missing:v0\.9\.6-missing/);

      // Case D: SIGTERM forwarding stops child and exits Watchdog cleanly without restart
      const readyFlag = path.join(tmp, 'child-ready');
      const termFlag = path.join(tmp, 'child-sigterm');
      writeReleaseCli(
        'v0.9.4',
        `import fs from 'node:fs';
         process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(termFlag)}, 'terminated'); process.exit(0); });
         fs.writeFileSync(${JSON.stringify(readyFlag)}, String(process.pid));
         setInterval(() => {}, 1000);\n`,
      );

      const child = spawn('bash', [watchdog], { env: fastEnv, stdio: 'pipe' });
      const waitReadyStart = Date.now();
      while (!fs.existsSync(readyFlag) && Date.now() - waitReadyStart < 5000) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(fs.existsSync(readyFlag), true, 'child failed to reach ready state');
      child.kill('SIGTERM');
      const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(termFlag), true, 'SIGTERM was not forwarded to child process');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P26.8.2: install-service.sh validates flags, dry-runs cleanly, and refuses SSH symlink unit overwrite', { skip: !IS_POSIX }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p268-svc-'));
    try {
      const installRoot = path.join(tmp, 'managed-root');
      const hostHome = path.join(tmp, 'home');
      const xdgConfig = path.join(tmp, 'xdg-config');
      const env = { ...process.env, HOME: hostHome, XDG_CONFIG_HOME: xdgConfig };

      // 1. Dry-run install
      const dryInstall = spawnSync(
        'bash',
        [INSTALL_SERVICE_SH, 'install', '--install-root', installRoot, '--host', '127.0.0.1', '--port', '8790', '--node-id', 'test-node', '--dry-run'],
        { encoding: 'utf8', env },
      );
      assert.equal(dryInstall.status, 0, dryInstall.stderr);
      assert.match(dryInstall.stdout, /\[dry-run\]/);
      assert.match(dryInstall.stdout, /run-kdk-serve\.sh/);

      // 2. Invalid port rejected
      const badPort = spawnSync(
        'bash',
        [INSTALL_SERVICE_SH, 'install', '--install-root', installRoot, '--port', '70000', '--dry-run'],
        { encoding: 'utf8', env },
      );
      assert.notEqual(badPort.status, 0);
      assert.match(badPort.stderr, /Invalid --port/);

      // 3. Unknown action rejected
      const badAction = spawnSync('bash', [INSTALL_SERVICE_SH, 'bogus'], { encoding: 'utf8', env });
      assert.notEqual(badAction.status, 0);

      // 4. Refuse silent overwrite of SSH symlink-managed unit referencing /current
      const userUnitDir = process.platform === 'darwin'
        ? path.join(hostHome, 'Library', 'LaunchAgents')
        : path.join(xdgConfig, 'systemd', 'user');
      const unitPath = process.platform === 'darwin'
        ? path.join(userUnitDir, 'com.kestreldock.serve.plist')
        : path.join(userUnitDir, 'kdk-serve.service');
      fs.mkdirSync(userUnitDir, { recursive: true });
      fs.writeFileSync(
        unitPath,
        '[Service]\nExecStart=/usr/bin/node /opt/kestreldock/current/dist/dispatcher/cli/index.js serve\n',
      );
      const guardRes = spawnSync(
        'bash',
        [INSTALL_SERVICE_SH, 'install', '--install-root', installRoot, '--dry-run'],
        { encoding: 'utf8', env },
      );
      assert.notEqual(guardRes.status, 0);
      assert.match(guardRes.stderr, /SSH symlink-managed unit/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P26.8.3: Windows PowerShell scripts satisfy static managed-layout contracts', () => {
    const installPs1 = fs.readFileSync(INSTALL_PS1, 'utf8');
    const servicePs1 = fs.readFileSync(INSTALL_SERVICE_PS1, 'utf8');

    // install.ps1 contract checks
    for (const token of [
      '$InstallRoot',
      'LOCALAPPDATA',
      '$InstallService',
      '$FromDir',
      '$LegacyGlobal',
      'universal.tar.gz',
      'SHA256SUMS.txt',
      'ReparsePoint',
      'UTF8Encoding($false)',
      'active-release.json',
      'Write-ManagedCliShims',
      'Add-UserPathEntryIdempotent',
    ]) {
      assert.ok(installPs1.includes(token), `scripts/install.ps1 missing expected token: ${token}`);
    }

    // install-service.ps1 contract checks
    for (const token of [
      '$LegacyGlobal',
      'New-ManagedWatchdogLauncher',
      'Ensure-ManagedReleaseInitialized',
      'UTF8Encoding($false)',
      'active-release.json',
      '.stop-serve',
      'deployment_runtime',
      'watchdog_auto_rollback',
      'KDK_INSTALL_ROOT',
      'KDK_RELEASE_DIR',
    ]) {
      assert.ok(servicePs1.includes(token), `scripts/windows/install-service.ps1 missing expected token: ${token}`);
    }

    // Basic brace balance check on both PowerShell scripts
    for (const [label, text] of [
      ['scripts/install.ps1', installPs1],
      ['scripts/windows/install-service.ps1', servicePs1],
    ] as const) {
      const openBraces = (text.match(/\{/g) ?? []).length;
      const closeBraces = (text.match(/\}/g) ?? []).length;
      assert.equal(openBraces, closeBraces, `Unbalanced braces in ${label}: open=${openBraces} close=${closeBraces}`);
    }
  });

  it('P26.8.4: resolveBuildGitCommit prioritizes KDK_INSTALL_ROOT/releases/<KDK_RELEASE_DIR>/build-info.json and rejects traversal', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p268-commit-'));
    try {
      const installRoot = path.join(tmp, 'root');
      const relDir = path.join(installRoot, 'releases', 'v0.9.3-abc123');
      const fallbackDir = path.join(tmp, 'fallback');
      fs.mkdirSync(relDir, { recursive: true });
      fs.mkdirSync(fallbackDir, { recursive: true });

      const managedCommit = '1'.repeat(40);
      const fallbackCommit = '2'.repeat(40);
      fs.writeFileSync(
        path.join(relDir, 'build-info.json'),
        JSON.stringify({ schemaVersion: 1, package: 'kestreldock', gitCommit: managedCommit }),
      );
      fs.writeFileSync(
        path.join(fallbackDir, 'build-info.json'),
        JSON.stringify({ schemaVersion: 1, package: 'kestreldock', gitCommit: fallbackCommit }),
      );

      // 1. Both KDK_INSTALL_ROOT and safe KDK_RELEASE_DIR resolve releases/<dir>/build-info.json first
      assert.equal(
        resolveBuildGitCommit({
          env: { KDK_INSTALL_ROOT: installRoot, KDK_RELEASE_DIR: 'v0.9.3-abc123' },
          moduleDir: path.join(fallbackDir, 'a', 'b', 'c'),
          cwd: fallbackDir,
        }),
        managedCommit,
      );

      // 2. Traversal in KDK_RELEASE_DIR is ignored and falls back safely
      assert.equal(
        resolveBuildGitCommit({
          env: { KDK_INSTALL_ROOT: installRoot, KDK_RELEASE_DIR: '../fallback' },
          moduleDir: path.join(tmp, 'none', 'a', 'b', 'c'),
          cwd: fallbackDir,
        }),
        fallbackCommit,
      );

      // 3. Direct absolute KDK_RELEASE_DIR path remains backward compatible
      assert.equal(
        resolveBuildGitCommit({
          env: { KDK_RELEASE_DIR: relDir },
          moduleDir: path.join(tmp, 'none', 'a', 'b', 'c'),
          cwd: fallbackDir,
        }),
        managedCommit,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P26.8.4: formatUnmanagedAgentNodeGuidance returns platform-specific remediation commands', () => {
    const win = formatUnmanagedAgentNodeGuidance('allen-laptop', 'win32');
    assert.equal(win.platform, 'windows');
    assert.match(win.warning, /deployment_runtime\.managed=false/);
    assert.ok(win.commands.some((c) => c.includes('install-service.ps1 -Action migrate-managed')));

    const lin = formatUnmanagedAgentNodeGuidance('tokyo-vps', 'linux');
    assert.equal(lin.platform, 'linux');
    assert.ok(lin.commands.some((c) => c.includes('install-service.sh migrate-managed')));

    const mac = formatUnmanagedAgentNodeGuidance('mac-m5', 'darwin');
    assert.equal(mac.platform, 'macos');
    assert.ok(mac.commands.some((c) => c.includes('install-service.sh migrate-managed')));
  });
});
