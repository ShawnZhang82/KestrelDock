import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  filterUpgradeDirtyStatus,
  installArchiveIntoPackageRoot,
  ReleaseUpgradeManager,
  resolveHubSelfUpdateTarget,
  resolveRuntimePackageRoot,
} from '../../dispatcher/core/release-updater.js';

const COMMIT_40 = 'a'.repeat(40);

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFakePackage(rootDir: string, version: string, extraFile?: string): Promise<void> {
  await fsp.mkdir(path.join(rootDir, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'kestreldock', version }),
  );
  fs.writeFileSync(path.join(rootDir, 'dist', 'dispatcher', 'cli', 'index.js'), `#!/usr/bin/env node\n// ${version}\n`);
  if (extraFile) fs.writeFileSync(path.join(rootDir, extraFile), version);
}

async function buildUniversalArchive(dir: string, version: string): Promise<{ archivePath: string; sha256: string; name: string }> {
  const srcRoot = path.join(dir, `src-${version}`);
  const pkgDir = path.join(srcRoot, 'package');
  await writeFakePackage(pkgDir, version, `built-${version}.txt`);
  const name = `kestreldock-v${version}-universal.tar.gz`;
  const archivePath = path.join(dir, name);
  execFileSync('tar', ['-czf', archivePath, '-C', srcRoot, 'package']);
  const sha256 = createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  return { archivePath, sha256, name };
}

