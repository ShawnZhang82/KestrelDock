import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ReleaseUpgradeManager, resolveHubSelfUpdateTarget } from '../../dispatcher/core/release-updater.js';
import { runHubSelfUpdateVerification } from '../../dispatcher/core/hub-self-update-verifier.js';
import { initReleasePointer } from '../../dispatcher/core/release-pointer.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';
import type { NodeProbeResult } from '../../dispatcher/core/node-federation.js';

const COMMIT_A = '1111111111111111111111111111111111111111';
const COMMIT_B = '2222222222222222222222222222222222222222';

const tmpRoots: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of tmpRoots.splice(0)) {
    await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(prefix: string): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function writeFakePackage(rootDir: string, version: string, commit?: string): Promise<void> {
  await fsp.mkdir(path.join(rootDir, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ name: 'kestreldock', version }));
  fs.writeFileSync(path.join(rootDir, 'dist', 'dispatcher', 'cli', 'index.js'), `// ${version}\n`);
  if (commit) {
    fs.writeFileSync(
      path.join(rootDir, 'build-info.json'),
      JSON.stringify({ schemaVersion: 1, package: 'kestreldock', version, gitCommit: commit }),
    );
  }
}

function makeAgentNode(id: string): ComputeNodeConfig {
  return {
    id,
    title: id,
    url: `http://100.64.0.${10 + (id.length % 50)}:8790`,
    enabled: true,
    readonly_only: false,
    trust_zone: 'private_lan',
    allow_private_http: true,
    priority: 10,
    tags: [],
    timeout_seconds: 60,
    deployment_transport: { provider: 'kdk_agent', control_channel_id: `federation:${id}` },
  } as unknown as ComputeNodeConfig;
}

function makeProbe(node: ComputeNodeConfig, version = '0.14.1'): NodeProbeResult {
  return {
    node,
    online: true,
    latencyMs: 5,
    checkedAt: new Date().toISOString(),
    info: {
      node_id: node.id,
      profile: 'default',
      version,
      device: {
        hostname: node.id,
        platform: 'linux',
        arch: 'x64',
        os_release: 'test',
        cpu_model: 'test',
        cpu_cores: 4,
        memory_total_gb: 8,
        gpu_hint: 'none',
        device_fingerprint: 'fp',
        detected_profile: 'default',
      },
      pressure_level: 'normal',
      active_model_workers: 0,
      effective_model_limit: 0,
      active_tool_workers: 0,
      max_tool_workers: 2,
      queued_jobs: 0,
      max_queue_size: 16,
      backends_ok: false,
      capabilities: [],
      enabled_roles: ['general/tool_runner'],
      readonly_roles: ['general/tool_runner'],
      timestamp: new Date().toISOString(),
    },
  } as unknown as NodeProbeResult;
}

async function buildUniversalArchive(
  dir: string,
  version: string,
  commit: string,
): Promise<{ archiveBytes: Buffer; archiveName: string; manifest: Record<string, unknown>; sha256: string }> {
  const srcRoot = path.join(dir, `archive-src-${version}-${commit.slice(0, 6)}`);
  await writeFakePackage(path.join(srcRoot, 'package'), version, commit);
  const archiveName = `kestreldock-v${version}-universal.tar.gz`;
  const archivePath = path.join(dir, `${path.basename(srcRoot)}-${archiveName}`);
  execFileSync('tar', ['-czf', archivePath, '-C', srcRoot, 'package']);
  const archiveBytes = fs.readFileSync(archivePath);
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
  const manifest = {
    schemaVersion: 1,
    package: 'kestreldock',
    version,
    gitCommit: commit,
    sha256,
    deployable: true,
    target: { platform: 'any', arch: 'any' },
  };
  return { archiveBytes, archiveName, manifest, sha256 };
}

