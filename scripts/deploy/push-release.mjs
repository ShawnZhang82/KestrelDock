#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = process.env.HOME ?? '';
const TARGETS = Object.freeze({
  'shanghai-vps': {
    target: 'ubuntu@100.106.33.87',
    root: '/opt/kestreldock',
    service: 'kdk.service',
    healthUrl: 'http://100.106.33.87:8790/health',
    nodeExecutable: '/usr/local/bin/node',
    installerAsRoot: true,
  },
  'nanjing-vps': {
    target: 'ubuntu@100.67.30.12',
    root: '/opt/kestreldock',
    service: 'kdk-nanjing.service',
    healthUrl: 'http://100.67.30.12:8790/health',
    nodeExecutable: '/usr/bin/node',
    installerAsRoot: true,
  },
  'tokyo-vps': {
    target: 'ubuntu@100.93.230.97',
    root: '/opt/kestreldock',
    service: 'kdk-tokyo.service',
    healthUrl: 'http://100.93.230.97:8790/health',
    nodeExecutable: '/usr/local/bin/node',
    installerAsRoot: true,
  },
  'google-vps': {
    target: 'xiaotianzh82_gmail_com@100.87.44.91',
    root: '/opt/kestreldock',
    service: 'kdk-google-vps.service',
    healthUrl: 'http://100.87.44.91:8790/health',
    nodeExecutable: '/home/xiaotianzh82_gmail_com/.local/bin/node',
    installerAsRoot: true,
    sshOptions: [
      '-o', 'CheckHostIP=no',
      '-o', 'HostKeyAlias=compute.6587492782905508561',
      '-o', `UserKnownHostsFile=${path.join(HOME, '.ssh', 'google_compute_known_hosts')}`,
      '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'IdentitiesOnly=yes',
      '-i', path.join(HOME, '.ssh', 'google_compute_engine'),
    ],
  },
});

