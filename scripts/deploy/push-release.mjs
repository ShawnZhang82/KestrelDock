#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parse as parseYaml } from 'yaml';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = process.env.HOME || os.homedir() || '';

function defaultRegistryPath() {
  return process.env.KESTRELDOCK_NODES_FILE || path.join(HOME, '.kestreldock', 'nodes.yaml');
}

function defaultProfilesPath(registryPath) {
  return path.join(path.dirname(path.resolve(registryPath)), 'deployment-profiles.yaml');
}

function parseArgs(argv) {
  const options = { nodes: [], online: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--node') options.nodes.push(argv[++i]);
    else if (arg === '--online' || arg === '--auto') options.online = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--registry') options.registryPath = argv[++i];
    else if (arg === '--profiles') options.profilesPath = argv[++i];
    else if (arg === '--target') options.target = argv[++i];
    else if (arg === '--artifact') options.artifact = argv[++i];
    else if (arg === '--manifest') options.manifest = argv[++i];
    else if (arg === '--root') options.root = argv[++i];
    else if (arg === '--service') options.service = argv[++i];
    else if (arg === '--health-url') options.healthUrl = argv[++i];
    else if (arg === '--node-bin') options.nodeExecutable = argv[++i];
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

function validateSafeNodeExecutable(value) {
  if (!value) return undefined;
  const trimmed = String(value).trim();
  if (!path.posix.isAbsolute(trimmed) || !/^\/[A-Za-z0-9_./-]{1,255}$/.test(trimmed)) {
    throw new Error(`Invalid node_executable path: ${trimmed}`);
  }
  return trimmed;
}

export function resolveDynamicNodeTarget(nodeId, { registryPath, profilesPath }) {
  if (!registryPath || !profilesPath) {
    throw new Error('Both --registry and --profiles paths are required for dynamic node resolution');
  }
  if (!fs.existsSync(registryPath) || !fs.existsSync(profilesPath)) {
    throw new Error(`Both registry (${registryPath}) and profiles (${profilesPath}) files must exist for dynamic node resolution`);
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
  const nodeExecutable = validateSafeNodeExecutable(profile.install?.node_executable);
  const sshPort = transport.port === undefined ? 22 : Number(transport.port);
  if (!Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error(`Node '${nodeId}' has an invalid SSH port: ${String(transport.port)}`);
  }
  return {
    id: nodeId,
    target: `${transport.username}@${transport.host}`,
    root: profile.install.install_root,
    service: profile.install.service_name,
    healthUrl,
    ...(nodeExecutable ? { nodeExecutable } : {}),
    installerAsRoot: true,
    // Use `-o Port=<N>` so the exact same option works identically for both `ssh` and `scp` (`scp` rejects `-p <port>`).
    sshOptions: sshPort !== 22 ? ['-o', `Port=${sshPort}`] : [],
    platform: profile.platform ?? null,
  };
}

/**
 * Dynamically discovers online, deployable, non-development nodes from the Hub's
 * nodes.yaml + deployment-profiles.yaml, probes each candidate's live /health endpoint,
 * verifies OS/arch compatibility with the target release manifest, and skips nodes that
 * are offline or already running the exact target commit (unless force=true).
 */
export async function discoverOnlineDeploymentTargets({
  registryPath = defaultRegistryPath(),
  profilesPath = defaultProfilesPath(registryPath),
  manifestData = null,
  force = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
} = {}) {
  if (!fs.existsSync(registryPath)) {
    throw new Error(`Registry file not found: ${registryPath}`);
  }
  if (!fs.existsSync(profilesPath)) {
    throw new Error(`Deployment profiles file not found: ${profilesPath}`);
  }
  const nodesDoc = parseYaml(fs.readFileSync(registryPath, 'utf8')) ?? {};
  const profilesDoc = parseYaml(fs.readFileSync(profilesPath, 'utf8')) ?? {};
  const nodesMap = nodesDoc?.nodes ?? {};
  const profilesMap = profilesDoc?.profiles ?? {};

  const selected = [];
  const skipped = [];

  for (const [nodeId, node] of Object.entries(nodesMap)) {
    const profile = profilesMap[nodeId];
    if (!node || !node.enabled) {
      skipped.push({ nodeId, reasonCode: 'node_disabled', reason: 'Node is disabled in registry' });
      continue;
    }
    if (node.readonly_only) {
      skipped.push({ nodeId, reasonCode: 'node_readonly', reason: 'Node is marked readonly_only' });
      continue;
    }
    if (!profile) {
      skipped.push({ nodeId, reasonCode: 'profile_missing', reason: 'No deployment profile configured' });
      continue;
    }
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      skipped.push({ nodeId, reasonCode: 'deployment_disabled', reason: `Deployment disabled (purpose=${profile.purpose ?? 'unknown'})` });
      continue;
    }
    if (!node.deployment_transport || node.deployment_transport.provider !== 'ssh') {
      skipped.push({ nodeId, reasonCode: 'transport_missing', reason: 'No SSH deployment_transport configured' });
      continue;
    }

    let resolvedTarget;
    try {
      resolvedTarget = resolveDynamicNodeTarget(nodeId, { registryPath, profilesPath });
    } catch (err) {
      skipped.push({ nodeId, reasonCode: 'target_invalid', reason: err instanceof Error ? err.message : String(err) });
      continue;
    }

    // Probe live /health endpoint before selecting for upgrade
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let healthBody = null;
    try {
      const res = await fetchImpl(resolvedTarget.healthUrl, { signal: controller.signal });
      if (!res.ok) {
        skipped.push({ nodeId, reasonCode: 'node_offline', reason: `Health probe returned HTTP ${res.status}` });
        continue;
      }
      healthBody = await res.json();
      if (!healthBody || healthBody.ok !== true) {
        skipped.push({ nodeId, reasonCode: 'node_unhealthy', reason: 'Health probe did not report ok=true' });
        continue;
      }
    } catch (err) {
      skipped.push({
        nodeId,
        reasonCode: 'node_offline',
        reason: `Health probe failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    } finally {
      clearTimeout(timer);
    }

    // Check platform/arch compatibility against artifact manifest when provided
    const normalizePlatform = (value) => {
      const lower = typeof value === 'string' ? value.trim().toLowerCase() : '';
      return lower === 'darwin' ? 'macos' : lower;
    };
    const targetPlatform = normalizePlatform(manifestData?.target?.platform);
    const targetArch = typeof manifestData?.target?.arch === 'string' ? manifestData.target.arch.trim().toLowerCase() : '';
    const nodePlatform = normalizePlatform(healthBody?.device?.platform ?? profile.platform?.os);
    const nodeArch = typeof (healthBody?.device?.arch ?? profile.platform?.architecture) === 'string'
      ? String(healthBody?.device?.arch ?? profile.platform?.architecture).trim().toLowerCase()
      : '';
    if (targetPlatform && targetPlatform !== 'any' && nodePlatform && nodePlatform !== targetPlatform) {
      skipped.push({
        nodeId,
        reasonCode: 'platform_mismatch',
        reason: `Node OS '${nodePlatform}' does not match artifact target '${targetPlatform}'`,
      });
      continue;
    }
    if (targetArch && targetArch !== 'any' && nodeArch && nodeArch !== targetArch) {
      skipped.push({
        nodeId,
        reasonCode: 'arch_mismatch',
        reason: `Node arch '${nodeArch}' does not match artifact target '${targetArch}'`,
      });
      continue;
    }

    // Skip already up-to-date nodes unless --force is set
    const targetCommit = manifestData?.gitCommit;
    if (!force && targetCommit && healthBody?.git_commit && healthBody.git_commit === targetCommit) {
      skipped.push({
        nodeId,
        reasonCode: 'already_up_to_date',
        reason: `Already running target commit ${String(targetCommit).slice(0, 12)} (v${healthBody.version ?? 'unknown'})`,
      });
      continue;
    }

    selected.push({
      ...resolvedTarget,
      observedVersion: healthBody.version ?? null,
      observedCommit: healthBody.git_commit ?? null,
      observedPlatform: nodePlatform ?? null,
      observedArch: nodeArch ?? null,
    });
  }

  return { selected, skipped };
}

function validateTargetList(targets) {
  for (const target of targets) {
    if (!path.posix.isAbsolute(target.root)) throw new Error(`Deployment root must be absolute for ${target.id}`);
    if (!/^[A-Za-z0-9_.@-]+[.]service$/.test(target.service)) throw new Error(`Invalid systemd service for ${target.id}`);
    const health = new URL(target.healthUrl);
    if (health.protocol !== 'http:') throw new Error(`Health URL must use HTTP for ${target.id}`);
  }
  return targets;
}

function validateOptions(options) {
  if (options.help) return [];
  if (!options.artifact) throw new Error('--artifact is required');
  options.manifest ??= `${options.artifact}.manifest.json`;
  const modeCount = (options.online ? 1 : 0) + (options.nodes.length > 0 ? 1 : 0) + (options.target ? 1 : 0);
  if (modeCount === 0) throw new Error('Specify --online, at least one --node, or explicit --target');
  if (modeCount > 1) throw new Error('Use only one of --online, --node, or --target');
  if ((options.nodes.length || options.online) && (options.root || options.service || options.healthUrl)) {
    throw new Error('--root, --service and --health-url are resolved dynamically from registry/profiles');
  }
  if (options.target) {
    if (!/^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+$/.test(options.target)) {
      throw new Error('--target must be a user@host SSH destination');
    }
    if (!options.root || !options.service || !options.healthUrl) {
      throw new Error('--target requires --root, --service and --health-url');
    }
    const nodeExecutable = validateSafeNodeExecutable(options.nodeExecutable);
    return validateTargetList([
      {
        id: options.target,
        target: options.target,
        root: options.root,
        service: options.service,
        healthUrl: options.healthUrl,
        ...(nodeExecutable ? { nodeExecutable } : {}),
        installerAsRoot: true,
      },
    ]);
  }
  if (options.online) {
    return null; // Resolved asynchronously after artifact verification
  }
  const registryPath = options.registryPath ?? defaultRegistryPath();
  const profilesPath = options.profilesPath ?? defaultProfilesPath(registryPath);
  const targets = options.nodes.map((id) => resolveDynamicNodeTarget(id, { registryPath, profilesPath }));
  return validateTargetList(targets);
}

export function createVerifyArtifactArgs(artifact, manifest) {
  return [path.join(ROOT, 'scripts/deploy/verify-artifact.mjs'), artifact, manifest];
}

function verifyArtifact(artifact, manifest) {
  if (!fs.existsSync(artifact) || !fs.statSync(artifact).isFile()) throw new Error(`Artifact not found: ${artifact}`);
  if (!fs.existsSync(manifest) || !fs.statSync(manifest).isFile()) throw new Error(`Manifest not found: ${manifest}`);
  run(process.execPath, createVerifyArtifactArgs(artifact, manifest));
  return JSON.parse(fs.readFileSync(manifest, 'utf8'));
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
  if (!/^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-(?:universal|(?:linux|macos|darwin)-(?:x64|arm64))\.tar\.gz$/.test(artifactName)) {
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
  const healthPort = new URL(target.healthUrl).port || '80';
  const preflightCommand = [
    'set -eu',
    `state=$(sudo -n systemctl show ${quote(target.service)} -p ActiveState --value)`,
    `case "$state" in active) ;; inactive) test -z "$(ss -ltnpH ${quote(`sport = :${healthPort}`)})" ;; *) exit 41 ;; esac`,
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
    console.log('Usage: npm run deploy:push -- --artifact <archive> (--online | --node <node-id>... | --target <user@host> --root <abs> --service <unit.service> --health-url <url>) [--registry <nodes.yaml>] [--profiles <deployment-profiles.yaml>] [--force] [--dry-run] [--preflight-only]');
    console.log('Dynamic node resolution reads ~/.kestreldock/nodes.yaml and ~/.kestreldock/deployment-profiles.yaml by default (no hardcoded hosts).');
    console.log('Use --online to probe live /health endpoints and automatically upgrade eligible online nodes whose commit lags the release manifest.');
    return;
  }
  let targets = validateOptions(options);
  const artifact = path.resolve(ROOT, options.artifact);
  const manifest = path.resolve(ROOT, options.manifest);
  const manifestData = verifyArtifact(artifact, manifest);

  if (options.online) {
    const registryPath = options.registryPath ?? defaultRegistryPath();
    const profilesPath = options.profilesPath ?? defaultProfilesPath(registryPath);
    const discovery = await discoverOnlineDeploymentTargets({
      registryPath,
      profilesPath,
      manifestData,
      force: options.force,
    });
    console.log(JSON.stringify({
      mode: options.dryRun ? 'dry_run' : (options.preflightOnly ? 'preflight_only' : 'apply'),
      selected: discovery.selected.map((t) => ({ id: t.id, target: t.target, observedVersion: t.observedVersion, observedCommit: t.observedCommit })),
      skipped: discovery.skipped,
    }, null, 2));
    targets = validateTargetList(discovery.selected);
    if (targets.length === 0) {
      console.log('[deploy] No eligible online nodes require upgrade.');
      return;
    }
  }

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
