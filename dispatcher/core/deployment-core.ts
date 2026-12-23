import { randomUUID } from 'node:crypto';
import type { DeploymentProfileV1 } from './deployment-profile.js';
import {
  selectDeploymentPlatformAdapter,
  type DeploymentPlatformAdapter,
  type PlatformArtifactMetadata,
} from './deployment-adapters.js';
import type {
  DeploymentTransportProvider,
  DeploymentTransportResult,
  TrustedDeploymentTransportBinding,
} from './deployment-transport.js';
import type { NodeCapabilitySnapshotV1 } from './node-capabilities.js';

export type DeploymentAuditStage =
  | 'preflight_started'
  | 'preflight_succeeded'
  | 'preflight_failed'
  | 'stage_started'
  | 'stage_succeeded'
  | 'activate_started'
  | 'activate_succeeded'
  | 'health_verified'
  | 'rollback_started'
  | 'rollback_succeeded'
  | 'rollback_failed'
  | 'deploy_succeeded'
  | 'deploy_failed';

export interface DeploymentAuditRecord {
  audit_id: string;
  timestamp: string;
  node_id: string;
  release_id: string;
  version: string;
  expected_commit: string;
  adapter: DeploymentProfileV1['adapter'];
  stage: DeploymentAuditStage;
  ok: boolean;
  reason_code?: string;
  observed_commit?: string;
  health?: 'healthy' | 'unhealthy' | 'unknown';
}

export interface DeploymentCoreTarget {
  profile: DeploymentProfileV1;
  binding: TrustedDeploymentTransportBinding;
  provider: DeploymentTransportProvider;
  capabilitySnapshot?: NodeCapabilitySnapshotV1 | null;
}

export interface DeploymentCoreReleaseSpec {
  releaseId: string;
  artifactRef: string;
  manifestSha256: string;
  artifact: PlatformArtifactMetadata;
}

export interface DeploymentCoreOutcome {
  ok: boolean;
  node_id: string;
  release_id: string;
  version: string;
  expected_commit: string;
  observed_commit?: string;
  health?: 'healthy' | 'unhealthy' | 'unknown';
  adapter: DeploymentProfileV1['adapter'];
  rollback_attempted: boolean;
  rollback_verified: boolean;
  audit: DeploymentAuditRecord[];
  error_code?: string;
}

export interface DeploymentLockLease {
  release(): Promise<void>;
}

export interface DeploymentLockAcquirer {
  acquire(nodeId: string, ownerRunId: string): Promise<DeploymentLockLease>;
}

const FULL_COMMIT_HEX_RE = /^[a-f0-9]{40}$/i;

function isExactCommitMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = typeof a === 'string' ? a.trim().toLowerCase() : '';
  const right = typeof b === 'string' ? b.trim().toLowerCase() : '';
  return FULL_COMMIT_HEX_RE.test(left) && FULL_COMMIT_HEX_RE.test(right) && left === right;
}

function assertAccepted(result: DeploymentTransportResult, releaseId: string, stage: string): void {
  if (!result.accepted || result.release_id !== releaseId) {
    throw new Error(`transport_${stage}_rejected`);
  }
}

/**
 * Unified, platform-agnostic Deployment Core lifecycle (P13.8.3).
 *
 * Enforces the canonical deployment sequence across every transport provider
 * and platform adapter:
 *   lock -> adapter compatibility -> preflight -> stage -> activate ->
 *   exact health/commit check -> mandatory automatic rollback on failure ->
 *   secret-safe audit trail.
 */
export class DeploymentCore {
  private readonly lockManager?: DeploymentLockAcquirer;
  private readonly adapters?: readonly DeploymentPlatformAdapter[];
  private readonly onAudit?: (record: DeploymentAuditRecord) => void;

  constructor(options: {
    lockManager?: DeploymentLockAcquirer;
    adapters?: readonly DeploymentPlatformAdapter[];
    onAudit?: (record: DeploymentAuditRecord) => void;
  } = {}) {
    this.lockManager = options.lockManager;
    this.adapters = options.adapters;
    this.onAudit = options.onAudit;
  }

