import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DeploymentProfileFileV1Schema,
  DeploymentProfileV1Schema,
  DeploymentProfileStore,
  getDefaultDeploymentInstallRoot,
  isSafeDeploymentInstallRoot,
  resolveDeploymentInstallRoot,
  assertDeploymentTargetsEligibleV1,
  evaluateDeploymentEligibilityV1,
  evaluateRegisteredDeploymentEligibilityV1,
  type DeploymentProfileV1,
} from '../../dispatcher/core/deployment-profile.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import { runOpsDeployPreflight, runOpsDeployRelease, runOpsNodeMigration } from '../../dispatcher/adapters/ops-deployment-tools.js';

const profile = (overrides: Partial<DeploymentProfileV1> = {}): DeploymentProfileV1 => ({
  schema_version: 1,
  node_id: 'mac-m5',
  owner: { scope: 'platform' },
  deploy_enabled: false,
  purpose: 'development',
  platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
  adapter: 'macos_launchd',
  channel: 'development',
  install: { service_name: 'kestreldock', service_manager: 'launchd', install_root: '/opt/kestreldock' },
  secret_refs: [{ purpose: 'ssh_identity', provider: 'os_keychain', ref: 'keychain://kestreldock/mac-m5/deploy' }],
  ...overrides,
});

const node: ComputeNodeConfig = {
  id: 'mac-m5', title: 'mac-m5', enabled: true, url: 'http://127.0.0.1:8790',
  readonly_only: false, trust_zone: 'private_lan', allow_private_http: true,
  priority: 10, tags: ['development'], timeout_seconds: 300,
};

const testNode: ComputeNodeConfig = { ...node, id: 'test-node' };

function context(overrides: Partial<Parameters<typeof evaluateDeploymentEligibilityV1>[1]> = {}) {
  return {
    registeredNode: testNode,
    connection: { online: true, checkedAt: new Date(1_000_000).toISOString() },
    requester: { scope: 'platform' as const },
    nowMs: 1_000_000,
    ...overrides,
  };
}

test('selects platform-native safe default installation roots and rejects legacy/unsafe values', () => {
  const windowsRoot = getDefaultDeploymentInstallRoot('windows');
  assert.equal(windowsRoot, '%LOCALAPPDATA%\\KestrelDock');
  assert.equal(isSafeDeploymentInstallRoot('windows', windowsRoot), true);
  assert.equal(isSafeDeploymentInstallRoot('windows', 'C:\\ProgramData\\KestrelDock'), true);
  assert.equal(isSafeDeploymentInstallRoot('windows', 'C:\\Program Files\\KestrelDock'), true);
  assert.equal(isSafeDeploymentInstallRoot('windows', 'global-npm'), false);
  assert.equal(isSafeDeploymentInstallRoot('windows', '%TEMP%\\KestrelDock'), false);
  assert.equal(isSafeDeploymentInstallRoot('windows', '%APPDATA%\\KestrelDock'), false);
  assert.equal(isSafeDeploymentInstallRoot('windows', '%LOCALAPPDATA%\\..\\outside'), false);
  assert.equal(isSafeDeploymentInstallRoot('windows', 'C:\\KestrelDock\\..\\outside'), false);
  assert.deepEqual(resolveDeploymentInstallRoot('windows'), { path: windowsRoot, source: 'default' });
  assert.deepEqual(resolveDeploymentInstallRoot('windows', 'C:\\Ops\\KestrelDock'), {
    path: 'C:\\Ops\\KestrelDock',
    source: 'existing',
  });
  assert.deepEqual(resolveDeploymentInstallRoot('windows', 'global-npm'), {
    path: windowsRoot,
    source: 'migrated',
  });
  assert.deepEqual(resolveDeploymentInstallRoot('windows', '/opt/kestreldock'), {
    path: windowsRoot,
    source: 'migrated',
  });

  const linuxRoot = getDefaultDeploymentInstallRoot('linux');
  const macosRoot = getDefaultDeploymentInstallRoot('macos');
  assert.equal(linuxRoot, '/opt/kestreldock');
  assert.equal(macosRoot, '/opt/kestreldock');
  assert.equal(isSafeDeploymentInstallRoot('linux', linuxRoot), true);
  assert.equal(isSafeDeploymentInstallRoot('macos', macosRoot), true);
  assert.equal(isSafeDeploymentInstallRoot('linux', 'global-npm'), false);
  assert.equal(isSafeDeploymentInstallRoot('linux', '/opt/../outside'), false);
  assert.equal(isSafeDeploymentInstallRoot('linux', '/opt/kdk;touch-pwned'), false);
});

