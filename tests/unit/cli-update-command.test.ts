import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectNodeUpdateIdentity,
  formatKdkUpdateSummary,
  normalizeUpdateScopeOption,
  normalizeUpdateSourceOption,
  resolveUpdateSource,
  runKdkUpdateCommand,
  selectReleaseTarballAsset,
} from '../../dispatcher/cli/update-command.js';
import { saveOpsHubConnection } from '../../dispatcher/core/ops-hub-config.js';
import { initReleasePointer, readReleasePointer } from '../../dispatcher/core/release-pointer.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePackageDir(rootDir: string, version: string): void {
  fs.mkdirSync(path.join(rootDir, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'kestreldock', version }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(rootDir, 'dist', 'dispatcher', 'cli', 'index.js'),
    `#!/usr/bin/env node\nconsole.log('kestreldock ${version}');\n`,
    'utf8',
  );
}

function buildReleaseTarballFixture(workDir: string, version: string): { tarballPath: string; sha256: string; buf: Buffer } {
  const stageRoot = path.join(workDir, `tar-stage-${version}`);
  const pkgDir = path.join(stageRoot, 'package');
  makeFakePackageDir(pkgDir, version);
  const tarballPath = path.join(workDir, `kestreldock-v${version}-linux-x64.tar.gz`);
  execFileSync('tar', ['-czf', tarballPath, '-C', stageRoot, 'package']);
  const buf = fs.readFileSync(tarballPath);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { tarballPath, sha256, buf };
}

function makeMockDispatcher(params: {
  userDataDir: string;
  localNodeId: string;
  isHub: boolean;
  previewReleaseUpgrade?: (...args: any[]) => Promise<any>;
  startReleaseUpgrade?: (...args: any[]) => Promise<any>;
  getReleaseUpgradeJob?: (jobId: string) => any;
}) {
  return {
    config: { paths: { userDataDir: params.userDataDir } },
    nodeFederation: { localNodeId: params.localNodeId },
    isHubControlNode: () => params.isHub,
    createBackup: async (backupDir: string) => {
      fs.mkdirSync(backupDir, { recursive: true });
      return { backupDir };
    },
    previewReleaseUpgrade: params.previewReleaseUpgrade ?? (async () => ({})),
    startReleaseUpgrade: params.startReleaseUpgrade ?? (async () => ({})),
    getReleaseUpgradeJob: params.getReleaseUpgradeJob ?? (() => null),
  } as any;
}

