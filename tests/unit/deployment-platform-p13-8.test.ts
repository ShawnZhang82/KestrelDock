import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContainerRuntimeDeploymentAdapter,
  LinuxSystemdDeploymentAdapter,
  MacosLaunchdDeploymentAdapter,
  selectDeploymentPlatformAdapter,
} from '../../dispatcher/core/deployment-adapters.js';
import { DeploymentCore, type DeploymentAuditRecord } from '../../dispatcher/core/deployment-core.js';
import {
  DefaultDeploymentSecretResolver,
  FederationKdkAgentDeploymentChannel,
  SubprocessSshDeploymentDriver,
} from '../../dispatcher/core/deployment-drivers.js';
import {
  GenericLegacyMigrationManager,
  isExcludedLegacyRuntimePath,
} from '../../dispatcher/core/deployment-migration.js';
import type { DeploymentProfileV1 } from '../../dispatcher/core/deployment-profile.js';
import {
  DeploymentLockManager,
  DeploymentRolloutController,
} from '../../dispatcher/core/deployment-rollout.js';
import {
  DeploymentStrategyStore,
  evaluateCustomDeploymentStrategy,
  fingerprintDeploymentStrategy,
  type CustomDeploymentStrategyV1,
} from '../../dispatcher/core/deployment-strategy.js';
import {
  DeploymentTransportError,
  KdkAgentDeploymentTransportProvider,
  SshDeploymentTransportProvider,
  type DeploymentTransportOperation,
  type DeploymentTransportProvider,
  type DeploymentTransportResult,
  type TrustedDeploymentTransportBinding,
} from '../../dispatcher/core/deployment-transport.js';

const COMMIT = 'b'.repeat(40);
const MANIFEST_SHA = 'c'.repeat(64);
const ARTIFACT_SHA = 'd'.repeat(64);

function makeProfile(overrides: Partial<DeploymentProfileV1> = {}): DeploymentProfileV1 {
  return {
    schema_version: 1,
    node_id: 'customer-node-1',
    owner: { scope: 'platform' },
    deploy_enabled: true,
    purpose: 'production',
    platform: { os: 'linux', architecture: 'x64', runtime: 'node' },
    adapter: 'linux_systemd',
    channel: 'stable',
    install: {
      service_name: 'kdk-customer.service',
      service_manager: 'systemd',
      install_root: '/opt/kestreldock',
    },
    secret_refs: [
      { purpose: 'ssh_host_key', provider: 'environment', ref: 'env://TEST_SSH_HOST_KEY' },
      { purpose: 'ssh_identity', provider: 'environment', ref: 'env://TEST_SSH_IDENTITY' },
    ],
    ...overrides,
  };
}

function makeBinding(nodeId = 'customer-node-1'): TrustedDeploymentTransportBinding {
  return {
    source: 'hub_registry',
    provider: 'ssh',
    node_id: nodeId,
    host: '100.64.0.10',
    port: 2222,
    username: 'kdkdeploy',
  };
}

function makeRelease(overrides: Partial<{ platform: 'linux' | 'macos' | 'windows'; arch: string }> = {}) {
  return {
    releaseId: '0.4.12-cccccccccccccccc',
    artifactRef: 'file:///repo/artifacts/deploy/kestreldock-v0.4.12-linux-x64.tar.gz',
    manifestSha256: MANIFEST_SHA,
    artifact: {
      version: '0.4.12',
      gitCommit: COMMIT,
      platform: overrides.platform ?? 'linux',
      arch: overrides.arch ?? 'x64',
      sha256: ARTIFACT_SHA,
    },
  };
}

// ============================================================================
// P13.8.2 — Secret Resolver & Production Transport Drivers
// ============================================================================

