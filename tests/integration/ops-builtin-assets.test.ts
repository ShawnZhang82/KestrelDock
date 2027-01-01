/**
 * P44 Task 13 — Idempotent `ensureOpsBuiltinAssets` bootstrap.
 *
 * Real isolated dispatcher (temp config/state dirs) via the P15 workflow
 * harness. Proves: first run publishes all 5 canonical workflow definitions
 * at 1.0.0 and creates the 3 P35 schedules disabled; second run is a no-op;
 * operator schedule settings are never clobbered; broken definitions fail
 * loudly with validation codes instead of being silently skipped.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { OPS_WORKFLOW_DEFINITIONS } from '../../dispatcher/config/ops-workflows-definitions.js';
import { ensureOpsBuiltinAssets } from '../../dispatcher/core/ops-builtin-assets.js';
import { createWorkflowTestHarness, type WorkflowTestHarness } from '../helpers/workflow-harness.js';

const EXPECTED_WORKFLOW_IDS = [
  'ops.fleet-patrol',
  'ops.hub-guardian',
  'ops.node-remediate',
  'ops.release-rollout-supervisor',
  'ops.system-hygiene',
  'ops.host-change',
] as const;

const EXPECTED_SCHEDULES: ReadonlyArray<{
  scheduleId: string;
  name: string;
  targetId: string;
  triggerKind: 'interval' | 'cron';
  intervalSeconds: number | null;
  cronExpr: string | null;
  preflightTool: string;
  overlapPolicy: string;
  misfirePolicy: string;
  maxDailyRuns: number;
  dailyTokenBudget: number;
}> = [
  {
    scheduleId: 'sch_ops_fleet_patrol',
    name: 'Ops 全网巡检',
    targetId: 'ops.fleet-patrol',
    triggerKind: 'interval',
    intervalSeconds: 300,
    cronExpr: null,
    preflightTool: 'ops_fleet_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 288,
    dailyTokenBudget: 200000,
  },
  {
    scheduleId: 'sch_ops_hub_guardian',
    name: 'Ops Hub 守护',
    targetId: 'ops.hub-guardian',
    triggerKind: 'interval',
    intervalSeconds: 900,
    cronExpr: null,
    preflightTool: 'ops_fleet_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 96,
    dailyTokenBudget: 100000,
  },
  {
    scheduleId: 'sch_ops_system_hygiene',
    name: 'Ops 每日系统隔离清理',
    targetId: 'ops.system-hygiene',
    triggerKind: 'cron',
    intervalSeconds: null,
    cronExpr: '40 3 * * *',
    preflightTool: 'ops_hygiene_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 4,
    dailyTokenBudget: 100000,
  },
];

async function bootHarness(t: test.TestContext): Promise<WorkflowTestHarness> {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const harness = await createWorkflowTestHarness();
  t.after(async () => {
    await harness.cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  });
  return harness;
}

test('first ensureOpsBuiltinAssets publishes all 5 workflows at 1.0.0 and creates 3 disabled schedules', async (t) => {
  const harness = await bootHarness(t);
  const logs: string[] = [];
  const result = await ensureOpsBuiltinAssets({
    dispatcher: harness.dispatcher,
    logger: (msg: string) => logs.push(msg),
  });

  assert.deepEqual([...result.publishedWorkflowIds].sort(), [...EXPECTED_WORKFLOW_IDS].sort());
  assert.deepEqual([...result.createdScheduleIds].sort(), [
    'sch_ops_fleet_patrol',
    'sch_ops_hub_guardian',
    'sch_ops_system_hygiene',
  ].sort());

  for (const workflowId of EXPECTED_WORKFLOW_IDS) {
    const version = harness.dispatcher.getWorkflowVersion(workflowId, '1.0.0');
    assert.ok(version, `expected published ${workflowId}@1.0.0`);
    assert.equal(version.state, 'published');
    assert.equal(version.active, true);
  }

  const schedules = harness.dispatcher.listSchedules({ limit: 200 });
  assert.equal(schedules.length, EXPECTED_SCHEDULES.length);
  for (const expected of EXPECTED_SCHEDULES) {
    const schedule = schedules.find((s) => s.scheduleId === expected.scheduleId);
    assert.ok(schedule, `expected schedule ${expected.scheduleId}`);
    assert.equal(schedule.name, expected.name);
    assert.equal(schedule.enabled, false);
    assert.equal(schedule.targetKind, 'workflow');
    assert.equal(schedule.targetId, expected.targetId);
    assert.equal(schedule.triggerKind, expected.triggerKind);
    assert.equal(schedule.intervalSeconds, expected.intervalSeconds);
    assert.equal(schedule.cronExpr, expected.cronExpr);
    assert.equal(schedule.preflightTool, expected.preflightTool);
    assert.equal(schedule.overlapPolicy, expected.overlapPolicy);
    assert.equal(schedule.misfirePolicy, expected.misfirePolicy);
    assert.equal(schedule.maxDailyRuns, expected.maxDailyRuns);
    assert.equal(schedule.dailyTokenBudget, expected.dailyTokenBudget);
  }
  if (EXPECTED_SCHEDULES.some((s) => s.triggerKind === 'cron')) {
    const cronSchedule = schedules.find((s) => s.scheduleId === 'sch_ops_system_hygiene')!;
    assert.equal(
      cronSchedule.timezone,
      Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    );
  }
  assert.ok(logs.length >= EXPECTED_WORKFLOW_IDS.length);
});

test('second ensureOpsBuiltinAssets call is a no-op (idempotent, no duplicates)', async (t) => {
  const harness = await bootHarness(t);
  await ensureOpsBuiltinAssets({ dispatcher: harness.dispatcher });
  const second = await ensureOpsBuiltinAssets({ dispatcher: harness.dispatcher });

  assert.deepEqual(second.publishedWorkflowIds, []);
  assert.deepEqual(second.createdScheduleIds, []);
  assert.equal(harness.dispatcher.listSchedules({ limit: 200 }).length, EXPECTED_SCHEDULES.length);
  for (const workflowId of EXPECTED_WORKFLOW_IDS) {
    assert.ok(harness.dispatcher.getWorkflowVersion(workflowId, '1.0.0'));
  }
});

test('operator-enabled schedule is never reset by ensureOpsBuiltinAssets', async (t) => {
  const harness = await bootHarness(t);
  await ensureOpsBuiltinAssets({ dispatcher: harness.dispatcher });

  const updated = harness.dispatcher.updateSchedule('sch_ops_fleet_patrol', { enabled: true });
  assert.ok(updated);
  assert.equal(updated.enabled, true);

  const third = await ensureOpsBuiltinAssets({ dispatcher: harness.dispatcher });
  assert.deepEqual(third.publishedWorkflowIds, []);
  assert.deepEqual(third.createdScheduleIds, []);

  const schedule = harness.dispatcher.getSchedule('sch_ops_fleet_patrol');
  assert.ok(schedule);
  assert.equal(schedule.enabled, true, 'operator setting must survive bootstrap re-runs');
  assert.equal(
    harness.dispatcher.listSchedules({ limit: 200 }).filter((s) => s.name === 'Ops 全网巡检').length,
    1,
  );
});

test('broken definitions fail loudly with validation codes instead of being silently skipped', async (t) => {
  const harness = await bootHarness(t);
  const broken = {
    schemaVersion: 1,
    workflowId: 'ops.broken-template',
    name: 'Broken',
    owner: 'kestreldock',
    tags: ['ops'],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'execute', allowedTools: [] },
    compatibility: { minKdkVersion: '0.13.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage', roleReadinessPolicy: 'off' },
    maxParallel: 4,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'lonely',
        kind: 'worker_tool',
        toolName: 'ops_fleet_snapshot',
        dependsOn: ['missing_parent'],
        localOnly: true,
      },
    ],
    edges: [{ from: 'missing_parent', to: 'lonely' }],
  };

  await assert.rejects(
    () => ensureOpsBuiltinAssets({ dispatcher: harness.dispatcher, definitions: [broken] }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ops\.broken-template/);
      return true;
    },
  );
  // The failed draft must not linger in the catalog.
  assert.equal(harness.dispatcher.getWorkflowVersion('ops.broken-template', '1.0.0'), null);
});

test('canonical definitions source has exactly the 6 expected ids in order', () => {
  assert.deepEqual(
    OPS_WORKFLOW_DEFINITIONS.map((d) => d.workflowId),
    [...EXPECTED_WORKFLOW_IDS],
  );
});