  private emit(
    audit: DeploymentAuditRecord[],
    target: DeploymentCoreTarget,
    release: DeploymentCoreReleaseSpec,
    stage: DeploymentAuditStage,
    ok: boolean,
    extra: Partial<Pick<DeploymentAuditRecord, 'reason_code' | 'observed_commit' | 'health'>> = {},
  ): void {
    const record: DeploymentAuditRecord = {
      audit_id: `daud_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      node_id: target.profile.node_id,
      release_id: release.releaseId,
      version: release.artifact.version,
      expected_commit: release.artifact.gitCommit,
      adapter: target.profile.adapter,
      stage,
      ok,
      ...extra,
    };
    audit.push(record);
    try {
      this.onAudit?.(record);
    } catch {
      // Audit sink failures must never disrupt deployment safety/rollback.
    }
  }

  public async preflight(
    target: DeploymentCoreTarget,
    release: DeploymentCoreReleaseSpec,
  ): Promise<{ ok: true; adapter: DeploymentProfileV1['adapter']; audit: DeploymentAuditRecord[] }> {
    const audit: DeploymentAuditRecord[] = [];
    const adapter = selectDeploymentPlatformAdapter(target.profile, {
      artifact: release.artifact,
      capabilitySnapshot: target.capabilitySnapshot,
      adapters: this.adapters,
    });
    adapter.buildInstallPlan(target.profile, release.artifact);
    this.emit(audit, target, release, 'preflight_started', true);
    try {
      const res = await target.provider.execute(target.binding, target.profile, {
        kind: 'preflight',
        release_id: release.releaseId,
        manifest_sha256: release.manifestSha256,
      });
      assertAccepted(res, release.releaseId, 'preflight');
      this.emit(audit, target, release, 'preflight_succeeded', true);
      return { ok: true, adapter: adapter.id, audit };
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 80) : 'preflight_failed';
      this.emit(audit, target, release, 'preflight_failed', false, { reason_code: code });
      throw error;
    }
  }

  public async deployRelease(
    target: DeploymentCoreTarget,
    release: DeploymentCoreReleaseSpec,
    options: {
      runId?: string;
      skipPreflight?: boolean;
      allowDowngrade?: boolean;
      previousVersion?: string | null;
      previousCommit?: string | null;
      waitForPostActivate?: () => Promise<void>;
      waitForPostRollback?: (context: {
        previousVersion?: string | null;
        previousCommit?: string | null;
        failedReleaseId: string;
        failedCommit: string;
      }) => Promise<{
        verified: boolean;
        observedCommit?: string;
        health?: 'healthy' | 'unhealthy' | 'unknown';
      }>;
      allowReleaseIdHealthMatch?: boolean;
    } = {},
  ): Promise<DeploymentCoreOutcome> {
    const audit: DeploymentAuditRecord[] = [];
    const adapter = selectDeploymentPlatformAdapter(target.profile, {
      artifact: release.artifact,
      capabilitySnapshot: target.capabilitySnapshot,
      adapters: this.adapters,
    });
    adapter.buildInstallPlan(target.profile, release.artifact);

    const lease = this.lockManager
      ? await this.lockManager.acquire(target.profile.node_id, options.runId ?? release.releaseId)
      : null;

    let stageAttempted = false;
    let rollbackAttempted = false;
    let rollbackVerified = false;
    try {
      if (!options.skipPreflight) {
        this.emit(audit, target, release, 'preflight_started', true);
        const pre = await target.provider.execute(target.binding, target.profile, {
          kind: 'preflight',
          release_id: release.releaseId,
          manifest_sha256: release.manifestSha256,
        });
        assertAccepted(pre, release.releaseId, 'preflight');
        this.emit(audit, target, release, 'preflight_succeeded', true);
      }

      stageAttempted = true;
      this.emit(audit, target, release, 'stage_started', true);
      const staged = await target.provider.execute(target.binding, target.profile, {
        kind: 'stage_release',
        release_id: release.releaseId,
        artifact_ref: release.artifactRef,
        manifest_sha256: release.manifestSha256,
      });
      assertAccepted(staged, release.releaseId, 'stage_release');
      this.emit(audit, target, release, 'stage_succeeded', true);

      this.emit(audit, target, release, 'activate_started', true);
      const activated = await target.provider.execute(target.binding, target.profile, {
        kind: 'activate_release',
        release_id: release.releaseId,
        expected_commit: release.artifact.gitCommit,
        ...(options.allowDowngrade ? { allow_downgrade: true } : {}),
      });
      assertAccepted(activated, release.releaseId, 'activate_release');
      this.emit(audit, target, release, 'activate_succeeded', true);

      if (options.waitForPostActivate) {
        await options.waitForPostActivate();
      }

      const health = await target.provider.execute(target.binding, target.profile, {
        kind: 'health_check',
        release_id: release.releaseId,
        expected_commit: release.artifact.gitCommit,
      });
      assertAccepted(health, release.releaseId, 'health_check');
      const commitMatches = isExactCommitMatch(health.evidence?.observed_commit, release.artifact.gitCommit);
      const releaseIdMatches =
        options.allowReleaseIdHealthMatch === true &&
        health.evidence?.health === 'healthy' &&
        health.evidence?.detail_code === 'healthy';
      if (health.evidence?.health !== 'healthy' || (!commitMatches && !releaseIdMatches)) {
        throw new Error('health_commit_mismatch');
      }
      this.emit(audit, target, release, 'health_verified', true, {
        health: health.evidence.health,
        observed_commit: health.evidence.observed_commit,
      });
      this.emit(audit, target, release, 'deploy_succeeded', true, {
        health: 'healthy',
        observed_commit: health.evidence.observed_commit,
      });

      return {
        ok: true,
        node_id: target.profile.node_id,
        release_id: release.releaseId,
        version: release.artifact.version,
        expected_commit: release.artifact.gitCommit,
        observed_commit: health.evidence.observed_commit,
        health: 'healthy',
        adapter: adapter.id,
        rollback_attempted: false,
        rollback_verified: false,
        audit,
      };
    } catch (error) {
      const errorCode = error instanceof Error ? error.message.slice(0, 80) : 'deployment_failed';
      let observedAfterRollback: string | undefined;
      let healthAfterRollback: 'healthy' | 'unhealthy' | 'unknown' | undefined;
      if (stageAttempted) {
        rollbackAttempted = true;
        this.emit(audit, target, release, 'rollback_started', false, { reason_code: errorCode });
        try {
          const rollback = await target.provider.execute(target.binding, target.profile, {
            kind: 'rollback',
            release_id: release.releaseId,
          });
          if (rollback.accepted && rollback.release_id === release.releaseId) {
            if (options.waitForPostRollback) {
              const postRollback = await options.waitForPostRollback({
                previousVersion: options.previousVersion,
                previousCommit: options.previousCommit,
                failedReleaseId: release.releaseId,
                failedCommit: release.artifact.gitCommit,
              });
              rollbackVerified = postRollback.verified === true;
              observedAfterRollback = postRollback.observedCommit ?? rollback.evidence?.observed_commit;
              healthAfterRollback = postRollback.health ?? (rollbackVerified ? 'healthy' : 'unhealthy');
            } else {
              const detailCode = rollback.evidence?.detail_code;
              const rbHealth = rollback.evidence?.health;
              const rbCommit = rollback.evidence?.observed_commit;
              observedAfterRollback = rbCommit;
              healthAfterRollback = rbHealth;
              const hasFullRbCommit = typeof rbCommit === 'string' && FULL_COMMIT_HEX_RE.test(rbCommit.trim());
              const matchesExpectedPrevious = options.previousCommit && FULL_COMMIT_HEX_RE.test(options.previousCommit.trim())
                ? isExactCommitMatch(rbCommit, options.previousCommit)
                : hasFullRbCommit && !isExactCommitMatch(rbCommit, release.artifact.gitCommit);
              rollbackVerified =
                rbHealth === 'healthy' &&
                detailCode !== 'rollback_scheduled' &&
                matchesExpectedPrevious;
            }

            if (rollbackVerified) {
              this.emit(audit, target, release, 'rollback_succeeded', true, {
                ...(healthAfterRollback ? { health: healthAfterRollback } : {}),
                ...(observedAfterRollback ? { observed_commit: observedAfterRollback } : {}),
              });
            } else {
              const failReason =
                rollback.evidence?.detail_code === 'rollback_scheduled' && !options.waitForPostRollback
                  ? 'rollback_unverified_pending_restart'
                  : 'rollback_verification_failed';
              this.emit(audit, target, release, 'rollback_failed', false, {
                reason_code: failReason,
                ...(healthAfterRollback ? { health: healthAfterRollback } : {}),
                ...(observedAfterRollback ? { observed_commit: observedAfterRollback } : {}),
              });
            }
          } else {
            this.emit(audit, target, release, 'rollback_failed', false, { reason_code: 'rollback_rejected' });
          }
        } catch {
          this.emit(audit, target, release, 'rollback_failed', false, { reason_code: 'rollback_transport_error' });
        }
      }
      this.emit(audit, target, release, 'deploy_failed', false, { reason_code: errorCode });
      return {
        ok: false,
        node_id: target.profile.node_id,
        release_id: release.releaseId,
        version: release.artifact.version,
        expected_commit: release.artifact.gitCommit,
        ...(observedAfterRollback ? { observed_commit: observedAfterRollback } : {}),
        ...(healthAfterRollback ? { health: healthAfterRollback } : {}),
        adapter: adapter.id,
        rollback_attempted: rollbackAttempted,
        rollback_verified: rollbackVerified,
        audit,
        error_code: errorCode,
      };
    } finally {
      await lease?.release().catch(() => undefined);
    }
  }
}
