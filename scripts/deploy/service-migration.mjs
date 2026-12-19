#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MIGRATION_TARGETS = Object.freeze({
  'shanghai-vps': {
    nodeId: 'shanghai-vps',
    service: 'kdk.service',
    description: 'KestrelDock Compute Node (shanghai-vps)',
    rootDir: '/opt/kestreldock',
    legacyWorkspace: '/home/ubuntu/codeworks/KestrelDock',
    nodeExecutable: '/usr/local/bin/node',
    tailscaleExecutable: '/usr/bin/tailscale',
    tailscaleIp: '100.106.33.87',
    port: 8790,
    allowWorkspace: '/home/ubuntu/codeworks',
    pathEnv: '/usr/local/bin:/usr/bin:/bin',
    nodeEnv: 'production',
    restart: 'always',
    restartSec: 5,
    timeoutStartSec: 90,
    extraHardening: [],
  },
  'nanjing-vps': {
    nodeId: 'nanjing-vps',
    service: 'kdk-nanjing.service',
    description: 'KestrelDock Nanjing Compute Node',
    rootDir: '/opt/kestreldock',
    legacyWorkspace: '/home/ubuntu/codeworks/KestrelDock',
    nodeExecutable: '/usr/bin/node',
    tailscaleExecutable: '/usr/bin/tailscale',
    tailscaleIp: '100.67.30.12',
    port: 8790,
    allowWorkspace: '/home/ubuntu/codeworks',
    pathEnv: '/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin',
    nodeEnv: 'production',
    restart: 'on-failure',
    restartSec: 3,
    timeoutStartSec: 0,
    extraHardening: ['NoNewPrivileges=true', 'PrivateTmp=true'],
  },
  'google-vps': {
    nodeId: 'google-vps',
    service: 'kdk-google-vps.service',
    description: 'KestrelDock Google VPS Compute Node',
    rootDir: '/opt/kestreldock',
    legacyWorkspace: '/home/xiaotianzh82_gmail_com/.local/lib/node_modules/kestreldock',
    nodeExecutable: '/home/xiaotianzh82_gmail_com/.local/bin/node',
    tailscaleExecutable: '/usr/bin/tailscale',
    tailscaleIp: '100.87.44.91',
    port: 8790,
    allowWorkspace: '/home/xiaotianzh82_gmail_com/codeworks',
    pathEnv: '/home/xiaotianzh82_gmail_com/.local/bin:/usr/local/bin:/usr/bin:/bin',
    nodeEnv: 'production',
    restart: 'on-failure',
    restartSec: 3,
    timeoutStartSec: 90,
    serviceUser: 'xiaotianzh82_gmail_com',
    serviceGroup: 'xiaotianzh82_gmail_com',
    extraHardening: [],
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function renderServiceUnit(profile) {
  validateProfile(profile);
  const cli = `${profile.rootDir}/current/dist/dispatcher/cli/index.js`;
  const startCommand = [
    `TS_IP=$(${profile.tailscaleExecutable} ip -4 | head -n 1)`,
    'test -n "$TS_IP"',
    `exec ${profile.nodeExecutable} ${cli} serve --host "$TS_IP" --port ${profile.port} --node-id ${profile.nodeId} --allow-workspace ${profile.allowWorkspace}`,
  ].join('; ');
  const lines = [
    '[Unit]',
    `Description=${profile.description}`,
    'After=network-online.target tailscaled.service',
    'Wants=network-online.target tailscaled.service',
    '',
    '[Service]',
    'Type=simple',
    `User=${profile.serviceUser ?? 'ubuntu'}`,
    `Group=${profile.serviceGroup ?? 'ubuntu'}`,
    `WorkingDirectory=${profile.rootDir}/current`,
    `Environment=PATH=${profile.pathEnv}`,
    `Environment=NODE_ENV=${profile.nodeEnv}`,
    `ExecStartPre=/bin/sh -c 'until ${profile.tailscaleExecutable} ip -4 2>/dev/null | grep -q "^100[.]"; do sleep 2; done'`,
    `ExecStart=/bin/sh -c '${startCommand}'`,
    `Restart=${profile.restart}`,
    `RestartSec=${profile.restartSec}`,
    `TimeoutStartSec=${profile.timeoutStartSec}`,
    'KillMode=control-group',
    ...profile.extraHardening,
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ];
  return lines.join('\n');
}

export function validateProfile(profile) {
  if (!profile || !/^[a-z0-9-]+$/.test(profile.nodeId)) throw new Error('Invalid nodeId');
  if (/[\r\n]/.test(profile.description) || !/^[A-Za-z0-9 _().-]+$/.test(profile.description)) throw new Error('Invalid service description');
  if (!/^[A-Za-z0-9_.-]+[.]service$/.test(profile.service)) throw new Error('Invalid systemd service name');
  for (const field of ['rootDir', 'legacyWorkspace', 'nodeExecutable', 'tailscaleExecutable', 'allowWorkspace']) {
    if (!path.posix.isAbsolute(profile[field]) || !/^[A-Za-z0-9_./-]+$/.test(profile[field])) throw new Error(`${field} must be an absolute safe path`);
  }
  if (!/^[A-Za-z0-9_./:-]+$/.test(profile.pathEnv) || !/^[A-Za-z0-9_-]+$/.test(profile.nodeEnv)) throw new Error('Invalid service environment');
  for (const field of ['serviceUser', 'serviceGroup']) {
    if (profile[field] !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/.test(profile[field])) throw new Error('Invalid ' + field);
  }
  if (!/^100(?:\.\d{1,3}){3}$/.test(profile.tailscaleIp)) throw new Error('Invalid Tailscale IPv4 address');
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) throw new Error('Invalid service port');
  if (!['always', 'on-failure', 'no'].includes(profile.restart)) throw new Error('Invalid restart policy');
  if (!Array.isArray(profile.extraHardening) || profile.extraHardening.some((line) => !/^[A-Za-z][A-Za-z0-9]+=\S+$/.test(line))) {
    throw new Error('Invalid systemd hardening directive');
  }
}

