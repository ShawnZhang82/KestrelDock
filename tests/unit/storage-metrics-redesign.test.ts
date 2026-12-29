import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { LifecycleManager } from '../../dispatcher/core/lifecycle-manager.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { handleObservabilityRoutes } from '../../dispatcher/web/routes/observability.js';

async function invokeObservability(opts: {
  method: string;
  urlPath: string;
  body?: Record<string, unknown>;
  userDataDir: string;
  stateStore: StateStore;
  platformWide?: boolean;
}) {
  const req = Object.assign(new Readable({ read() {} }), {
    method: opts.method,
    url: opts.urlPath,
    headers: { 'content-type': 'application/json' },
  }) as unknown as http.IncomingMessage;
  if (opts.body !== undefined) {
    (req as unknown as Readable).push(JSON.stringify(opts.body));
  }
  (req as unknown as Readable).push(null);

  let statusCode = 0;
  let text = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) text += chunk.toString();
    },
  } as unknown as http.ServerResponse;

  const baseCfg = loadConfig();
  const config = {
    ...baseCfg,
    paths: {
      ...baseCfg.paths,
      userDataDir: opts.userDataDir,
      runsDir: path.join(opts.userDataDir, 'runs'),
      outputsDir: path.join(opts.userDataDir, 'outputs'),
      conversationsDir: path.join(opts.userDataDir, 'conversations'),
      workspacesDir: path.join(opts.userDataDir, 'workspaces'),
      sqliteDb: path.join(opts.userDataDir, 'state.sqlite'),
    },
    lifecycle: {
      ...baseCfg.lifecycle,
      enabled: true,
      dry_run: false,
      worker_logs: {
        ...baseCfg.lifecycle.worker_logs,
        retention_days: 1,
      },
    },
  };

  const handled = await handleObservabilityRoutes({
    req,
    res,
    method: opts.method,
    url: new URL(`http://127.0.0.1:8787${opts.urlPath}`),
    pathname: opts.urlPath.split('?')[0]!,
    apiPrincipal: {
      platformWide: opts.platformWide ?? true,
      readOnly: false,
      clientId: 'test',
      tenantId: opts.platformWide === false ? 'tenant-x' : undefined,
    } as never,
    dispatcher: {
      config,
      stateStore: opts.stateStore,
      projectManager: { listProjects: () => [] },
      nodeFederation: { localNodeId: 'local-test' },
    } as never,
    scalingRecommendationManager: {} as never,
    auth: {} as never,
    sse: {} as never,
  });
  assert.equal(handled, true);
  return { statusCode, body: JSON.parse(text) as Record<string, unknown> };
}

