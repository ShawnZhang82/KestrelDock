/**
 * P44 Task 13 — Idempotent ops builtin-assets bootstrap.
 *
 * Publishes the 5 exclusive fleet-ops workflow definitions (canonical source:
 * `dispatcher/config/ops-workflows-definitions.ts`) at `1.0.0` and creates the
 * 3 P35 operator schedules, all disabled by default. Every step is safe to run
 * on every long-lived daemon startup (kdk-web / kdk-serve): existing published
 * versions and existing schedules (including operator-modified settings) are
 * never overwritten, and concurrent duplicate creation from another daemon is
 * detected via the store and skipped.
 *
 * Never call this from `dispatcher.init()` — short-lived CLI processes must
 * not write workflows/schedules.
 */
import type { KestrelDockDispatcher } from './dispatcher.js';
import type { CreateAgentScheduleInput } from './agent-scheduler.js';
import { OPS_WORKFLOW_DEFINITIONS } from '../config/ops-workflows-definitions.js';

export const OPS_BUILTIN_WORKFLOW_VERSION = '1.0.0';

export interface EnsureOpsBuiltinAssetsDeps {
  dispatcher: KestrelDockDispatcher;
  /** Override the workflow definitions (defaults to the canonical 5). */
  definitions?: readonly unknown[];
  logger?: (msg: string) => void;
}

export interface EnsureOpsBuiltinAssetsResult {
  publishedWorkflowIds: string[];
  createdScheduleIds: string[];
}

const BOOTSTRAP_ACTOR = 'kestreldock-ops-bootstrap';

const OPS_BUILTIN_SCHEDULES: ReadonlyArray<CreateAgentScheduleInput & { scheduleId: string }> = [
  {
    scheduleId: 'sch_ops_fleet_patrol',
    name: 'Ops 全网巡检',
    description: 'P44 内置：定时全网巡检与异常分流（默认停用，由操作员开启）',
    enabled: false,
    targetKind: 'workflow',
    targetId: 'ops.fleet-patrol',
    triggerKind: 'interval',
    intervalSeconds: 300,
    preflightTool: 'ops_fleet_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 288,
    dailyTokenBudget: 200000,
  },
  {
    scheduleId: 'sch_ops_hub_guardian',
    name: 'Ops Hub 守护',
    description: 'P44 内置：Hub 控制平面与升级缓存守护（默认停用，由操作员开启）',
    enabled: false,
    targetKind: 'workflow',
    targetId: 'ops.hub-guardian',
    triggerKind: 'interval',
    intervalSeconds: 900,
    preflightTool: 'ops_fleet_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 96,
    dailyTokenBudget: 100000,
  },
  {
    scheduleId: 'sch_ops_system_hygiene',
    name: 'Ops 每日系统隔离清理',
    description: 'P44 内置：每日本地隔离清理（默认停用，由操作员开启）',
    enabled: false,
    targetKind: 'workflow',
    targetId: 'ops.system-hygiene',
    triggerKind: 'cron',
    cronExpr: '40 3 * * *',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    preflightTool: 'ops_hygiene_preflight',
    overlapPolicy: 'skip',
    misfirePolicy: 'skip_stale',
    maxDailyRuns: 4,
    dailyTokenBudget: 100000,
  },
];

function errorCode(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown })['code'];
    if (typeof code === 'string') return code;
  }
  return null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAlreadyExistsConflict(err: unknown): boolean {
  const code = errorCode(err);
  if (code === 'workflow_version_exists' || code === 'schedule_exists') return true;
  return /UNIQUE constraint failed|already exists/i.test(errorMessage(err));
}

function validationIssueDetail(err: unknown): string {
  const issues = (err as { issues?: unknown } | null)?.['issues'];
  if (Array.isArray(issues)) {
    return issues
      .map((issue) => {
        if (issue && typeof issue === 'object') {
          const record = issue as { code?: unknown; message?: unknown };
          const code = typeof record.code === 'string' ? record.code : 'unknown_issue';
          const message = typeof record.message === 'string' ? ` (${record.message})` : '';
          return `${code}${message}`;
        }
        return String(issue);
      })
      .join('; ');
  }
  return errorMessage(err);
}

/**
 * Publishes any missing builtin workflow versions and creates any missing
 * builtin schedules. Idempotent: returns only the assets created by THIS call.
 * Throws on validation failures (broken templates never silently skip) and on
 * unexpected store errors; concurrent-creation conflicts are re-checked and
 * skipped. Never modifies an already-published version or an existing
 * schedule (operator settings such as `enabled` are preserved verbatim).
 */
