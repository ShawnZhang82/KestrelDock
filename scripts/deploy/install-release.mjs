#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyArtifact } from './verify-artifact.mjs';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.stderr || result.error?.message || result.status}`);
  }
  return result.stdout ?? '';
}

function safeMkdir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o755 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe deployment directory: ${directory}`);
}

function currentTarget(currentPath) {
  try {
    const stat = fs.lstatSync(currentPath);
    if (!stat.isSymbolicLink()) throw new Error('Deployment current path exists but is not a symlink');
    const rawTarget = fs.readlinkSync(currentPath);
    if (process.platform === 'win32') {
      const releasesDir = path.resolve(path.dirname(currentPath), 'releases');
      const resolved = path.resolve(path.dirname(currentPath), rawTarget);
      const rel = path.relative(releasesDir, resolved);
      if (!rel || rel.includes(path.sep) || rel.includes('/') || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,95}$/.test(rel)) {
        throw new Error('Current symlink target is unsafe');
      }
      return rel;
    }
    const parts = rawTarget.split('/');
    if (path.isAbsolute(rawTarget) || parts.length !== 2 || parts[0] !== 'releases' ||
        !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,95}$/.test(parts[1])) {
      throw new Error('Current symlink target is unsafe');
    }
    return parts[1];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function atomicSwitch(rootDir, target) {
  const currentPath = path.join(rootDir, 'current');
  const temporary = path.join(rootDir, `.current-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  if (target === null) {
    fs.rmSync(currentPath, { recursive: true, force: true });
    return;
  }
  if (process.platform === 'win32') {
    const absTarget = path.resolve(rootDir, 'releases', target);
    fs.symlinkSync(absTarget, temporary, 'junction');
    try {
      if (fs.existsSync(currentPath)) {
        fs.rmSync(currentPath, { recursive: true, force: true });
      }
      fs.renameSync(temporary, currentPath);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
    return;
  }
  fs.symlinkSync(path.join('releases', target), temporary, 'dir');
  try {
    fs.renameSync(temporary, currentPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readVerifiedLockPid(lockDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(lockDir, 'pid'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Another deployment is already in progress (lock holder cannot be verified)');
    throw error;
  }
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) throw new Error('Another deployment is already in progress (invalid lock holder PID)');
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Another deployment is already in progress (invalid lock holder PID)');
  return pid;
}

function acquireDeployLock(lockDir) {
  const pidPath = path.join(lockDir, 'pid');
  const create = () => {
    fs.mkdirSync(lockDir, { mode: 0o700 });
    try {
      fs.writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      fs.rmSync(lockDir, { recursive: true, force: true });
      throw error;
    }
  };
  try {
    create();
    return;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const holderPid = readVerifiedLockPid(lockDir);
  if (isProcessAlive(holderPid)) {
    throw new Error(`Another deployment is already in progress (lock holder PID ${holderPid})`);
  }
  const staleClaimDir = `${lockDir}.stale.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}`;
  let claimed = false;
  try {
    fs.renameSync(lockDir, staleClaimDir);
    claimed = true;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error('Another deployment is already in progress (stale lock could not be reclaimed)');
    }
  }
  if (claimed) {
    fs.rmSync(staleClaimDir, { recursive: true, force: true });
  }
  try {
    create();
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another deployment is already in progress (stale lock was re-acquired concurrently)');
    throw error;
  }
}

export function assertServiceStateReady({ activeState, listenerOutput = '' }) {
  if (activeState === 'active') return;
  if (activeState === 'inactive' && listenerOutput.trim().length === 0) return;
  if (activeState === 'inactive') throw new Error('Service is inactive but its port is still occupied by another process');
  throw new Error(`Service must be active or inactive before deployment; current state is ${activeState || 'unknown'}`);
}

export function pruneOldReleases(releasesDir, { keep = 5, preserve = [] } = {}) {
  const maxKeep = Number.isInteger(keep) && keep >= 1 ? keep : 5;
  const protectedNames = new Set(preserve.filter(Boolean));
  let entries;
  try {
    entries = fs.readdirSync(releasesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const fullPath = path.join(releasesDir, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.lstatSync(fullPath).mtimeMs;
    } catch {
      continue;
    }
    candidates.push({ name: entry.name, fullPath, mtimeMs });
  }
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const kept = new Set(protectedNames);
  for (const item of candidates) {
    if (kept.size >= maxKeep) break;
    kept.add(item.name);
  }
  const removed = [];
  for (const item of candidates) {
    if (kept.has(item.name)) continue;
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed.push(item.name);
    } catch {
      // Best-effort post-install cleanup must never fail a healthy deployment
    }
  }
  return removed;
}

export async function installRelease({
  artifactPath,
  manifestPath = artifactPath ? `${artifactPath}.manifest.json` : undefined,
  rootDir,
  keepReleases = 5,
  preflight = async () => {},
  restartService = async () => {},
  healthCheck = async () => true,
}) {
  if (!artifactPath || !rootDir) throw new Error('artifactPath and rootDir are required');
  const absoluteRoot = path.resolve(rootDir);
  fs.mkdirSync(absoluteRoot, { recursive: true, mode: 0o755 });
  const rootStat = fs.lstatSync(absoluteRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Deployment root must be a real directory');

  const releasesDir = path.join(absoluteRoot, 'releases');
  safeMkdir(releasesDir);
  const lockDir = path.join(absoluteRoot, '.deploy.lock');
  acquireDeployLock(lockDir);

  let tempRoot;
  let releaseName;
  let switched = false;
  let previous = null;
  try {
    tempRoot = fs.mkdtempSync(path.join(absoluteRoot, '.install-'));
    previous = currentTarget(path.join(absoluteRoot, 'current'));
    if (previous !== null) {
      const previousPath = path.join(releasesDir, previous);
      const previousStat = fs.lstatSync(previousPath);
      if (!previousStat.isDirectory() || previousStat.isSymbolicLink()) {
        throw new Error('Current symlink does not point to a valid release directory');
      }
    }

    // Snapshot exact bytes before verification and extraction to prevent archive replacement.
    const artifactBytes = fs.readFileSync(artifactPath);
    const manifestBytes = fs.readFileSync(manifestPath);
    // Preserve the artifact basename because the manifest binds its filename as well as its bytes.
    const snapshotArtifact = path.join(tempRoot, path.basename(artifactPath));
    const snapshotManifest = `${snapshotArtifact}.manifest.json`;
    fs.writeFileSync(snapshotArtifact, artifactBytes, { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(snapshotManifest, manifestBytes, { mode: 0o600, flag: 'wx' });

    const verified = verifyArtifact(snapshotArtifact, snapshotManifest);
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    await preflight({ rootDir: absoluteRoot, version: manifest.version, gitCommit: manifest.gitCommit });
    const isUniversal = manifest.target.platform === 'any' && manifest.target.arch === 'any';
    if (!isUniversal && (manifest.target.platform !== process.platform || manifest.target.arch !== process.arch)) {
      throw new Error(`Artifact target ${manifest.target.platform}/${manifest.target.arch} does not match host ${process.platform}/${process.arch}`);
    }
    if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(manifest.version)) throw new Error('Unsafe release version');
    releaseName = `v${manifest.version}-${manifest.gitCommit.slice(0, 12)}`;
    const releasePath = path.join(releasesDir, releaseName);
    if (fs.existsSync(releasePath)) throw new Error(`Release already exists: ${releaseName}`);

    const extractionDir = path.join(tempRoot, 'extract');
    fs.mkdirSync(extractionDir, { mode: 0o700 });
    const tarExtractArgs = process.platform === 'win32'
      ? ['-xzf', snapshotArtifact, '-C', extractionDir]
      : ['-xzf', snapshotArtifact, '-C', extractionDir, '--no-same-owner', '--no-same-permissions'];
    run('tar', tarExtractArgs);
    const packageDir = path.join(extractionDir, 'package');
    const packageStat = fs.lstatSync(packageDir);
    if (!packageStat.isDirectory() || packageStat.isSymbolicLink()) throw new Error('Extracted package root is not a regular directory');
    const entrypoint = path.join(packageDir, 'dist', 'dispatcher', 'cli', 'index.js');
    if (!fs.existsSync(entrypoint) || !fs.lstatSync(entrypoint).isFile()) throw new Error('Extracted runtime entrypoint is missing');
    if (process.platform !== 'win32') {
      fs.chmodSync(entrypoint, 0o755);
    }

    fs.renameSync(packageDir, releasePath);
    atomicSwitch(absoluteRoot, releaseName);
    switched = true;
    try {
      await restartService();
      const healthy = await healthCheck({ version: manifest.version, gitCommit: manifest.gitCommit, releasePath });
      if (healthy !== true) throw new Error('New release failed its health check');
    } catch (error) {
      atomicSwitch(absoluteRoot, previous);
      switched = false;
      try { await restartService(); } catch { /* preserve original deployment failure */ }
      throw new Error(`Deployment failed; restored previous release: ${error.message}`);
    }
    const prunedReleases = pruneOldReleases(releasesDir, {
      keep: keepReleases,
      preserve: [releaseName, previous],
    });
    return {
      ok: true,
      version: manifest.version,
      gitCommit: manifest.gitCommit,
      sha256: verified.sha256,
      releaseName,
      previousRelease: previous,
      current: releaseName,
      prunedReleases,
    };
  } finally {
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--artifact') options.artifactPath = argv[++i];
    else if (arg === '--manifest') options.manifestPath = argv[++i];
    else if (arg === '--root') options.rootDir = argv[++i];
    else if (arg === '--service') options.service = argv[++i];
    else if (arg === '--health-url') options.healthUrl = argv[++i];
    else if (arg === '--keep') {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error('--keep must be a positive integer');
      options.keepReleases = parsed;
    }
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/deploy/install-release.mjs --artifact <file.tar.gz> [--manifest <file>] --root <node-root> --service <systemd-unit> --health-url <http://127.0.0.1:PORT/health-or-this-node-tailscale-ip/health>');
    return;
  }
  if (!options.artifactPath || !options.rootDir || !options.service || !options.healthUrl) {
    throw new Error('--artifact, --root, --service and --health-url are required');
  }
  const serviceBase = options.service.endsWith('.service') ? options.service.slice(0, -8) : '';
  if (!serviceBase || !/^[A-Za-z0-9_.@-]+$/.test(serviceBase)) throw new Error('Service must be a systemd .service unit name');
  const healthUrl = new URL(options.healthUrl);
  const healthHost = healthUrl.hostname.replace(/^\[|\]$/g, '');
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(healthHost);
  const tailscaleAddresses = loopback ? [] : run('tailscale', ['ip', '-4']).trim().split(/\s+/).filter(Boolean);
  if (healthUrl.protocol !== 'http:' || (!loopback && !tailscaleAddresses.includes(healthHost))) {
    throw new Error('Health URL must use HTTP on localhost or this node’s Tailscale IPv4 address');
  }
  const serviceRoot = path.resolve(options.rootDir);
  const currentRoot = path.join(serviceRoot, 'current');
  const result = await installRelease({
    ...options,
    preflight: async () => {
      const activeState = run('sudo', ['-n', 'systemctl', 'show', options.service, '-p', 'ActiveState', '--value']).trim();
      const healthPort = healthUrl.port || '80';
      const listenerOutput = run('ss', ['-ltnpH', `sport = :${healthPort}`]);
      assertServiceStateReady({ activeState, listenerOutput });
      const details = run('sudo', ['-n', 'systemctl', 'show', options.service, '-p', 'WorkingDirectory', '-p', 'ExecStart']);
      const previousRelease = currentTarget(currentRoot);
      if (!previousRelease) throw new Error('A current symlink to an existing release is required for safe rollback');
      const previousPath = path.join(serviceRoot, 'releases', previousRelease);
      const previousStat = fs.lstatSync(previousPath);
      if (!previousStat.isDirectory() || previousStat.isSymbolicLink()) throw new Error('Current must point to a real immutable release directory');
      if (!details.split('\n').includes(`WorkingDirectory=${currentRoot}`) || !details.includes(`${currentRoot}/dist/dispatcher/cli/index.js`)) {
        throw new Error(`Service ${options.service} must use ${currentRoot} as WorkingDirectory and run its dist CLI from current before activation`);
      }
    },
    restartService: async () => run('sudo', ['-n', 'systemctl', 'restart', options.service]),
    healthCheck: async ({ version, gitCommit }) => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {
          const response = await fetch(healthUrl, { signal: AbortSignal.timeout(2500) });
          if (response.ok) {
            const body = await response.json().catch(() => null);
            if (body?.ok === true && body.version === version && body.git_commit === gitCommit) return true;
          }
        } catch { /* retry until deadline */ }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return false;
    },
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