function parseArgs(argv) {
  const options = { nodes: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--node') options.nodes.push(argv[++i]);
    else if (arg === '--registry') options.registryPath = argv[++i];
    else if (arg === '--profiles') options.profilesPath = argv[++i];
    else if (arg === '--target') options.target = argv[++i];
    else if (arg === '--artifact') options.artifact = argv[++i];
    else if (arg === '--manifest') options.manifest = argv[++i];
    else if (arg === '--root') options.root = argv[++i];
    else if (arg === '--service') options.service = argv[++i];
    else if (arg === '--health-url') options.healthUrl = argv[++i];
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--preflight-only') options.preflightOnly = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
}

function run(command, args, { dryRun = false } = {}) {
  if (dryRun) {
    console.log([command, ...args].map(shellQuote).join(' '));
    return '';
  }
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout ?? '';
}

export function resolveDynamicNodeTarget(nodeId, { registryPath, profilesPath }) {
  if (!registryPath || !profilesPath) return null;
  if (!fs.existsSync(registryPath) || !fs.existsSync(profilesPath)) {
    throw new Error('Both --registry and --profiles files must exist for dynamic node resolution');
  }
  const nodesDoc = parseYaml(fs.readFileSync(registryPath, 'utf8')) ?? {};
  const profilesDoc = parseYaml(fs.readFileSync(profilesPath, 'utf8')) ?? {};
  const node = nodesDoc?.nodes?.[nodeId];
  const profile = profilesDoc?.profiles?.[nodeId];
  if (!node) throw new Error(`Unknown deployment node: ${nodeId}`);
  if (!profile) throw new Error(`Missing deployment profile for node: ${nodeId}`);
  if (!node.enabled || node.readonly_only || !profile.deploy_enabled || profile.purpose === 'development') {
    throw new Error(`Deployment is not enabled for node: ${nodeId}`);
  }
  const transport = node.deployment_transport;
  if (!transport || transport.provider !== 'ssh') {
    throw new Error(`Node '${nodeId}' does not declare an SSH deployment_transport in registry`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(String(transport.username ?? '')) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(String(transport.host ?? ''))) {
    throw new Error(`Node '${nodeId}' has an invalid SSH deployment_transport host or username`);
  }
  const healthUrl = new URL('/health', node.url).toString();
  return {
    id: nodeId,
    target: `${transport.username}@${transport.host}`,
    root: profile.install.install_root,
    service: profile.install.service_name,
    healthUrl,
    installerAsRoot: true,
    sshOptions: transport.port && transport.port !== 22 ? ['-p', String(transport.port)] : [],
  };
}

function validateOptions(options) {
  if (options.help) return;
  if (!options.artifact) throw new Error('--artifact is required');
  options.manifest ??= `${options.artifact}.manifest.json`;
  if (options.nodes.length === 0 && !options.target) throw new Error('Specify at least one --node or --target');
  if (options.nodes.length && options.target) throw new Error('Use --node or --target, not both');
  if (options.nodes.length && (options.root || options.service || options.healthUrl)) {
    throw new Error('--root, --service and --health-url are resolved from the selected --node');
  }
  if (options.target && (!/^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+$/.test(options.target))) {
    throw new Error('--target must be a user@host SSH destination');
  }
  if (options.target && (!options.root || !options.service || !options.healthUrl)) {
    throw new Error('--target requires --root, --service and --health-url');
  }
  const targets = options.nodes.length ? options.nodes.map((id) => {
    if (options.registryPath || options.profilesPath) {
      return resolveDynamicNodeTarget(id, options);
    }
    const target = TARGETS[id];
    if (!target) throw new Error(`Unknown deployment node: ${id}`);
    return { id, ...target };
  }) : [{ id: options.target, target: options.target, root: options.root, service: options.service, healthUrl: options.healthUrl }];
  for (const target of targets) {
    if (!path.posix.isAbsolute(target.root)) throw new Error(`Deployment root must be absolute for ${target.id}`);
    if (!/^[A-Za-z0-9_.@-]+[.]service$/.test(target.service)) throw new Error(`Invalid systemd service for ${target.id}`);
    const health = new URL(target.healthUrl);
    if (health.protocol !== 'http:') throw new Error(`Health URL must use HTTP for ${target.id}`);
  }
  return targets;
}

export function createVerifyArtifactArgs(artifact, manifest) {
  return [path.join(ROOT, 'scripts/deploy/verify-artifact.mjs'), artifact, manifest];
}

function verifyArtifact(artifact, manifest) {
  if (!fs.existsSync(artifact) || !fs.statSync(artifact).isFile()) throw new Error(`Artifact not found: ${artifact}`);
  if (!fs.existsSync(manifest) || !fs.statSync(manifest).isFile()) throw new Error(`Manifest not found: ${manifest}`);
  run(process.execPath, createVerifyArtifactArgs(artifact, manifest));
}

export function createRemoteInstallCommand(target, stage, artifactName = 'release.tar.gz') {
  if (path.basename(artifactName) !== artifactName || !artifactName.endsWith('.tar.gz')) {
    throw new Error('Invalid remote artifact filename');
  }
  const manifestName = `${artifactName}.manifest.json`;
  const quote = shellQuote;
  const nodeBin = target.nodeExecutable ? quote(target.nodeExecutable) : 'node';
  const installer = [
    `${target.installerAsRoot ? 'sudo -n ' : ''}${nodeBin} ${quote(`${stage}/install-release.mjs`)}`,
    `--artifact ${quote(`${stage}/${artifactName}`)}`,
    `--manifest ${quote(`${stage}/${manifestName}`)}`,
    `--root ${quote(target.root)}`,
    `--service ${quote(target.service)}`,
    `--health-url ${quote(target.healthUrl)}`,
  ].join(' ');
  return [
    'set -eu',
    `trap ${quote(`rm -rf -- ${stage}`)} EXIT`,
    `${nodeBin} --version`,
    installer,
  ].join(' && ');
}

export async function deployToTarget({ target, artifact, manifest, dryRun = false, preflightOnly = false }) {
  const stage = `/tmp/kdk-deploy-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const sshOptions = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=10', ...(target.sshOptions ?? [])];
  const artifactName = path.basename(artifact);
  if (!/^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-linux-x64\.tar\.gz$/.test(artifactName)) {
    throw new Error('Unsafe or unsupported release artifact filename');
  }
  const manifestName = `${artifactName}.manifest.json`;
  const remoteFiles = [
    [artifact, artifactName],
    [manifest, manifestName],
    [path.join(ROOT, 'scripts/deploy/install-release.mjs'), 'install-release.mjs'],
    [path.join(ROOT, 'scripts/deploy/verify-artifact.mjs'), 'verify-artifact.mjs'],
  ];
  const quote = shellQuote;
  console.log(`[deploy] ${target.id} -> ${target.target}`);
  const expectedWorkingDirectory = `${target.root}/current`;
  const expectedEntry = `${target.root}/current/dist/dispatcher/cli/index.js`;
  const preflightCommand = [
    'set -eu',
    `state=$(sudo -n systemctl show ${quote(target.service)} -p ActiveState --value)`,
    `case "$state" in active) ;; inactive) test -z "$(ss -ltnpH ${quote(`sport = :${new URL(target.healthUrl).port}`)})" ;; *) exit 41 ;; esac`,
    `details=$(sudo -n systemctl show ${quote(target.service)} -p WorkingDirectory -p ExecStart)`,
    `printf '%s\\n' "$details" | grep -Fqx ${quote(`WorkingDirectory=${expectedWorkingDirectory}`)}`,
    `printf '%s\\n' "$details" | grep -Fq ${quote(expectedEntry)}`,
  ].join(' && ');
  run('ssh', [...sshOptions, target.target, preflightCommand], { dryRun });
  if (preflightOnly) {
    console.log(`[deploy] ${target.id} preflight passed`);
    return;
  }
  run('ssh', [...sshOptions, target.target, `umask 077 && mkdir -p ${quote(stage)}`], { dryRun });
  try {
    for (const [local, name] of remoteFiles) {
      if (!fs.existsSync(local)) throw new Error(`Required deployment file missing: ${local}`);
      run('scp', [...sshOptions, local, `${target.target}:${stage}/${name}`], { dryRun });
    }
    const remoteCommand = createRemoteInstallCommand(target, stage, artifactName);
    run('ssh', [...sshOptions, target.target, remoteCommand], { dryRun });
    console.log(dryRun ? `[deploy] ${target.id} dry-run planned` : `[deploy] ${target.id} completed`);
  } catch (error) {
    if (!dryRun) {
      try { run('ssh', [...sshOptions, target.target, `rm -rf -- ${quote(stage)}`]); } catch {}
    }
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: npm run deploy:push -- --artifact <archive> (--node <node-id>... [--registry <nodes.yaml> --profiles <deployment-profiles.yaml>] | --target <user@host> --root <absolute-path> --service <unit.service> --health-url <url>) [--dry-run]');
    console.log('Known legacy compatibility nodes: ' + Object.keys(TARGETS).join(', '));
    console.log('Use --registry and --profiles to resolve any registered Hub node dynamically without code changes.');
    console.log('Use --preflight-only to validate SSH, service state and canonical deployment paths without transferring files.');
    return;
  }
  const targets = validateOptions(options);
  const artifact = path.resolve(ROOT, options.artifact);
  const manifest = path.resolve(ROOT, options.manifest);
  verifyArtifact(artifact, manifest);
  for (const target of targets) {
    await deployToTarget({ target, artifact, manifest, dryRun: options.dryRun, preflightOnly: options.preflightOnly });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Deployment failed: ${error.message}`);
    process.exitCode = 1;
  });
}