function makeReleaseFetch(
  tag: string,
  archiveName: string,
  archiveBytes: Buffer,
  manifest: Record<string, unknown>,
  sha256: string,
): typeof globalThis.fetch {
  const base = `https://github.com/ShawnZhang82/KestrelDock/releases/download/${tag}`;
  const archiveUrl = `${base}/${archiveName}`;
  const manifestUrl = `${archiveUrl}.manifest.json`;
  const sumsUrl = `${base}/SHA256SUMS.txt`;
  const manifestText = JSON.stringify(manifest);
  return (async (input: string | URL | Request) => {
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
            { name: `${archiveName}.manifest.json`, size: manifestText.length, browser_download_url: manifestUrl },
            { name: 'SHA256SUMS.txt', size: 80, browser_download_url: sumsUrl },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u === sumsUrl) return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
    if (u === manifestUrl) return new Response(manifestText, { status: 200 });
    if (u === archiveUrl) return new Response(new Uint8Array(archiveBytes), { status: 200 });
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
}

async function waitForJobDone(manager: ReleaseUpgradeManager, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = manager.getStatus();
    if (s.state !== 'running' && s.state !== 'idle') return s;
    await sleep(50);
  }
  throw new Error(`job did not finish within ${timeoutMs}ms: ${JSON.stringify(manager.getStatus())}`);
}

async function setupNodeEnv(prefix: string, nodeIds: string[], tag: string, version: string, commit: string) {
  const dir = await tempDir(prefix);
  const userDataDir = path.join(dir, 'userdata');
  const nodes = nodeIds.map(makeAgentNode);
  const probes = nodes.map((n) => makeProbe(n));
  const arch = await buildUniversalArchive(dir, version, commit);
  const fetchImpl = makeReleaseFetch(tag, arch.archiveName, arch.archiveBytes, arch.manifest, arch.sha256);
  const baseDeps = {
    projectRoot: dir,
    nodesFilePath: path.join(dir, 'nodes.yaml'),
    userDataDir,
    listRegisteredNodes: () => nodes,
    probeAllNodes: async () => probes,
    createBackup: async (outDir: string) => ({ backupDir: outDir }),
    fetchImpl,
  };
  return { dir, userDataDir, nodes, arch, baseDeps };
}