test('P13.8.2 DefaultDeploymentSecretResolver resolves env/keychain/vault via callback and fails closed', async () => {
  const resolver = new DefaultDeploymentSecretResolver({
    envSource: { TEST_DEPLOY_KEY: 'super-secret-env-key-12345' },
    keychainBackend: { resolve: async (key) => (key === 'kdk/id' ? 'keychain-secret-67890' : undefined) },
    vaultBackend: { resolve: async (key) => (key === 'ops/host' ? 'vault-host-key-abcde' : undefined) },
  });

  const envResult = await resolver.withSecret(
    { purpose: 'ssh_identity', provider: 'environment', ref: 'env://TEST_DEPLOY_KEY' },
    async (val) => `len:${val.length}`,
  );
  assert.equal(envResult, 'len:26');

  const kcResult = await resolver.withSecret(
    { purpose: 'ssh_identity', provider: 'os_keychain', ref: 'keychain://kdk/id' },
    async (val) => val.startsWith('keychain-'),
  );
  assert.equal(kcResult, true);

  const vaultResult = await resolver.withSecret(
    { purpose: 'ssh_host_key', provider: 'vault', ref: 'vault://ops/host' },
    async (val) => val.startsWith('vault-'),
  );
  assert.equal(vaultResult, true);

  await assert.rejects(
    resolver.withSecret(
      { purpose: 'ssh_identity', provider: 'environment', ref: 'env://MISSING_VAR' },
      async () => 'never',
    ),
    (err: unknown) => err instanceof DeploymentTransportError && err.code === 'required_secret_reference_missing',
  );

  // Callback errors must never leak the resolved secret value
  await assert.rejects(
    resolver.withSecret(
      { purpose: 'ssh_identity', provider: 'environment', ref: 'env://TEST_DEPLOY_KEY' },
      async (secret) => { throw new Error(`raw failure containing ${secret}`); },
    ),
    (err: unknown) =>
      err instanceof DeploymentTransportError &&
      err.code === 'transport_operation_failed' &&
      !err.message.includes('super-secret-env-key-12345'),
  );
});

test('P13.8.2 SubprocessSshDeploymentDriver enforces strict SSH flags and cleans ephemeral 0600 key files', async () => {
  let observedArgs: string[] = [];
  let observedIdentityMode = 0;
  let observedTempDir = '';
  const driver = new SubprocessSshDeploymentDriver({
    execCommand: async (_cmd, args) => {
      observedArgs = args;
      const idIdx = args.indexOf('-i');
      const idFile = args[idIdx + 1]!;
      observedTempDir = path.dirname(idFile);
      observedIdentityMode = fs.statSync(idFile).mode & 0o777;
      return {
        stdout: JSON.stringify({
          accepted: true,
          release_id: 'rel-1',
          evidence: { health: 'healthy', observed_commit: COMMIT },
        }),
        stderr: '',
      };
    },
  });

  const resolver = new DefaultDeploymentSecretResolver({
    envSource: {
      TEST_SSH_HOST_KEY: '100.64.0.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey',
      TEST_SSH_IDENTITY: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----',
    },
  });
  const provider = new SshDeploymentTransportProvider(driver, resolver);
  const res = await provider.execute(makeBinding(), makeProfile(), {
    kind: 'health_check',
    release_id: 'rel-1',
    expected_commit: COMMIT,
  });

  assert.equal(res.accepted, true);
  assert.equal(res.evidence?.observed_commit, COMMIT);
  assert.equal(observedIdentityMode, 0o600);
  assert.ok(observedArgs.includes('StrictHostKeyChecking=yes'));
  assert.ok(observedArgs.includes('BatchMode=yes'));
  assert.ok(observedArgs.includes('IdentitiesOnly=yes'));
  assert.ok(observedArgs.includes('GlobalKnownHostsFile=/dev/null'));
  assert.ok(observedArgs.includes('kdkdeploy@100.64.0.10'));
  assert.equal(fs.existsSync(observedTempDir), false, 'ephemeral key dir must be cleaned up');
});

test('P13.8.2 FederationKdkAgentDeploymentChannel sends authenticated typed control-channel operations', async () => {
  const seenHeaders: Record<string, string>[] = [];
  const channel = new FederationKdkAgentDeploymentChannel({
    resolveEndpoint: (channelId, nodeId) =>
      channelId === 'chan-prod-1' && nodeId === 'agent-node'
        ? { url: 'https://agent.internal.test/deploy', bearerToken: 'agent-secret-token-999' }
        : null,
    fetchImpl: (async (_url, init) => {
      seenHeaders.push(init?.headers as Record<string, string>);
      return new Response(JSON.stringify({ accepted: true, release_id: 'rel-agent-1' }), { status: 200 });
    }) as typeof fetch,
  });
  const provider = new KdkAgentDeploymentTransportProvider(channel);
  const profile = makeProfile({
    node_id: 'agent-node',
    adapter: 'generic_agent',
    install: { service_name: 'kdk', service_manager: 'agent', install_root: '/opt/kdk' },
    secret_refs: [],
  });
  const binding: TrustedDeploymentTransportBinding = {
    source: 'hub_registry',
    provider: 'kdk_agent',
    node_id: 'agent-node',
    control_channel_id: 'chan-prod-1',
  };
  const res = await provider.execute(binding, profile, {
    kind: 'preflight',
    release_id: 'rel-agent-1',
    manifest_sha256: MANIFEST_SHA,
  });
  assert.equal(res.accepted, true);
  assert.equal(seenHeaders[0]?.['Authorization'], 'Bearer agent-secret-token-999');
  assert.equal(seenHeaders[0]?.['X-KestrelDock-Control-Channel'], 'chan-prod-1');
});

