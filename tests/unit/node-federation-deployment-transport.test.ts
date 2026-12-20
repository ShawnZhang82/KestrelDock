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