describe('Upgrade job persistence, history and restart recovery', () => {
  it('persists running job to disk and marks it interrupted on new manager startup, releasing lock', async () => {
    const { userDataDir, baseDeps } = await setupNodeEnv('kdk-persist-recover-', ['node-a'], 'v0.14.2', '0.14.2', COMMIT_A);
    let releaseNode!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseNode = resolve;
    });
    const managerA = new ReleaseUpgradeManager({
      ...baseDeps,
      upgradeNodeViaFederation: async () => {
        await gate;
        return { message: 'ok-a' };
      },
    });
    await managerA.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true });
    const jobAId = managerA.getStatus().job_id!;
    const deadline = Date.now() + 5000;
    while (managerA.getStatus().node_results[0]?.status !== 'running' && Date.now() < deadline) await sleep(20);
    assert.equal(managerA.getStatus().node_results[0]?.status, 'running');

    const diskJobPath = path.join(userDataDir, 'upgrade-jobs', `${jobAId}.json`);
    assert.equal(fs.existsSync(diskJobPath), true, 'expected running job file to be persisted on disk');
    assert.equal(JSON.parse(fs.readFileSync(diskJobPath, 'utf8')).state, 'running');

    const managerB = new ReleaseUpgradeManager({
      ...baseDeps,
      upgradeNodeViaFederation: async () => ({ message: 'ok-b' }),
    });
    assert.equal(managerB.getStatus().state, 'interrupted');
    assert.equal(managerB.getStatus().current_step, 'interrupted_by_restart');
    assert.ok(managerB.getStatus().error && managerB.getStatus().error!.length > 10);

    await managerB.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true });
    const finalB = await waitForJobDone(managerB);
    assert.equal(finalB.state, 'succeeded');
    assert.notEqual(finalB.job_id, jobAId);

    releaseNode();
    await sleep(80);
  });

  it('keeps job running when external verifier lease is alive, marks interrupted when lease is gone', async () => {
    const dir = await tempDir('kdk-lease-recover-');
    const jobsDir = path.join(dir, 'upgrade-jobs');
    await fsp.mkdir(jobsDir, { recursive: true });
    const job = {
      job_id: 'upg_leasetest_1',
      state: 'running',
      scope: 'hub',
      target_tag: 'v0.14.2',
      started_at: new Date().toISOString(),
      finished_at: null,
      current_step: 'verifying_hub_health',
      hub_result: { status: 'restarting', message: 'restarting' },
      node_results: [],
      logs: [],
      error: null,
    };
    const jobFile = path.join(jobsDir, 'upg_leasetest_1.json');
    const leaseFile = path.join(jobsDir, 'upg_leasetest_1.hub-verify.json');
    fs.writeFileSync(jobFile, JSON.stringify(job));
    fs.writeFileSync(leaseFile, JSON.stringify({ job_id: job.job_id, pid: process.pid }));

    const base = {
      projectRoot: dir,
      nodesFilePath: path.join(dir, 'nodes.yaml'),
      userDataDir: dir,
      listRegisteredNodes: () => [],
      probeAllNodes: async () => [],
      createBackup: async (outDir: string) => ({ backupDir: outDir }),
    };
    const m1 = new ReleaseUpgradeManager(base);
    assert.equal(m1.getStatus().state, 'running');

    fs.rmSync(leaseFile, { force: true });
    const m2 = new ReleaseUpgradeManager(base);
    assert.equal(m2.getStatus().state, 'interrupted');
    assert.equal(m2.getJob('upg_leasetest_1')?.state, 'interrupted');
  });

  it('serves latest job as current and individual past jobs by id from disk in a fresh process', async () => {
    const { userDataDir, baseDeps } = await setupNodeEnv('kdk-history-', ['node-a'], 'v0.14.2', '0.14.2', COMMIT_A);
    const managerA = new ReleaseUpgradeManager({
      ...baseDeps,
      upgradeNodeViaFederation: async () => ({ message: 'ok' }),
    });
    await managerA.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true });
    const first = await waitForJobDone(managerA);
    await sleep(15);
    await managerA.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true, force: true });
    const second = await waitForJobDone(managerA);

    const managerB = new ReleaseUpgradeManager(baseDeps);
    assert.equal(managerB.getStatus().job_id, second.job_id);
    assert.equal(managerB.getStatus().state, 'succeeded');
    assert.equal(managerB.getJob(first.job_id!)?.state, 'succeeded');
    assert.equal(managerB.getJob('upg_nonexistent_999'), null);
    const list = managerB.listJobs(10);
    assert.equal(list.length, 2);
    assert.equal(list[0]!.job_id, second.job_id);
    assert.equal(userDataDir.includes('userdata'), true);
  });
});

describe('Upgrade job cancel and timeout', () => {
  it('cancelUpgrade cooperatively stops remaining nodes and skips Hub self-update', async () => {
    const { baseDeps } = await setupNodeEnv('kdk-cancel-', ['node-a', 'node-b'], 'v0.14.2', '0.14.2', COMMIT_A);
    let manager!: ReleaseUpgradeManager;
    manager = new ReleaseUpgradeManager({
      ...baseDeps,
      upgradeNodeViaFederation: async (p) => {
        if (p.nodeId === 'node-a') {
          manager.cancelUpgrade();
          await sleep(20);
        }
        return { message: 'ok' };
      },
    });
    const idleCancel = manager.cancelUpgrade();
    assert.equal(idleCancel.cancelled, false);

    await manager.startUpgrade({ scope: 'all', targetTag: 'v0.14.2', confirm: true, restartHubServices: false });
    const final = await waitForJobDone(manager);
    assert.equal(final.state, 'cancelled');
    assert.equal(final.current_step, 'cancelled');
    assert.equal(final.node_results.find((n) => n.node_id === 'node-a')?.status, 'succeeded');
    assert.equal(final.node_results.find((n) => n.node_id === 'node-b')?.status, 'skipped');
    assert.equal(final.hub_result?.status, 'skipped');
    assert.equal(final.finished_at !== null, true);
  });

  it('fails job at safe checkpoint when maxJobDurationMs deadline is exceeded', async () => {
    const { baseDeps } = await setupNodeEnv('kdk-timeout-', ['node-a', 'node-b'], 'v0.14.2', '0.14.2', COMMIT_A);
    const manager = new ReleaseUpgradeManager({
      ...baseDeps,
      maxJobDurationMs: 60,
      upgradeNodeViaFederation: async () => {
        await sleep(110);
        return { message: 'slow ok' };
      },
    });
    await manager.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true });
    const final = await waitForJobDone(manager);
    assert.equal(final.state, 'failed');
    assert.equal(final.current_step, 'timed_out');
    assert.match(final.error ?? '', /timed out|timeout/i);
    assert.equal(final.node_results.find((n) => n.node_id === 'node-a')?.status, 'succeeded');
    assert.equal(final.node_results.find((n) => n.node_id === 'node-b')?.status, 'skipped');
  });
});

