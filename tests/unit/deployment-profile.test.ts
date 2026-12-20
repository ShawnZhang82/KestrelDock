import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeploymentProfileFileV1Schema,
  DeploymentProfileV1Schema,
  evaluateDeploymentEligibilityV1,
  type DeploymentProfileV1,
} from '../../dispatcher/core/deployment-profile.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';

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

function context(overrides: Partial<Parameters<typeof evaluateDeploymentEligibilityV1>[1]> = {}) {
  return {
    registeredNode: node,
    connection: { online: true, checkedAt: new Date(1_000_000).toISOString() },
    requester: { scope: 'platform' as const },
    nowMs: 1_000_000,
    ...overrides,
  };
}

test('accepts a versioned development-only mac-m5 profile with deployment explicitly disabled', () => {
  const candidate = profile();
  assert.equal(DeploymentProfileV1Schema.safeParse(candidate).success, true);
  assert.deepEqual(evaluateDeploymentEligibilityV1(candidate, context()), {
    eligible: false,
    reasonCode: 'deployment_not_enabled',
  });
});

test('requires a registered, enabled, writable and freshly connected node', () => {
  const enabled = profile({ deploy_enabled: true });
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: null })).reasonCode, 'node_not_registered');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: { ...node, enabled: false } })).reasonCode, 'node_disabled');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ registeredNode: { ...node, readonly_only: true } })).reasonCode, 'node_readonly');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ connection: { online: false, checkedAt: new Date(1_000_000).toISOString() } })).reasonCode, 'node_offline');
  assert.equal(evaluateDeploymentEligibilityV1(enabled, context({ connection: { online: true, checkedAt: new Date(1).toISOString() } })).reasonCode, 'connection_stale');
});

test('requires owner scope and tenant identity to match the requester', () => {
  const tenantProfile = profile({ owner: { scope: 'tenant', tenant_id: 'tenant-a' }, deploy_enabled: true });
  assert.equal(evaluateDeploymentEligibilityV1(tenantProfile, context()).reasonCode, 'owner_scope_mismatch');
  assert.equal(evaluateDeploymentEligibilityV1(tenantProfile, context({ requester: { scope: 'tenant', tenant_id: 'tenant-b' } })).reasonCode, 'owner_tenant_mismatch');
  assert.deepEqual(evaluateDeploymentEligibilityV1(tenantProfile, context({ requester: { scope: 'tenant', tenant_id: 'tenant-a' } })), { eligible: true });
});

test('rejects mismatched node binding, invalid adapter/platform combinations and secret values', () => {
  assert.equal(evaluateDeploymentEligibilityV1(profile({ deploy_enabled: true }), context({ registeredNode: { ...node, id: 'other-node' } })).reasonCode, 'node_identity_mismatch');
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
