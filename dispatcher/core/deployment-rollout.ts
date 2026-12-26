import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DeploymentProfileV1 } from './deployment-profile.js';
import type {
  DeploymentCore,
  DeploymentCoreOutcome,
  DeploymentCoreReleaseSpec,
  DeploymentCoreTarget,
  DeploymentLockAcquirer,
  DeploymentLockLease,
} from './deployment-core.js';

export interface DeploymentLockRecord {
  node_id: string;
  owner_run_id: string;
  pid: number;
  acquired_at: string;
  expires_at: string;
}

export interface StaleLockDiagnosis {
  locked: boolean;
  stale: boolean;
  reason: 'unlocked' | 'active' | 'expired' | 'corrupt' | 'dead_owner';
  record?: DeploymentLockRecord;
}

const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string })?.code !== 'ESRCH';
  }
}

/**
 * Per-node atomic deployment mutex lock manager with stale-lock diagnosis & safe recovery (P13.8.7).
 */
export class DeploymentLockManager implements DeploymentLockAcquirer {
  public readonly locksDir: string;
  private readonly defaultTtlMs: number;

  constructor(locksDir: string, options: { defaultTtlMs?: number } = {}) {
    this.locksDir = path.resolve(locksDir);
    this.defaultTtlMs = options.defaultTtlMs ?? 15 * 60 * 1000;
  }

  private lockPathFor(nodeId: string): string {
    if (!NODE_ID_RE.test(nodeId)) throw new Error(`Invalid lock node_id: '${nodeId}'`);
    return path.join(this.locksDir, `${nodeId}.lock`);
  }

  public async acquire(
    nodeId: string,
    ownerRunId: string,
    options: { ttlMs?: number; nowMs?: number } = {},
  ): Promise<DeploymentLockLease> {
    const filePath = this.lockPathFor(nodeId);
    await fsp.mkdir(this.locksDir, { recursive: true, mode: 0o700 });
    const now = options.nowMs ?? Date.now();
    const ttl = Math.max(1000, options.ttlMs ?? this.defaultTtlMs);
    const record: DeploymentLockRecord = {
      node_id: nodeId,
      owner_run_id: ownerRunId,
      pid: process.pid,
      acquired_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttl).toISOString(),
    };
    try {
      await fsp.writeFile(filePath, JSON.stringify(record, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'EEXIST') {
        const diagnosis = this.diagnoseLock(nodeId, now);
        if (diagnosis.locked && diagnosis.stale) {
          await this.recoverStaleLock(nodeId, { nowMs: now }).catch(() => undefined);
          try {
            await fsp.writeFile(filePath, JSON.stringify(record, null, 2) + '\n', {
              encoding: 'utf8',
              mode: 0o600,
              flag: 'wx',
            });
          } catch (retryError) {
            if ((retryError as { code?: string })?.code === 'EEXIST') {
              throw new Error(`node_deploy_locked: '${nodeId}' already has an active deployment lock`);
            }
            throw retryError;
          }
        } else {
          throw new Error(`node_deploy_locked: '${nodeId}' already has an active deployment lock`);
        }
      } else {
        throw error;
      }
    }

    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(await fsp.readFile(filePath, 'utf8')) as Partial<DeploymentLockRecord>;
          if (current.owner_run_id === ownerRunId) {
            await fsp.rm(filePath, { force: true });
          }
        } catch {
          // Already removed or replaced
        }
      },
    };
  }

  public diagnoseLock(nodeId: string, nowMs = Date.now()): StaleLockDiagnosis {
    const filePath = this.lockPathFor(nodeId);
    if (!fs.existsSync(filePath)) {
      return { locked: false, stale: false, reason: 'unlocked' };
    }
    try {
      const record = JSON.parse(fs.readFileSync(filePath, 'utf8')) as DeploymentLockRecord;
      const exp = Date.parse(record.expires_at);
      if (!Number.isFinite(exp)) {
        return { locked: true, stale: true, reason: 'corrupt', record };
      }
      if (exp <= nowMs) {
        return { locked: true, stale: true, reason: 'expired', record };
      }
      if (!isPidAlive(record.pid)) {
        return { locked: true, stale: true, reason: 'dead_owner', record };
      }
      return { locked: true, stale: false, reason: 'active', record };
    } catch {
      return { locked: true, stale: true, reason: 'corrupt' };
    }
  }

  public async recoverStaleLock(
    nodeId: string,
    options: { nowMs?: number } = {},
  ): Promise<{ recovered: boolean; diagnosis: StaleLockDiagnosis }> {
    const diagnosis = this.diagnoseLock(nodeId, options.nowMs);
    if (!diagnosis.locked) {
      return { recovered: false, diagnosis };
    }
    if (!diagnosis.stale) {
      throw new Error(`Refusing to clear active non-stale deployment lock on '${nodeId}'`);
    }
    await fsp.rm(this.lockPathFor(nodeId), { force: true });
    return { recovered: true, diagnosis };
  }
}