describe('Non-Hub guard for Hub self-upgrade', () => {
  it('refuses scope=hub on non-Hub node and skips Hub self-update for scope=all without touching local repo', async () => {
    const { dir, baseDeps } = await setupNodeEnv('kdk-nonhub-', ['node-a'], 'v0.14.2', '0.14.2', COMMIT_A);
    const gitRoot = path.join(dir, 'local-dev-repo');
    await fsp.mkdir(gitRoot, { recursive: true });
    execFileSync('git', ['init', '-q', gitRoot]);
    fs.writeFileSync(path.join(gitRoot, 'tracked.txt'), 'hello');
    execFileSync('git', ['-C', gitRoot, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', gitRoot, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
    const headBefore = execFileSync('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(gitRoot, 'local-work.txt'), 'dev work');

    const manager = new ReleaseUpgradeManager({
      ...baseDeps,
      projectRoot: gitRoot,
      isHubNode: false,
      upgradeNodeViaFederation: async () => ({ message: 'ok' }),
    });

    await assert.rejects(
      manager.startUpgrade({ scope: 'hub', targetTag: 'v0.14.2', confirm: true }),
      /not.*Hub|non-Hub/i,
    );

    await manager.startUpgrade({ scope: 'all', targetTag: 'v0.14.2', confirm: true, restartHubServices: true });
    const final = await waitForJobDone(manager);
    assert.equal(final.state, 'succeeded');
    assert.equal(final.is_hub_node, false);
    assert.equal(final.hub_result?.status, 'skipped');
    assert.match(final.hub_result?.message ?? '', /Hub/);
    assert.equal(execFileSync('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore);
    assert.equal(fs.existsSync(path.join(gitRoot, 'local-work.txt')), true);
  });
});

describe('Hub self-update git rollback on build failure and pointer mode detection', () => {
  it('rolls back git checkout to previous commit when build fails', async () => {
    const dir = await tempDir('kdk-git-rollback-');
    const originDir = path.join(dir, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', originDir]);
    const gitRoot = path.join(dir, 'runtime-git');
    execFileSync('git', ['init', '-q', '-b', 'main', gitRoot]);
    execFileSync('git', ['-C', gitRoot, 'remote', 'add', 'origin', originDir]);
    fs.writeFileSync(
      path.join(gitRoot, 'package.json'),
      JSON.stringify({ name: 'kestreldock', version: '0.14.1', scripts: { build: 'node build.cjs' } }),
    );
    fs.writeFileSync(
      path.join(gitRoot, 'package-lock.json'),
      JSON.stringify({ name: 'kestreldock', version: '0.14.1', lockfileVersion: 3, packages: { '': { name: 'kestreldock', version: '0.14.1' } } }),
    );
    await fsp.mkdir(path.join(gitRoot, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(gitRoot, 'node_modules', '.keep'), '1');
    fs.writeFileSync(path.join(gitRoot, 'build.cjs'), "require('fs').writeFileSync('built-marker.txt', 'vA');\n");
    execFileSync('git', ['-C', gitRoot, 'add', '.']);
    execFileSync('git', ['-C', gitRoot, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'vA']);
    const commitA = execFileSync('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    fs.writeFileSync(path.join(gitRoot, 'build.cjs'), 'process.exit(7);\n');
    execFileSync('git', ['-C', gitRoot, 'add', 'build.cjs']);
    execFileSync('git', ['-C', gitRoot, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'vB-broken-build']);
    execFileSync('git', ['-C', gitRoot, 'tag', 'v9.9.9']);
    execFileSync('git', ['-C', gitRoot, 'push', '-q', 'origin', 'main', '--tags']);
    execFileSync('git', ['-C', gitRoot, 'checkout', '-q', '--detach', commitA]);

    const manager = new ReleaseUpgradeManager({
      projectRoot: dir,
      hubRuntimeRoot: gitRoot,
      nodesFilePath: path.join(dir, 'nodes.yaml'),
      userDataDir: path.join(dir, 'userdata'),
      listRegisteredNodes: () => [],
      probeAllNodes: async () => [],
      createBackup: async (outDir: string) => ({ backupDir: outDir }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v9.9.9',
            name: 'KestrelDock v9.9.9',
            html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
            published_at: '2026-12-29T00:00:00Z',
            body: '',
            assets: [],
          }),
          { status: 200 },
        )) as typeof globalThis.fetch,
    });

    await manager.startUpgrade({ scope: 'hub', targetTag: 'v9.9.9', confirm: true, restartHubServices: false });
    const final = await waitForJobDone(manager);
    assert.equal(final.state, 'failed', JSON.stringify(final));
    assert.equal(final.hub_result?.status, 'failed');
    const headAfter = execFileSync('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(headAfter, commitA);
    assert.ok(
      final.logs.some((l) => /rollback|回滚|restored/i.test(l)) || /rollback|restored/i.test(final.error ?? ''),
      `expected rollback info in job: ${JSON.stringify(final.logs)}`,
    );
  });

  it('detects pointer mode from active-release.json at root or releases/<dir> child', async () => {
    const installRoot = await tempDir('kdk-pointer-mode-');
    const relName = 'v0.14.1';
    await fsp.mkdir(path.join(installRoot, 'releases', relName), { recursive: true });
    initReleasePointer(installRoot, relName);
    const atRoot = resolveHubSelfUpdateTarget(installRoot);
    assert.equal(atRoot.mode, 'pointer');
    assert.equal(atRoot.installRoot, fs.realpathSync(installRoot));
    const inRelease = resolveHubSelfUpdateTarget(path.join(installRoot, 'releases', relName));
    assert.equal(inRelease.mode, 'pointer');
    assert.equal(inRelease.installRoot, fs.realpathSync(installRoot));
  });
});

describe('External Hub self-update verifier (post-restart health check + rollback)', () => {
  it('marks persisted job succeeded after restart and health pass, removing lease', async () => {
    const dir = await tempDir('kdk-verify-ok-');
    const flagFile = path.join(dir, 'restarted.flag');
    const commit = COMMIT_B;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (fs.existsSync(flagFile)) {
        res.end(JSON.stringify({ ok: true, version: '0.14.2', git_commit: commit }));
      } else {
        res.end(JSON.stringify({ ok: true, version: '0.14.1', git_commit: COMMIT_A }));
      }
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;

    const jobsDir = path.join(dir, 'jobs');
    await fsp.mkdir(jobsDir, { recursive: true });
    const jobFile = path.join(jobsDir, 'upg_vok_1.json');
    const leaseFile = path.join(jobsDir, 'upg_vok_1.hub-verify.json');
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        job_id: 'upg_vok_1',
        state: 'running',
        scope: 'hub',
        target_tag: 'v0.14.2',
        started_at: new Date().toISOString(),
        finished_at: null,
        current_step: 'restarting_hub_services',
        hub_result: { status: 'running', message: 'queued' },
        node_results: [],
        logs: [],
        error: null,
      }),
    );

    const res = await runHubSelfUpdateVerification({
      job_id: 'upg_vok_1',
      job_file: jobFile,
      lease_file: leaseFile,
      target_version: '0.14.2',
      expected_commit: commit,
      previous_version: '0.14.1',
      base_had_failure: false,
      restart: { command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(flagFile)}, '1')`] },
      health_checks: [{ url: `http://127.0.0.1:${port}/health`, require_commit: true }],
      rollback: { kind: 'none' },
      timeout_ms: 8000,
      poll_interval_ms: 100,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const saved = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    assert.equal(saved.state, 'succeeded');
    assert.equal(saved.hub_result.status, 'succeeded');
    assert.ok(saved.finished_at);
    assert.equal(fs.existsSync(leaseFile), false);
  });

  it('rolls back directory package swap and marks job failed when post-restart health never matches', async () => {
    const dir = await tempDir('kdk-verify-rb-');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.0.0-wrong' }));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;

    const modulesDir = path.join(dir, 'node_modules');
    const targetDir = path.join(modulesDir, 'kestreldock');
    const previousDir = path.join(modulesDir, 'kestreldock.prev-test');
    await writeFakePackage(targetDir, '0.14.2', COMMIT_B);
    await writeFakePackage(previousDir, '0.14.1', COMMIT_A);

    const jobFile = path.join(dir, 'job.json');
    const leaseFile = path.join(dir, 'job.hub-verify.json');
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        job_id: 'upg_vrb_1',
        state: 'running',
        scope: 'hub',
        target_tag: 'v0.14.2',
        started_at: new Date().toISOString(),
        finished_at: null,
        current_step: 'restarting_hub_services',
        hub_result: { status: 'running', message: 'queued' },
        node_results: [],
        logs: [],
        error: null,
      }),
    );

    const res = await runHubSelfUpdateVerification({
      job_id: 'upg_vrb_1',
      job_file: jobFile,
      lease_file: leaseFile,
      target_version: '0.14.2',
      expected_commit: COMMIT_B,
      previous_version: '0.14.1',
      base_had_failure: false,
      restart: { command: process.execPath, args: ['-e', ''] },
      health_checks: [{ url: `http://127.0.0.1:${port}/health`, require_commit: true }],
      rollback: { kind: 'directory', target_dir: targetDir, previous_dir: previousDir },
      timeout_ms: 700,
      poll_interval_ms: 100,
    });
    assert.equal(res.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version, '0.14.1');
    const saved = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    assert.equal(saved.state, 'failed');
    assert.equal(saved.hub_result.status, 'failed');
    assert.ok(saved.error && saved.error.length > 0);
    assert.equal(fs.existsSync(leaseFile), false);
  });
});

describe('End-to-end non-git Hub self-upgrade with real external verifier subprocess', () => {
  it('replaces runtime package, hands off to detached verifier, and completes job on disk after health check', async () => {
    const dir = await tempDir('kdk-e2e-selfverify-');
    const flagFile = path.join(dir, 'hub-restarted.flag');
    const version = '9.9.9';
    const tag = `v${version}`;
    const commit = 'abcdef1234567890abcdef1234567890abcdef12';

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const healthy = fs.existsSync(flagFile);
      res.end(JSON.stringify({ ok: true, version: healthy ? version : '0.14.1', git_commit: healthy ? commit : COMMIT_A }));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;

    const runtimeRoot = path.join(dir, 'node_modules', 'kestreldock');
    await writeFakePackage(runtimeRoot, '0.14.1', COMMIT_A);
    const arch = await buildUniversalArchive(dir, version, commit);
    const manager = new ReleaseUpgradeManager({
      projectRoot: dir,
      hubRuntimeRoot: runtimeRoot,
      nodesFilePath: path.join(dir, 'nodes.yaml'),
      userDataDir: path.join(dir, 'userdata'),
      listRegisteredNodes: () => [],
      probeAllNodes: async () => [],
      createBackup: async (outDir: string) => ({ backupDir: outDir }),
      fetchImpl: makeReleaseFetch(tag, arch.archiveName, arch.archiveBytes, arch.manifest, arch.sha256),
      hubRestartCommand: {
        command: process.execPath,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(flagFile)}, '1')`],
      },
      hubHealthChecks: [{ url: `http://127.0.0.1:${port}/health`, require_commit: true }],
    });

    await manager.startUpgrade({ scope: 'hub', targetTag: tag, confirm: true, restartHubServices: true });
    const jobId = manager.getStatus().job_id!;
    const deadline = Date.now() + 20_000;
    let final = manager.getJob(jobId)!;
    while (Date.now() < deadline && (final.state === 'running' || final.hub_result?.status === 'restarting')) {
      await sleep(150);
      final = manager.getJob(jobId)!;
    }

    assert.equal(final.state, 'succeeded', `final job: ${JSON.stringify(final)}`);
    assert.equal(final.hub_result?.status, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'package.json'), 'utf8')).version, version);
    assert.equal(fs.existsSync(path.join(dir, 'userdata', 'upgrade-jobs', `${jobId}.hub-verify.json`)), false);
  });
});

