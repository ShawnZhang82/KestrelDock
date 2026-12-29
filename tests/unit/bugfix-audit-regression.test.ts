import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import {
  buildNodeResourceProfile,
  parseMacOsVmStatAvailableBytes,
} from '../../dispatcher/core/resource-profile.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { RoleManager } from '../../dispatcher/core/role-manager.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

describe('Code Review Audit Bugfix Regressions', () => {
  it('honors KDK_HOME for all user data paths including workers, roles, and sqliteDb', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-home-test-'));
    const envKeys = [
      'KDK_HOME',
      'KESTRELDOCK_DATA_DIR',
      'KESTRELDOCK_USER_ROLES_DIR',
      'KESTRELDOCK_WORKERS_FILE',
      'KESTRELDOCK_NODES_FILE',
      'KESTRELDOCK_GATEWAY_FILE',
    ] as const;
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env['KDK_HOME'] = tmpHome;
    try {
      const cfg = loadConfig();
      assert.equal(cfg.paths.userDataDir, tmpHome);
      assert.equal(cfg.paths.sqliteDb, path.join(tmpHome, 'runs', 'state.sqlite'));
      assert.equal(cfg.paths.workersFile, path.join(tmpHome, 'workers.yaml'));
      assert.equal(cfg.paths.userRolesDir, path.join(tmpHome, 'roles'));
      assert.equal(cfg.paths.nodesFile, path.join(tmpHome, 'nodes.yaml'));
      assert.equal(cfg.paths.gatewayFile, path.join(tmpHome, 'gateway.yaml'));
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('clears stale errorCode and errorMessage when transitioning a task to succeeded', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-state-clear-err-'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    try {
      const task = store.createTask({
        runId: 'run_clear_err_1',
        batchId: null,
        role: 'tool_runner',
        task: 'test clear error',
        requestJson: JSON.stringify({ role: 'tool_runner', task: 'test clear error' }),
        affinityKey: 'base:tool_runner:live',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      store.transitionStatus(task.runId, 'failed', {
        errorCode: 'dispatcher_restarted',
        errorMessage: 'Interrupted',
      });
      store.transitionStatus(task.runId, 'retry_wait');
      const afterSuccess = store.transitionStatus(task.runId, 'succeeded', {
        summary: 'Recovered OK',
      });
      assert.equal(afterSuccess?.status, 'succeeded');
      assert.equal(afterSuccess?.errorCode, null);
      assert.equal(afterSuccess?.errorMessage, null);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves allowed_workers and default_worker in RoleManager.saveRole and preserves specialized built-in adapters on group bind', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-role-preserve-'));
    const prevKdkHome = process.env['KDK_HOME'];
    const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
    delete process.env['KESTRELDOCK_DATA_DIR'];
    process.env['KDK_HOME'] = tmpHome;
    try {
      const cfg = loadConfig();
      const roleManager = new RoleManager(cfg);

      // 1. Group bind on coding should NOT overwrite coding/tester's builtin:hybrid_two_stage
      await roleManager.bindWorkerToGroup({
        groupId: 'coding',
        workerRef: 'kimi_code',
      });
      const reg = roleManager.loadRegistry();
      const tester = reg.get('coding/tester');
      assert.ok(tester);
      assert.equal(tester.default_worker, 'builtin:hybrid_two_stage');
      assert.deepEqual(tester.allowed_workers, ['builtin:hybrid_two_stage', 'kimi_code']);

      const scout = reg.get('coding/scout');
      assert.ok(scout);
      assert.equal(scout.default_worker, 'builtin:pi_worker');
      assert.deepEqual(scout.allowed_workers, ['builtin:pi_worker', 'kimi_code']);

      // 2. saveRole() without passing allowed_workers/default_worker must preserve existing bindings
      await roleManager.bindWorkerToRole({
        roleId: 'coding/scout',
        workerRef: 'kimi_code',
        setDefault: true,
      });
      const saved = await roleManager.saveRole({
        group: 'coding',
        name: 'scout',
        adapter: 'pi_worker',
        capability: 'coding_scout',
        soulContent: '# Updated scout soul',
      });
      assert.equal(saved.default_worker, 'kimi_code');
      assert.deepEqual(saved.allowed_workers, ['builtin:pi_worker', 'kimi_code']);
    } finally {
      if (prevKdkHome === undefined) delete process.env['KDK_HOME'];
      else process.env['KDK_HOME'] = prevKdkHome;
      if (prevDataDir !== undefined) process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('parses macOS vm_stat available memory and computes used_percent from available_bytes', () => {
    const sampleVmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               100000.',
      'Pages active:                             500000.',
      'Pages inactive:                          2000000.',
      'Pages speculative:                         50000.',
      'Pages purgeable:                          350000.',
    ].join('\n');
    const available = parseMacOsVmStatAvailableBytes(sampleVmStat);
    assert.equal(available, (100000 + 2000000 + 50000 + 350000) * 16384);

    const totalBytes = 128 * 1024 ** 3;
    const profile = buildNodeResourceProfile({
      device: {
        hostname: 'mac-m5',
        platform: 'darwin',
        arch: 'arm64',
        os_release: '25.0.0',
        cpu_model: 'Apple M5 Max',
        cpu_cores: 16,
        memory_total_gb: 128,
        gpu_hint: 'Apple Silicon',
        detected_profile: 'mac-m5max-128g-omlx',
        device_fingerprint: 'fp-test',
      },
      scheduler: {
        activeModel: 0,
        activeTool: 0,
        queuedTotal: 0,
        queuedModel: 0,
        queuedTool: 0,
        effectiveModelLimit: 2,
        activeToolLimit: 4,
        maxQueueSize: 32,
      },
      storageCapacity: null,
      backendReady: true,
      system: {
        platform: 'darwin',
        arch: 'arm64',
        release: '25.0.0',
        hostname: 'mac-m5',
        totalMemoryBytes: totalBytes,
        freeMemoryBytes: 1 * 1024 ** 3, // raw os.freemem() looks 99.2% full
        availableMemoryBytes: 96 * 1024 ** 3, // real vm_stat available = 96 GiB
        loadAverage: [1.2, 1.0, 0.9],
      },
    });
    assert.equal(profile.memory.available_bytes, 96 * 1024 ** 3);
    assert.equal(profile.memory.used_percent, 25);
  });

  it('falls back to built-in role skills directory when a user_override omits skills/', () => {
    const projectRoot = process.cwd();
    const registryPath = path.join(projectRoot, 'roles', 'registry.yaml');
    const tmpUserRoles = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-role-override-skills-'));
    try {
      const overrideDir = path.join(tmpUserRoles, 'coding', 'reviewer');
      fs.mkdirSync(overrideDir, { recursive: true });
      const builtinRoleYaml = fs.readFileSync(
        path.join(projectRoot, 'roles', 'coding', 'reviewer', 'role.yaml'),
        'utf8',
      );
      const overriddenYaml = builtinRoleYaml.replace(
        'data_policy: local_only',
        'data_policy: cloud_allowed',
      );
      fs.writeFileSync(path.join(overrideDir, 'role.yaml'), overriddenYaml, 'utf8');
      fs.writeFileSync(
        path.join(overrideDir, 'SOUL.md'),
        '# Custom Reviewer Soul\nVerify fallback to built-in skills.\n',
        'utf8',
      );

      const registry = RoleRegistry.load(projectRoot, registryPath, {
        userRolesDir: tmpUserRoles,
      });
      const reviewer = registry.get('coding/reviewer');
      assert.ok(reviewer, 'coding/reviewer should load');
      assert.equal(reviewer.source, 'user_override');
      assert.equal(reviewer.data_policy, 'cloud_allowed');
      assert.ok(reviewer.soulContent.includes('Custom Reviewer Soul'));
      assert.ok(
        reviewer.skillContents.some(
          (sk) => sk.id === 'coding/code-review' && sk.content.length > 0,
        ),
        'should resolve built-in shared skill coding/code-review',
      );
    } finally {
      fs.rmSync(tmpUserRoles, { recursive: true, force: true });
    }
  });
});