describe('Hub self-upgrade runtime root resolution', () => {
  it('resolves runtime package root from module location rather than process.cwd()', async () => {
    const dir = await makeTempDir('kdk-runtime-root-');
    try {
      const pkgDir = path.join(dir, 'lib', 'node_modules', 'kestreldock');
      await writeFakePackage(pkgDir, '0.14.1');
      const cwdRepo = path.join(dir, 'cwd-checkout');
      await fsp.mkdir(path.join(cwdRepo, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(cwdRepo, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '9.9.9' }));

      const fakeModuleUrl = pathToFileURL(path.join(pkgDir, 'dist', 'dispatcher', 'core', 'release-updater.js')).href;
      const resolved = resolveRuntimePackageRoot(fakeModuleUrl);
      assert.equal(fs.realpathSync(resolved), fs.realpathSync(pkgDir));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('detects archive mode for non-git install dir and git mode for real git checkout (following symlinks)', async () => {
    const dir = await makeTempDir('kdk-self-mode-');
    try {
      const nonGit = path.join(dir, 'node_modules', 'kestreldock');
      await writeFakePackage(nonGit, '0.14.1');
      const symlinkPath = path.join(dir, 'linked-kestreldock');
      fs.symlinkSync(nonGit, symlinkPath, 'dir');
      const archiveTarget = resolveHubSelfUpdateTarget(symlinkPath);
      assert.equal(archiveTarget.mode, 'archive');
      assert.equal(archiveTarget.rootDir, fs.realpathSync(nonGit));

      const gitDir = path.join(dir, 'git-pkg');
      await writeFakePackage(gitDir, '0.14.1');
      await fsp.mkdir(path.join(gitDir, '.git'), { recursive: true });
      const gitTarget = resolveHubSelfUpdateTarget(gitDir);
      assert.equal(gitTarget.mode, 'git');
      assert.equal(gitTarget.rootDir, fs.realpathSync(gitDir));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('filterUpgradeDirtyStatus ignores untracked outputs/ artifacts but keeps source changes blocking', () => {
    assert.deepEqual(filterUpgradeDirtyStatus('?? node-compile-cache/a\n?? outputs/\n?? outputs/run-1/log.json\n'), []);
    assert.deepEqual(filterUpgradeDirtyStatus('?? outputs/\n?? src.ts\n'), ['?? src.ts']);
  });
});

describe('installArchiveIntoPackageRoot', () => {
  it('atomically replaces a non-git kestreldock package dir and preserves rollback copy and siblings', async () => {
    const dir = await makeTempDir('kdk-archive-swap-');
    try {
      const modulesDir = path.join(dir, 'node_modules');
      const targetDir = path.join(modulesDir, 'kestreldock');
      await writeFakePackage(targetDir, '0.14.1', 'legacy-only.txt');
      const siblingDir = path.join(modulesDir, 'other-pkg');
      await fsp.mkdir(siblingDir, { recursive: true });
      fs.writeFileSync(path.join(siblingDir, 'keep.txt'), 'keep');

      const { archivePath, sha256 } = await buildUniversalArchive(dir, '0.14.2');
      const res = await installArchiveIntoPackageRoot({
        cachedPath: archivePath,
        targetDir,
        expectedVersion: '0.14.2',
        expectedSha256: sha256,
      });

      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
      assert.equal(pkg.version, '0.14.2');
      assert.equal(fs.existsSync(path.join(targetDir, `built-0.14.2.txt`)), true);
      assert.equal(fs.existsSync(path.join(targetDir, 'legacy-only.txt')), false);
      assert.equal(fs.readFileSync(path.join(siblingDir, 'keep.txt'), 'utf8'), 'keep');

      assert.ok(res.previousDir, 'expected a rollback directory to be recorded');
      const oldPkg = JSON.parse(fs.readFileSync(path.join(res.previousDir!, 'package.json'), 'utf8'));
      assert.equal(oldPkg.version, '0.14.1');
      assert.equal(fs.existsSync(path.join(res.previousDir!, 'legacy-only.txt')), true);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects sha mismatch, missing entrypoint, or non-kestreldock target without touching current install', async () => {
    const dir = await makeTempDir('kdk-archive-guard-');
    try {
      const targetDir = path.join(dir, 'node_modules', 'kestreldock');
      await writeFakePackage(targetDir, '0.14.1');
      const { archivePath, sha256 } = await buildUniversalArchive(dir, '0.14.2');

      await assert.rejects(
        installArchiveIntoPackageRoot({
          cachedPath: archivePath,
          targetDir,
          expectedVersion: '0.14.2',
          expectedSha256: '0'.repeat(64),
        }),
        /SHA-256|sha256/i,
      );

      const brokenSrc = path.join(dir, 'broken', 'package');
      await fsp.mkdir(brokenSrc, { recursive: true });
      fs.writeFileSync(path.join(brokenSrc, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.14.2' }));
      const brokenArchive = path.join(dir, 'broken.tar.gz');
      execFileSync('tar', ['-czf', brokenArchive, '-C', path.join(dir, 'broken'), 'package']);
      const brokenSha = createHash('sha256').update(fs.readFileSync(brokenArchive)).digest('hex');
      await assert.rejects(
        installArchiveIntoPackageRoot({
          cachedPath: brokenArchive,
          targetDir,
          expectedVersion: '0.14.2',
          expectedSha256: brokenSha,
        }),
        /entrypoint|index\.js/i,
      );

      const foreignDir = path.join(dir, 'node_modules', 'not-kestreldock');
      await fsp.mkdir(foreignDir, { recursive: true });
      fs.writeFileSync(path.join(foreignDir, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
      await assert.rejects(
        installArchiveIntoPackageRoot({
          cachedPath: archivePath,
          targetDir: foreignDir,
          expectedVersion: '0.14.2',
          expectedSha256: sha256,
        }),
        /kestreldock/i,
      );

      assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '0.14.1');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ReleaseUpgradeManager Hub self-upgrade on non-git runtime package root', () => {
  it('upgrades runtime package via verified universal archive and never touches dirty projectRoot git checkout', async () => {
    const dir = await makeTempDir('kdk-hub-archive-job-');
    try {
      const projectRoot = path.join(dir, 'cwd-git-checkout');
      await fsp.mkdir(projectRoot, { recursive: true });
      execFileSync('git', ['init', '-q', projectRoot]);
      fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.0.1' }));
      execFileSync('git', ['-C', projectRoot, 'add', 'package.json']);
      execFileSync('git', ['-C', projectRoot, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
      const headBefore = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(projectRoot, 'dirty-untracked.txt'), 'dirty');

      const runtimeRoot = path.join(dir, 'lib', 'node_modules', 'kestreldock');
      await writeFakePackage(runtimeRoot, '0.14.1');

      const version = '9.9.9';
      const tag = `v${version}`;
      const { archivePath, sha256, name: archiveName } = await buildUniversalArchive(dir, version);
      const archiveBytes = fs.readFileSync(archivePath);
      const manifestJson = JSON.stringify({
        package: 'kestreldock',
        version,
        gitCommit: COMMIT_40,
        sha256,
        deployable: true,
        target: { platform: 'any', arch: 'any' },
      });
      const archiveUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/${tag}/${archiveName}`;
      const manifestUrl = `${archiveUrl}.manifest.json`;
      const sumsUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/${tag}/SHA256SUMS.txt`;

      const manager = new ReleaseUpgradeManager({
        projectRoot,
        hubRuntimeRoot: runtimeRoot,
        nodesFilePath: path.join(dir, 'nodes.yaml'),
        userDataDir: path.join(dir, 'userdata'),
        listRegisteredNodes: () => [],
        probeAllNodes: async () => [],
        createBackup: async (outDir) => ({ backupDir: outDir }),
        fetchImpl: (async (input: string | URL | Request) => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.includes('/releases/tags/') || u.includes('/releases/latest')) {
            return new Response(
              JSON.stringify({
                tag_name: tag,
                name: `KestrelDock ${tag}`,
                html_url: `https://github.com/ShawnZhang82/KestrelDock/releases/tag/${tag}`,
                published_at: '2026-12-29T00:00:00Z',
                body: '',
                assets: [
                  { name: archiveName, size: archiveBytes.byteLength, browser_download_url: archiveUrl },
                  { name: `${archiveName}.manifest.json`, size: manifestJson.length, browser_download_url: manifestUrl },
                  { name: 'SHA256SUMS.txt', size: 80, browser_download_url: sumsUrl },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (u === sumsUrl) return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
          if (u === manifestUrl) return new Response(manifestJson, { status: 200 });
          if (u === archiveUrl) return new Response(new Uint8Array(archiveBytes), { status: 200 });
          return new Response('not found', { status: 404 });
        }) as typeof globalThis.fetch,
      });

      await manager.startUpgrade({
        scope: 'hub',
        targetTag: tag,
        confirm: true,
        restartHubServices: false,
      });
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && manager.getStatus().state === 'running') {
        await new Promise((r) => setTimeout(r, 50));
      }

      const status = manager.getStatus();
      assert.equal(status.state, 'succeeded', `job failed: ${status.error}\n${status.logs.join('\n')}`);
      assert.equal(status.hub_result?.status, 'succeeded');
      assert.equal(JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'package.json'), 'utf8')).version, version);
      assert.equal(fs.existsSync(path.join(runtimeRoot, `built-${version}.txt`)), true);

      const headAfter = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      assert.equal(headAfter, headBefore);
      assert.equal(fs.existsSync(path.join(projectRoot, 'dirty-untracked.txt')), true);

      const cachedSidecar = path.join(dir, 'userdata', 'release-cache', tag, `${archiveName}.manifest.json`);
      assert.equal(fs.existsSync(cachedSidecar), true, 'expected manifest sidecar next to cached archive');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