test('P26 stage_release uses an extended timeout without weakening control-operation timeouts', async () => {
  const options = {
    timeoutMs: 20,
    stageTimeoutMs: 100,
    resolveEndpoint: () => ({ url: 'https://agent.internal.test/deploy', bearerToken: 'agent-token' }),
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(init?.signal?.reason ?? new Error('aborted'));
        };
        const timer = setTimeout(() => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve(new Response(JSON.stringify({ accepted: true, release_id: 'rel-slow-stage' }), { status: 200 }));
        }, 50);
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch,
  };
  const channel = new FederationKdkAgentDeploymentChannel(options);

  await assert.rejects(
    channel.send('chan-prod-1', 'agent-node', {
      kind: 'preflight', release_id: 'rel-slow-stage', manifest_sha256: MANIFEST_SHA,
    }),
    (error: unknown) => error instanceof DeploymentTransportError && error.code === 'transport_operation_failed',
  );
  const staged = await channel.send('chan-prod-1', 'agent-node', {
    kind: 'stage_release',
    release_id: 'rel-slow-stage',
    artifact_ref: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/test/release.tar.gz',
    manifest_sha256: MANIFEST_SHA,
  });
  assert.equal(staged.accepted, true);
});

// ============================================================================
// P13.8.3 & P13.8.4 — Deployment Core Lifecycle & Standard Platform Adapters
// ============================================================================

test('P13.8.4 standard platform adapters select by OS/service manager and exclude development mac-m5', () => {
  const linuxProfile = makeProfile();
  const linuxAdapter = selectDeploymentPlatformAdapter(linuxProfile, { artifact: makeRelease().artifact });
  assert.ok(linuxAdapter instanceof LinuxSystemdDeploymentAdapter);
  const unit = linuxAdapter.renderServiceDefinition(linuxProfile, {
    nodeExecutable: '/usr/local/bin/node',
    host: '100.64.0.10',
    port: 8790,
    allowWorkspace: '/home/ubuntu/codeworks',
  });
  assert.match(unit, /WorkingDirectory=\/opt\/kestreldock\/current/);

  const macCustomerProfile = makeProfile({
    node_id: 'mac-customer-1',
    platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
    adapter: 'macos_launchd',
    install: { service_name: 'com.kestreldock.serve', service_manager: 'launchd', install_root: '/opt/kestreldock' },
  });
  const macAdapter = selectDeploymentPlatformAdapter(macCustomerProfile, {
    artifact: makeRelease({ platform: 'macos', arch: 'arm64' }).artifact,
  });
  assert.ok(macAdapter instanceof MacosLaunchdDeploymentAdapter);
  const plist = macAdapter.renderServiceDefinition(macCustomerProfile, {
    nodeExecutable: '/opt/homebrew/bin/node',
    host: '100.64.0.11',
    port: 8790,
    allowWorkspace: '/Users/operator/workspace',
  });
  assert.match(plist, /<string>com\.kestreldock\.serve<\/string>/);

  // mac-m5 development profile MUST fail closed on MacosLaunchdDeploymentAdapter
  const macM5Dev = makeProfile({
    node_id: 'mac-m5',
    deploy_enabled: false,
    purpose: 'development',
    channel: 'development',
    platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
    adapter: 'macos_launchd',
    install: { service_name: 'com.kestreldock.serve', service_manager: 'launchd', install_root: '/opt/kestreldock' },
  });
  assert.throws(
    () => selectDeploymentPlatformAdapter(macM5Dev, { artifact: makeRelease({ platform: 'macos', arch: 'arm64' }).artifact }),
    /development_deployment_disabled/,
  );

  // Container runtime adapter
  const containerProfile = makeProfile({
    node_id: 'container-node-1',
    adapter: 'container_runtime',
    install: { service_name: 'kdk-worker', service_manager: 'container_runtime', install_root: '/opt/kdk' },
  });
  const containerAdapter = selectDeploymentPlatformAdapter(containerProfile, { artifact: makeRelease().artifact });
  assert.ok(containerAdapter instanceof ContainerRuntimeDeploymentAdapter);

  // Artifact platform mismatch fails closed
  assert.throws(
    () => selectDeploymentPlatformAdapter(linuxProfile, { artifact: makeRelease({ platform: 'macos', arch: 'arm64' }).artifact }),
    /artifact_platform_mismatch/,
  );
});