export type ReleaseChannel = DeploymentProfileV1['channel'];

export interface RolloutNodeReport {
  node_id: string;
  phase: 'canary' | 'batch';
  channel: ReleaseChannel;
  status: 'succeeded' | 'failed' | 'skipped_fail_stop' | 'channel_mismatch';
  version: string;
  expected_commit: string;
  observed_commit?: string;
  rollback_attempted?: boolean;
  rollback_verified?: boolean;
  error_code?: string;
}

export interface RolloutExecutionReport {
  ok: boolean;
  channel: ReleaseChannel;
  release_id: string;
  version: string;
  expected_commit: string;
  canary_node_id: string | null;
  halted_on_failure: boolean;
  succeeded_count: number;
  failed_count: number;
  skipped_count: number;
  nodes: RolloutNodeReport[];
}

/**
 * Channel-aware Canary & Bounded-Batch Rollout Controller with Automatic Fail-Stop (P13.8.7).
 */
export class DeploymentRolloutController {
  private readonly core: DeploymentCore;

  constructor(core: DeploymentCore) {
    this.core = core;
  }

  public async executeRollout(params: {
    channel: ReleaseChannel;
    release: DeploymentCoreReleaseSpec;
    targets: readonly DeploymentCoreTarget[];
    canaryNodeId?: string;
    batchSize?: number;
    runIdPrefix?: string;
    getDeployOptions?: (target: DeploymentCoreTarget) => Parameters<DeploymentCore['deployRelease']>[2];
  }): Promise<RolloutExecutionReport> {
    if (params.targets.length === 0) {
      throw new Error('Rollout requires at least one authorized target');
    }
    const batchSize = Math.min(Math.max(Math.floor(params.batchSize ?? 1), 1), 4);
    const reports: RolloutNodeReport[] = [];

    // Fail closed if any target does not subscribe to the requested release channel
    const mismatched = params.targets.filter((t) => t.profile.channel !== params.channel);
    if (mismatched.length > 0) {
      for (const target of params.targets) {
        reports.push({
          node_id: target.profile.node_id,
          phase: 'canary',
          channel: target.profile.channel,
          status: target.profile.channel === params.channel ? 'skipped_fail_stop' : 'channel_mismatch',
          version: params.release.artifact.version,
          expected_commit: params.release.artifact.gitCommit,
          ...(target.profile.channel !== params.channel
            ? { error_code: `channel_mismatch:expected_${params.channel}_got_${target.profile.channel}` }
            : {}),
        });
      }
      return {
        ok: false,
        channel: params.channel,
        release_id: params.release.releaseId,
        version: params.release.artifact.version,
        expected_commit: params.release.artifact.gitCommit,
        canary_node_id: null,
        halted_on_failure: true,
        succeeded_count: 0,
        failed_count: mismatched.length,
        skipped_count: params.targets.length - mismatched.length,
        nodes: reports,
      };
    }

    const canaryTarget = params.canaryNodeId
      ? params.targets.find((t) => t.profile.node_id === params.canaryNodeId)
      : params.targets[0];
    if (!canaryTarget) {
      throw new Error(`Canary node '${params.canaryNodeId}' is not in the authorized target list`);
    }
    const remainingTargets = params.targets.filter((t) => t.profile.node_id !== canaryTarget.profile.node_id);

    const toReport = (phase: 'canary' | 'batch', target: DeploymentCoreTarget, outcome: DeploymentCoreOutcome): RolloutNodeReport => ({
      node_id: target.profile.node_id,
      phase,
      channel: target.profile.channel,
      status: outcome.ok ? 'succeeded' : 'failed',
      version: outcome.version,
      expected_commit: outcome.expected_commit,
      ...(outcome.observed_commit ? { observed_commit: outcome.observed_commit } : {}),
      rollback_attempted: outcome.rollback_attempted,
      rollback_verified: outcome.rollback_verified,
      ...(outcome.error_code ? { error_code: outcome.error_code } : {}),
    });

    // Stage 1: Single-node Canary
    const canaryExtra = params.getDeployOptions?.(canaryTarget) ?? {};
    const canaryOutcome = await this.core.deployRelease(canaryTarget, params.release, {
      ...canaryExtra,
      runId: `${params.runIdPrefix ?? params.release.releaseId}:canary:${canaryTarget.profile.node_id}`,
    });
    reports.push(toReport('canary', canaryTarget, canaryOutcome));

    let haltedOnFailure = !canaryOutcome.ok;
    if (haltedOnFailure) {
      for (const skipped of remainingTargets) {
        reports.push({
          node_id: skipped.profile.node_id,
          phase: 'batch',
          channel: skipped.profile.channel,
          status: 'skipped_fail_stop',
          version: params.release.artifact.version,
          expected_commit: params.release.artifact.gitCommit,
          error_code: 'halted_after_canary_failure',
        });
      }
    } else {
      // Stage 2: Serial or bounded-batch rollout with automatic fail-stop between batches
      for (let i = 0; i < remainingTargets.length; i += batchSize) {
        const batch = remainingTargets.slice(i, i + batchSize);
        if (haltedOnFailure) {
          for (const skipped of batch) {
            reports.push({
              node_id: skipped.profile.node_id,
              phase: 'batch',
              channel: skipped.profile.channel,
              status: 'skipped_fail_stop',
              version: params.release.artifact.version,
              expected_commit: params.release.artifact.gitCommit,
              error_code: 'halted_after_batch_failure',
            });
          }
          continue;
        }
        const batchOutcomes = await Promise.all(
          batch.map((target) => {
            const extra = params.getDeployOptions?.(target) ?? {};
            return this.core.deployRelease(target, params.release, {
              ...extra,
              runId: `${params.runIdPrefix ?? params.release.releaseId}:batch:${target.profile.node_id}`,
            });
          }),
        );
        for (let j = 0; j < batch.length; j += 1) {
          const outcome = batchOutcomes[j]!;
          reports.push(toReport('batch', batch[j]!, outcome));
          if (!outcome.ok) haltedOnFailure = true;
        }
      }
    }

    const succeededCount = reports.filter((r) => r.status === 'succeeded').length;
    const failedCount = reports.filter((r) => r.status === 'failed' || r.status === 'channel_mismatch').length;
    const skippedCount = reports.filter((r) => r.status === 'skipped_fail_stop').length;

    return {
      ok: failedCount === 0 && skippedCount === 0,
      channel: params.channel,
      release_id: params.release.releaseId,
      version: params.release.artifact.version,
      expected_commit: params.release.artifact.gitCommit,
      canary_node_id: canaryTarget.profile.node_id,
      halted_on_failure: haltedOnFailure,
      succeeded_count: succeededCount,
      failed_count: failedCount,
      skipped_count: skippedCount,
      nodes: reports,
    };
  }
}
