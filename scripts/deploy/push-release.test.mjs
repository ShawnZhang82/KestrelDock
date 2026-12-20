import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRemoteInstallCommand, createVerifyArtifactArgs, deployToTarget, resolveDynamicNodeTarget } from './push-release.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/deploy/push-release.mjs');

function cli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
}

test('remote installer command executes every step and always cleans staging files', () => {
  const command = createRemoteInstallCommand({
    installerAsRoot: true,
    nodeExecutable: '/usr/local/bin/node',
    root: '/opt/kestreldock',
    service: 'kdk-tokyo.service',
    healthUrl: 'http://100.93.230.97:8790/health',
  }, '/tmp/kdk-deploy-safe-id', 'kestreldock-v0.4.10-linux-x64.tar.gz');
  assert.match(command, /^set -eu && trap 'rm -rf -- \/tmp\/kdk-deploy-safe-id' EXIT && '\/usr\/local\/bin\/node' --version && sudo -n/);
  assert.ok(command.includes('/usr/local/bin/node'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/install-release.mjs'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/kestreldock-v0.4.10-linux-x64.tar.gz'));
  assert.ok(command.includes('/tmp/kdk-deploy-safe-id/kestreldock-v0.4.10-linux-x64.tar.gz.manifest.json'));
  assert.ok(!command.includes('/tmp/kdk-deploy-safe-id/release.tar.gz'));
  assert.ok(command.includes('--artifact'));
  assert.ok(command.includes('--manifest'));
  assert.ok(command.includes("--root '/opt/kestreldock'"));
  assert.ok(command.includes("--service 'kdk-tokyo.service'"));
  assert.ok(command.includes("--health-url 'http://100.93.230.97:8790/health'"));
  assert.equal(command.split(' && ').length, 4);
});

test('release verifier receives positional archive and manifest arguments', () => {
  const artifact = path.join(ROOT, 'artifacts/deploy/kestreldock-v0.4.10-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  const args = createVerifyArtifactArgs(artifact, manifest);
  assert.equal(args[0], path.join(ROOT, 'scripts/deploy/verify-artifact.mjs'));
  assert.deepEqual(args.slice(1), [artifact, manifest]);
  assert.ok(!args.includes('--artifact'));
  assert.ok(!args.includes('--manifest'));
});

test('push command documents supported nodes and explicit SSH mode', () => {
  const result = cli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /shanghai-vps/);
  assert.match(result.stdout, /nanjing-vps/);
  assert.match(result.stdout, /tokyo-vps/);
  assert.match(result.stdout, /google-vps/);
  assert.match(result.stdout, /--preflight-only/);
  assert.match(result.stdout, /--target/);
});

test('push command rejects unknown node before invoking SSH', () => {
  const result = cli(['--artifact', 'missing.tar.gz', '--node', 'unknown-vps']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown deployment node/);
});