test('detectNodeUpdateIdentity & resolveUpdateSource classify hub/member/standalone and respect manual choices', async () => {
  const tmp = makeTmpDir('kdk-upd-id-');
  try {
    const pkgDir = path.join(tmp, 'pkg');
    makeFakePackageDir(pkgDir, '0.16.1');

    // 1. Standalone node -> recommends github
    const standaloneData = path.join(tmp, 'data-standalone');
    fs.mkdirSync(standaloneData, { recursive: true });
    const standaloneDisp = makeMockDispatcher({ userDataDir: standaloneData, localNodeId: 'mac-dev', isHub: false });
    const standaloneId = detectNodeUpdateIdentity(standaloneDisp, { runtimeRoot: pkgDir, currentVersion: '0.16.1' });
    assert.equal(standaloneId.role, 'standalone');
    assert.equal(standaloneId.recommendedSource, 'github');
    assert.equal(standaloneId.runtimeTarget.mode, 'archive');

    // Interactive Enter picks recommended (github); choosing '2' selects hub
    assert.equal(await resolveUpdateSource(standaloneId, {}, async () => '', () => {}), 'github');
    assert.equal(await resolveUpdateSource(standaloneId, {}, async () => '2', () => {}), 'hub');

    // 2. Hub-managed member node (ops-hub.yaml present) -> recommends hub
    const memberData = path.join(tmp, 'data-member');
    saveOpsHubConnection(memberData, {
      hub_url: 'http://127.0.0.1:8790',
      hub_node_id: 'kdk-hub',
      token: 'kdk_test_hub_token_123456',
    });
    const memberDisp = makeMockDispatcher({ userDataDir: memberData, localNodeId: 'tokyo-vps', isHub: false });
    const memberId = detectNodeUpdateIdentity(memberDisp, { runtimeRoot: pkgDir, currentVersion: '0.16.1' });
    assert.equal(memberId.role, 'member');
    assert.equal(memberId.recommendedSource, 'hub');
    assert.equal(memberId.hubConfig?.hub_url, 'http://127.0.0.1:8790');

    // Interactive Enter picks recommended (hub); choosing '2' overrides to github
    assert.equal(await resolveUpdateSource(memberId, {}, async () => '', () => {}), 'hub');
    assert.equal(await resolveUpdateSource(memberId, {}, async () => '2', () => {}), 'github');
    // Explicit flag bypasses prompt completely
    let prompted = false;
    assert.equal(
      await resolveUpdateSource(memberId, { source: 'github' }, async () => { prompted = true; return '1'; }, () => {}),
      'github',
    );
    assert.equal(prompted, false);

    // 3. Hub control node -> recommends github
    const hubDisp = makeMockDispatcher({ userDataDir: standaloneData, localNodeId: 'kdk-hub', isHub: true });
    const hubId = detectNodeUpdateIdentity(hubDisp, { runtimeRoot: pkgDir, currentVersion: '0.16.1' });
    assert.equal(hubId.role, 'hub');
    assert.equal(hubId.recommendedSource, 'github');

    // Flag normalizers
    assert.equal(normalizeUpdateSourceOption('auto'), 'auto');
    assert.equal(normalizeUpdateSourceOption('hub'), 'hub');
    assert.equal(normalizeUpdateSourceOption('gh'), 'github');
    assert.throws(() => normalizeUpdateSourceOption('invalid'), /Invalid --source/);
    assert.equal(normalizeUpdateScopeOption('all'), 'all');
    assert.throws(() => normalizeUpdateScopeOption('bogus'), /Invalid --scope/);

    // Asset selector prefers exact platform + arch deploy_archive, then universal deploy_archive ('any'/'any'), over npm_tarball
    const picked = selectReleaseTarballAsset(
      [
        { name: 'kestreldock-v0.16.2-macos-arm64.tar.gz', size: 100, download_url: 'https://github.com/a', kind: 'deploy_archive', platform: 'macos', arch: 'arm64' },
        { name: 'kestreldock-v0.16.2-linux-x64.tar.gz', size: 100, download_url: 'https://github.com/b', kind: 'deploy_archive', platform: 'linux', arch: 'x64' },
      ],
      'linux',
      'x64',
    );
    assert.equal(picked?.name, 'kestreldock-v0.16.2-linux-x64.tar.gz');

    const pickedUniversal = selectReleaseTarballAsset(
      [
        { name: 'kestreldock-0.16.2.tgz', size: 100, download_url: 'https://github.com/npm', kind: 'npm_tarball', platform: null, arch: null },
        { name: 'kestreldock-v0.16.2-universal.tar.gz', size: 200, download_url: 'https://github.com/uni', kind: 'deploy_archive', platform: 'any', arch: 'any' },
      ],
      'linux',
      'x64',
    );
    assert.equal(pickedUniversal?.name, 'kestreldock-v0.16.2-universal.tar.gz');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('kdk update on Hub-managed member node defaults to Hub API, supports --check, cancel, and full rollout polling', async () => {
  const tmp = makeTmpDir('kdk-upd-hub-');
  let pollCalls = 0;
  let lastAuth = '';
  const postedBodies: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    lastAuth = String(req.headers.authorization ?? '');
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/system/upgrade') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as Record<string, unknown>;
        postedBodies.push(body);
        if (body['dry_run']) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            dry_run: true,
            plan: {
              artifact_source: 'hub_cache',
              eligible_node_count: 1,
              release: { latest_tag: 'v0.16.2', latest_version: '0.16.2', error: null },
              nodes: [{ node_id: 'tokyo-vps', eligible: true, reason: 'upgrade_available' }],
            },
          }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          dry_run: false,
          job: {
            job_id: 'upg_hub_42',
            state: 'running',
            target_tag: 'v0.16.2',
            target_version: '0.16.2',
            logs: ['Staging release from Hub cache'],
          },
        }));
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/system/upgrade/status') {
      pollCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        job: {
          job_id: 'upg_hub_42',
          state: 'succeeded',
          target_tag: 'v0.16.2',
          target_version: '0.16.2',
          logs: ['Staging release from Hub cache', 'Health check passed: v0.16.2'],
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const hubUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const pkgDir = path.join(tmp, 'pkg');
    makeFakePackageDir(pkgDir, '0.16.1');
    const userDataDir = path.join(tmp, 'data');
    saveOpsHubConnection(userDataDir, {
      hub_url: hubUrl,
      hub_node_id: 'kdk-hub',
      token: 'secret_hub_bearer_xyz',
    });
    const dispatcher = makeMockDispatcher({ userDataDir, localNodeId: 'tokyo-vps', isHub: false });

    // 1. --check only hits dry_run and never starts a job
    const checkRes = await runKdkUpdateCommand(dispatcher, {
      checkOnly: true,
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      logImpl: () => {},
    });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.action, 'check');
    assert.equal(checkRes.source, 'hub');
    assert.equal(checkRes.targetTag, 'v0.16.2');
    assert.equal(checkRes.updateAvailable, true);
    assert.equal(lastAuth, 'Bearer secret_hub_bearer_xyz');
    assert.equal(postedBodies.length, 1);
    assert.deepEqual(postedBodies[0]?.['target_nodes'], ['tokyo-vps']);

    // 2. Interactive cancel ('1' for hub, 'n' to abort) does not trigger upgrade
    const answers = ['1', 'n'];
    const cancelRes = await runKdkUpdateCommand(dispatcher, {
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      promptImpl: async () => answers.shift() ?? '',
      logImpl: () => {},
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.action, 'cancelled');
    assert.equal(pollCalls, 0);

    // 3. Confirmed upgrade via Hub polls until succeeded
    const logs: string[] = [];
    const applyRes = await runKdkUpdateCommand(dispatcher, {
      yes: true,
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      pollIntervalMs: 50,
      logImpl: (l) => logs.push(l),
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.action, 'updated');
    assert.equal(applyRes.source, 'hub');
    assert.equal(applyRes.targetTag, 'v0.16.2');
    assert.equal(pollCalls, 1);
    assert.ok(logs.some((l) => l.includes('Health check passed')));
    assert.match(formatKdkUpdateSummary(applyRes), /Hub.*\[推荐\]/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('kdk update direct from GitHub verifies SHA-256 and updates both archive and pointer layouts cleanly', async () => {
  const tmp = makeTmpDir('kdk-upd-gh-');
  try {
    const fixture = buildReleaseTarballFixture(tmp, '0.16.2');
    const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const assetName = `kestreldock-v0.16.2-${platform}-${arch}.tar.gz`;
    const tarballUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.16.2/${assetName}`;
    const sumsUrl = 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.16.2/SHA256SUMS.txt';

    let corruptChecksum = false;
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.16.2',
            name: 'v0.16.2',
            html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.16.2',
            published_at: '2027-01-02T00:00:00Z',
            assets: [
              { name: assetName, size: fixture.buf.length, browser_download_url: tarballUrl },
              { name: 'SHA256SUMS.txt', size: 120, browser_download_url: sumsUrl },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === sumsUrl) {
        const digest = corruptChecksum ? '0'.repeat(64) : fixture.sha256;
        return new Response(`${digest}  ${assetName}\n`, { status: 200 });
      }
      if (url === tarballUrl) {
        return new Response(new Uint8Array(fixture.buf), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    // 1. Archive mode on a standalone node
    const archiveRoot = path.join(tmp, 'kdk-archive');
    makeFakePackageDir(archiveRoot, '0.16.1');
    const userDataDir = path.join(tmp, 'data-gh');
    fs.mkdirSync(userDataDir, { recursive: true });
    const disp = makeMockDispatcher({ userDataDir, localNodeId: 'standalone-1', isHub: false });

    const archiveRes = await runKdkUpdateCommand(disp, {
      source: 'github',
      yes: true,
      restartServices: false,
      runtimeRoot: archiveRoot,
      currentVersion: '0.16.1',
      fetchImpl: mockFetch,
      logImpl: () => {},
    });
    assert.equal(archiveRes.ok, true, archiveRes.message);
    assert.equal(archiveRes.action, 'updated');
    assert.equal(archiveRes.source, 'github');
    const swappedPkg = JSON.parse(fs.readFileSync(path.join(archiveRoot, 'package.json'), 'utf8')) as { version: string };
    assert.equal(swappedPkg.version, '0.16.2');
    assert.ok(archiveRes.backupDir && fs.existsSync(archiveRes.backupDir));

    // 2. Pointer (Watchdog active-release.json) mode on a member node overriding --source github
    const installRoot = path.join(tmp, 'managed-root');
    const activeRelName = 'v0.16.1-aaaaaaaaaaaa';
    const activeRelDir = path.join(installRoot, 'releases', activeRelName);
    makeFakePackageDir(activeRelDir, '0.16.1');
    initReleasePointer(installRoot, activeRelName);

    const memberDataDir = path.join(tmp, 'data-member-override');
    saveOpsHubConnection(memberDataDir, {
      hub_url: 'http://127.0.0.1:8790',
      hub_node_id: 'kdk-hub',
      token: 'tok_override',
    });
    const memberDisp = makeMockDispatcher({ userDataDir: memberDataDir, localNodeId: 'tokyo-vps', isHub: false });

    const pointerRes = await runKdkUpdateCommand(memberDisp, {
      source: 'github',
      yes: true,
      restartServices: false,
      runtimeRoot: activeRelDir,
      currentVersion: '0.16.1',
      fetchImpl: mockFetch,
      logImpl: () => {},
    });
    assert.equal(pointerRes.ok, true, pointerRes.message);
    assert.equal(pointerRes.action, 'updated');
    assert.equal(pointerRes.identity.role, 'member');
    assert.equal(pointerRes.identity.recommendedSource, 'hub');
    assert.equal(pointerRes.source, 'github');
    const pointer = readReleasePointer(installRoot);
    assert.equal(pointer?.active, activeRelName);
    assert.ok(pointer?.pending?.startsWith('v0.16.2-'), 'pending release pointer must be staged for Watchdog');

    // 3. Corrupted SHA-256 fails closed without modifying installRoot
    corruptChecksum = true;
    const badRes = await runKdkUpdateCommand(disp, {
      source: 'github',
      yes: true,
      force: true,
      restartServices: false,
      runtimeRoot: archiveRoot,
      currentVersion: '0.16.1',
      fetchImpl: mockFetch,
      logImpl: () => {},
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.action, 'failed');
    assert.match(badRes.message, /SHA-256 mismatch/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('kdk update on Hub control node supports --scope all fleet orchestration and rejects self-referential --source hub', async () => {
  const tmp = makeTmpDir('kdk-upd-hub-ctrl-');
  try {
    const pkgDir = path.join(tmp, 'pkg');
    makeFakePackageDir(pkgDir, '0.16.1');
    const userDataDir = path.join(tmp, 'data');
    fs.mkdirSync(userDataDir, { recursive: true });

    let startedOpts: Record<string, unknown> | null = null;
    const hubDisp = makeMockDispatcher({
      userDataDir,
      localNodeId: 'kdk-hub',
      isHub: true,
      previewReleaseUpgrade: async (opts) => ({
        scope: opts.scope,
        hub_update_needed: true,
        eligible_node_count: 2,
        release: { latest_tag: 'v0.16.2', latest_version: '0.16.2', error: null },
      }),
      startReleaseUpgrade: async (opts) => {
        startedOpts = opts;
        return {
          job_id: 'upg_fleet_1',
          state: 'succeeded',
          target_tag: 'v0.16.2',
          target_version: '0.16.2',
          logs: ['Fleet rollout succeeded'],
        };
      },
    });

    // Rejects --source hub without --hub-url on the Hub itself
    const selfHubErr = await runKdkUpdateCommand(hubDisp, {
      source: 'hub',
      yes: true,
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      logImpl: () => {},
    });
    assert.equal(selfHubErr.ok, false);
    assert.match(selfHubErr.message, /Hub control node itself/);

    // --scope all orchestrates full fleet upgrade via ReleaseUpgradeManager
    const fleetRes = await runKdkUpdateCommand(hubDisp, {
      scope: 'all',
      yes: true,
      restartServices: false,
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      logImpl: () => {},
    });
    assert.equal(fleetRes.ok, true);
    assert.equal(fleetRes.action, 'updated');
    assert.equal(fleetRes.scope, 'all');
    assert.equal((startedOpts as Record<string, unknown> | null)?.['scope'], 'all');
    assert.equal((startedOpts as Record<string, unknown> | null)?.['confirm'], true);

    // Explicit --hub-token is scrubbed from error messages on failure
    const secretLeakCheck = await runKdkUpdateCommand(hubDisp, {
      source: 'hub',
      hubUrl: 'http://127.0.0.1:1',
      hubToken: 'super_secret_cli_hub_tok_999',
      yes: true,
      runtimeRoot: pkgDir,
      currentVersion: '0.16.1',
      fetchImpl: async () => { throw new Error('boom with super_secret_cli_hub_tok_999'); },
      logImpl: () => {},
    });
    assert.equal(secretLeakCheck.ok, false);
    assert.equal(secretLeakCheck.message.includes('super_secret_cli_hub_tok_999'), false, 'explicit --hub-token must be redacted from error output');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
