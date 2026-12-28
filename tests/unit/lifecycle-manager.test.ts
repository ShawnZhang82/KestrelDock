import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, it } from 'node:test';
import type { LoadedConfig, LifecycleConfig } from '../../dispatcher/core/config.js';
import { classifyDiskPressure, LifecycleManager } from '../../dispatcher/core/lifecycle-manager.js';
import type { ProjectRecord, TaskRecord } from '../../dispatcher/core/types.js';

const temporaryDirectories: string[] = [];

describe('disk pressure classification', () => {
  it('applies warning, cleanup, and emergency thresholds inclusively', () => {
    assert.equal(classifyDiskPressure(69.9, lifecycleConfig.disk), 'normal');
    assert.equal(classifyDiskPressure(70, lifecycleConfig.disk), 'warning');
    assert.equal(classifyDiskPressure(84.9, lifecycleConfig.disk), 'warning');
    assert.equal(classifyDiskPressure(85, lifecycleConfig.disk), 'cleanup');
    assert.equal(classifyDiskPressure(91.9, lifecycleConfig.disk), 'cleanup');
    assert.equal(classifyDiskPressure(92, lifecycleConfig.disk), 'emergency');
  });
});

const lifecycleConfig: LifecycleConfig = {
  enabled: true,
  dry_run: true,
  scan_interval_hours: 24,
  quarantine_days: 7,
  worker_logs: { max_file_mb: 5, rotate_count: 3, retention_days: 7 },
  events: { max_file_mb: 5, rotate_count: 3, retention_days: 30, compress: true },
  metrics: { retention_days: 30, max_samples: 100_000, gauge_sample_interval_seconds: 60 },
  conversations: { retention_days: 90 },
  task_records: { retention_days: 180 },
  task_artifacts: { retention_days: 30 },
  outputs: { retention_days: 30 },
  protection: {
    running: true,
    pending_approval: true,
    pinned_artifacts: true,
    active_projects: true,
    failed_tasks_days: 14,
  },
  disk: { warning_percent: 70, cleanup_percent: 85, emergency_percent: 92 },
  alerts: { enabled: true, hysteresis_percent: 5, sustained_samples: 2, sample_cooldown_seconds: 300, growth_anomaly_multiplier: 3, minimum_growth_bytes_per_day: 1073741824, dedupe_window_minutes: 60 },
};

function makeTask(runId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  return {
    runId,
    batchId: null,
    role: 'general/researcher',
    status: 'succeeded',
    task: 'test task',
    requestJson: '{}',
    affinityKey: 'test',
    priority: 0,
    attempts: 1,
    maxRetries: 0,
    timeoutSeconds: 30,
    pid: null,
    pgid: null,
    worktreePath: null,
    sourceWorkspace: '/tmp/non-project-workspace',
    createdAt: now,
    startedAt: now,
    finishedAt: now,
    updatedAt: now,
    summary: null,
    resultJson: null,
    errorCode: null,
    errorMessage: null,
    auditJson: null,
    metricsJson: null,
    artifactsJson: null,
    approvalStatus: null,
    approvalNote: null,
    approvedAt: null,
    reviewRunId: null,
    ...overrides,
  };
}

async function makeFixture(initialNow = Date.now()) {
  let currentNow = initialNow;
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-lifecycle-test-'));
  temporaryDirectories.push(userDataDir);
  const paths = {
    userDataDir,
    runsDir: path.join(userDataDir, 'runs'),
    outputsDir: path.join(userDataDir, 'outputs'),
    conversationsDir: path.join(userDataDir, 'conversations'),
    projectsDir: path.join(userDataDir, 'projects'),
    projectsFile: path.join(userDataDir, 'projects.yaml'),
    workspacesDir: path.join(userDataDir, 'workspaces'),
    rolesRegistry: path.join(userDataDir, 'roles.yaml'),
    userRolesDir: path.join(userDataDir, 'roles'),
    mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
    workersFile: path.join(userDataDir, 'workers.yaml'),
    nodesFile: path.join(userDataDir, 'nodes.yaml'),
    gatewayFile: path.join(userDataDir, 'gateway.yaml'),
    customToolsDir: path.join(userDataDir, 'tools'),
    sqliteDb: path.join(userDataDir, 'runs', 'state.sqlite'),
  };

  await Promise.all([
    fs.mkdir(paths.runsDir, { recursive: true }),
    fs.mkdir(paths.outputsDir, { recursive: true }),
    fs.mkdir(paths.conversationsDir, { recursive: true }),
  ]);

  const records = new Map<string, TaskRecord>();
  const projects: ProjectRecord[] = [];
  const manager = new LifecycleManager({
    config: { paths, lifecycle: lifecycleConfig } as Pick<LoadedConfig, 'paths' | 'lifecycle'>,
    stateStore: { getTask: (runId: string) => records.get(runId) ?? null } as never,
    projectManager: {
      listProjects: () => projects,
      isLocalProject: (project: ProjectRecord) => project.node_id === 'local',
    } as never,
    now: () => currentNow,
  });

  return {
    userDataDir,
    paths,
    records,
    projects,
    manager,
    advanceNow: (milliseconds: number) => { currentNow += milliseconds; },
  };
}