test('GET /api/storage/status includes directory breakdown and GET /api/storage/growth respects horizonDays', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-storage-ux-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  try {
    await fsp.mkdir(path.join(dir, 'release-cache', 'v0.14.2'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'release-cache', 'v0.14.2', 'pkg.tar.gz'), '0123456789');

    const statusRes = await invokeObservability({
      method: 'GET',
      urlPath: '/api/storage/status',
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(statusRes.statusCode, 200);
    const breakdown = statusRes.body['breakdown'] as Array<{ key: string; bytes: number; files: number }>;
    assert.ok(Array.isArray(breakdown));
    const rc = breakdown.find((r) => r.key === 'release_cache');
    assert.ok(rc && rc.bytes === 10 && rc.files === 1);
    assert.ok(breakdown.some((r) => r.key === 'database' && r.bytes > 0));

    const growthRes = await invokeObservability({
      method: 'GET',
      urlPath: '/api/storage/growth?days=30&horizonDays=14',
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(growthRes.statusCode, 200);
    assert.equal(growthRes.body['horizonDays'], 14);
    assert.equal((growthRes.body['forecast'] as { horizonDays?: number })?.horizonDays, 14);

    const badHorizon = await invokeObservability({
      method: 'GET',
      urlPath: '/api/storage/growth?days=30&horizonDays=0',
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(badHorizon.statusCode, 400);
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('POST /api/storage/retention/apply and /api/storage/quarantine/:id/restore enforce confirmation, operator auth, and round-trip files safely', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-quarantine-api-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  try {
    store.createTask({
      runId: 'run_old_log_1',
      batchId: null,
      role: 'coding/scout',
      task: 'old completed task',
      requestJson: '{}',
      affinityKey: 'default',
      priority: 0,
      sourceWorkspace: dir,
      timeoutSeconds: 60,
      maxRetries: 0,
    });
    store.transitionStatus('run_old_log_1', 'succeeded', { summary: 'done' });
    const oldRunDir = path.join(dir, 'runs', 'run_old_log_1');
    await fsp.mkdir(oldRunDir, { recursive: true });
    const logPath = path.join(oldRunDir, 'worker.log');
    await fsp.writeFile(logPath, 'old-worker-log-content', 'utf8');
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    await fsp.utimes(logPath, oldDate, oldDate);

    // Non-operator tenant must be rejected with 403
    const forbidden = await invokeObservability({
      method: 'POST',
      urlPath: '/api/storage/retention/apply',
      body: { confirm: true },
      userDataDir: dir,
      stateStore: store,
      platformWide: false,
    });
    assert.equal(forbidden.statusCode, 403);

    // Missing confirm: true must be rejected with 400
    const noConfirm = await invokeObservability({
      method: 'POST',
      urlPath: '/api/storage/retention/apply',
      body: {},
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(noConfirm.statusCode, 400);

    // Apply moves expired log into recoverable quarantine
    const applied = await invokeObservability({
      method: 'POST',
      urlPath: '/api/storage/retention/apply',
      body: { confirm: true },
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(applied.statusCode, 200);
    const job = applied.body['applied'] as { jobId: string; movedCount: number };
    assert.equal(job.movedCount, 1);
    assert.equal(fs.existsSync(logPath), false);

    // GET /api/storage/quarantine lists the batch
    const listed = await invokeObservability({
      method: 'GET',
      urlPath: '/api/storage/quarantine',
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(listed.statusCode, 200);
    const jobs = listed.body['jobs'] as Array<{ jobId: string; quarantinedCount: number }>;
    assert.ok(jobs.some((j) => j.jobId === job.jobId && j.quarantinedCount === 1));

    // Restore puts file back verbatim
    const restored = await invokeObservability({
      method: 'POST',
      urlPath: `/api/storage/quarantine/${encodeURIComponent(job.jobId)}/restore`,
      body: { confirm: true },
      userDataDir: dir,
      stateStore: store,
    });
    assert.equal(restored.statusCode, 200);
    assert.equal((restored.body['restored'] as { restoredCount: number }).restoredCount, 1);
    assert.equal(await fsp.readFile(logPath, 'utf8'), 'old-worker-log-content');

    // Verify LifecycleManager.listQuarantineJobs sees restored status (0 quarantined remaining)
    const baseCfg = loadConfig();
    const mgr = new LifecycleManager({
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: dir,
          runsDir: path.join(dir, 'runs'),
          outputsDir: path.join(dir, 'outputs'),
          conversationsDir: path.join(dir, 'conversations'),
        },
        lifecycle: { ...baseCfg.lifecycle, enabled: true, dry_run: false },
      },
      stateStore: store,
      projectManager: { listProjects: () => [] } as never,
    });
    const afterJobs = await mgr.listQuarantineJobs();
    assert.equal(afterJobs.find((j) => j.jobId === job.jobId)?.quarantinedCount, 0);
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Dashboard Fleet Resources & Storage consolidates into 2 focused views with real trends and safe cleanup', () => {
  const fleetSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/fleet/FleetWorkbench.tsx'), 'utf8');
  const metricsSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/fleet/ops/MetricsSection.tsx'), 'utf8');
  const storageSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/fleet/ops/StorageSection.tsx'), 'utf8');

  assert.ok(fleetSrc.includes("label: zh ? '运行监控'"), 'FleetWorkbench provides Resource Monitor view');
  assert.ok(fleetSrc.includes("label: zh ? '磁盘与清理'"), 'FleetWorkbench provides Disk & Cleanup view');
  assert.ok(!fleetSrc.includes("label: zh ? '容量增长'"), 'standalone Capacity Growth tab removed');
  assert.ok(!fleetSrc.includes("label: zh ? '数据资产'"), 'standalone Data Assets tab removed');

  assert.ok(metricsSrc.includes('api.getMetricSamples('), 'MetricsSection loads real historical samples for trends');
  assert.ok(metricsSrc.includes('CPU 与内存'), 'MetricsSection exposes human-readable preset dimensions');

  assert.ok(storageSrc.includes('本机空间构成'), 'StorageSection displays local space breakdown');
  assert.ok(storageSrc.includes('api.applyStorageRetention()'), 'StorageSection wires safe quarantine cleanup');
  assert.ok(storageSrc.includes('api.restoreStorageQuarantine('), 'StorageSection wires quarantine batch restore');
  assert.ok(!storageSrc.includes('记录今日快照'), 'manual Capture Snapshot button removed in favor of auto snapshots');
});
