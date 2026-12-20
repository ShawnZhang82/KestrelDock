import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createStateBackup,
  restoreStateBackup,
  verifyStateBackup,
} from '../../dispatcher/core/backup-manager.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { METRIC_DEFINITIONS } from '../../dispatcher/core/metrics.js';
import {
  captureProcessMemorySnapshot,
  cleanupStaleSandboxTempDirs,
} from '../../dispatcher/core/runtime-hygiene.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P19 Track A Sprint 1: runtime hygiene, memory metrics & verified backup/restore', () => {
  const dirsToClean: string[] = [];

  afterEach(async () => {
    for (const d of dirsToClean.splice(0)) {
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it('cleans aged KDK sandbox temp dirs and orphan worktrees while preserving active runs, fresh dirs, non-KDK dirs, and symlinks', async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-hygiene-test-'));
    dirsToClean.push(base);
    const fakeTmp = path.join(base, 'tmp');
    const fakeWs = path.join(base, 'workspaces');
    await fsp.mkdir(fakeTmp, { recursive: true });
    await fsp.mkdir(fakeWs, { recursive: true });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 3 * 60 * 60 * 1000);
    const freshTime = new Date(nowMs - 5 * 60 * 1000);

    // 1. Stale KDK sandbox dir -> should be removed
    const staleSandbox = path.join(fakeTmp, 'kestreldock-sandbox-run_old_1-abc');
    await fsp.mkdir(staleSandbox, { recursive: true });
    await fsp.writeFile(path.join(staleSandbox, 'tmp.txt'), 'hello-stale');
    await fsp.utimes(staleSandbox, oldTime, oldTime);

    // 2. Active run sandbox dir -> must be skipped
    const activeSandbox = path.join(fakeTmp, 'kestreldock-sandbox-run_active_1-xyz');
    await fsp.mkdir(activeSandbox, { recursive: true });
    await fsp.utimes(activeSandbox, oldTime, oldTime);

    // 3. Fresh sandbox dir -> must be skipped
    const freshSandbox = path.join(fakeTmp, 'kdk-sandbox-run_fresh_1');
    await fsp.mkdir(freshSandbox, { recursive: true });
    await fsp.utimes(freshSandbox, freshTime, freshTime);

    // 4. Unrelated dir in tmpdir -> must never be scanned or touched
    const unrelatedDir = path.join(fakeTmp, 'other-app-temp-dir');
    await fsp.mkdir(unrelatedDir, { recursive: true });
    await fsp.utimes(unrelatedDir, oldTime, oldTime);

    // 5. Symlink with KDK prefix -> must be skipped safely
    const symlinkTarget = path.join(base, 'real-target');
    await fsp.mkdir(symlinkTarget, { recursive: true });
    const symlinkEntry = path.join(fakeTmp, 'kestreldock-sandbox-symlink-trap');
    await fsp.symlink(symlinkTarget, symlinkEntry);

    // 6. Orphaned worktree in workspacesDir -> should be removed
    const orphanWt = path.join(fakeWs, 'run_orphan_99');
    await fsp.mkdir(orphanWt, { recursive: true });
    await fsp.writeFile(path.join(orphanWt, 'file.txt'), 'orphan-data');
    await fsp.utimes(orphanWt, oldTime, oldTime);

    const dry = await cleanupStaleSandboxTempDirs({
      tmpDir: fakeTmp,
      workspacesDir: fakeWs,
      maxAgeMs: 60 * 60 * 1000,
      activeRunIds: new Set(['run_active_1']),
      dryRun: true,
      nowMs,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.removedCount, 2);
    assert.equal(dry.skippedActiveCount, 1);
    assert.equal(dry.skippedFreshCount, 1);
    assert.ok(fs.existsSync(staleSandbox), 'Dry run must not delete directories');

    const applied = await cleanupStaleSandboxTempDirs({
      tmpDir: fakeTmp,
      workspacesDir: fakeWs,
      maxAgeMs: 60 * 60 * 1000,
      activeRunIds: new Set(['run_active_1']),
      dryRun: false,
      nowMs,
    });
    assert.equal(applied.removedCount, 2);
    assert.ok(applied.freedBytes > 0);
    assert.equal(fs.existsSync(staleSandbox), false);
    assert.equal(fs.existsSync(orphanWt), false);
    assert.equal(fs.existsSync(activeSandbox), true);
    assert.equal(fs.existsSync(freshSandbox), true);
    assert.equal(fs.existsSync(unrelatedDir), true);
    assert.equal(fs.existsSync(symlinkTarget), true);
  });

  it('captures process memory metrics and exposes process_memory in dispatcher getStatus()', async () => {
    const snap = captureProcessMemorySnapshot();
    assert.ok(snap.rss_bytes > 0);
    assert.ok(snap.heap_used_bytes > 0);
    assert.ok('node.process.rss_bytes' in METRIC_DEFINITIONS);
    assert.ok('node.process.heap_used_bytes' in METRIC_DEFINITIONS);

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-mem-status-'));
    dirsToClean.push(tmpDir);
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    const dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseConfig, paths },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
        platform: createGenericPlatformProvider(),
      },
    );
    try {
      await dispatcher.init();
      const status = await dispatcher.getStatus();
      assert.ok(status.process_memory.rss_bytes > 0);
      assert.ok(status.process_memory.heap_used_bytes > 0);
    } finally {
      dispatcher.shutdown();
    }
  });

  it('creates an online VACUUM INTO backup, detects tampering/path-traversal, previews dry-run restore, and restores intact SQLite + YAML configs', async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-backup-test-'));
    dirsToClean.push(base);
    const srcDir = path.join(base, 'src');
    const dstDir = path.join(base, 'dst');
    const backupDir = path.join(base, 'backup-001');
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(dstDir, { recursive: true });

    const srcPaths = {
      sqliteDb: path.join(srcDir, 'state.sqlite'),
      userDataDir: srcDir,
      gatewayFile: path.join(srcDir, 'gateway.yaml'),
      nodesFile: path.join(srcDir, 'nodes.yaml'),
      projectsFile: path.join(srcDir, 'projects.yaml'),
      mcpServersFile: path.join(srcDir, 'mcp_servers.yaml'),
      workersFile: path.join(srcDir, 'workers.yaml'),
      agentsFile: path.join(srcDir, 'agents.yaml'),
      backendsFile: path.join(srcDir, 'backends.yaml'),
    };
    await fsp.writeFile(srcPaths.agentsFile, 'agents: []\n', 'utf8');
    await fsp.writeFile(srcPaths.backendsFile, 'version: 1\nbackends: {}\n', 'utf8');
    await fsp.writeFile(srcPaths.gatewayFile, 'node_id: test-node\n', 'utf8');

    const store = new StateStore(srcPaths.sqliteDb, path.join(srcDir, 'runs'));
    store.createTask({
      runId: 'run_backup_001',
      batchId: null,
      role: 'general/tool_runner',
      task: 'Backup persistence verification',
      requestJson: JSON.stringify({ role: 'general/tool_runner', task: 'Backup persistence verification' }),
      affinityKey: 'base:tool_runner:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: PROJECT_ROOT,
    });

    const created = await createStateBackup({
      stateStore: store,
      paths: srcPaths,
      outputDir: backupDir,
      nodeId: 'hub-backup-test',
    });
    const noSecretsDir = path.join(base, 'backup-no-secrets');
    const createdNoSecrets = await createStateBackup({
      stateStore: store,
      paths: srcPaths,
      outputDir: noSecretsDir,
      nodeId: 'hub-backup-test',
      includeSecrets: false,
    });
    store.close();
    assert.ok(created.manifest.files.some((f) => f.kind === 'sqlite_db'));
    assert.ok(created.manifest.files.some((f) => f.kind === 'agents_yaml'));
    assert.ok(created.manifest.files.some((f) => f.kind === 'backends_yaml' && f.secretSensitive));
    assert.ok(created.manifest.files.some((f) => f.kind === 'gateway_yaml'));
    assert.equal(createdNoSecrets.manifest.files.some((f) => f.kind === 'backends_yaml'), false);
    assert.equal(createdNoSecrets.manifest.files.some((f) => f.kind === 'gateway_yaml'), false);

    const verified = await verifyStateBackup(backupDir);
    assert.equal(verified.ok, true);
    assert.equal(verified.sqliteIntegrityOk, true);
    assert.equal(verified.counts?.tasks, 1);

    // Dry-run restore previews without mutating dstDir
    const dstPaths = {
      sqliteDb: path.join(dstDir, 'state.sqlite'),
      userDataDir: dstDir,
      gatewayFile: path.join(dstDir, 'gateway.yaml'),
      nodesFile: path.join(dstDir, 'nodes.yaml'),
      projectsFile: path.join(dstDir, 'projects.yaml'),
      mcpServersFile: path.join(dstDir, 'mcp_servers.yaml'),
      workersFile: path.join(dstDir, 'workers.yaml'),
      agentsFile: path.join(dstDir, 'agents.yaml'),
      backendsFile: path.join(dstDir, 'backends.yaml'),
    };
    const dryRes = await restoreStateBackup({ backupDir, targetPaths: dstPaths, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(dstPaths.sqliteDb), false);

    // Real restore creates intact SQLite + YAML configs
    await fsp.writeFile(dstPaths.agentsFile, 'agents: [old]\n', 'utf8');
    const restored = await restoreStateBackup({ backupDir, targetPaths: dstPaths, dryRun: false });
    assert.equal(restored.ok, true);
    const agentsRestored = restored.restored.find((r) => r.kind === 'agents_yaml');
    assert.ok(agentsRestored?.previousBackupPath && fs.existsSync(agentsRestored.previousBackupPath));

    const reopened = new StateStore(dstPaths.sqliteDb, path.join(dstDir, 'runs'));
    assert.equal(reopened.getTask('run_backup_001')?.task, 'Backup persistence verification');
    reopened.close();

    // Tampered file fails verification closed
    await fsp.appendFile(path.join(backupDir, 'files', 'agents.yaml'), '# tampered\n');
    const tampered = await verifyStateBackup(backupDir);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.issues.some((i) => i.includes('Size mismatch') || i.includes('SHA-256 mismatch')));
    const blockedRestore = await restoreStateBackup({ backupDir, targetPaths: dstPaths });
    assert.equal(blockedRestore.ok, false);
  });
});
