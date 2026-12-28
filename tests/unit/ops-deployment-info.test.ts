import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveNodeDeploymentInfo } from '../../dispatcher/core/ops-fleet-service.js';

function makeHost(dir: string) {
  const nodesFile = path.join(dir, 'nodes.yaml');
  fs.writeFileSync(nodesFile, 'nodes: {}\n', 'utf8');
  return {
    nodeFederation: {
      localNodeId: 'kdk-hub',
      listNodes: () => [{ id: 'mac-m5', enabled: true }, { id: 'vps1', enabled: true }],
    },
    config: { paths: { nodesFile } },
  } as unknown as Parameters<typeof resolveNodeDeploymentInfo>[0];
}

function writeProfile(dir: string, id: string, overrides: { serviceName?: string; installRoot?: string; purpose?: string; deployEnabled?: boolean }) {
  const serviceName = overrides.serviceName ?? 'kdk.service';
  const installRoot = overrides.installRoot ?? '/opt/kestreldock';
  const purpose = overrides.purpose ?? 'production';
  const deployEnabled = overrides.deployEnabled ?? true;
  const yaml = `schema_version: 1
profiles:
  ${id}:
    schema_version: 1
    node_id: ${id}
    owner:
      scope: platform
    deploy_enabled: ${deployEnabled}
    purpose: ${purpose}
    platform:
      os: linux
      architecture: x64
      runtime: systemd
    adapter: linux_systemd
    channel: stable
    install:
      service_name: ${serviceName}
      service_manager: systemd
      install_root: ${installRoot}
    secret_refs: []
`;
  fs.writeFileSync(path.join(dir, 'deployment-profiles.yaml'), yaml, 'utf8');
}

test('placeholder deployment profile does not force managed=true and keeps node telemetry truth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-dep-info-'));
  try {
    writeProfile(dir, 'mac-m5', {
      serviceName: 'not-configured',
      installRoot: '/not-configured',
      purpose: 'development',
      deployEnabled: false,
    });
    const host = makeHost(dir);
    const info = resolveNodeDeploymentInfo(host, 'mac-m5', { deployment_runtime: { managed: false } });
    assert.deepEqual(info, { managed: false, purpose: 'development', deploy_enabled: false });

    const withoutTelemetry = resolveNodeDeploymentInfo(host, 'mac-m5');
    assert.equal(withoutTelemetry.managed, false);
    assert.equal(withoutTelemetry.purpose, 'development');
    assert.equal(withoutTelemetry.deploy_enabled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('placeholder profile falls back to true probe telemetry when node actually runs managed runtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-dep-info-'));
  try {
    writeProfile(dir, 'mac-m5', { serviceName: 'not-configured', installRoot: '/not-configured', purpose: 'development', deployEnabled: false });
    const info = resolveNodeDeploymentInfo(makeHost(dir), 'mac-m5', { deployment_runtime: { managed: true } });
    assert.equal(info.managed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configured deployment profile marks managed node even when offline probe has no telemetry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-dep-info-'));
  try {
    writeProfile(dir, 'vps1', { purpose: 'production', deployEnabled: true });
    const info = resolveNodeDeploymentInfo(makeHost(dir), 'vps1');
    assert.deepEqual(info, { managed: true, purpose: 'production', deploy_enabled: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