async function createOldWorkerLog(
  fixture: Awaited<ReturnType<typeof makeFixture>>,
  runId: string,
  content = 'old worker log',
): Promise<string> {
  const runDir = path.join(fixture.paths.runsDir, runId);
  await fs.mkdir(runDir, { recursive: true });
  const file = path.join(runDir, 'worker.log');
  await fs.writeFile(file, content, 'utf8');
  const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  await fs.utimes(file, old, old);
  fixture.records.set(runId, makeTask(runId));
  return file;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('Lifecycle manager', () => {
  it('reads filesystem capacity without enumerating managed roots', async () => {
    const fixture = await makeFixture();
    const sample = await fixture.manager.readFilesystemCapacity();
    assert.ok(sample);
    assert.ok(sample.totalBytes > 0);
    assert.ok(sample.availableBytes >= 0);
    assert.ok(sample.availableBytes <= sample.totalBytes);
    assert.ok(sample.usedPercent >= 0 && sample.usedPercent <= 100);
    assert.ok(['normal', 'warning', 'cleanup', 'emergency'].includes(sample.level));
    assert.ok(Number.isFinite(Date.parse(sample.sampledAt)));
    assert.equal('probePath' in sample, false);
  });

  it('defaults to dry-run and reports expired files without moving them', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_old_dry_run');

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 1);
    assert.equal(plan.candidates[0]?.kind, 'worker_log');

    const result = await fixture.manager.run();
    assert.ok('candidateCount' in result);
    await fs.access(file);
    assert.equal((await fixture.manager.status()).dryRunByDefault, true);
  });

  it('reports worker/event log inventory, retention budgets and protected audit stores', async () => {
    const fixture = await makeFixture();
    const runId = 'run_log_inventory';
    const runDir = path.join(fixture.paths.runsDir, runId);
    await fs.mkdir(runDir, { recursive: true });
    const files: Array<[string, Buffer]> = [
      ['worker.log', Buffer.from('worker-main')],
      ['worker.log.1', Buffer.from('worker-rotated')],
      ['events.jsonl', Buffer.from('{"event":"active"}\n')],
      ['events.jsonl.20261218T123456789Z-12345678-1234-1234-1234-123456789abc.gz',
        gzipSync(Buffer.from('{"event":"archived"}\n'))],
    ];
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    for (const [name, content] of files) {
      const file = path.join(runDir, name);
      await fs.writeFile(file, content);
      await fs.utimes(file, old, old);
    }
    fixture.records.set(runId, makeTask(runId));
    await fs.writeFile(path.join(fixture.userDataDir, 'lifecycle-audit.jsonl'), '{"audit":true}\n');

    const plan = await fixture.manager.plan();
    assert.equal(plan.mode, 'dry_run');
    assert.equal(plan.inventory.workerLogs.fileCount, 2);
    assert.equal(plan.inventory.workerLogs.totalBytes, Buffer.byteLength('worker-mainworker-rotated'));
    assert.equal(plan.inventory.workerLogs.retentionDays, 7);
    assert.equal(plan.inventory.workerLogs.maxFileBytes, 5 * 1024 * 1024);
    assert.equal(plan.inventory.workerLogs.maxBytesPerRun, 20 * 1024 * 1024);
    assert.equal(plan.inventory.eventLogs.fileCount, 2);
    assert.equal(plan.inventory.eventLogs.retentionDays, 30);
    assert.equal(plan.inventory.eventLogs.compression, 'gzip');
    assert.equal(plan.inventory.eventLogs.maxBytesPerRun, 20 * 1024 * 1024);
    assert.equal(plan.inventory.auditRecords.cleanupEligible, false);
    assert.equal(plan.candidateCount, 4);
    assert.ok(plan.candidates.every((candidate) => !candidate.relativePath.includes('lifecycle-audit.jsonl')));
  });

  it('counts and skips orphan run logs without matching task metadata', async () => {
    const fixture = await makeFixture();
    const runId = 'run_orphan_log';
    const runDir = path.join(fixture.paths.runsDir, runId);
    await fs.mkdir(runDir, { recursive: true });
    const file = path.join(runDir, 'worker.log');
    await fs.writeFile(file, 'orphan-log-bytes', 'utf8');
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    await fs.utimes(file, old, old);

    const plan = await fixture.manager.plan();
    assert.equal(plan.inventory.workerLogs.fileCount, 1);
    assert.equal(plan.inventory.workerLogs.totalBytes, Buffer.byteLength('orphan-log-bytes'));
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.skippedCount, 1);
    assert.ok(plan.warnings.some((warning) => warning.includes('orphaned log file')));
  });

  it('excludes incomplete event JSONL mirrors from cleanup candidates', async () => {
    const fixture = await makeFixture();
    const runId = 'run_partial_event_mirror';
    const runDir = path.join(fixture.paths.runsDir, runId);
    await fs.mkdir(runDir, { recursive: true });
    const file = path.join(runDir, 'events.jsonl');
    await fs.writeFile(file, '{"event":"partial"}', 'utf8');
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    await fs.utimes(file, old, old);
    fixture.records.set(runId, makeTask(runId));

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.skippedCount, 1);
    assert.ok(plan.warnings.some((warning) => warning.includes('incomplete event JSONL mirror')));
  });

  it('skips unreadable log files instead of proposing cleanup', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_unreadable_log');
    await fs.chmod(file, 0o000);
    try {
      const plan = await fixture.manager.plan();
      assert.equal(plan.candidateCount, 0);
      assert.equal(plan.skippedCount, 1);
      assert.ok(plan.warnings.some((warning) => warning.includes('unreadable or locked log file')));
    } finally {
      await fs.chmod(file, 0o600);
    }
  });

  it('protects running and pending-approval tasks', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_running', 'running');
    await createOldWorkerLog(fixture, 'run_approval', 'approval');
    fixture.records.set('run_running', makeTask('run_running', { status: 'running' }));
    fixture.records.set(
      'run_approval',
      makeTask('run_approval', { approvalStatus: 'pending_approval' }),
    );

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.protectedCount, 2);
  });

  it('protects recently failed tasks for the configured recovery window', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_recent_failure');
    fixture.records.set(
      'run_recent_failure',
      makeTask('run_recent_failure', {
        status: 'failed',
        finishedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    );

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.protectedCount, 1);
  });

  it('protects tasks attached to active local projects', async () => {
    const fixture = await makeFixture();
    const projectRoot = path.join(fixture.userDataDir, 'active-project');
    await fs.mkdir(projectRoot, { recursive: true });
    await createOldWorkerLog(fixture, 'run_active_project');
    fixture.records.set(
      'run_active_project',
      makeTask('run_active_project', { sourceWorkspace: path.join(projectRoot, 'subdir') }),
    );
    fixture.projects.push({
      id: 'active-project',
      title: 'Active Project',
      description: '',
      mode: 'attached',
      root_path: projectRoot,
      node_id: 'local',
      archived: false,
      created_at: new Date().toISOString(),
      last_active_at: new Date().toISOString(),
    });

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.protectedCount, 1);
  });

  it('protects pinned tasks', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_pinned');
    await fixture.manager.pin('run_pinned');

    const plan = await fixture.manager.plan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.protectedCount, 1);
  });

  it('plans output mirrors and conversations but never the original artifact payload', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_mirrors');
    const runDir = path.join(fixture.paths.runsDir, 'run_mirrors');
    const originalArtifact = path.join(runDir, 'artifacts', 'report.bin');
    await fs.mkdir(path.dirname(originalArtifact), { recursive: true });
    await fs.writeFile(originalArtifact, 'original artifact');

    const outputDir = path.join(fixture.paths.outputsDir, '2026-01-01');
    const conversationDir = path.join(fixture.paths.conversationsDir, '2026-01-01');
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(conversationDir, { recursive: true });
    const outputMirror = path.join(outputDir, 'run_mirrors_report.bin');
    const conversation = path.join(conversationDir, 'run_mirrors.md');
    await fs.writeFile(outputMirror, 'mirrored artifact');
    await fs.writeFile(conversation, 'conversation record');
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    await Promise.all([
      fs.utimes(outputMirror, old, old),
      fs.utimes(conversation, old, old),
    ]);

    const plan = await fixture.manager.plan();
    assert.ok(plan.candidates.some((item) => item.kind === 'output_mirror'));
    assert.ok(plan.candidates.some((item) => item.kind === 'conversation'));
    assert.ok(!plan.candidates.some((item) => item.path === originalArtifact));
    await fs.access(originalArtifact);
  });

  it('quarantines an eligible file and restores it from the manifest', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_restore');
    const result = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in result);
    assert.equal(result.movedCount, 1);
    await assert.rejects(fs.access(file));

    const restored = await fixture.manager.restore(result.jobId);
    assert.equal(restored.restoredCount, 1);
    assert.equal(restored.failures.length, 0);
    assert.equal(await fs.readFile(file, 'utf8'), 'old worker log');
  });

  it('refuses to overwrite a file created after quarantine', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_collision');
    const result = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in result);
    await fs.writeFile(file, 'newer file', 'utf8');

    const restored = await fixture.manager.restore(result.jobId);
    assert.equal(restored.restoredCount, 0);
    assert.equal(restored.failures.length, 1);
    assert.equal(await fs.readFile(file, 'utf8'), 'newer file');
  });

  it('bounded caps: maxItems moves exactly one item and leaves the rest in plan()', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_cap_a', 'a'.repeat(1024));
    await createOldWorkerLog(fixture, 'run_cap_b', 'b'.repeat(1024));
    await createOldWorkerLog(fixture, 'run_cap_c', 'c'.repeat(1024));

    const before = await fixture.manager.plan();
    assert.equal(before.candidateCount, 3);

    const result = await fixture.manager.run({ apply: true, maxItems: 1, maxBytes: 10_000_000 });
    assert.ok('jobId' in result);
    assert.equal(result.movedCount, 1);
    assert.ok(result.bounded_applied);
    assert.equal(result.bounded_applied.appliedCount, 1);
    assert.equal(result.bounded_applied.appliedBytes, 1024);
    assert.equal(result.bounded_applied.deferredCount, 2);

    const after = await fixture.manager.plan();
    assert.equal(after.candidateCount, 2);
    assert.equal(after.candidateBytes, 2048);

    const audit = (await fs.readFile(path.join(fixture.userDataDir, 'lifecycle-audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as {
        action: string;
        bounded?: { maxItems: number | null; maxBytes: number | null; deferredCount: number };
      });
    assert.equal(audit.filter((entry) => entry.action === 'quarantined').length, 1);
    const boundedEntry = audit.find((entry) => entry.action === 'bounded_apply');
    assert.ok(boundedEntry);
    assert.deepEqual(boundedEntry.bounded, {
      maxItems: 1,
      maxBytes: 10_000_000,
      appliedCount: 1,
      appliedBytes: 1024,
      deferredCount: 2,
    });
  });

  it('bounded caps: maxBytes smaller than the first item moves nothing', async () => {
    const fixture = await makeFixture();
    const files = [
      await createOldWorkerLog(fixture, 'run_cap_bytes_a', 'a'.repeat(1024)),
      await createOldWorkerLog(fixture, 'run_cap_bytes_b', 'b'.repeat(1024)),
      await createOldWorkerLog(fixture, 'run_cap_bytes_c', 'c'.repeat(1024)),
    ];

    const result = await fixture.manager.run({ apply: true, maxBytes: 10 });
    assert.ok('jobId' in result);
    assert.equal(result.movedCount, 0);
    assert.ok(result.bounded_applied);
    assert.equal(result.bounded_applied.appliedCount, 0);
    assert.equal(result.bounded_applied.appliedBytes, 0);
    assert.equal(result.bounded_applied.deferredCount, 3);
    assert.equal(result.failures.length, 0);

    for (const file of files) await fs.access(file);
    const after = await fixture.manager.plan();
    assert.equal(after.candidateCount, 3);
  });

  it('bounded caps: combined caps prefix-stop at the first over-cap item', async () => {
    const fixture = await makeFixture();
    const runId = 'run_cap_prefix';
    const runDir = path.join(fixture.paths.runsDir, runId);
    await fs.mkdir(runDir, { recursive: true });
    const bigLog = path.join(runDir, 'worker.log');
    await fs.writeFile(bigLog, 'B'.repeat(2048), 'utf8');
    fixture.records.set(runId, makeTask(runId));
    const oldest = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    await fs.utimes(bigLog, oldest, oldest);

    const outputsDay = path.join(fixture.paths.outputsDir, '2026-01-02');
    await fs.mkdir(outputsDay, { recursive: true });
    const mirrorA = path.join(outputsDay, runId + '_a.bin');
    const mirrorB = path.join(outputsDay, runId + '_b.bin');
    await fs.writeFile(mirrorA, 'a'.repeat(512), 'utf8');
    await fs.writeFile(mirrorB, 'b'.repeat(512), 'utf8');
    const newer = new Date(Date.now() - 110 * 24 * 60 * 60 * 1000);
    await Promise.all([
      fs.utimes(mirrorA, newer, newer),
      fs.utimes(mirrorB, newer, newer),
    ]);

    const before = await fixture.manager.plan();
    assert.equal(before.candidateCount, 3);
    assert.equal(before.candidates[0]?.sizeBytes, 2048);

    const result = await fixture.manager.run({ apply: true, maxItems: 10, maxBytes: 2048 + 512 - 1 });
    assert.ok('jobId' in result);
    assert.equal(result.movedCount, 1);
    assert.ok(result.bounded_applied);
    assert.equal(result.bounded_applied.appliedCount, 1);
    assert.equal(result.bounded_applied.appliedBytes, 2048);
    assert.equal(result.bounded_applied.deferredCount, 2);

    await assert.rejects(fs.access(bigLog));
    await fs.access(mirrorA);
    await fs.access(mirrorB);
    const after = await fixture.manager.plan();
    assert.equal(after.candidateCount, 2);
    assert.ok(after.candidates.every((candidate) => candidate.sizeBytes === 512));
  });

  it('bounded caps: legacy apply without caps stays unchanged', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_cap_legacy_a', 'a'.repeat(1024));
    await createOldWorkerLog(fixture, 'run_cap_legacy_b', 'b'.repeat(1024));

    const result = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in result);
    assert.equal(result.movedCount, 2);
    assert.equal(result.bounded_applied, undefined);

    const audit = (await fs.readFile(path.join(fixture.userDataDir, 'lifecycle-audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string });
    assert.deepEqual(audit.map((entry) => entry.action), ['quarantined', 'quarantined']);
  });

  it('bounded caps: dry-run ignores caps and never moves files', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_cap_dry_run', 'a'.repeat(1024));

    const result = await fixture.manager.run({ maxItems: 0, maxBytes: 0 });
    assert.ok('candidateCount' in result);
    assert.equal(result.candidateCount, 1);
    await fs.access(file);
  });

  it('bounded caps: invalid caps throw RangeError before any work', async () => {
    const fixture = await makeFixture();
    const file = await createOldWorkerLog(fixture, 'run_cap_invalid', 'a'.repeat(1024));

    await assert.rejects(fixture.manager.run({ apply: true, maxItems: -1 }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxItems: NaN }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxItems: Infinity }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxItems: 1.5 }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxBytes: -1 }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxBytes: NaN }), RangeError);
    await assert.rejects(fixture.manager.run({ apply: true, maxBytes: Infinity }), RangeError);

    await fs.access(file);
    const after = await fixture.manager.plan();
    assert.equal(after.candidateCount, 1);
  });


  it('waits for the recovery period, then purges with an audit trail', async () => {
    const fixture = await makeFixture();
    const source = await createOldWorkerLog(fixture, 'run_expired_purge');
    const quarantined = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in quarantined);
    assert.equal(quarantined.movedCount, 1);
    await assert.rejects(fs.access(source));

    const waiting = await fixture.manager.purgePlan();
    assert.equal(waiting.candidateCount, 0);
    assert.equal(waiting.waitingJobCount, 1);

    fixture.advanceNow(8 * 24 * 60 * 60 * 1000);
    const plan = await fixture.manager.purgePlan();
    assert.equal(plan.candidateCount, 1);
    assert.equal(plan.candidateBytes, Buffer.byteLength('old worker log'));
    assert.equal(plan.eligibleJobCount, 1);

    const preview = await fixture.manager.purge();
    assert.ok('candidateCount' in preview);
    const auditPath = path.join(fixture.userDataDir, 'lifecycle-audit.jsonl');
    const auditBeforePurge = (await fs.readFile(auditPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string });
    assert.deepEqual(auditBeforePurge.map((entry) => entry.action), ['quarantined']);

    const result = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in result);
    assert.equal(result.purgedCount, 1);
    assert.equal(result.purgedBytes, Buffer.byteLength('old worker log'));
    assert.equal(result.completedJobs, 1);
    assert.equal(result.failures.length, 0);

    const jobDir = path.join(fixture.userDataDir, 'quarantine', quarantined.jobId);
    const manifest = JSON.parse(
      await fs.readFile(path.join(jobDir, 'manifest.json'), 'utf8'),
    ) as { status: string; entries: Array<{ status: string; sha256?: string }> };
    assert.equal(manifest.status, 'purged');
    assert.equal(manifest.entries[0]?.status, 'purged');
    assert.match(manifest.entries[0]?.sha256 ?? '', /^[a-f0-9]{64}$/);
    assert.deepEqual(await fs.readdir(path.join(jobDir, 'payload')), []);

    const audit = (await fs.readFile(auditPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string });
    assert.deepEqual(audit.map((entry) => entry.action), [
      'quarantined',
      'purge_pending',
      'purged',
    ]);

    const restored = await fixture.manager.restore(quarantined.jobId);
    assert.equal(restored.restoredCount, 0);
  });

  it('refuses to purge a payload whose contents or identity changed', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_tampered_purge');
    const quarantined = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in quarantined);

    const jobDir = path.join(fixture.userDataDir, 'quarantine', quarantined.jobId);
    const manifest = JSON.parse(
      await fs.readFile(path.join(jobDir, 'manifest.json'), 'utf8'),
    ) as { entries: Array<{ quarantineRelativePath: string }> };
    const payload = path.join(jobDir, manifest.entries[0]!.quarantineRelativePath);
    await fs.writeFile(payload, 'tampered payload');

    fixture.advanceNow(8 * 24 * 60 * 60 * 1000);
    const plan = await fixture.manager.purgePlan();
    assert.equal(plan.candidateCount, 0);
    assert.equal(plan.skippedCount, 1);
    assert.ok(plan.warnings.some((warning) => warning.includes('metadata changed')));

    const result = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in result);
    assert.equal(result.purgedCount, 0);
    assert.equal(await fs.readFile(payload, 'utf8'), 'tampered payload');
  });

  it('does not purge legacy quarantine entries without a recorded SHA-256', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_legacy_manifest');
    const quarantined = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in quarantined);

    const jobDir = path.join(fixture.userDataDir, 'quarantine', quarantined.jobId);
    const manifestPath = path.join(jobDir, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      entries: Array<{ sha256?: string; quarantineRelativePath: string }>;
    };
    delete manifest.entries[0]!.sha256;
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    fixture.advanceNow(8 * 24 * 60 * 60 * 1000);
    const plan = await fixture.manager.purgePlan();
    assert.equal(plan.candidateCount, 0);
    assert.ok(plan.warnings.some((warning) => warning.includes('without SHA-256')));

    const result = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in result);
    assert.equal(result.purgedCount, 0);
    assert.equal(await fs.readFile(
      path.join(jobDir, manifest.entries[0]!.quarantineRelativePath ?? 'payload/000000_worker.log'),
      'utf8',
    ), 'old worker log');
  });


  it('refuses to purge a symlinked quarantine payload or a traversal manifest path', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_purge_symlink');
    const quarantined = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in quarantined);

    const jobDir = path.join(fixture.userDataDir, 'quarantine', quarantined.jobId);
    const manifestPath = path.join(jobDir, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      entries: Array<{ quarantineRelativePath: string }>;
    };
    const payload = path.join(jobDir, manifest.entries[0]!.quarantineRelativePath);
    const external = path.join(fixture.userDataDir, 'external-purge-target.txt');
    await fs.writeFile(external, 'outside quarantine');
    await fs.unlink(payload);
    await fs.symlink(external, payload);

    fixture.advanceNow(8 * 24 * 60 * 60 * 1000);
    const symlinkPlan = await fixture.manager.purgePlan();
    assert.equal(symlinkPlan.candidateCount, 0);
    assert.ok(symlinkPlan.warnings.some((warning) => warning.includes('regular file')));
    const symlinkResult = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in symlinkResult);
    assert.equal(symlinkResult.purgedCount, 0);
    assert.equal(await fs.readFile(external, 'utf8'), 'outside quarantine');

    await fs.unlink(payload);
    await fs.writeFile(payload, 'old worker log');
    const tampered = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      entries: Array<{ quarantineRelativePath: string }>;
    };
    tampered.entries[0]!.quarantineRelativePath = 'payload/../../external-purge-target.txt';
    await fs.writeFile(manifestPath, JSON.stringify(tampered, null, 2));

    const traversalPlan = await fixture.manager.purgePlan();
    assert.equal(traversalPlan.candidateCount, 0);
    assert.ok(traversalPlan.warnings.some((warning) => warning.includes('Unsafe path')));
    assert.equal(await fs.readFile(external, 'utf8'), 'outside quarantine');
  });

  it('recovers an interrupted purge after unlink but before manifest completion', async () => {
    const fixture = await makeFixture();
    await createOldWorkerLog(fixture, 'run_interrupted_purge');
    const quarantined = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in quarantined);

    const jobDir = path.join(fixture.userDataDir, 'quarantine', quarantined.jobId);
    const manifestPath = path.join(jobDir, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      quarantineUntil: string;
      entries: Array<{ status: string; quarantineRelativePath: string }>;
    };
    manifest.quarantineUntil = new Date(Date.now() - 60_000).toISOString();
    manifest.entries[0]!.status = 'purge_pending';
    const payload = path.join(jobDir, manifest.entries[0]!.quarantineRelativePath);
    await fs.unlink(payload);
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const plan = await fixture.manager.purgePlan();
    assert.equal(plan.candidateCount, 1);
    assert.equal(plan.candidates[0]?.pendingCompletion, true);
    assert.equal(plan.candidateBytes, 0);

    const result = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in result);
    assert.equal(result.purgedCount, 1);
    assert.equal(result.purgedBytes, 0);
    const completed = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      entries: Array<{ status: string }>;
    };
    assert.equal(completed.entries[0]?.status, 'purged');
  });

  it('skips symlinked log files and rejects a tampered traversal path in the manifest', async () => {
    const fixture = await makeFixture();
    const runDir = path.join(fixture.paths.runsDir, 'run_symlink');
    await fs.mkdir(runDir, { recursive: true });
    const external = path.join(fixture.userDataDir, 'external.txt');
    await fs.writeFile(external, 'do not move');
    const link = path.join(runDir, 'worker.log');
    await fs.symlink(external, link);
    fixture.records.set('run_symlink', makeTask('run_symlink'));

    assert.equal((await fixture.manager.plan()).candidateCount, 0);

    const normalFile = await createOldWorkerLog(fixture, 'run_manifest_tamper');
    const result = await fixture.manager.run({ apply: true });
    assert.ok('jobId' in result);
    const manifestPath = path.join(
      fixture.userDataDir,
      'quarantine',
      result.jobId,
      'manifest.json',
    );
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      entries: Array<{ sourceRelativePath: string }>;
    };
    const entry = manifest.entries.find((item) => item.sourceRelativePath.includes('run_manifest_tamper'));
    assert.ok(entry);
    entry.sourceRelativePath = '../../external.txt';
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    const restored = await fixture.manager.restore(result.jobId);
    assert.equal(restored.restoredCount, 0);
    assert.equal(restored.failures.length, 1);
    assert.equal(await fs.readFile(external, 'utf8'), 'do not move');
    await assert.rejects(fs.access(normalFile));
  });
});


