import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  createRemoteInstallCommand,
  createVerifyArtifactArgs,
  deployToTarget,
  discoverOnlineDeploymentTargets,
  resolveDynamicNodeTarget,
} from './push-release.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/deploy/push-release.mjs');

function cli(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('remote installer command executes every step and always cleans staging files', () => {
  const command = createRemoteInstallCommand({
    installerAsRoot: true,
    nodeExecutable: '/usr/local/bin/node',
    root: '/opt/kestreldock',
    service: 'kdk-worker.service',
    healthUrl: 'http://100.64.0.10:8790/health',
  }, '/tmp/kdk-deploy-safe-id', 'kestreldock-v0.5.0-linux-x64.tar.gz');
  assert.match(command, /^set -eu && trap 'rm -rf -- \/tmp\/kdk-deploy-safe-id' EXIT && '\/usr\/local\/bin\/node' --version && sudo -n/);
  assert.ok(command.includes('/usr/local/bin/node'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/install-release.mjs'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/kestreldock-v0.5.0-linux-x64.tar.gz'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/kestreldock-v0.5.0-linux-x64.tar.gz.manifest.json'));
  assert.ok(command.includes("--root '/opt/kestreldock'"));
  assert.ok(command.includes("--service 'kdk-worker.service'"));
  assert.ok(command.includes("--health-url 'http://100.64.0.10:8790/health'"));
  assert.equal(command.split(' && ').length, 4);
});

test('release verifier receives positional archive and manifest arguments', () => {
  const artifact = path.join(ROOT, 'artifacts/deploy/kestreldock-v0.5.0-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  const args = createVerifyArtifactArgs(artifact, manifest);
  assert.equal(args[0], path.join(ROOT, 'scripts/deploy/verify-artifact.mjs'));
  assert.deepEqual(args.slice(1), [artifact, manifest]);
});

test('push command documents dynamic --online discovery and explicit SSH mode with zero hardcoded hosts', () => {
  const result = cli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--online/);
  assert.match(result.stdout, /--preflight-only/);
  assert.match(result.stdout, /--target/);
  assert.doesNotMatch(result.stdout, /shanghai-vps|nanjing-vps|tokyo-vps|google-vps/);
});

test('push command rejects unknown node before invoking SSH', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-unknown-'));
  try {
    const reg = path.join(temp, 'nodes.yaml');
    const prof = path.join(temp, 'deployment-profiles.yaml');
    fs.writeFileSync(reg, 'nodes: {}\n');
    fs.writeFileSync(prof, 'schema_version: 1\nprofiles: {}\n');
    const result = cli(['--artifact', 'missing.tar.gz', '--node', 'unknown-vps', '--registry', reg, '--profiles', prof]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown deployment node/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('push command requires an artifact', () => {
  const result = cli(['--online']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--artifact is required/);
});

test('push command requires complete SSH target configuration', () => {
  const result = cli(['--artifact', 'missing.tar.gz', '--target', 'ubuntu@example.com']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires --root, --service and --health-url/);
});

test('push command rejects shell-injection-like SSH destinations', () => {
  const result = cli(['--artifact', 'missing.tar.gz', '--target', 'ubuntu@example.com;touch /tmp/pwn', '--root', '/opt/kdk', '--service', 'kdk.service', '--health-url', 'http://127.0.0.1:8787/health']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /user@host/);
});

test('push command rejects non-absolute install roots and invalid systemd unit names', () => {
  const root = cli(['--artifact', 'missing.tar.gz', '--target', 'ubuntu@example.com', '--root', 'relative', '--service', 'kdk.service', '--health-url', 'http://127.0.0.1:8787/health']);
  assert.notEqual(root.status, 0);
  assert.match(root.stderr, /must be absolute/);
  const unit = cli(['--artifact', 'missing.tar.gz', '--target', 'ubuntu@example.com', '--root', '/opt/kdk', '--service', 'kdk;bad.service', '--health-url', 'http://127.0.0.1:8787/health']);
  assert.notEqual(unit.status, 0);
  assert.match(unit.stderr, /Invalid systemd service/);
});

test('SSH dry-run preflights service before serial artifact transfer', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-test-'));
  const artifact = path.join(temp, 'kestreldock-v0.5.0-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  fs.writeFileSync(artifact, 'archive');
  fs.writeFileSync(manifest, '{}');
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await deployToTarget({
      target: { id: 'test-node', target: 'ubuntu@example.com', root: '/opt/kdk', service: 'kdk.service', healthUrl: 'http://100.64.0.1:8790/health', installerAsRoot: true },
      artifact, manifest, dryRun: true,
    });
  } finally {
    console.log = originalLog;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const output = lines.join('\n');
  assert.match(output, /StrictHostKeyChecking=yes/);
  assert.match(output, /BatchMode=yes/);
  assert.match(output, /systemctl show .*ActiveState --value/);
  assert.match(output, /WorkingDirectory=\/opt\/kdk\/current/);
  assert.match(output, /sudo -n node/);
  assert.ok(output.indexOf('kestreldock-v0.5.0-linux-x64.tar.gz') < output.indexOf('kestreldock-v0.5.0-linux-x64.tar.gz.manifest.json'));
  assert.match(output, /dry-run planned/);
});

test('preflight-only performs strict SSH preflight without transferring release files', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-preflight-'));
  const artifact = path.join(temp, 'kestreldock-v0.5.0-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  fs.writeFileSync(artifact, 'archive');
  fs.writeFileSync(manifest, '{}');
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await deployToTarget({
      target: {
        id: 'worker-eu-1',
        target: 'deploy@example.com',
        root: '/opt/kestreldock',
        service: 'kdk-worker.service',
        healthUrl: 'http://100.64.0.20:8790/health',
        nodeExecutable: '/opt/node/bin/node',
        installerAsRoot: true,
      },
      artifact,
      manifest,
      dryRun: true,
      preflightOnly: true,
    });
  } finally {
    console.log = originalLog;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const output = lines.join('\n');
  assert.match(output, /StrictHostKeyChecking=yes/);
  assert.match(output, /preflight passed/);
  assert.doesNotMatch(output, /scp/);
});

test('dynamic registry + profile resolution enrolls nodes with custom node_executable and rejects dev/disabled nodes', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-dynamic-'));
  try {
    const registryPath = path.join(temp, 'nodes.yaml');
    const profilesPath = path.join(temp, 'deployment-profiles.yaml');
    fs.writeFileSync(registryPath, `
nodes:
  customer-eu-01:
    url: http://100.88.1.10:8790
    token: secret-token
    enabled: true
    readonly_only: false
    deployment_transport:
      provider: ssh
      host: 100.88.1.10
      port: 2222
      username: kdkdeploy
  dev-mac:
    url: http://100.88.1.20:8790
    token: secret-token-mac
    enabled: true
    readonly_only: false
    deployment_transport:
      provider: ssh
      host: 100.88.1.20
      port: 22
      username: devuser
`);
    fs.writeFileSync(profilesPath, `
schema_version: 1
profiles:
  customer-eu-01:
    node_id: customer-eu-01
    deploy_enabled: true
    purpose: production
    install:
      install_root: /opt/kestreldock
      service_name: kdk-customer-eu-01.service
      node_executable: /usr/local/bin/node
  dev-mac:
    node_id: dev-mac
    deploy_enabled: false
    purpose: development
    install:
      install_root: /Users/dev/kdk
      service_name: com.kestreldock.agent.plist
`);
    const resolved = resolveDynamicNodeTarget('customer-eu-01', { registryPath, profilesPath });
    assert.equal(resolved.target, 'kdkdeploy@100.88.1.10');
    assert.equal(resolved.nodeExecutable, '/usr/local/bin/node');
    assert.deepEqual(resolved.sshOptions, ['-o', 'Port=2222']);
    assert.throws(() => resolveDynamicNodeTarget('dev-mac', { registryPath, profilesPath }), /not enabled/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('discoverOnlineDeploymentTargets probes live /health and selects only eligible outdated online nodes', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-online-'));
  try {
    const registryPath = path.join(temp, 'nodes.yaml');
    const profilesPath = path.join(temp, 'deployment-profiles.yaml');
    fs.writeFileSync(registryPath, `
nodes:
  node-outdated:
    url: http://100.64.1.1:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.1.1, port: 22, username: ubuntu }
  node-current:
    url: http://100.64.1.2:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.1.2, port: 22, username: ubuntu }
  node-offline:
    url: http://100.64.1.3:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.1.3, port: 22, username: ubuntu }
  node-dev:
    url: http://100.64.1.4:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.1.4, port: 22, username: dev }
`);
    fs.writeFileSync(profilesPath, `
schema_version: 1
profiles:
  node-outdated:
    node_id: node-outdated
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: x64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
  node-current:
    node_id: node-current
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: x64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
  node-offline:
    node_id: node-offline
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: x64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
  node-dev:
    node_id: node-dev
    deploy_enabled: false
    purpose: development
    platform: { os: macos, architecture: arm64, runtime: launchd }
    install: { install_root: /opt/kdk, service_name: kdk.plist }
`);
    const fakeFetch = async (url) => {
      if (url.includes('100.64.1.1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, version: '0.4.13', git_commit: 'old111', device: { platform: 'linux', arch: 'x64' } }),
        };
      }
      if (url.includes('100.64.1.2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, version: '0.5.0', git_commit: 'new999', device: { platform: 'linux', arch: 'x64' } }),
        };
      }
      throw new Error('ECONNREFUSED');
    };

    const res = await discoverOnlineDeploymentTargets({
      registryPath,
      profilesPath,
      manifestData: { gitCommit: 'new999', target: { platform: 'linux', arch: 'x64' } },
      fetchImpl: fakeFetch,
    });
    assert.deepEqual(res.selected.map((n) => n.id), ['node-outdated']);
    assert.ok(res.skipped.some((s) => s.nodeId === 'node-current' && s.reasonCode === 'already_up_to_date'));
    assert.ok(res.skipped.some((s) => s.nodeId === 'node-offline' && s.reasonCode === 'node_offline'));
    assert.ok(res.skipped.some((s) => s.nodeId === 'node-dev' && s.reasonCode === 'deployment_disabled'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveDynamicNodeTarget uses -o Port=<N> for non-22 SSH ports so scp and ssh both work', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-port-'));
  try {
    const registryPath = path.join(temp, 'nodes.yaml');
    const profilesPath = path.join(temp, 'deployment-profiles.yaml');
    fs.writeFileSync(registryPath, `
nodes:
  custom-port-node:
    url: http://100.64.2.10:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.2.10, port: 2222, username: ubuntu }
`);
    fs.writeFileSync(profilesPath, `
schema_version: 1
profiles:
  custom-port-node:
    node_id: custom-port-node
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: x64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
`);
    const resolved = resolveDynamicNodeTarget('custom-port-node', { registryPath, profilesPath });
    assert.deepEqual(resolved.sshOptions, ['-o', 'Port=2222']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('discoverOnlineDeploymentTargets and deployToTarget support universal pure-JS release artifacts (target.platform=any, arch=any)', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-universal-'));
  try {
    const registryPath = path.join(temp, 'nodes.yaml');
    const profilesPath = path.join(temp, 'deployment-profiles.yaml');
    fs.writeFileSync(registryPath, `
nodes:
  linux-x64-node:
    url: http://100.64.3.1:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.3.1, port: 22, username: ubuntu }
  linux-arm64-node:
    url: http://100.64.3.2:8790
    enabled: true
    readonly_only: false
    deployment_transport: { provider: ssh, host: 100.64.3.2, port: 22, username: ubuntu }
`);
    fs.writeFileSync(profilesPath, `
schema_version: 1
profiles:
  linux-x64-node:
    node_id: linux-x64-node
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: x64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
  linux-arm64-node:
    node_id: linux-arm64-node
    deploy_enabled: true
    purpose: production
    platform: { os: linux, architecture: arm64, runtime: systemd }
    install: { install_root: /opt/kestreldock, service_name: kdk.service }
`);
    const fakeFetch = async (url) => {
      if (url.includes('100.64.3.1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, version: '0.7.5', git_commit: 'old111', device: { platform: 'linux', arch: 'x64' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, version: '0.7.5', git_commit: 'old222', device: { platform: 'linux', arch: 'arm64' } }),
      };
    };

    const res = await discoverOnlineDeploymentTargets({
      registryPath,
      profilesPath,
      manifestData: { gitCommit: 'new800', target: { platform: 'any', artifactPlatform: 'universal', arch: 'any' } },
      fetchImpl: fakeFetch,
    });
    assert.deepEqual(res.selected.map((n) => n.id).sort(), ['linux-arm64-node', 'linux-x64-node']);
    assert.equal(res.skipped.length, 0);

    // deployToTarget accepts kestreldock-vX.Y.Z-universal.tar.gz in dry-run mode
    const artifact = path.join(temp, 'kestreldock-v0.8.0-universal.tar.gz');
    const manifest = `${artifact}.manifest.json`;
    fs.writeFileSync(artifact, 'archive');
    fs.writeFileSync(manifest, '{}');
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      await deployToTarget({
        target: res.selected[0],
        artifact,
        manifest,
        dryRun: true,
      });
    } finally {
      console.log = originalLog;
    }
    const output = lines.join('\n');
    assert.match(output, /kestreldock-v0\.8\.0-universal\.tar\.gz/);
    assert.match(output, /dry-run planned/);

    // Still rejects unsafe/unknown filenames
    const badArtifact = path.join(temp, 'evil-release.tar.gz');
    fs.writeFileSync(badArtifact, 'archive');
    fs.writeFileSync(`${badArtifact}.manifest.json`, '{}');
    await assert.rejects(
      () => deployToTarget({ target: res.selected[0], artifact: badArtifact, manifest: `${badArtifact}.manifest.json`, dryRun: true }),
      /Unsafe or unsupported release artifact filename/,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
