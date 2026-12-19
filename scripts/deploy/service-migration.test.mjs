import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIGRATION_TARGETS,
  buildMigrationPlan,
  renderServiceUnit,
  stageServiceMigration,
  rollbackServiceMigration,
  validateProfile,
  parseSystemdProperties,
  seedLegacyRelease,
} from './service-migration.mjs';

test('Shanghai unit preserves identity and moves execution to versioned current', () => {
  const unit = renderServiceUnit(MIGRATION_TARGETS['shanghai-vps']);
  assert.match(unit, /WorkingDirectory=\/opt\/kestreldock\/current/);
  assert.match(unit, /\/opt\/kestreldock\/current\/dist\/dispatcher\/cli\/index\.js/);
  assert.match(unit, /--node-id shanghai-vps/);
  assert.match(unit, /--port 8790/);
  assert.match(unit, /--allow-workspace \/home\/ubuntu\/codeworks/);
  assert.match(unit, /Restart=always/);
  assert.ok(unit.includes('grep -q "^100[.]"'));
});

test('Nanjing unit preserves its runtime environment and hardening', () => {
  const unit = renderServiceUnit(MIGRATION_TARGETS['nanjing-vps']);
  assert.match(unit, /Environment=PATH=\/home\/ubuntu\/\.local\/bin:/);
  assert.match(unit, /Environment=NODE_ENV=production/);
  assert.match(unit, /--node-id nanjing-vps/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /NoNewPrivileges=true/);
  assert.match(unit, /PrivateTmp=true/);
});

test('profile validation rejects unit and shell injection', () => {
  const bad = { ...MIGRATION_TARGETS['shanghai-vps'], rootDir: '/opt/kdk;touch /tmp/pwn' };
  assert.throws(() => validateProfile(bad), /safe path/);
  const badDescription = { ...MIGRATION_TARGETS['shanghai-vps'], description: 'KDK\nExecStart=/bin/false' };
  assert.throws(() => validateProfile(badDescription), /description/);
});

test('plan flags inactive unit with an occupied service port', () => {
  const plan = buildMigrationPlan(MIGRATION_TARGETS['nanjing-vps'], {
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
  const plan = buildMigrationPlan(MIGRATION_TARGETS['shanghai-vps'], { unitExists: false });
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
      confirm: 'MIGRATE shanghai-vps',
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
      confirm: 'MIGRATE shanghai-vps',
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
      confirm: 'MIGRATE shanghai-vps',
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
      confirm: 'MIGRATE shanghai-vps',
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
  const plan = buildMigrationPlan(MIGRATION_TARGETS['shanghai-vps'], {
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
      nodeId: 'shanghai-vps', service: 'kdk.service', unitPath: '/etc/passwd',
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
      profile: MIGRATION_TARGETS['shanghai-vps'],
      confirm: 'MIGRATE shanghai-vps',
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
    const profile = { ...MIGRATION_TARGETS['shanghai-vps'], rootDir, legacyWorkspace: workspace };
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
    const profile = { ...MIGRATION_TARGETS['shanghai-vps'], rootDir, legacyWorkspace: workspace };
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
    const profile = { ...MIGRATION_TARGETS['shanghai-vps'], rootDir, legacyWorkspace: workspace };
    assert.throws(() => seedLegacyRelease({ profile, fsApi: fs, command: () => 'b'.repeat(40) }), /Refusing to seed legacy symlink/);
    assert.deepEqual(fs.readdirSync(path.join(rootDir, 'releases')), []);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Google VPS migration profile preserves OS Login account and fixed Node binary', () => {
  const profile = MIGRATION_TARGETS['google-vps'];
  assert.equal(profile.service, 'kdk-google-vps.service');
  assert.equal(profile.serviceUser, 'xiaotianzh82_gmail_com');
  assert.equal(profile.serviceGroup, 'xiaotianzh82_gmail_com');
  const unit = renderServiceUnit(profile);
  assert.match(unit, /User=xiaotianzh82_gmail_com/);
  assert.match(unit, /Group=xiaotianzh82_gmail_com/);
  assert.ok(unit.includes('WorkingDirectory=/opt/kestreldock/current'));
  assert.ok(unit.includes('/home/xiaotianzh82_gmail_com/.local/bin/node'));
  assert.match(unit, /--node-id google-vps/);
  assert.ok(unit.includes('--allow-workspace /home/xiaotianzh82_gmail_com/codeworks'));
});

test('profile validation rejects invalid service user or group', () => {
  assert.throws(() => validateProfile({ ...MIGRATION_TARGETS['google-vps'], serviceUser: 'bad user' }), /Invalid serviceUser/);
  assert.throws(() => validateProfile({ ...MIGRATION_TARGETS['google-vps'], serviceGroup: 'bad;group' }), /Invalid serviceGroup/);
});