test('P13.8.3 DeploymentCore enforces lifecycle, exact commit verification, automatic rollback, and audit trail', async () => {
  const auditTrail: DeploymentAuditRecord[] = [];
  const core = new DeploymentCore({ onAudit: (rec) => auditTrail.push(rec) });
  const calls: string[] = [];

  const healthyProvider: DeploymentTransportProvider = {
    provider: 'ssh',
    execute: async (_b, _p, op) => {
      calls.push(op.kind);
      if (op.kind === 'health_check') {
        return { accepted: true, release_id: op.release_id, evidence: { health: 'healthy', observed_commit: COMMIT } };
      }
      return { accepted: true, release_id: op.release_id };
    },
  };

  const okOutcome = await core.deployRelease(
    { profile: makeProfile(), binding: makeBinding(), provider: healthyProvider },
    makeRelease(),
  );
  assert.equal(okOutcome.ok, true);
  assert.equal(okOutcome.observed_commit, COMMIT);
  assert.deepEqual(calls, ['preflight', 'stage_release', 'activate_release', 'health_check']);
  assert.ok(auditTrail.some((r) => r.stage === 'deploy_succeeded'));

  // Post-switch commit mismatch triggers mandatory automatic rollback
  const failCalls: string[] = [];
  const mismatchProvider: DeploymentTransportProvider = {
    provider: 'ssh',
    execute: async (_b, _p, op) => {
      failCalls.push(op.kind);
      if (op.kind === 'health_check') {
        return { accepted: true, release_id: op.release_id, evidence: { health: 'healthy', observed_commit: 'e'.repeat(40) } };
      }
      if (op.kind === 'rollback') {
        return {
          accepted: true,
          release_id: op.release_id,
          evidence: { health: 'healthy', observed_commit: 'd'.repeat(40), detail_code: 'rollback_verified' },
        };
      }
      return { accepted: true, release_id: op.release_id };
    },
  };
  const failOutcome = await core.deployRelease(
    { profile: makeProfile(), binding: makeBinding(), provider: mismatchProvider },
    makeRelease(),
    { previousCommit: 'd'.repeat(40) },
  );
  assert.equal(failOutcome.ok, false);
  assert.equal(failOutcome.error_code, 'health_commit_mismatch');
  assert.equal(failOutcome.rollback_attempted, true);
  assert.equal(failOutcome.rollback_verified, true);
  assert.deepEqual(failCalls, ['preflight', 'stage_release', 'activate_release', 'health_check', 'rollback']);

  // Bare healthy / unknown / rollback_scheduled without verified previous commit must NOT set rollback_verified=true
  for (const rbEvidence of [
    { health: 'healthy' as const },
    { health: 'unknown' as const, detail_code: 'rollback_scheduled' },
    { health: 'healthy' as const, detail_code: 'rollback_scheduled', observed_commit: 'd'.repeat(40) },
    { health: 'healthy' as const, observed_commit: COMMIT },
  ]) {
    const unverifiedRbProvider: DeploymentTransportProvider = {
      provider: 'ssh',
      execute: async (_b, _p, op) => {
        if (op.kind === 'health_check') {
          return { accepted: true, release_id: op.release_id, evidence: { health: 'healthy', detail_code: 'healthy', observed_commit: 'e'.repeat(40) } };
        }
        if (op.kind === 'rollback') {
          return { accepted: true, release_id: op.release_id, evidence: rbEvidence };
        }
        return { accepted: true, release_id: op.release_id };
      },
    };
    const out = await core.deployRelease(
      { profile: makeProfile(), binding: makeBinding(), provider: unverifiedRbProvider },
      makeRelease(),
      { previousCommit: 'd'.repeat(40) },
    );
    assert.equal(out.ok, false);
    assert.equal(out.rollback_attempted, true);
    assert.equal(out.rollback_verified, false, `Expected unverified rollback for ${JSON.stringify(rbEvidence)}`);
  }

  // waitForPostRollback callback drives post-restart verification
  const callbackOutcome = await core.deployRelease(
    { profile: makeProfile(), binding: makeBinding(), provider: {
      provider: 'ssh',
      execute: async (_b, _p, op) => {
        if (op.kind === 'health_check') {
          return { accepted: true, release_id: op.release_id, evidence: { health: 'healthy', observed_commit: 'e'.repeat(40) } };
        }
        if (op.kind === 'rollback') {
          return { accepted: true, release_id: op.release_id, evidence: { health: 'unknown', detail_code: 'rollback_scheduled' } };
        }
        return { accepted: true, release_id: op.release_id };
      },
    }},
    makeRelease(),
    {
      previousCommit: 'd'.repeat(40),
      waitForPostRollback: async ({ previousCommit }) => ({
        verified: true,
        observedCommit: previousCommit ?? undefined,
        health: 'healthy',
      }),
    },
  );
  assert.equal(callbackOutcome.ok, false);
  assert.equal(callbackOutcome.rollback_attempted, true);
  assert.equal(callbackOutcome.rollback_verified, true);
  assert.equal(callbackOutcome.observed_commit, 'd'.repeat(40));
});