export function buildMigrationPlan(profile, observed = {}) {
  validateProfile(profile);
  const expectedUnitPath = `/etc/systemd/system/${profile.service}`;
  const expectedWorkingDirectory = `${profile.rootDir}/current`;
  const expectedExecStart = `${profile.rootDir}/current/dist/dispatcher/cli/index.js`;
  return {
    nodeId: profile.nodeId,
    service: profile.service,
    unitPath: expectedUnitPath,
    rootDir: profile.rootDir,
    expectedWorkingDirectory,
    expectedExecStart,
    port: profile.port,
    currentUnitActive: observed.active === true,
    currentUnitPath: observed.fragmentPath ?? null,
    dropInPaths: observed.dropInPaths ?? [],
    currentWorkingDirectory: observed.workingDirectory ?? null,
    currentExecStart: observed.execStart ?? null,
    listenerPids: observed.listenerPids ?? [],
    legacyWorkspaceExists: observed.legacyWorkspaceExists === true,
    actions: [
      'Seed a sanitized immutable copy of the legacy workspace as the initial rollback release when current is absent.',
      'Back up the existing systemd unit and migration metadata.',
      'Atomically install the new unit targeting the versioned current symlink.',
      'Run systemctl daemon-reload only; do not stop, start, or restart the service.',
      'Keep the existing process serving until a verified release is installed.',
      'The subsequent artifact installer performs the controlled restart and health check.',
    ],
    blockers: [
      ...(observed.listenerPids?.length && !observed.active
        ? ['The unit is inactive while the service port has a listener; identify that process before activation.']
        : []),
      ...(!observed.unitExists ? ['No existing unit file was found; this target requires explicit bootstrap review.'] : []),
      ...(observed.dropInPaths?.length ? ['Existing systemd drop-ins require manual review before migration.'] : []),
      ...(observed.legacyWorkspaceExists === false ? ['Legacy workspace is missing; cannot seed a rollback release.'] : []),
    ],
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.stderr || result.error?.message || result.status}`);
  }
  return result.stdout ?? '';
}

function parseArgs(argv) {
  const options = { mode: 'plan' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--node') options.node = argv[++i];
    else if (arg === '--mode') options.mode = argv[++i];
    else if (arg === '--confirm') options.confirm = argv[++i];
    else if (arg === '--backup-dir') options.backupDir = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}


const LEGACY_EXCLUDED = new Set([
  '.git', '.kestreldock', 'node-compile-cache', '.cache', '.bin', '.ssh', '.aws', '.kube', '.gnupg', 'secrets', 'credentials', 'artifacts', 'logs', 'coverage', 'service-account.json',
  '.env', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519',
]);

function shouldExcludeLegacy(relativePath) {
  const parts = relativePath.split(path.sep);
  return parts.some((part) => LEGACY_EXCLUDED.has(part) || part.startsWith('.env.') ||
    ['.pem', '.key', '.p12', '.pfx', '.secret', '.token', '.local.yaml', '.local.yml', '.local.json'].some((suffix) => part.endsWith(suffix)));
}

function atomicCurrentLink(fsApi, rootDir, releaseName) {
  const current = path.join(rootDir, 'current');
  const temporary = path.join(rootDir, `.current-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
  fsApi.symlinkSync(path.join('releases', releaseName), temporary, 'dir');
  try { fsApi.renameSync(temporary, current); }
  finally { fsApi.rmSync(temporary, { force: true }); }
}

