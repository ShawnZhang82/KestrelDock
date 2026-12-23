import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../../dispatcher/core/config.js';
import { FederationKdkAgentDeploymentChannel } from '../../dispatcher/core/deployment-drivers.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import {
  initReleasePointer,
  readReleasePointer,
} from '../../dispatcher/core/release-pointer.js';
import {
  KestrelDockRemoteServer,
  type RemoteRestartRequestMeta,
} from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

async function createTestDispatcher(dir: string, tag: string): Promise<KestrelDockDispatcher> {
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(dir, 'runs');
  const store = new StateStore(path.join(dir, 'state.sqlite'), runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          runsDir,
          workspacesDir: path.join(dir, 'workspaces'),
          userRolesDir: path.join(dir, 'user-roles'),
          mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
          workersFile: path.join(dir, 'workers.yaml'),
          nodesFile: path.join(dir, 'nodes.yaml'),
          gatewayFile: path.join(dir, 'gateway.yaml'),
          sqliteDb: path.join(dir, 'state.sqlite'),
        },
        security: {
          allowedWorkspaces: [dir],
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(dir, 'nodes.yaml'), { localNodeId: tag }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  await d.init({ recoverOrphaned: false });
  return d;
}

async function buildMockReleaseTarball(
  workDir: string,
  filename: string,
  options: { includeNodeModules?: boolean } = {},
): Promise<{ tarballPath: string; sha256: string }> {
  const srcRoot = path.join(workDir, 'src-' + filename);
  const pkgDir = path.join(srcRoot, 'package', 'dist', 'dispatcher', 'cli');
  await fsp.mkdir(pkgDir, { recursive: true });
  await fsp.writeFile(path.join(pkgDir, 'index.js'), 'console.log("kdk mock release");\n', 'utf8');
  if (options.includeNodeModules !== false) {
    const depDir = path.join(srcRoot, 'package', 'node_modules', 'yaml');
    await fsp.mkdir(depDir, { recursive: true });
    await fsp.writeFile(path.join(depDir, 'package.json'), '{"name":"yaml","version":"2.7.1"}\n', 'utf8');
  }
  const tarballPath = path.join(workDir, filename);
  await execFileAsync('tar', ['-czf', tarballPath, '-C', srcRoot, 'package']);
  const bytes = await fsp.readFile(tarballPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { tarballPath, sha256 };
}

describe('P26.3 Remote KDK Agent Deployment Handler (POST /ops/deployment & probe runtime telemetry)', () => {
  let tmpDir: string;
  let dispatchers: KestrelDockDispatcher[];
  let servers: KestrelDockRemoteServer[];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-remote-deploy-'));
    dispatchers = [];
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) {
      await s.close().catch(() => {});
    }
    for (const d of dispatchers) {
      try {
        d.shutdown();
      } catch {
        // ignore
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('completes preflight -> stage -> switch -> health_check via FederationKdkAgentDeploymentChannel and exposes deployment_runtime in /federation/info', async () => {
    const peerDir = path.join(tmpDir, 'peer');
    const installRoot = path.join(tmpDir, 'managed-root');
    const artifactDir = path.join(tmpDir, 'artifacts');
    await fsp.mkdir(peerDir, { recursive: true });
    await fsp.mkdir(artifactDir, { recursive: true });

    // Initialize existing active release v0.9.1
    const v091Cli = path.join(installRoot, 'releases', 'v0.9.1-aaa111', 'dist', 'dispatcher', 'cli', 'index.js');
    await fsp.mkdir(path.dirname(v091Cli), { recursive: true });
    await fsp.writeFile(v091Cli, 'console.log("v0.9.1");\n', 'utf8');
    initReleasePointer(installRoot, 'v0.9.1-aaa111');

    const { sha256 } = await buildMockReleaseTarball(artifactDir, 'kestreldock-0.9.2.tgz');

    const disp = await createTestDispatcher(peerDir, 'allen-laptop');
    dispatchers.push(disp);

    const restartEvents: RemoteRestartRequestMeta[] = [];
    const auditEvents: Array<{ operation_kind: string; outcome: string; detail_code: string }> = [];
    const srv = new KestrelDockRemoteServer(disp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-laptop',
      allowedWorkspaces: [peerDir],
      onRestartRequested: (meta) => {
        restartEvents.push(meta);
      },
      deployment: {
        installRoot,
        allowLocalArtifactDir: artifactDir,
        onAuditEvent: (ev) => {
          auditEvents.push({
            operation_kind: ev.operation_kind,
            outcome: ev.outcome,
            detail_code: ev.detail_code,
          });
        },
      },
    });
    servers.push(srv);
    const info = await srv.start();
    const masterToken = srv.authStore.issueAccessToken({
      clientId: 'hub-operator',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    // 1. Verify /federation/info exposes deployment_runtime
    const fedRes = await fetch(`${info.url}/federation/info`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(fedRes.status, 200);
    const fedJson = (await fedRes.json()) as {
      deployment_runtime?: { managed: boolean; active_release?: string; last_switch_status?: string };
    };
    assert.equal(fedJson.deployment_runtime?.managed, true);
    assert.equal(fedJson.deployment_runtime?.active_release, 'v0.9.1-aaa111');
    assert.equal(fedJson.deployment_runtime?.last_switch_status, 'none');

    // 2. Drive canonical operations through FederationKdkAgentDeploymentChannel
    const channel = new FederationKdkAgentDeploymentChannel({
      resolveEndpoint: (channelId, nodeId) =>
        channelId === 'federation:allen-laptop' && nodeId === 'allen-laptop'
          ? { url: `${info.url}/ops/deployment`, bearerToken: masterToken }
          : null,
    });

    const preflightRes = await channel.send('federation:allen-laptop', 'allen-laptop', {
      kind: 'preflight',
      release_id: 'v0.9.2-bbb222',
      manifest_sha256: sha256,
    });
    assert.equal(preflightRes.accepted, true);
    assert.equal(preflightRes.evidence?.detail_code, 'preflight_ok');

    const stageRes = await channel.send('federation:allen-laptop', 'allen-laptop', {
      kind: 'stage_release',
      release_id: 'v0.9.2-bbb222',
      artifact_ref: 'kestreldock-0.9.2.tgz',
      manifest_sha256: sha256,
    });
    assert.equal(stageRes.accepted, true);
    assert.equal(stageRes.evidence?.detail_code, 'staged');
    assert.equal(
      fs.existsSync(path.join(installRoot, 'releases', 'v0.9.2-bbb222', 'dist', 'dispatcher', 'cli', 'index.js')),
      true,
    );

    const switchRes = await channel.send('federation:allen-laptop', 'allen-laptop', {
      kind: 'activate_release',
      release_id: 'v0.9.2-bbb222',
      expected_commit: 'bbb222000000',
    });
    assert.equal(switchRes.accepted, true);
    assert.equal(switchRes.evidence?.detail_code, 'switch_scheduled');
    assert.equal(switchRes.evidence?.health, 'unknown');

    const ptr = readReleasePointer(installRoot);
    assert.equal(ptr?.active, 'v0.9.1-aaa111');
    assert.equal(ptr?.pending, 'v0.9.2-bbb222');
    assert.equal(ptr?.last_switch_status, 'pending');

    // Wait briefly for scheduled restart hook (500ms delay)
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(restartEvents.length, 1);
    assert.equal(restartEvents[0]?.reason, 'deployment_switch:v0.9.2-bbb222');
    assert.ok(auditEvents.some((e) => e.operation_kind === 'stage_release' && e.outcome === 'accepted'));
    assert.ok(auditEvents.some((e) => e.operation_kind === 'activate_release' && e.outcome === 'accepted'));
  });

  it('rejects unauthenticated, wrong-node, wrong-channel, tampered SHA-256, traversal, downgrade, and conflicting idempotency replays', async () => {
    const peerDir = path.join(tmpDir, 'peer-sec');
    const installRoot = path.join(tmpDir, 'managed-sec');
    const artifactDir = path.join(tmpDir, 'artifacts-sec');
    await fsp.mkdir(peerDir, { recursive: true });
    await fsp.mkdir(artifactDir, { recursive: true });

    const v092Cli = path.join(installRoot, 'releases', 'v0.9.2-aaa111', 'dist', 'dispatcher', 'cli', 'index.js');
    await fsp.mkdir(path.dirname(v092Cli), { recursive: true });
    await fsp.writeFile(v092Cli, 'console.log("v0.9.2");\n', 'utf8');
    initReleasePointer(installRoot, 'v0.9.2-aaa111');

    const { sha256 } = await buildMockReleaseTarball(artifactDir, 'kestreldock-0.9.3.tgz');

    const disp = await createTestDispatcher(peerDir, 'allen-laptop');
    dispatchers.push(disp);

    const srv = new KestrelDockRemoteServer(disp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-laptop',
      allowedWorkspaces: [peerDir],
      onRestartRequested: () => {},
      deployment: {
        installRoot,
        allowLocalArtifactDir: artifactDir,
      },
    });
    servers.push(srv);
    const info = await srv.start();
    const masterToken = srv.authStore.issueAccessToken({
      clientId: 'hub-operator',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    const postDeploy = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${info.url}/ops/deployment`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${masterToken}`,
          ...headers,
        },
        body: JSON.stringify(body),
      });

    // Unauthenticated -> 401
    const unauth = await fetch(`${info.url}/ops/deployment`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // Wrong target node -> 403
    const wrongNode = await postDeploy({
      schema_version: 1,
      node_id: 'other-node',
      control_channel_id: 'federation:allen-laptop',
      operation: { kind: 'preflight', release_id: 'v0.9.3', manifest_sha256: sha256 },
    });
    assert.equal(wrongNode.status, 403);

    // Wrong control channel -> 403
    const wrongChan = await postDeploy({
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:attacker',
      operation: { kind: 'preflight', release_id: 'v0.9.3', manifest_sha256: sha256 },
    });
    assert.equal(wrongChan.status, 403);

    // Path traversal release_id -> 400
    const badRel = await postDeploy({
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:allen-laptop',
      operation: { kind: 'preflight', release_id: '../evil', manifest_sha256: sha256 },
    });
    assert.equal(badRel.status, 400);

    // Tampered SHA-256 -> 422
    const badSha = await postDeploy({
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:allen-laptop',
      operation: {
        kind: 'stage',
        release_id: 'v0.9.3-ccc333',
        artifact_ref: 'kestreldock-0.9.3.tgz',
        expected_sha256: 'f'.repeat(64),
      },
    });
    assert.equal(badSha.status, 422);

    // Archive missing bundled node_modules/ -> 422 missing_dependencies
    const bare = await buildMockReleaseTarball(artifactDir, 'kestreldock-bare-0.9.4.tgz', { includeNodeModules: false });
    const bareStage = await postDeploy({
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:allen-laptop',
      operation: {
        kind: 'stage',
        release_id: 'v0.9.4-bare',
        artifact_ref: 'kestreldock-bare-0.9.4.tgz',
        expected_sha256: bare.sha256,
      },
    });
    assert.equal(bareStage.status, 422);
    const bareJson = (await bareStage.json()) as { detail_code?: string };
    assert.equal(bareJson.detail_code, 'missing_dependencies');
    assert.equal(fs.existsSync(path.join(installRoot, 'releases', 'v0.9.4-bare')), false);

    // Same-version switch rejected -> 409
    const sameVer = await postDeploy({
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:allen-laptop',
      operation: { kind: 'switch', release_id: 'v0.9.2-aaa111' },
    });
    assert.equal(sameVer.status, 409);

    // Idempotency replay returns cached result; conflicting payload with same key -> 409
    const idemBody1 = {
      schema_version: 1,
      node_id: 'allen-laptop',
      control_channel_id: 'federation:allen-laptop',
      idempotency_key: 'idem-key-1',
      operation: { kind: 'preflight', release_id: 'v0.9.3-ccc333', manifest_sha256: sha256 },
    };
    const r1 = await postDeploy(idemBody1);
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as { operation_id: string };

    const r2 = await postDeploy(idemBody1);
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as { operation_id: string };
    assert.equal(j2.operation_id, j1.operation_id);

    const rConflict = await postDeploy({
      ...idemBody1,
      operation: { kind: 'preflight', release_id: 'v0.9.4-ddd444', manifest_sha256: sha256 },
    });
    assert.equal(rConflict.status, 409);
  });

  it('enforces strict active+40-char commit health_check and never rolls back onto failed releaseId', async () => {
    const peerDir = path.join(tmpDir, 'peer-strict-rb');
    const installRoot = path.join(tmpDir, 'managed-strict-rb');
    await fsp.mkdir(peerDir, { recursive: true });
    const prevCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const nextCommit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    for (const rel of ['v0.9.1', 'v0.9.2']) {
      const cli = path.join(installRoot, 'releases', rel, 'dist', 'dispatcher', 'cli', 'index.js');
      await fsp.mkdir(path.dirname(cli), { recursive: true });
      await fsp.writeFile(cli, `console.log('${rel}');\n`, 'utf8');
    }
    initReleasePointer(installRoot, 'v0.9.1');
    // Stage & promote v0.9.2 so previous=v0.9.1, active=v0.9.2 (both dirs exist on disk)
    const { stagePendingRelease, promotePendingRelease } = await import('../../dispatcher/core/release-pointer.js');
    stagePendingRelease(installRoot, 'v0.9.2', { reason: 'test_upgrade' });
    promotePendingRelease(installRoot, 'v0.9.2');

    const disp = await createTestDispatcher(peerDir, 'allen-strict');
    dispatchers.push(disp);
    const restarts: Array<{ reason: string }> = [];
    const srv = new KestrelDockRemoteServer(disp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-strict',
      allowedWorkspaces: [peerDir],
      onRestartRequested: (meta) => { restarts.push({ reason: meta.reason ?? '' }); },
      deployment: {
        installRoot,
        currentVersion: '0.9.2',
        currentCommit: nextCommit,
      },
    });
    servers.push(srv);
    const info = await srv.start();
    const token = srv.authStore.issueAccessToken({
      clientId: 'hub-op',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    const channel = new FederationKdkAgentDeploymentChannel({
      resolveEndpoint: (ch, id) =>
        ch === 'federation:allen-strict' && id === 'allen-strict'
          ? { url: `${info.url}/ops/deployment`, bearerToken: token }
          : null,
    });

    // Exact match passes
    const okHealth = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'health_check',
      release_id: 'v0.9.2',
      expected_commit: nextCommit,
    });
    assert.equal(okHealth.accepted, true);
    assert.equal(okHealth.evidence?.health, 'healthy');
    assert.equal(okHealth.evidence?.detail_code, 'healthy');

    // Prefix-only commit fails (no bidirectional startsWith bypass)
    const prefixHealth = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'health_check',
      release_id: 'v0.9.2',
      expected_commit: nextCommit.slice(0, 12),
    });
    assert.equal(prefixHealth.accepted, false);
    assert.equal(prefixHealth.evidence?.detail_code, 'commit_mismatch');

    // Active release mismatch fails even when commit matches
    const relMismatch = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'health_check',
      release_id: 'v0.9.1',
      expected_commit: nextCommit,
    });
    assert.equal(relMismatch.accepted, false);
    assert.equal(relMismatch.evidence?.detail_code, 'release_mismatch');

    // Rollback targeting failed v0.9.2 must NOT select v0.9.2; must revert to previous v0.9.1 and report health=unknown
    const rbRes = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'rollback',
      release_id: 'v0.9.2',
    });
    assert.equal(rbRes.accepted, true);
    assert.equal(rbRes.evidence?.detail_code, 'rollback_scheduled');
    assert.equal(rbRes.evidence?.health, 'unknown');
    assert.equal(rbRes.evidence?.observed_commit, nextCommit);
    const afterRbPtr = readReleasePointer(installRoot);
    assert.equal(afterRbPtr?.active, 'v0.9.1');
    assert.equal(afterRbPtr?.pending, null);
    assert.equal(afterRbPtr?.last_switch_status, 'rolled_back');

    // Health check while rolled_back must return unhealthy
    const afterRbHealth = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'health_check',
      release_id: 'v0.9.2',
      expected_commit: prevCommit,
    });
    assert.equal(afterRbHealth.accepted, false);
    assert.equal(afterRbHealth.evidence?.detail_code, 'watchdog_rolled_back');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(restarts[0]?.reason, 'deployment_rollback:v0.9.1');

    // Pending switch must make health_check fail with switch_pending
    stagePendingRelease(installRoot, 'v0.9.2', { reason: 'retry' });
    const pendingHealth = await channel.send('federation:allen-strict', 'allen-strict', {
      kind: 'health_check',
      release_id: 'v0.9.1',
      expected_commit: prevCommit,
    });
    assert.equal(pendingHealth.accepted, false);
    assert.equal(pendingHealth.evidence?.detail_code, 'switch_pending');
  });
});
