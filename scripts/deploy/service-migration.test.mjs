import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildMigrationPlan,
  loadMigrationProfile,
  renderServiceUnit,
  stageServiceMigration,
  rollbackServiceMigration,
  validateProfile,
  parseSystemdProperties,
  seedLegacyRelease,
} from './service-migration.mjs';

const EXAMPLE_PRIMARY = Object.freeze({
  nodeId: 'worker-alpha',
  service: 'kdk.service',
  description: 'KestrelDock Compute Node (worker-alpha)',
  rootDir: '/opt/kestreldock',
  legacyWorkspace: '/home/ubuntu/codeworks/KestrelDock',
  nodeExecutable: '/usr/local/bin/node',
  tailscaleExecutable: '/usr/bin/tailscale',
  tailscaleIp: '100.64.0.10',
  port: 8790,
  allowWorkspace: '/home/ubuntu/codeworks',
  pathEnv: '/usr/local/bin:/usr/bin:/bin',
  nodeEnv: 'production',
  restart: 'always',
  restartSec: 5,
  timeoutStartSec: 90,
  extraHardening: [],
});

const EXAMPLE_HARDENED = Object.freeze({
  nodeId: 'worker-beta',
  service: 'kdk-beta.service',
  description: 'KestrelDock Compute Node (worker-beta)',
  rootDir: '/opt/kestreldock',
  legacyWorkspace: '/home/ubuntu/codeworks/KestrelDock',
  nodeExecutable: '/usr/bin/node',
  tailscaleExecutable: '/usr/bin/tailscale',
  tailscaleIp: '100.64.0.11',
  port: 8790,
  allowWorkspace: '/home/ubuntu/codeworks',
  pathEnv: '/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin',
  nodeEnv: 'production',
  restart: 'on-failure',
  restartSec: 3,
  timeoutStartSec: 0,
  extraHardening: ['NoNewPrivileges=true', 'PrivateTmp=true'],
});

const EXAMPLE_CUSTOM_USER = Object.freeze({
  nodeId: 'worker-gamma',
  service: 'kdk-gamma.service',
  description: 'KestrelDock Compute Node (worker-gamma)',
  rootDir: '/opt/kestreldock',
  legacyWorkspace: '/home/deploy_user/.local/lib/node_modules/kestreldock',
  nodeExecutable: '/home/deploy_user/.local/bin/node',
  tailscaleExecutable: '/usr/bin/tailscale',
  tailscaleIp: '100.64.0.12',
  port: 8790,
  allowWorkspace: '/home/deploy_user/codeworks',
  pathEnv: '/home/deploy_user/.local/bin:/usr/local/bin:/usr/bin:/bin',
  nodeEnv: 'production',
  restart: 'on-failure',
  restartSec: 3,
  timeoutStartSec: 90,
  serviceUser: 'deploy_user',
  serviceGroup: 'deploy_user',
  extraHardening: [],
});

test('primary unit preserves identity and moves execution to versioned current', () => {
  const unit = renderServiceUnit(EXAMPLE_PRIMARY);
  assert.match(unit, /WorkingDirectory=\/opt\/kestreldock\/current/);
  assert.match(unit, /\/opt\/kestreldock\/current\/dist\/dispatcher\/cli\/index\.js/);
  assert.match(unit, /--node-id worker-alpha/);
  assert.match(unit, /--port 8790/);
  assert.match(unit, /--allow-workspace \/home\/ubuntu\/codeworks/);
  assert.match(unit, /Restart=always/);
  assert.ok(unit.includes('grep -q "^100[.]"'));
});

test('hardened unit preserves its runtime environment and hardening directives', () => {
  const unit = renderServiceUnit(EXAMPLE_HARDENED);
  assert.match(unit, /Environment=PATH=\/home\/ubuntu\/\.local\/bin:/);
  assert.match(unit, /Environment=NODE_ENV=production/);
  assert.match(unit, /--node-id worker-beta/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /NoNewPrivileges=true/);
  assert.match(unit, /PrivateTmp=true/);
});