// ============================================================================
// P13.8.5 — Generic Legacy npm/global Migration
// ============================================================================

test('P13.8.5 GenericLegacyMigrationManager plans, guards, applies, and rolls back any npm-global node profile', async () => {
  assert.equal(isExcludedLegacyRuntimePath('.env.production'), true);
  assert.equal(isExcludedLegacyRuntimePath('.kestreldock/gateway.yaml'), true);
  assert.equal(isExcludedLegacyRuntimePath('runs/state.sqlite'), true);
  assert.equal(isExcludedLegacyRuntimePath('models/qwen.gguf'), true);
  assert.equal(isExcludedLegacyRuntimePath('dist/dispatcher/cli/index.js'), false);

  const mgr = new GenericLegacyMigrationManager();
  const googleLikeProfile = makeProfile({
    node_id: 'npm-global-node',
    install: { service_name: 'kdk-npm.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
  });

  // Drop-ins produce blockers and refuse apply
  const blockedPlan = mgr.planMigration(googleLikeProfile, {
    packagePath: '/home/ops/.local/lib/node_modules/kestreldock',
    nodeExecutable: '/home/ops/.local/bin/node',
    serviceUser: 'ops',
    serviceManager: 'systemd',
    unitPath: '/etc/systemd/system/kdk-npm.service',
    unitExists: true,
    unitActive: true,
    externalConfigPaths: ['/home/ops/.kestreldock'],
    dropInPaths: ['/etc/systemd/system/kdk-npm.service.d/override.conf'],
  });
  assert.equal(blockedPlan.canApply, false);

  const cleanPlan = mgr.planMigration(googleLikeProfile, {
    packagePath: '/home/ops/.local/lib/node_modules/kestreldock',
    nodeExecutable: '/home/ops/.local/bin/node',
    serviceUser: 'ops',
    serviceManager: 'systemd',
    unitPath: '/etc/systemd/system/kdk-npm.service',
    unitExists: true,
    unitActive: true,
    externalConfigPaths: ['/home/ops/.kestreldock'],
  });
  assert.equal(cleanPlan.canApply, true);

  const executedOps: DeploymentTransportOperation[] = [];
  const provider: DeploymentTransportProvider = {
    provider: 'ssh',
    execute: async (_b, _p, op) => {
      executedOps.push(op);
      return { accepted: true, release_id: op.release_id };
    },
  };
  const target = { profile: googleLikeProfile, binding: makeBinding('npm-global-node'), provider };

  // Wrong confirmation fails closed
  await assert.rejects(
    mgr.executeMigration(target, { mode: 'apply', plan: cleanPlan, confirmation: 'wrong' }),
    /exact confirmation/,
  );

  // Exact hash-bound confirmation succeeds
  const applied = await mgr.executeMigration(target, {
    mode: 'apply',
    plan: cleanPlan,
    confirmation: `MIGRATE npm-global-node ${cleanPlan.planSha256.slice(0, 12)}`,
  });
  assert.equal(applied.accepted, true);

  // Rollback requires exact confirmation and absolute backupDir
  const rolledBack = await mgr.executeMigration(target, {
    mode: 'rollback',
    confirmation: 'ROLLBACK npm-global-node',
    backupDir: '/var/backups/kestreldock/service-migration/npm-global-node-1',
  });
  assert.equal(rolledBack.accepted, true);
  assert.deepEqual(
    executedOps.map((o) => (o.kind === 'migrate_legacy' ? o.mode : o.kind)),
    ['apply', 'rollback'],
  );
});

// ============================================================================
// P13.8.6 — Tenant-Scoped Custom Deployment Strategy
// ============================================================================

test('P13.8.6 DeploymentStrategyStore isolates tenants, enforces approval fingerprint, and blocks unsafe hooks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-strategy-test-'));
  try {
    const store = new DeploymentStrategyStore(path.join(root, 'deployment-strategies.yaml'));
    const draftStrategy: CustomDeploymentStrategyV1 = {
      schema_version: 1,
      id: 'blue_green_health',
      version: '1.0.0',
      owner: { scope: 'tenant', tenant_id: 'tenant-alpha' },
      base_adapter: 'linux_systemd',
      description: 'Extended health probe retries for tenant-alpha nodes',
      status: 'validated',
      declared_permissions: ['deploy', 'read_health', 'verify_artifact'],
      sandboxed: true,
      invariants: {
        require_node_authorization: true,
        require_artifact_sha256: true,
        require_health_gate: true,
        require_auto_rollback: true,
        require_audit: true,
      },
      overrides: {
        health_check_timeout_sec: 60,
        health_check_retries: 5,
        pre_activate_hooks: ['verify_disk_headroom', 'verify_service_unit'],
        post_activate_hooks: ['verify_health_endpoint'],
      },
      secret_refs: [],
    };

    const saved = await store.saveStrategy(draftStrategy);
    const tenantAlpha = { scope: 'tenant' as const, tenant_id: 'tenant-alpha' };
    const tenantBeta = { scope: 'tenant' as const, tenant_id: 'tenant-beta' };
    const targetProfile = makeProfile({ owner: tenantAlpha });

    // Unapproved strategy fails closed
    assert.deepEqual(
      evaluateCustomDeploymentStrategy(saved, { requester: tenantAlpha, targetProfile }),
      { eligible: false, reasonCode: 'strategy_not_approved' },
    );

    // Tenant beta cannot view or approve tenant alpha's strategy
    assert.equal(store.getStrategy('blue_green_health', '1.0.0', tenantBeta), undefined);
    await assert.rejects(
      store.approveStrategy({
        id: 'blue_green_health',
        version: '1.0.0',
        expectedFingerprint: fingerprintDeploymentStrategy(saved),
        approverId: 'beta-admin',
        requester: tenantBeta,
      }),
      /owner mismatch/,
    );

    // Tenant alpha approves with exact fingerprint -> eligible
    const approved = await store.approveStrategy({
      id: 'blue_green_health',
      version: '1.0.0',
      expectedFingerprint: fingerprintDeploymentStrategy(saved),
      approverId: 'alpha-operator',
      requester: tenantAlpha,
    });
    assert.deepEqual(
      evaluateCustomDeploymentStrategy(approved, { requester: tenantAlpha, targetProfile }),
      { eligible: true },
    );

    // Arbitrary shell hooks or weakening rollback invariant are rejected by schema
    await assert.rejects(
      store.saveStrategy({
        ...draftStrategy,
        overrides: { ...draftStrategy.overrides, pre_activate_hooks: ['rm -rf /'] },
      }),
    );
    await assert.rejects(
      store.saveStrategy({
        ...draftStrategy,
        invariants: { ...draftStrategy.invariants, require_auto_rollback: false },
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// P13.8.7 — Per-Node Locks, Stale Lock Recovery, Channels & Canary Fail-Stop
// ============================================================================

test('P13.8.7 DeploymentLockManager serializes concurrent deployments and safely recovers only stale locks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-lock-test-'));
  try {
    const locks = new DeploymentLockManager(path.join(root, 'locks'), { defaultTtlMs: 10_000 });
    const now = 1_000_000;
    const lease = await locks.acquire('node-a', 'run-1', { nowMs: now, ttlMs: 10_000 });

    // Second concurrent acquire fails closed
    await assert.rejects(locks.acquire('node-a', 'run-2', { nowMs: now + 1000 }), /node_deploy_locked/);

    // Active lock cannot be forcibly cleared by recoverStaleLock
    assert.equal(locks.diagnoseLock('node-a', now + 5000).stale, false);
    await assert.rejects(locks.recoverStaleLock('node-a', { nowMs: now + 5000 }), /active non-stale/);

    // Expired lock is diagnosed stale and safely recovered
    assert.equal(locks.diagnoseLock('node-a', now + 15_000).reason, 'expired');
    const rec = await locks.recoverStaleLock('node-a', { nowMs: now + 15_000 });
    assert.equal(rec.recovered, true);

    // After recovery, new deployment acquires lock cleanly
    const lease2 = await locks.acquire('node-a', 'run-2', { nowMs: now + 16_000 });
    await lease2.release();
    await lease.release();

    // Dead owner PID (ESRCH) is diagnosed stale and auto-recovered on acquire()
    fs.writeFileSync(
      path.join(root, 'locks', 'node-dead.lock'),
      JSON.stringify({
        node_id: 'node-dead',
        owner_run_id: 'run-dead',
        pid: 99999999,
        acquired_at: new Date(now).toISOString(),
        expires_at: new Date(now + 60_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    const deadDiag = locks.diagnoseLock('node-dead', now + 1000);
    assert.equal(deadDiag.stale, true);
    assert.equal(deadDiag.reason, 'dead_owner');
    const lease3 = await locks.acquire('node-dead', 'run-live', { nowMs: now + 1000, ttlMs: 10_000 });
    assert.equal(locks.diagnoseLock('node-dead', now + 2000).reason, 'active');
    await lease3.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P13.8.7 DeploymentRolloutController enforces channel match, canary-first, and fail-stop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-rollout-test-'));
  try {
    const core = new DeploymentCore({ lockManager: new DeploymentLockManager(path.join(root, 'locks')) });
    const controller = new DeploymentRolloutController(core);

    const makeTarget = (nodeId: string, failHealth = false, channel: 'stable' | 'canary' = 'stable') => {
      const provider: DeploymentTransportProvider = {
        provider: 'ssh',
        execute: async (_b, _p, op): Promise<DeploymentTransportResult> => {
          if (op.kind === 'health_check') {
            return {
              accepted: true,
              release_id: op.release_id,
              evidence: {
                health: failHealth ? 'unhealthy' : 'healthy',
                observed_commit: COMMIT,
              },
            };
          }
          return { accepted: true, release_id: op.release_id };
        },
      };
      return { profile: makeProfile({ node_id: nodeId, channel }), binding: makeBinding(nodeId), provider };
    };

    // 1. Channel mismatch fails closed before deploying any node
    const mismatchReport = await controller.executeRollout({
      channel: 'stable',
      release: makeRelease(),
      targets: [makeTarget('node-1', false, 'stable'), makeTarget('node-2', false, 'canary')],
    });
    assert.equal(mismatchReport.ok, false);
    assert.equal(mismatchReport.succeeded_count, 0);
    assert.equal(mismatchReport.nodes.find((n) => n.node_id === 'node-2')?.status, 'channel_mismatch');

    // 2. Canary failure immediately halts remaining nodes (fail-stop)
    const canaryFailReport = await controller.executeRollout({
      channel: 'stable',
      release: makeRelease(),
      targets: [makeTarget('canary-1', true), makeTarget('prod-2', false), makeTarget('prod-3', false)],
      canaryNodeId: 'canary-1',
    });
    assert.equal(canaryFailReport.ok, false);
    assert.equal(canaryFailReport.halted_on_failure, true);
    assert.equal(canaryFailReport.failed_count, 1);
    assert.equal(canaryFailReport.skipped_count, 2);
    assert.equal(canaryFailReport.nodes.find((n) => n.node_id === 'canary-1')?.rollback_attempted, true);

    // 3. Healthy canary proceeds through bounded batch rollout
    const okReport = await controller.executeRollout({
      channel: 'stable',
      release: makeRelease(),
      targets: [makeTarget('canary-1'), makeTarget('prod-2'), makeTarget('prod-3')],
      canaryNodeId: 'canary-1',
      batchSize: 2,
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.succeeded_count, 3);
    assert.equal(okReport.failed_count, 0);
    assert.equal(okReport.skipped_count, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