export function seedLegacyRelease({ profile, fsApi = fs, command = run }) {
  validateProfile(profile);
  const rootStat = fsApi.existsSync(profile.rootDir) ? fsApi.lstatSync(profile.rootDir) : null;
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) throw new Error('Deployment root must be a real directory');
  fsApi.mkdirSync(profile.rootDir, { recursive: true, mode: 0o755 });
  const releasesDir = path.join(profile.rootDir, 'releases');
  fsApi.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
  const currentPath = path.join(profile.rootDir, 'current');
  if (fsApi.existsSync(currentPath) || fsApi.lstatSync(currentPath, { throwIfNoEntry: false })) {
    const currentStat = fsApi.lstatSync(currentPath);
    if (!currentStat.isSymbolicLink()) throw new Error('Deployment current path exists but is not a symlink');
    const target = fsApi.readlinkSync(currentPath);
    const releaseName = target.startsWith('releases/') ? target.slice('releases/'.length) : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,95}$/.test(releaseName)) throw new Error('Existing current symlink target is unsafe');
    const releasePath = path.join(releasesDir, releaseName);
    const releaseStat = fsApi.lstatSync(releasePath);
    if (!releaseStat.isDirectory() || releaseStat.isSymbolicLink()) throw new Error('Existing current release is not a real directory');
    return { seeded: false, releaseName, currentPath };
  }

  const workspace = profile.legacyWorkspace;
  const workspaceStat = fsApi.lstatSync(workspace);
  if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) throw new Error('Legacy workspace must be a real directory');
  const packageJson = JSON.parse(fsApi.readFileSync(path.join(workspace, 'package.json'), 'utf8'));
  if (packageJson.name !== 'kestreldock' || typeof packageJson.version !== 'string') throw new Error('Legacy workspace package identity is invalid');
  let commit = '';
  try { commit = command('git', ['-C', workspace, 'rev-parse', 'HEAD']).trim(); } catch { /* packaged installs may not include .git */ }
  const shortCommit = /^[a-f0-9]{40}$/i.test(commit) ? commit.slice(0, 12) : 'unknown000000';
  const releaseName = `legacy-${packageJson.version}-${shortCommit}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,95}$/.test(releaseName)) throw new Error('Legacy release name is unsafe');
  const releasePath = path.join(releasesDir, releaseName);
  if (fsApi.existsSync(releasePath)) throw new Error(`Legacy release already exists: ${releaseName}`);
  try { fsApi.cpSync(workspace, releasePath, { recursive: true, errorOnExist: true, force: false, filter(source) {
    const relative = path.relative(workspace, source);
    if (!relative) return true;
    if (shouldExcludeLegacy(relative)) return false;
    const stat = fsApi.lstatSync(source);
    if (stat.isSymbolicLink()) throw new Error(`Refusing to seed legacy symlink: ${relative}`);
    return stat.isDirectory() || stat.isFile();
  } }); } catch (error) {
    fsApi.rmSync(releasePath, { recursive: true, force: true });
    throw error;
  }
  const entrypoint = path.join(releasePath, 'dist', 'dispatcher', 'cli', 'index.js');
  if (!fsApi.existsSync(entrypoint) || !fsApi.lstatSync(entrypoint).isFile() ||
      !fsApi.existsSync(path.join(releasePath, 'node_modules'))) {
    fsApi.rmSync(releasePath, { recursive: true, force: true });
    throw new Error('Legacy seed is missing the runtime CLI or node_modules');
  }
  atomicCurrentLink(fsApi, profile.rootDir, releaseName);
  return { seeded: true, releaseName, currentPath, releasePath };
}

export function parseSystemdProperties(output) {
  return Object.fromEntries(output.split('\n').filter(Boolean).map((line) => {
    const index = line.indexOf('=');
    return index < 0 ? [line, ''] : [line.slice(0, index), line.slice(index + 1)];
  }));
}

function readObserved(profile) {
  const unitPath = `/etc/systemd/system/${profile.service}`;
  let show = '';
  try {
    show = run('systemctl', ['show', profile.service, '-p', 'ActiveState', '-p', 'FragmentPath', '-p', 'WorkingDirectory', '-p', 'ExecStart', '-p', 'DropInPaths']);
  } catch {}
  const values = parseSystemdProperties(show);
  let listenerPids = [];
  try {
    const listeners = run('ss', ['-ltnpH', `sport = :${profile.port}`]);
    listenerPids = [...listeners.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]));
  } catch {}
  return {
    active: values.ActiveState === 'active',
    fragmentPath: values.FragmentPath || null,
    workingDirectory: values.WorkingDirectory || null,
    execStart: values.ExecStart || null,
    dropInPaths: (values.DropInPaths || '').split(/\s+/).filter(Boolean),
    listenerPids,
    unitExists: fs.existsSync(unitPath),
    legacyWorkspaceExists: fs.existsSync(profile.legacyWorkspace),
  };
}

function ensureRoot() {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new Error('Apply/rollback must run as root (use sudo); plan mode does not require root');
  }
}

function writeAtomic(fsApi, destination, content) {
  const temporary = `${destination}.tmp-${process.pid}`;
  fsApi.writeFileSync(temporary, content, { mode: 0o644, flag: 'wx' });
  try {
    fsApi.renameSync(temporary, destination);
  } finally {
    fsApi.rmSync(temporary, { force: true });
  }
}

export function stageServiceMigration({ profile, confirm, observed, now = new Date(), fsApi = fs, command = run, unitPathOverride, backupRoot = '/var/backups/kestreldock/service-migration', seedLegacy = true }) {
  validateProfile(profile);
  if (confirm !== `MIGRATE ${profile.nodeId}`) throw new Error(`Confirmation must be exactly: MIGRATE ${profile.nodeId}`);
  const unitPath = unitPathOverride ?? `/etc/systemd/system/${profile.service}`;
  if (observed.dropInPaths?.length) throw new Error(`Existing systemd drop-ins require manual review: ${observed.dropInPaths.join(', ')}`);
  if (!fsApi.existsSync(unitPath)) throw new Error(`Existing unit not found: ${unitPath}; bootstrap is not implicit`);
  const unitStat = fsApi.lstatSync(unitPath);
  if (!unitStat.isFile() || unitStat.isSymbolicLink()) throw new Error('Existing unit must be a regular file; symlink units require manual migration');
  const legacy = seedLegacy ? seedLegacyRelease({ profile, fsApi, command }) : { seeded: false, releaseName: null };
  const root = profile.rootDir;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, `${profile.nodeId}-${stamp}-${crypto.randomBytes(4).toString('hex')}`);
  fsApi.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupUnit = path.join(backupDir, profile.service);
  fsApi.copyFileSync(unitPath, backupUnit);
  const metadata = {
    nodeId: profile.nodeId,
    service: profile.service,
    unitPath,
    backupUnit,
    backupDir,
    previousActive: observed.active === true,
    previousFragmentPath: observed.fragmentPath ?? unitPath,
    createdAt: now.toISOString(),
    rootDir: root,
    port: profile.port,
    legacySeeded: legacy.seeded,
    legacyRelease: legacy.releaseName,
  };
  fsApi.writeFileSync(path.join(backupDir, 'migration.json'), JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const rendered = renderServiceUnit(profile);
  try {
    writeAtomic(fsApi, unitPath, rendered);
    command('systemctl', ['daemon-reload']);
  } catch (error) {
    fsApi.copyFileSync(backupUnit, unitPath);
    try { command('systemctl', ['daemon-reload']); } catch {}
    throw new Error(`Migration staging failed; original unit restored: ${error.message}`);
  }
  return { ...metadata, legacySeeded: legacy.seeded, legacyRelease: legacy.releaseName, staged: true, restarted: false, renderedUnit: rendered };
}

export function rollbackServiceMigration({ backupDir, fsApi = fs, command = run, allowedUnitPaths = [] }) {
  if (!backupDir || !path.isAbsolute(backupDir)) throw new Error('An absolute --backup-dir is required');
  const metadataPath = path.join(backupDir, 'migration.json');
  const metadata = JSON.parse(fsApi.readFileSync(metadataPath, 'utf8'));
  const expected = MIGRATION_TARGETS[metadata.nodeId];
  const expectedUnitPath = expected ? `/etc/systemd/system/${expected.service}` : null;
  if (!expected || metadata.service !== expected.service ||
      (metadata.unitPath !== expectedUnitPath && !allowedUnitPaths.includes(metadata.unitPath)) ||
      !metadata.backupUnit || path.resolve(path.dirname(metadata.backupUnit)) !== path.resolve(backupDir) ||
      !fsApi.existsSync(metadata.backupUnit)) {
    throw new Error('Migration backup metadata is invalid or incomplete');
  }
  fsApi.copyFileSync(metadata.backupUnit, metadata.unitPath);
  command('systemctl', ['daemon-reload']);
  return { ...metadata, rolledBack: true, restarted: false };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: sudo node scripts/deploy/service-migration.mjs --node <shanghai-vps|nanjing-vps|google-vps> [--mode plan|apply|rollback] [--confirm "MIGRATE <node>"] [--backup-dir <absolute-path>]');
    return;
  }
  const profile = MIGRATION_TARGETS[options.node];
  if (!profile) throw new Error('Specify a supported --node');
  if (!['plan', 'apply', 'rollback'].includes(options.mode)) throw new Error('Invalid --mode');
  if (options.mode === 'plan') {
    const observed = readObserved(profile);
    console.log(JSON.stringify(buildMigrationPlan(profile, observed), null, 2));
    return;
  }
  ensureRoot();
  if (options.mode === 'apply') {
    const observed = readObserved(profile);
    const result = stageServiceMigration({ profile, confirm: options.confirm, observed });
    console.log(JSON.stringify({ ...result, renderedUnit: undefined }, null, 2));
    return;
  }
  if (options.confirm !== `ROLLBACK ${profile.nodeId}`) throw new Error(`Confirmation must be exactly: ROLLBACK ${profile.nodeId}`);
  const result = rollbackServiceMigration({ backupDir: options.backupDir });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Service migration failed: ${error.message}`);
    process.exitCode = 1;
  });
}