test('loadMigrationProfile reads generic external JSON/YAML profile files without hardcoded hosts', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-mig-prof-'));
  try {
    const f = path.join(temp, 'profiles.json');
    fs.writeFileSync(f, JSON.stringify({ profiles: { 'worker-alpha': EXAMPLE_PRIMARY } }));
    const loaded = loadMigrationProfile(f, 'worker-alpha');
    assert.equal(loaded.nodeId, 'worker-alpha');
    assert.throws(() => loadMigrationProfile(f, 'missing-node'), /not found/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('profile validation rejects unit and shell injection', () => {
  const bad = { ...EXAMPLE_PRIMARY, rootDir: '/opt/kdk;touch /tmp/pwn' };
  assert.throws(() => validateProfile(bad), /safe path/);
  const badDescription = { ...EXAMPLE_PRIMARY, description: 'KDK\nExecStart=/bin/false' };
  assert.throws(() => validateProfile(badDescription), /description/);
});

test('plan flags inactive unit with an occupied service port', () => {
  const plan = buildMigrationPlan(EXAMPLE_HARDENED, {
    active: false,
    unitExists: true,
    listenerPids: [1585001],
  });
  assert.equal(plan.currentUnitActive, false);
  assert.equal(plan.listenerPids[0], 1585001);
  assert.match(plan.blockers.join(' '), /identify that process/);
  assert.match(plan.actions.join(' '), /do not stop, start, or restart/);
});

test('plan warns when no original service unit exists', () => {
  const plan = buildMigrationPlan(EXAMPLE_PRIMARY, { unitExists: false });
  assert.match(plan.blockers.join(' '), /No existing unit file/);
});

test('stage backs up original unit and only daemon-reloads without restarting', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const unitPath = path.join(temp, 'kdk.service');
    const backupRoot = path.join(temp, 'backups');
    const original = '[Service]\nExecStart=/old/kdk serve\n';
    fs.writeFileSync(unitPath, original);
    const calls = [];
    const result = stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'MIGRATE worker-alpha',
      seedLegacy: false,
      observed: { active: true, unitExists: true, fragmentPath: unitPath },
      now: new Date('2026-12-18T00:00:00.000Z'),
      fsApi: fs,
      unitPathOverride: unitPath,
      backupRoot,
      command: (name, args) => calls.push([name, ...args]),
    });
    assert.equal(result.staged, true);
    assert.equal(result.restarted, false);
    assert.equal(fs.readFileSync(result.backupUnit, 'utf8'), original);
    assert.match(fs.readFileSync(unitPath, 'utf8'), /WorkingDirectory=\/opt\/kestreldock\/current/);
    assert.deepEqual(calls, [['systemctl', 'daemon-reload']]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('stage requires exact confirmation and leaves the unit untouched', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const unitPath = path.join(temp, 'kdk.service');
    fs.writeFileSync(unitPath, 'original');
    assert.throws(() => stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'yes',
      observed: { unitExists: true },
      unitPathOverride: unitPath,
      backupRoot: path.join(temp, 'backups'),
    }), /Confirmation must be exactly/);
    assert.equal(fs.readFileSync(unitPath, 'utf8'), 'original');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('stage refuses unknown systemd drop-ins without changing the unit', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const unitPath = path.join(temp, 'kdk.service');
    fs.writeFileSync(unitPath, 'original');
    assert.throws(() => stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'MIGRATE worker-alpha',
      seedLegacy: false,
      observed: { unitExists: true, dropInPaths: ['/etc/systemd/system/kdk.service.d/custom.conf'] },
      unitPathOverride: unitPath,
      backupRoot: path.join(temp, 'backups'),
    }), /drop-ins require manual review/);
    assert.equal(fs.readFileSync(unitPath, 'utf8'), 'original');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('failed daemon-reload restores original unit bytes', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const unitPath = path.join(temp, 'kdk.service');
    fs.writeFileSync(unitPath, 'original unit');
    assert.throws(() => stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'MIGRATE worker-alpha',
      seedLegacy: false,
      observed: { unitExists: true },
      unitPathOverride: unitPath,
      backupRoot: path.join(temp, 'backups'),
      command: () => { throw new Error('daemon reload failed'); },
    }), /original unit restored/);
    assert.equal(fs.readFileSync(unitPath, 'utf8'), 'original unit');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('rollback restores backed-up unit and daemon-reloads without restart', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const unitPath = path.join(temp, 'kdk.service');
    const backupRoot = path.join(temp, 'backups');
    const original = 'original service unit';
    fs.writeFileSync(unitPath, original);
    const result = stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'MIGRATE worker-alpha',
      seedLegacy: false,
      observed: { unitExists: true },
      now: new Date('2026-12-18T00:00:00.000Z'),
      unitPathOverride: unitPath,
      backupRoot,
      command: () => '',
    });
    const calls = [];
    const rollback = rollbackServiceMigration({
      backupDir: result.backupDir,
      fsApi: fs,
      allowedUnitPaths: [unitPath],
      command: (name, args) => calls.push([name, ...args]),
    });
    assert.equal(rollback.rolledBack, true);
    assert.equal(rollback.restarted, false);
    assert.equal(fs.readFileSync(unitPath, 'utf8'), original);
    assert.deepEqual(calls, [['systemctl', 'daemon-reload']]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('plan blocks unknown systemd drop-ins', () => {
  const plan = buildMigrationPlan(EXAMPLE_PRIMARY, {
    unitExists: true, dropInPaths: ['/etc/systemd/system/kdk.service.d/custom.conf'],
  });
  assert.match(plan.blockers.join(' '), /drop-ins require manual review/);
});

test('rollback rejects metadata that targets a non-KestrelDock unit', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const backup = path.join(temp, 'backup');
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, 'migration.json'), JSON.stringify({
      nodeId: 'worker-alpha', service: 'kdk.service', unitPath: '/etc/passwd',
      backupUnit: path.join(backup, 'kdk.service'),
    }));
    fs.writeFileSync(path.join(backup, 'kdk.service'), 'payload');
    assert.throws(() => rollbackServiceMigration({ backupDir: backup, fsApi: fs, command: () => '' }), /metadata is invalid/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('systemd properties parser preserves and splits DropInPaths', () => {
  const properties = parseSystemdProperties('ActiveState=active\nDropInPaths=/etc/systemd/system/kdk.service.d/a.conf /etc/systemd/system/kdk.service.d/b.conf\n');
  assert.equal(properties.ActiveState, 'active');
  assert.deepEqual(properties.DropInPaths.split(/\s+/), [
    '/etc/systemd/system/kdk.service.d/a.conf',
    '/etc/systemd/system/kdk.service.d/b.conf',
  ]);
});

test('stage refuses symlink unit files instead of losing link semantics', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-service-migration-'));
  try {
    const real = path.join(temp, 'real.service');
    const link = path.join(temp, 'kdk.service');
    fs.writeFileSync(real, 'original');
    fs.symlinkSync(real, link);
    assert.throws(() => stageServiceMigration({
      profile: EXAMPLE_PRIMARY,
      confirm: 'MIGRATE worker-alpha',
      seedLegacy: false,
      observed: { unitExists: true },
      unitPathOverride: link,
      backupRoot: path.join(temp, 'backups'),
    }), /regular file/);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('legacy seed creates immutable release and current while excluding credentials and caches', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-legacy-seed-'));
  try {
    const workspace = path.join(temp, 'legacy-workspace');
    const rootDir = path.join(temp, 'deploy-root');
    fs.mkdirSync(path.join(workspace, 'dist', 'dispatcher', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node_modules', 'example'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node-compile-cache'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.4.0' }));
    fs.writeFileSync(path.join(workspace, 'dist', 'dispatcher', 'cli', 'index.js'), 'runtime');
    fs.writeFileSync(path.join(workspace, 'node_modules', 'example', 'index.js'), 'dependency');
    fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=must-not-copy');
    fs.writeFileSync(path.join(workspace, '.git', 'config'), 'git internals');
    fs.writeFileSync(path.join(workspace, 'node-compile-cache', 'cache.bin'), 'cache');
    const profile = { ...EXAMPLE_PRIMARY, rootDir, legacyWorkspace: workspace };
    const result = seedLegacyRelease({ profile, fsApi: fs, command: () => 'a'.repeat(40) });
    assert.equal(result.seeded, true);
    assert.equal(fs.readlinkSync(path.join(rootDir, 'current')), `releases/${result.releaseName}`);
    assert.equal(fs.readFileSync(path.join(result.releasePath, 'dist', 'dispatcher', 'cli', 'index.js'), 'utf8'), 'runtime');
    assert.equal(fs.existsSync(path.join(result.releasePath, 'node_modules', 'example', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(result.releasePath, '.env')), false);
    assert.equal(fs.existsSync(path.join(result.releasePath, '.git')), false);
    assert.equal(fs.existsSync(path.join(result.releasePath, 'node-compile-cache')), false);
    const second = seedLegacyRelease({ profile, fsApi: fs, command: () => { throw new Error('must not call git'); } });
    assert.equal(second.seeded, false);
    assert.equal(second.releaseName, result.releaseName);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('legacy seed refuses symlinks and does not create current', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-legacy-seed-'));
  try {
    const workspace = path.join(temp, 'legacy-workspace');
    const rootDir = path.join(temp, 'deploy-root');
    fs.mkdirSync(path.join(workspace, 'dist', 'dispatcher', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.4.0' }));
    fs.writeFileSync(path.join(workspace, 'dist', 'dispatcher', 'cli', 'index.js'), 'runtime');
    fs.symlinkSync('/etc/passwd', path.join(workspace, 'external-link'));
    const profile = { ...EXAMPLE_PRIMARY, rootDir, legacyWorkspace: workspace };
    assert.throws(() => seedLegacyRelease({ profile, fsApi: fs, command: () => 'a'.repeat(40) }), /Refusing to seed legacy symlink/);
    assert.equal(fs.existsSync(path.join(rootDir, 'current')), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('legacy seed removes partial release when source contains a symlink', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-legacy-seed-cleanup-'));
  try {
    const workspace = path.join(temp, 'legacy-workspace');
    const rootDir = path.join(temp, 'deploy-root');
    fs.mkdirSync(path.join(workspace, 'dist', 'dispatcher', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.4.0' }));
    fs.writeFileSync(path.join(workspace, 'dist', 'dispatcher', 'cli', 'index.js'), 'runtime');
    fs.symlinkSync('/etc/passwd', path.join(workspace, 'unsafe-link'));
    const profile = { ...EXAMPLE_PRIMARY, rootDir, legacyWorkspace: workspace };
    assert.throws(() => seedLegacyRelease({ profile, fsApi: fs, command: () => 'b'.repeat(40) }), /Refusing to seed legacy symlink/);
    assert.deepEqual(fs.readdirSync(path.join(rootDir, 'releases')), []);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('custom service user migration profile preserves account and fixed Node binary', () => {
  const unit = renderServiceUnit(EXAMPLE_CUSTOM_USER);
  assert.match(unit, /User=deploy_user/);
  assert.match(unit, /Group=deploy_user/);
  assert.ok(unit.includes('WorkingDirectory=/opt/kestreldock/current'));
  assert.ok(unit.includes('/home/deploy_user/.local/bin/node'));
  assert.match(unit, /--node-id worker-gamma/);
  assert.ok(unit.includes('--allow-workspace /home/deploy_user/codeworks'));
});

test('profile validation rejects invalid service user or group', () => {
  assert.throws(() => validateProfile({ ...EXAMPLE_CUSTOM_USER, serviceUser: 'bad user' }), /Invalid serviceUser/);
  assert.throws(() => validateProfile({ ...EXAMPLE_CUSTOM_USER, serviceGroup: 'bad;group' }), /Invalid serviceGroup/);
});