test('enforces deploy_enabled=false for development-purpose profiles without hardcoding node hostnames', () => {
  const candidate = profile();
  assert.equal(DeploymentProfileV1Schema.safeParse(candidate).success, true);
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({ deploy_enabled: true })).success, false);
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({ purpose: 'production', deploy_enabled: false })).success, true);
  assert.deepEqual(evaluateDeploymentEligibilityV1(candidate, context({ registeredNode: node })), {
    eligible: false,
    reasonCode: 'deployment_not_enabled',
  });
});

test('requires a registered, enabled, writable and freshly connected node', () => {
  const enabled = profile({ node_id: 'test-node', deploy_enabled: true, purpose: 'test', channel: 'stable' });
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: null })).reasonCode, 'node_not_registered');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: { ...testNode, enabled: false } })).reasonCode, 'node_disabled');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: { ...testNode, readonly_only: true } })).reasonCode, 'node_readonly');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ connection: { online: false, checkedAt: new Date(1_000_000).toISOString() } })).reasonCode, 'node_offline');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ connection: { online: true, checkedAt: new Date(1).toISOString() } })).reasonCode, 'connection_stale');
});

test('requires owner scope and tenant identity to match the requester', () => {
  const tenantProfile = profile({ node_id: 'test-node', owner: { scope: 'tenant', tenant_id: 'tenant-a' }, deploy_enabled: true, purpose: 'test', channel: 'stable' });
  assert.equal(evaluateDeploymentEligibilityV1(tenantProfile, context()).reasonCode, 'owner_scope_mismatch');
  assert.equal(evaluateDeploymentEligibilityV1(tenantProfile, context({ requester: { scope: 'tenant', tenant_id: 'tenant-b' } })).reasonCode, 'owner_tenant_mismatch');
  assert.deepEqual(evaluateDeploymentEligibilityV1(tenantProfile, context({ requester: { scope: 'tenant', tenant_id: 'tenant-a' } })), { eligible: true });
});

test('rejects mismatched node binding, invalid adapter/platform combinations and secret values', () => {
  assert.equal(evaluateDeploymentEligibilityV1(profile({ node_id: 'test-node', deploy_enabled: true, purpose: 'test', channel: 'stable' }), context({ registeredNode: { ...testNode, id: 'other-node' } })).reasonCode, 'node_identity_mismatch');
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({ adapter: 'linux_systemd' })).success, false);
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({
    platform: { os: 'windows', architecture: 'x64', runtime: 'service' },
    adapter: 'macos_launchd',
  })).success, false);
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({
    install: { service_name: 'kestreldock', service_manager: 'systemd', install_root: '/opt/kestreldock' },
  })).success, false);
  assert.equal(DeploymentProfileV1Schema.safeParse({ ...profile(), token: 'raw-secret' }).success, false);
  assert.equal(DeploymentProfileV1Schema.safeParse(profile({
    secret_refs: [{ purpose: 'ssh_identity', provider: 'os_keychain', ref: 'raw-private-key-material' }],
  })).success, false);
});

test('deployment profile file keys must bind to registered node identifiers', () => {
  assert.equal(DeploymentProfileFileV1Schema.safeParse({ schema_version: 1, profiles: { 'mac-m5': profile() } }).success, true);
  assert.equal(DeploymentProfileFileV1Schema.safeParse({ schema_version: 1, profiles: { 'other-node': profile() } }).success, false);
});


function tempStorePath(): { root: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-deployment-profile-'));
  return { root, file: path.join(root, 'private', 'deployment-profiles.yaml') };
}

const linuxNode: ComputeNodeConfig = {
  id: 'linux-build', title: 'linux-build', enabled: true, url: 'https://example.invalid',
  readonly_only: false, trust_zone: 'public_cloud', allow_private_http: false,
  priority: 0, tags: [], timeout_seconds: 300,
};

const linuxProfile = (): DeploymentProfileV1 => profile({
  node_id: 'linux-build', deploy_enabled: true, purpose: 'test',
  platform: { os: 'linux', architecture: 'x64', runtime: 'node' },
  adapter: 'linux_systemd', channel: 'stable',
  install: { service_name: 'kestreldock', service_manager: 'systemd', install_root: '/opt/kestreldock' },
});

