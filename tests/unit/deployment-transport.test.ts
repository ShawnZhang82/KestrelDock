import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeploymentTransportError,
  KdkAgentDeploymentTransportProvider,
  SshDeploymentTransportProvider,
  selectDeploymentTransportProvider,
  type DeploymentSecretReferenceResolver,
  type DeploymentTransportOperation,
  type TrustedDeploymentTransportBinding,
} from '../../dispatcher/core/deployment-transport.js';
import type { DeploymentProfileV1 } from '../../dispatcher/core/deployment-profile.js';

const profile: DeploymentProfileV1 = {
  schema_version: 1,
  node_id: 'test-node',
  owner: { scope: 'platform' },
  deploy_enabled: true,
  purpose: 'test',
  platform: { os: 'linux', architecture: 'x64', runtime: 'node' },
  adapter: 'linux_systemd',
  channel: 'stable',
  install: { service_name: 'kestreldock', service_manager: 'systemd', install_root: '/opt/kestreldock' },
  secret_refs: [
    { purpose: 'ssh_host_key', provider: 'vault', ref: 'vault://nodes/test-node/host-key' },
    { purpose: 'ssh_identity', provider: 'vault', ref: 'vault://nodes/test-node/identity' },
  ],
};

const sshBinding: TrustedDeploymentTransportBinding = {
  source: 'hub_registry',
  provider: 'ssh',
  node_id: 'test-node',
  host: 'node.example.internal',
  port: 22,
  username: 'deploy',
};

const operation: DeploymentTransportOperation = {
  kind: 'preflight',
  release_id: 'release-2026-12-20',
  manifest_sha256: 'a'.repeat(64),
};

test('selects only a matching provider from a trusted Hub binding', () => {
  const ssh = new SshDeploymentTransportProvider(
    { execute: async () => ({ accepted: true, release_id: operation.release_id }) },
    { withSecret: async (_reference, use) => use('secret') },
  );
  assert.equal(selectDeploymentTransportProvider(profile, sshBinding, [ssh]), ssh);
  assert.throws(
    () => selectDeploymentTransportProvider(profile, { ...sshBinding, source: 'caller_input' } as never, [ssh]),
    (error: unknown) => error instanceof DeploymentTransportError && error.code === 'transport_binding_untrusted',
  );
  assert.throws(
    () => selectDeploymentTransportProvider(profile, { ...sshBinding, node_id: 'other-node' }, [ssh]),
    (error: unknown) => error instanceof DeploymentTransportError && error.code === 'transport_node_mismatch',
  );
});

test('fails closed when deployment is disabled or SSH secret references are missing', () => {
  assert.throws(
    () => selectDeploymentTransportProvider({ ...profile, deploy_enabled: false }, sshBinding, []),
    (error: unknown) => error instanceof DeploymentTransportError && error.code === 'deployment_disabled',
  );
  assert.throws(
    () => selectDeploymentTransportProvider({ ...profile, secret_refs: [] }, sshBinding, [
      new SshDeploymentTransportProvider(
        { execute: async () => ({ accepted: true, release_id: operation.release_id }) },
        { withSecret: async (_reference, use) => use('secret') },
      ),
    ]),
    (error: unknown) => error instanceof DeploymentTransportError && error.code === 'required_secret_reference_missing',
  );
});

test('SSH provider resolves host key and identity by reference without exposing them in errors', async () => {
  const seen: string[] = [];
  const resolver: DeploymentSecretReferenceResolver = {
    withSecret: async (reference, use) => use(reference.purpose === 'ssh_host_key' ? 'HOST-KEY-MATERIAL' : 'PRIVATE-KEY-MATERIAL'),
  };
  const provider = new SshDeploymentTransportProvider({
    execute: async (endpoint, credentials, requestedOperation) => {
      seen.push(endpoint.host, credentials.hostKey, credentials.identity, requestedOperation.kind);
      throw new Error('PRIVATE-KEY-MATERIAL leaked by a lower-level driver');
    },
  }, resolver);
  await assert.rejects(
    provider.execute(sshBinding, profile, operation),
    (error: unknown) => error instanceof DeploymentTransportError
      && error.code === 'transport_operation_failed'
      && !error.message.includes('PRIVATE-KEY-MATERIAL'),
  );
  assert.deepEqual(seen, ['node.example.internal', 'HOST-KEY-MATERIAL', 'PRIVATE-KEY-MATERIAL', 'preflight']);
});

test('KDK Agent provider sends only the registered control-channel identity and typed operation', async () => {
  const calls: unknown[][] = [];
  const binding: TrustedDeploymentTransportBinding = {
    source: 'hub_registry',
    provider: 'kdk_agent',
    node_id: 'test-node',
    control_channel_id: 'hub-channel:test-node',
  };
  const provider = new KdkAgentDeploymentTransportProvider({
    send: async (...args) => {
      calls.push(args);
      return { accepted: true, release_id: operation.release_id };
    },
  });
  const result = await provider.execute(binding, profile, operation);
  assert.equal(result.accepted, true);
  assert.deepEqual(calls, [['hub-channel:test-node', 'test-node', operation]]);
});

test('rejects malformed SSH endpoint values before invoking the transport driver', async () => {
  let invoked = false;
  const provider = new SshDeploymentTransportProvider({
    execute: async () => {
      invoked = true;
      return { accepted: true, release_id: operation.release_id };
    },
  }, { withSecret: async (_reference, use) => use('secret') });
  for (const host of ['host with shell args', '-oProxyCommand=evil', 'node.example;touch /tmp/pwned']) {
    await assert.rejects(
      provider.execute({ ...sshBinding, host }, profile, operation),
      (error: unknown) => error instanceof DeploymentTransportError && error.code === 'transport_binding_untrusted',
    );
  }
  assert.equal(invoked, false);
});