describe('Upgrade HTTP management routes', () => {
  it('supports job_id lookup, job history list, and cooperative cancel with platform-operator scoping', async () => {
    const { handleSystemFleetRoutes } = await import('../../dispatcher/web/routes/system-fleet.js');
    const { isTenantScopedApiPath } = await import('../../dispatcher/web/auth.js');
    assert.equal(isTenantScopedApiPath('GET', '/api/system/upgrade/jobs'), false);
    assert.equal(isTenantScopedApiPath('POST', '/api/system/upgrade/cancel'), false);

    const { baseDeps } = await setupNodeEnv('kdk-routes-', ['node-a'], 'v0.14.2', '0.14.2', COMMIT_A);
    const manager = new ReleaseUpgradeManager({
      ...baseDeps,
      upgradeNodeViaFederation: async () => ({ message: 'ok' }),
    });
    const fakeDispatcher = {
      getReleaseUpgradeStatus: () => manager.getStatus(),
      getReleaseUpgradeJob: (id: string) => manager.getJob(id),
      listReleaseUpgradeJobs: (limit?: number) => manager.listJobs(limit),
      cancelReleaseUpgrade: () => manager.cancelUpgrade(),
      isHubControlNode: () => manager.isHubControlNode(),
    } as any;

    const call = async (method: string, urlStr: string) => {
      const u = new URL(urlStr, 'http://127.0.0.1');
      let statusCode = 0;
      let bodyText = '';
      const res = {
        writeHead(code: number) { statusCode = code; },
        end(body?: string) { bodyText = body ?? ''; },
      } as any;
      const handled = await handleSystemFleetRoutes({
        req: {} as any,
        res,
        method,
        url: u,
        pathname: u.pathname,
        dispatcher: fakeDispatcher,
      } as any);
      assert.equal(handled, true);
      return { statusCode, body: JSON.parse(bodyText) };
    };

    await manager.startUpgrade({ scope: 'nodes', targetTag: 'v0.14.2', confirm: true });
    const final = await waitForJobDone(manager);

    const statusRes = await call('GET', `/api/system/upgrade/status?job_id=${final.job_id}`);
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.body.job.job_id, final.job_id);
    assert.equal(statusRes.body.job.state, 'succeeded');

    const missingRes = await call('GET', '/api/system/upgrade/status?job_id=upg_missing_123');
    assert.equal(missingRes.body.job, null);

    const jobsRes = await call('GET', '/api/system/upgrade/jobs?limit=5');
    assert.equal(jobsRes.body.jobs.length, 1);
    assert.equal(jobsRes.body.is_hub_node, true);

    const cancelRes = await call('POST', '/api/system/upgrade/cancel');
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.body.cancelled, false);
    assert.equal(cancelRes.body.job.state, 'succeeded');
  });
});