export async function ensureOpsBuiltinAssets(
  deps: EnsureOpsBuiltinAssetsDeps,
): Promise<EnsureOpsBuiltinAssetsResult> {
  const log = deps.logger ?? (() => {});
  const dispatcher = deps.dispatcher;
  const definitions = deps.definitions ?? OPS_WORKFLOW_DEFINITIONS;
  const publishedWorkflowIds: string[] = [];

  for (const rawDef of definitions) {
    const workflowId =
      rawDef && typeof rawDef === 'object' && typeof (rawDef as { workflowId?: unknown })['workflowId'] === 'string'
        ? (rawDef as { workflowId: string }).workflowId
        : null;
    if (!workflowId) {
      throw new Error('ops builtin asset definition is missing a string workflowId');
    }

    if (dispatcher.getWorkflowVersion(workflowId, OPS_BUILTIN_WORKFLOW_VERSION)) {
      log(`[ops-bootstrap] workflow ${workflowId}@${OPS_BUILTIN_WORKFLOW_VERSION} already present; skipping`);
      continue;
    }
    const existingVersions = dispatcher.listWorkflowVersions(workflowId);
    if (existingVersions.some((version) => version.state === 'published')) {
      log(`[ops-bootstrap] workflow ${workflowId} already has a published version; skipping`);
      continue;
    }

    dispatcher.createWorkflowDraft(rawDef, OPS_BUILTIN_WORKFLOW_VERSION, { actor: BOOTSTRAP_ACTOR });
    try {
      dispatcher.validateWorkflowVersion(workflowId, OPS_BUILTIN_WORKFLOW_VERSION, { actor: BOOTSTRAP_ACTOR });
    } catch (err) {
      // Loud failure contract: surface every validation code/message so a
      // broken template can never be silently skipped, and do not leave a
      // half-created draft in the catalog.
      try {
        dispatcher.deleteWorkflowVersion(workflowId, OPS_BUILTIN_WORKFLOW_VERSION, { actor: BOOTSTRAP_ACTOR });
      } catch {
        // Best-effort cleanup only.
      }
      throw new Error(
        `ops builtin workflow '${workflowId}' failed validation: ${validationIssueDetail(err)}`,
      );
    }

    try {
      dispatcher.publishWorkflowVersion(workflowId, OPS_BUILTIN_WORKFLOW_VERSION, {
        allowBreakingUpgrade: false,
        actor: BOOTSTRAP_ACTOR,
      });
    } catch (err) {
      if (isAlreadyExistsConflict(err) && dispatcher.getWorkflowVersion(workflowId, OPS_BUILTIN_WORKFLOW_VERSION)) {
        log(`[ops-bootstrap] workflow ${workflowId}@${OPS_BUILTIN_WORKFLOW_VERSION} published concurrently; skipping`);
        continue;
      }
      throw err;
    }
    publishedWorkflowIds.push(workflowId);
    log(`[ops-bootstrap] published ${workflowId}@${OPS_BUILTIN_WORKFLOW_VERSION}`);
  }

  const existingSchedules = dispatcher.listSchedules({ limit: 500 });
  const seenScheduleKeys = new Set(
    existingSchedules.flatMap((existing) => [existing.scheduleId, `name:${existing.name}`]),
  );
  const createdScheduleIds: string[] = [];

  for (const schedule of OPS_BUILTIN_SCHEDULES) {
    if (seenScheduleKeys.has(schedule.scheduleId) || seenScheduleKeys.has(`name:${schedule.name}`)) {
      log(`[ops-bootstrap] schedule ${schedule.scheduleId} already present; skipping`);
      continue;
    }
    try {
      dispatcher.createSchedule({ ...schedule }, undefined);
    } catch (err) {
      if (isAlreadyExistsConflict(err) && dispatcher.getSchedule(schedule.scheduleId)) {
        log(`[ops-bootstrap] schedule ${schedule.scheduleId} created concurrently; skipping`);
        continue;
      }
      throw err;
    }
    seenScheduleKeys.add(schedule.scheduleId);
    seenScheduleKeys.add(`name:${schedule.name}`);
    createdScheduleIds.push(schedule.scheduleId);
    log(`[ops-bootstrap] created schedule ${schedule.scheduleId} (${schedule.name})`);
  }

  return { publishedWorkflowIds, createdScheduleIds };
}
