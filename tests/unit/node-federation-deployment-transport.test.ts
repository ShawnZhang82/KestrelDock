import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';

test('persists explicit deployment transport in the Hub node registry without secrets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-deploy-transport-'));
  const configPath = path.join(root, 'nodes.yaml');
  try {
    const manager = new NodeFederationManager(configPath, { localNodeId: 'hub-node' });
    await manager.saveNode({
      id: 'deploy-node',
      url: 'https://compute.example.internal',
      deployment_transport: {
        provider: 'ssh',
        host: 'deploy.example.internal',
        port: 2222,
        username: 'release',
      },
    });
    const reloaded = new NodeFederationManager(configPath, { localNodeId: 'hub-node' });
    assert.deepEqual(reloaded.getNode('deploy-node')?.deployment_transport, {
      provider: 'ssh',
      host: 'deploy.example.internal',
      port: 2222,
      username: 'release',
    });
    const persisted = fs.readFileSync(configPath, 'utf8');
    assert.match(persisted, /deployment_transport:/);
    assert.doesNotMatch(persisted, /private.?key|password|secret.?value/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects malformed or caller-injected deployment transport config at registry write boundary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-deploy-transport-invalid-'));
  try {
    const manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node' });
    await assert.rejects(manager.saveNode({
      id: 'bad-host',
      url: 'https://compute.example.internal',
      deployment_transport: {
        provider: 'ssh',
        host: 'host;touch /tmp/pwned',
        port: 22,
        username: 'release',
      },
    }));
    await assert.rejects(manager.saveNode({
      id: 'bad-port',
      url: 'https://compute.example.internal',
      deployment_transport: {
        provider: 'ssh',
        host: 'deploy.example.internal',
        port: 70000,
        username: 'release',
      },
    }));
    await assert.rejects(manager.saveNode({
      id: 'bad-channel',
      url: 'https://compute.example.internal',
      deployment_transport: {
        provider: 'kdk_agent',
        control_channel_id: 'channel with spaces',
      },
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolves a KDK Agent deployment endpoint only from the exact Hub registry binding', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-agent-endpoint-'));
  try {
    const manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node' });
    const token = 'kdk_test_agent_deploy_token';
    await manager.saveNode({
      id: 'deploy-agent',
      url: 'https://compute.example.internal/tenant/mcp',
      token,
      deployment_transport: {
        provider: 'kdk_agent',
        control_channel_id: 'federation:deploy-agent',
      },
    });

    assert.deepEqual(
      manager.resolveKdkAgentDeploymentEndpoint('federation:deploy-agent', 'deploy-agent'),
      {
        url: 'https://compute.example.internal/tenant/ops/deployment',
        bearerToken: token,
      },
    );
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:other', 'deploy-agent'), null);
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:deploy-agent', 'unknown-agent'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refuses KDK Agent deployment endpoint resolution for disabled, readonly, mismatched, or unauthenticated nodes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-agent-endpoint-policy-'));
  try {
    const manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node' });
    const binding = {
      provider: 'kdk_agent' as const,
      control_channel_id: 'federation:node',
    };

    await manager.saveNode({
      id: 'disabled-agent',
      url: 'https://disabled.example.internal',
      token: 'kdk_disabled_token',
      enabled: false,
      deployment_transport: binding,
    });
    await manager.saveNode({
      id: 'readonly-agent',
      url: 'https://readonly.example.internal',
      token: 'kdk_readonly_token',
      readonly_only: true,
      deployment_transport: { ...binding, control_channel_id: 'federation:readonly-agent' },
    });
    await manager.saveNode({
      id: 'missing-token',
      url: 'https://missing-token.example.internal',
      deployment_transport: { ...binding, control_channel_id: 'federation:missing-token' },
    });
    await manager.saveNode({
      id: 'wrong-provider',
      url: 'https://wrong-provider.example.internal',
      token: 'kdk_ssh_token',
      deployment_transport: {
        provider: 'ssh',
        host: 'ssh.example.internal',
        port: 22,
        username: 'deploy',
      },
    });

    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:node', 'disabled-agent'), null);
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:readonly-agent', 'readonly-agent'), null);
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:missing-token', 'missing-token'), null);
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:node', 'wrong-provider'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolves Hub-owned KDK Agent token environment references without accepting caller credentials', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-agent-endpoint-env-'));
  const envName = 'KDK_TEST_AGENT_DEPLOYMENT_TOKEN_P26';
  const previous = process.env[envName];
  process.env[envName] = 'kdk_resolved_env_token';
  try {
    const manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node' });
    await manager.saveNode({
      id: 'env-agent',
      url: 'https://env.example.internal',
      token: `\${${envName}}`,
      deployment_transport: {
        provider: 'kdk_agent',
        control_channel_id: 'federation:env-agent',
      },
    });
    const resolved = manager.resolveKdkAgentDeploymentEndpoint('federation:env-agent', 'env-agent');
    assert.equal(resolved?.bearerToken, 'kdk_resolved_env_token');
    assert.equal(resolved?.url, 'https://env.example.internal/ops/deployment');
    assert.equal(manager.resolveKdkAgentDeploymentEndpoint('federation:caller-injected', 'env-agent'), null);
  } finally {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('diagnoseKdkAgentDeploymentEndpoint distinguishes missing node, disabled, readonly, binding mismatch, and missing credentials without leaking secrets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-node-agent-diag-'));
  const secretValue = 'kdk_super_secret_never_leak_p26';
  try {
    const manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node' });
    await manager.saveNode({
      id: 'ready-agent',
      url: 'https://ready.example.internal',
      token: secretValue,
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:ready-agent' },
    });
    await manager.saveNode({
      id: 'disabled-agent',
      url: 'https://disabled.example.internal',
      enabled: false,
      token: secretValue,
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:disabled-agent' },
    });
    await manager.saveNode({
      id: 'readonly-agent',
      url: 'https://readonly.example.internal',
      readonly_only: true,
      token: secretValue,
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:readonly-agent' },
    });
    await manager.saveNode({
      id: 'no-token-agent',
      url: 'https://notoken.example.internal',
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:no-token-agent' },
    });
    await manager.saveNode({
      id: 'no-binding-agent',
      url: 'https://nobinding.example.internal',
      token: secretValue,
    });

    const okDiag = manager.diagnoseKdkAgentDeploymentEndpoint('federation:ready-agent', 'ready-agent');
    assert.deepEqual(okDiag, { ok: true, url: 'https://ready.example.internal/ops/deployment' });
    assert.equal(JSON.stringify(okDiag).includes(secretValue), false);

    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:ghost', 'ghost'), {
      ok: false,
      reasonCode: 'node_not_found',
    });
    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:disabled-agent', 'disabled-agent'), {
      ok: false,
      reasonCode: 'node_disabled',
    });
    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:readonly-agent', 'readonly-agent'), {
      ok: false,
      reasonCode: 'node_readonly',
    });
    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:no-binding-agent', 'no-binding-agent'), {
      ok: false,
      reasonCode: 'missing_transport_binding',
    });
    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:wrong-channel', 'ready-agent'), {
      ok: false,
      reasonCode: 'transport_binding_mismatch',
    });
    assert.deepEqual(manager.diagnoseKdkAgentDeploymentEndpoint('federation:no-token-agent', 'no-token-agent'), {
      ok: false,
      reasonCode: 'missing_credentials',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