describe('targeted session quarantine', () => {
  it('quarantines and restores every session file kind without widening retention scans', async () => {
    const fixture = await makeFixture();
    const runDir = path.join(fixture.paths.runsDir, 'run_targeted');
    await fs.mkdir(path.join(runDir, 'artifacts', 'nested'), { recursive: true });
    await fs.mkdir(path.join(fixture.paths.outputsDir, '2026-12-25'), { recursive: true });
    await fs.mkdir(path.join(fixture.paths.conversationsDir, '2026-12-25'), { recursive: true });
    const contents = new Map<string, string>([
      [path.join(runDir, 'artifacts', 'nested', 'report.txt'), 'artifact'],
      [path.join(runDir, 'request.json'), '{"request":true}'],
      [path.join(runDir, 'result.json'), '{"result":true}'],
      [path.join(fixture.paths.outputsDir, '2026-12-25', 'run_targeted_report.txt'), 'mirror'],
      [path.join(fixture.paths.conversationsDir, '2026-12-25', 'run_targeted.md'), '# conversation'],
    ]);
    for (const [file, content] of contents) await fs.writeFile(file, content, 'utf8');
    assert.equal((await fixture.manager.plan()).candidateCount, 0);

    const specs = [
      { file: [...contents.keys()][0]!, rootKind: 'runs', kind: 'artifact' },
      { file: [...contents.keys()][1]!, rootKind: 'runs', kind: 'request_file' },
      { file: [...contents.keys()][2]!, rootKind: 'runs', kind: 'result_file' },
      { file: [...contents.keys()][3]!, rootKind: 'outputs', kind: 'output_mirror' },
      { file: [...contents.keys()][4]!, rootKind: 'conversations', kind: 'conversation' },
    ] as const;
    const files = await Promise.all(specs.map(async (spec) => {
      const stat = await fs.lstat(spec.file);
      return {
        rootKind: spec.rootKind,
        relativePath: path.relative(fixture.userDataDir, spec.file),
        runId: 'run_targeted',
        kind: spec.kind,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    }));

    const result = await fixture.manager.quarantineSessionFiles('sess_targeted', files);
    assert.ok(result.jobId);
    assert.equal(result.movedCount, 5);
    assert.equal(result.failures.length, 0);
    for (const file of contents.keys()) await assert.rejects(fs.access(file));
    const manifest = JSON.parse(await fs.readFile(
      path.join(fixture.userDataDir, 'quarantine', result.jobId, 'manifest.json'),
      'utf8',
    )) as { entries: Array<{ sourceRelativePath: string; sha256: string }> };
    assert.equal(manifest.entries.length, 5);
    assert.ok(manifest.entries.every((entry) => /^[a-f0-9]{64}$/.test(entry.sha256)));

    const restored = await fixture.manager.restore(result.jobId);
    assert.equal(restored.restoredCount, 5);
    assert.equal(restored.failures.length, 0);
    for (const [file, content] of contents) assert.equal(await fs.readFile(file, 'utf8'), content);

    const stat = await fs.lstat([...contents.keys()][0]!);
    const second = await fixture.manager.quarantineSessionFiles('sess_targeted', [{
      rootKind: 'runs',
      relativePath: path.relative(fixture.userDataDir, [...contents.keys()][0]!),
      runId: 'run_targeted',
      kind: 'artifact',
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    }]);
    assert.ok(second.jobId);
    fixture.advanceNow(8 * 24 * 60 * 60 * 1000);
    const purged = await fixture.manager.purge({ apply: true });
    assert.ok('purgedCount' in purged);
    assert.equal(purged.purgedCount, 1);

    await fixture.manager.recordSessionDeletion({
      sessionId: 'sess_targeted',
      mode: 'cleanup',
      taskCount: 1,
      jobId: result.jobId,
      quarantinedFileCount: 5,
      quarantinedBytes: result.movedBytes,
    });
    const audit = (await fs.readFile(path.join(fixture.userDataDir, 'lifecycle-audit.jsonl'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const receipt = audit.find((entry) => entry['action'] === 'session_deleted');
    assert.equal(receipt?.['sessionId'], 'sess_targeted');
    assert.equal(receipt?.['mode'], 'cleanup');
    assert.equal(receipt?.['taskCount'], 1);
    assert.equal(receipt?.['jobId'], result.jobId);
    assert.equal(receipt?.['quarantinedFileCount'], 5);
  });

  it('rejects symlink files and run-directory symlinks without touching targets', async () => {
    const fixture = await makeFixture();
    const external = path.join(fixture.userDataDir, 'external.txt');
    await fs.writeFile(external, 'outside managed file', 'utf8');
    const runDir = path.join(fixture.paths.runsDir, 'run_link_file');
    await fs.mkdir(runDir, { recursive: true });
    const fileLink = path.join(runDir, 'artifact.txt');
    await fs.symlink(external, fileLink);
    const externalRun = path.join(fixture.userDataDir, 'external-run');
    await fs.mkdir(externalRun);
    await fs.writeFile(path.join(externalRun, 'request.json'), 'external run', 'utf8');
    const runLink = path.join(fixture.paths.runsDir, 'run_link_dir');
    await fs.symlink(externalRun, runLink);

    const result = await fixture.manager.quarantineSessionFiles('sess_links', [
      { rootKind: 'runs', relativePath: path.relative(fixture.userDataDir, fileLink), runId: 'run_link_file', kind: 'artifact', sizeBytes: 0, mtimeMs: 0 },
      { rootKind: 'runs', relativePath: path.relative(fixture.userDataDir, path.join(runLink, 'request.json')), runId: 'run_link_dir', kind: 'request_file', sizeBytes: 0, mtimeMs: 0 },
    ]);

    assert.ok(result.jobId);
    assert.equal(result.movedCount, 0);
    assert.equal(result.failures.length, 2);
    assert.equal(await fs.readFile(external, 'utf8'), 'outside managed file');
    assert.equal(await fs.readFile(path.join(externalRun, 'request.json'), 'utf8'), 'external run');
  });

  it('reports files whose identity changed after preflight', async () => {
    const fixture = await makeFixture();
    const runDir = path.join(fixture.paths.runsDir, 'run_changed');
    await fs.mkdir(runDir, { recursive: true });
    const file = path.join(runDir, 'result.json');
    await fs.writeFile(file, 'before', 'utf8');
    const stat = await fs.lstat(file);
    await fs.writeFile(file, 'after-with-different-size', 'utf8');

    const result = await fixture.manager.quarantineSessionFiles('sess_changed', [{
      rootKind: 'runs',
      relativePath: path.relative(fixture.userDataDir, file),
      runId: 'run_changed',
      kind: 'result_file',
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    }]);

    assert.ok(result.jobId);
    assert.equal(result.movedCount, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(await fs.readFile(file, 'utf8'), 'after-with-different-size');
  });

  it('returns no job for empty input and isolates jobs by session', async () => {
    const fixture = await makeFixture();
    assert.deepEqual(await fixture.manager.quarantineSessionFiles('sess_empty', []), {
      jobId: null,
      movedCount: 0,
      movedBytes: 0,
      quarantineUntil: null,
      failures: [],
    });

    async function quarantineOne(sessionId: string, runId: string): Promise<string> {
      const runDir = path.join(fixture.paths.runsDir, runId);
      await fs.mkdir(runDir, { recursive: true });
      const file = path.join(runDir, 'request.json');
      await fs.writeFile(file, sessionId, 'utf8');
      const stat = await fs.lstat(file);
      const result = await fixture.manager.quarantineSessionFiles(sessionId, [{
        rootKind: 'runs', relativePath: path.relative(fixture.userDataDir, file), runId,
        kind: 'request_file', sizeBytes: stat.size, mtimeMs: stat.mtimeMs,
      }]);
      assert.ok(result.jobId);
      return result.jobId;
    }

    const first = await quarantineOne('sess_one', 'run_one');
    const second = await quarantineOne('sess_two', 'run_two');
    assert.notEqual(first, second);
    for (const [jobId, runId] of [[first, 'run_one'], [second, 'run_two']] as const) {
      const manifest = JSON.parse(await fs.readFile(
        path.join(fixture.userDataDir, 'quarantine', jobId, 'manifest.json'), 'utf8',
      )) as { entries: Array<{ runId: string }> };
      assert.deepEqual(manifest.entries.map((entry) => entry.runId), [runId]);
    }
  });
});