test('push command requires an artifact', () => {
  const result = cli(['--node', 'shanghai-vps']);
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
  const artifact = path.join(temp, 'kestreldock-v0.4.10-linux-x64.tar.gz');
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
  assert.match(output, /case \"\$state\" in active/);
  assert.match(output, /sport = :8790/);
  assert.match(output, /WorkingDirectory=\/opt\/kdk\/current/);
  assert.match(output, /\/opt\/kdk\/current\/dist\/dispatcher\/cli\/index\.js/);
  assert.match(output, /sudo -n node/);
  assert.ok(output.indexOf('systemctl is-active') < output.indexOf('scp'));
  assert.ok(output.indexOf('kestreldock-v0.4.10-linux-x64.tar.gz') < output.indexOf('kestreldock-v0.4.10-linux-x64.tar.gz.manifest.json'));
  assert.match(output, /install-release\.mjs/);
  assert.match(output, /dry-run planned/);
});

test('preflight-only performs strict SSH preflight without transferring release files', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-push-preflight-'));
  const artifact = path.join(temp, 'kestreldock-v0.4.10-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  fs.writeFileSync(artifact, 'archive');
  fs.writeFileSync(manifest, '{}');
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await deployToTarget({
      target: {
        id: 'google-vps',
        target: 'oslogin@example.com',
        root: '/opt/kestreldock',
        service: 'kdk-google-vps.service',
        healthUrl: 'http://100.87.44.91:8790/health',
        sshOptions: ['-o', 'HostKeyAlias=compute.test', '-o', 'UserKnownHostsFile=/tmp/google-known-hosts'],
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
  const output = lines.join('\\n');
  assert.match(output, /StrictHostKeyChecking=yes/);
  assert.match(output, /HostKeyAlias=compute.test/);
  assert.ok(output.includes('UserKnownHostsFile=/tmp/google-known-hosts'));
  assert.match(output, /preflight passed/);
  assert.doesNotMatch(output, /scp/);
  assert.doesNotMatch(output, /umask 077/);
});

test('Google installer uses the registered absolute Node binary under sudo', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-google-node-path-'));
  const artifact = path.join(temp, 'kestreldock-v0.4.10-linux-x64.tar.gz');
  const manifest = `${artifact}.manifest.json`;
  fs.writeFileSync(artifact, 'archive');
  fs.writeFileSync(manifest, '{}');
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await deployToTarget({
      target: {
        id: 'google-vps',
        target: 'xiaotianzh82_gmail_com@100.87.44.91',
        root: '/opt/kestreldock',
        service: 'kdk-google-vps.service',
        healthUrl: 'http://100.87.44.91:8790/health',
        nodeExecutable: '/home/xiaotianzh82_gmail_com/.local/bin/node',
        installerAsRoot: true,
        sshOptions: [
          '-o', 'CheckHostIP=no',
          '-o', 'HostKeyAlias=compute.6587492782905508561',
          '-o', 'UserKnownHostsFile=/tmp/google-compute-known-hosts',
        ],
      },
      artifact,
      manifest,
      dryRun: true,
    });
  } finally {
    console.log = originalLog;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const output = lines.join('\n');
  assert.ok(output.includes('HostKeyAlias=compute.6587492782905508561'));
  assert.ok(output.includes('StrictHostKeyChecking=yes'));
  assert.ok(output.includes('sudo -n'));
  assert.ok(output.includes('/home/xiaotianzh82_gmail_com/.local/bin/node'));
  assert.ok(output.includes('/tmp/kdk-deploy-'));
});

test('dynamic registry + profile resolution enrolls new nodes without code changes and rejects development/disabled nodes', () => {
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
  mac-m5:
    url: http://100.88.1.20:8790
    token: secret-token-mac
    enabled: true
    readonly_only: false
    deployment_transport:
      provider: ssh
      host: 100.88.1.20
      port: 22
      username: shawn
`);
    fs.writeFileSync(profilesPath, `
schema_version: "1.0"
profiles:
  customer-eu-01:
    node_id: customer-eu-01
    deploy_enabled: true
    purpose: worker
    install:
      install_root: /opt/kestreldock
      service_name: kdk-customer-eu-01.service
  mac-m5:
    node_id: mac-m5
    deploy_enabled: false
    purpose: development
    install:
      install_root: /Users/shawn/kdk
      service_name: com.kestreldock.agent.plist
`);

    const resolved = resolveDynamicNodeTarget('customer-eu-01', { registryPath, profilesPath });
    assert.deepEqual(resolved, {
      id: 'customer-eu-01',
      target: 'kdkdeploy@100.88.1.10',
      root: '/opt/kestreldock',
      service: 'kdk-customer-eu-01.service',
      healthUrl: 'http://100.88.1.10:8790/health',
      installerAsRoot: true,
      sshOptions: ['-p', '2222'],
    });

    assert.throws(
      () => resolveDynamicNodeTarget('mac-m5', { registryPath, profilesPath }),
      /Deployment is not enabled for node: mac-m5/,
    );
    assert.throws(
      () => resolveDynamicNodeTarget('unregistered-node', { registryPath, profilesPath }),
      /Unknown deployment node: unregistered-node/,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