test('deployment profile store starts empty and persists/reloads profiles independently of the node registry', async () => {
  const paths = tempStorePath();
  try {
    const registry = [node];
    const store = new DeploymentProfileStore(paths.file);
    assert.deepEqual(store.listProfiles(registry), []);
    await store.saveProfile(profile(), registry);
    const restartedStore = new DeploymentProfileStore(paths.file);
    assert.deepEqual(restartedStore.getProfile('mac-m5', registry), profile());
    assert.deepEqual(restartedStore.listProfiles(registry), [profile()]);
    assert.equal(restartedStore.resolveProfile('mac-m5', registry).reasonCode, null);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('deployment profile store rejects writes for unregistered nodes and fails closed on orphan profiles', async () => {
  const paths = tempStorePath();
  try {
    const store = new DeploymentProfileStore(paths.file);
    await assert.rejects(store.saveProfile(profile(), []), /not registered/);
    await store.saveProfile(profile(), [node, linuxNode]);
    await store.saveProfile(linuxProfile(), [node, linuxNode]);
    assert.throws(() => store.listProfiles([node]), /not registered/);
    assert.equal(store.getProfile('mac-m5', []), undefined);
    assert.deepEqual(store.resolveProfile('mac-m5', [node]), { profile: null, reasonCode: 'profile_invalid' });
    assert.deepEqual(evaluateRegisteredDeploymentEligibilityV1(store, 'mac-m5', [node], {
      connection: { online: true, checkedAt: new Date(1_000_000).toISOString() },
      requester: { scope: 'platform' }, nowMs: 1_000_000,
    }), { eligible: false, reasonCode: 'profile_invalid' });
    assert.deepEqual(store.resolveProfile('missing-node', [node]), { profile: null, reasonCode: 'node_not_registered' });
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('deployment profile store serializes concurrent writes and uses restrictive atomic file permissions', async () => {
  const paths = tempStorePath();
  try {
    const firstStore = new DeploymentProfileStore(paths.file);
    const secondStore = new DeploymentProfileStore(paths.file);
    await Promise.all([
      firstStore.saveProfile(profile(), [node, linuxNode]),
      secondStore.saveProfile(linuxProfile(), [node, linuxNode]),
    ]);
    const reloaded = new DeploymentProfileStore(paths.file);
    assert.deepEqual(reloaded.listProfiles([node, linuxNode]).map((item) => item.node_id), ['linux-build', 'mac-m5']);
    assert.equal(fs.statSync(paths.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(paths.file)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(path.dirname(paths.file)).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('registered eligibility consumes the current registry and keeps mac-m5 deployment disabled', async () => {
  const paths = tempStorePath();
  try {
    const store = new DeploymentProfileStore(paths.file);
    await store.saveProfile(profile(), [node]);
    const args = {
      connection: { online: true, checkedAt: new Date(1_000_000).toISOString() },
      requester: { scope: 'platform' as const }, nowMs: 1_000_000,
    };
    assert.deepEqual(evaluateRegisteredDeploymentEligibilityV1(store, 'mac-m5', [node], args), {
      eligible: false, reasonCode: 'deployment_not_enabled',
    });
    assert.deepEqual(evaluateRegisteredDeploymentEligibilityV1(store, 'mac-m5', [], args), {
      eligible: false, reasonCode: 'node_not_registered',
    });
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});


test('runtime deployment gate rejects disabled mac-m5 before any connection probe', async () => {
  const paths = tempStorePath();
  try {
    const store = new DeploymentProfileStore(paths.file);
    await store.saveProfile(profile(), [node]);
    let probes = 0;
    await assert.rejects(assertDeploymentTargetsEligibleV1({
      store,
      nodeIds: ['mac-m5'],
      registeredNodes: [node],
      requester: { scope: 'platform' },
      probeNode: async () => {
        probes += 1;
        return { online: true, checkedAt: new Date().toISOString() };
      },
    }), /deployment_not_enabled/);
    assert.equal(probes, 0, 'disabled development node must not be network-probed by deploy authorization');
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('runtime deployment gate probes only authorized nodes and requires fresh online evidence', async () => {
  const paths = tempStorePath();
  try {
    const store = new DeploymentProfileStore(paths.file);
    await store.saveProfile(linuxProfile(), [linuxNode]);
    let probes = 0;
    await assertDeploymentTargetsEligibleV1({
      store,
      nodeIds: ['linux-build'],
      registeredNodes: [linuxNode],
      requester: { scope: 'platform' },
      probeNode: async () => {
        probes += 1;
        return { online: true, checkedAt: new Date().toISOString() };
      },
    });
    assert.equal(probes, 1);
    await assert.rejects(assertDeploymentTargetsEligibleV1({
      store,
      nodeIds: ['linux-build'],
      registeredNodes: [linuxNode],
      requester: { scope: 'platform' },
      probeNode: async () => ({ online: false, checkedAt: new Date().toISOString() }),
    }), /node_offline/);
    await assert.rejects(assertDeploymentTargetsEligibleV1({
      store,
      nodeIds: ['linux-build'],
      registeredNodes: [linuxNode],
      requester: { scope: 'platform' },
      probeNode: async () => ({ online: true, checkedAt: new Date(1).toISOString() }),
    }), /connection_stale/);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});

test('runtime deployment gate enforces tenant ownership before probing', async () => {
  const paths = tempStorePath();
  try {
    const store = new DeploymentProfileStore(paths.file);
    const tenantProfile = linuxProfile();
    tenantProfile.owner = { scope: 'tenant', tenant_id: 'tenant-a' };
    await store.saveProfile(tenantProfile, [linuxNode]);
    let probes = 0;
    await assert.rejects(assertDeploymentTargetsEligibleV1({
      store,
      nodeIds: ['linux-build'],
      registeredNodes: [linuxNode],
      requester: { scope: 'tenant', tenant_id: 'tenant-b' },
      probeNode: async () => {
        probes += 1;
        return { online: true, checkedAt: new Date().toISOString() };
      },
    }), /owner_tenant_mismatch/);
    assert.equal(probes, 0);
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});


test('ops deploy preflight and release entry points fail closed before launching remote scripts', async () => {
  const paths = tempStorePath();
  const repo = path.join(paths.root, 'repo');
  const artifactRelative = 'artifacts/deploy/kestreldock-v1.2.3-linux-x64.tar.gz';
  const artifactPath = path.join(repo, artifactRelative);
  const legacyNode: ComputeNodeConfig = { ...linuxNode, id: 'shanghai-vps' };
  try {
    fs.mkdirSync(path.join(repo, 'scripts/deploy'), { recursive: true });
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'kestreldock' }));
    fs.writeFileSync(path.join(repo, 'scripts/deploy/push-release.mjs'), 'throw new Error("must not execute");');
    const artifactBytes = Buffer.from('test artifact');
    fs.writeFileSync(artifactPath, artifactBytes);
    fs.writeFileSync(artifactPath + '.manifest.json', JSON.stringify({
      schemaVersion: 1, package: 'kestreldock', version: '1.2.3', gitCommit: 'a'.repeat(40), dirty: false,
      deployable: true, dirtyPaths: [], sha256: createHash('sha256').update(artifactBytes).digest('hex'),
      target: { platform: 'linux', arch: 'x64' },
    }));
    const state = {} as StateStore;
    const store = new DeploymentProfileStore(path.join(paths.root, 'profiles.yaml'));
    let probes = 0;
    const authorization = {
      profileStorePath: store.filePath,
      requester: { scope: 'platform' as const },
      listNodes: () => [legacyNode],
      probeNode: async () => {
        probes += 1;
        return { online: true, checkedAt: new Date().toISOString() };
      },
      providers: [],
    };
    await assert.rejects(runOpsDeployPreflight(repo, 'preflight-test', state, {
      artifact: artifactRelative, node_ids: ['shanghai-vps'],
    }, undefined, authorization), /profile_not_found/);
    await assert.rejects(runOpsDeployRelease(repo, 'release-test', state, {
      artifact: artifactRelative,
      node_ids: ['shanghai-vps'],
      confirmation: 'DEPLOY 1.2.3 TO shanghai-vps',
    }, undefined, authorization), /profile_not_found/);
    const googleNode: ComputeNodeConfig = { ...legacyNode, id: 'google-vps' };
    const googleAuthorization = { ...authorization, listNodes: () => [googleNode] };
    await assert.rejects(runOpsNodeMigration(repo, 'migration-test', state, {
      node_id: 'google-vps', mode: 'plan',
    }, undefined, googleAuthorization), /legacy SSH\/SCP migration is disabled/);
    await store.saveProfile({ ...linuxProfile(), node_id: 'google-vps' }, [googleNode]);
    await assert.rejects(runOpsNodeMigration(repo, 'migration-confirmation-test', state, {
      node_id: 'google-vps', mode: 'apply',
    }, undefined, googleAuthorization), /legacy SSH\/SCP migration is disabled/);
    assert.equal(probes, 0, 'missing profiles and missing confirmations must be rejected before probes or remote scripts');
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true });
  }
});
