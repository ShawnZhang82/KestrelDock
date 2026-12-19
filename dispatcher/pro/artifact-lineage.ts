import { isValidTenantId } from '../core/tenant-scope.js';
import type { DataPolicy, NodeTrustZone } from '../core/types.js';

export const ARTIFACT_LINEAGE_SCHEMA_VERSION = 1 as const;

export const ARTIFACT_ROLES = ['input', 'intermediate', 'deliverable'] as const;
export type ArtifactRole = (typeof ARTIFACT_ROLES)[number];

export const ARTIFACT_RETENTION_CLASSES = [
  'ephemeral',
  'standard',
  'deliverable',
  'compliance',
] as const;
export type ArtifactRetentionClass = (typeof ARTIFACT_RETENTION_CLASSES)[number];

export interface ArtifactProducerV1 {
  readonly nodeId: string;
  readonly agentId?: string;
  readonly agentVersion?: string;
  readonly workerToolName?: string;
  readonly workerToolVersion?: string;
}

export interface ArtifactRecordV1 {
  readonly schemaVersion: typeof ARTIFACT_LINEAGE_SCHEMA_VERSION;
  readonly artifactId: string;
  readonly role: ArtifactRole;
  readonly uri: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly producer: Readonly<ArtifactProducerV1>;
  readonly workflowId: string;
  readonly runId: string;
  readonly stageId: string;
  readonly version: number;
  readonly retentionClass: ArtifactRetentionClass;
  readonly tenantId: string;
  readonly workspaceId?: string;
  readonly dataPolicy: DataPolicy;
  readonly trustZone: NodeTrustZone;
  readonly strictLocalOnly?: boolean;
  readonly parentArtifactIds: readonly string[];
  readonly validationEvidenceIds: readonly string[];
  readonly createdAt: string;
}

export interface ArtifactHandoffReferenceV1 {
  readonly artifactId: string;
  readonly uri: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly producerNodeId: string;
  readonly version: number;
}

export interface ArtifactTransferRequestV1 {
  artifactId: string;
  consumerNodeId: string;
  consumerTrustZone: NodeTrustZone;
  consumerTenantId: string;
  consumerWorkspaceId?: string;
  consumerAuthorized: boolean;
  expectedSha256?: string;
  nowIso?: string;
}

export interface ArtifactTransferAuthorizationV1 {
  readonly allowed: boolean;
  readonly reasonCode: string;
  readonly message: string;
  readonly crossNode: boolean;
  readonly handoffRef?: ArtifactHandoffReferenceV1;
  readonly evaluatedAt: string;
}

export interface ArtifactLineageTraceV1 {
  readonly targetArtifactId: string;
  readonly rootInputArtifactIds: readonly string[];
  readonly orderedChain: readonly ArtifactRecordV1[];
  readonly producingNodes: readonly string[];
  readonly producerVersions: readonly string[];
  readonly validationEvidenceIds: readonly string[];
}

export interface ArtifactRetentionPolicyV1 {
  approvedPolicyId: string;
  ttlMsByClass: Readonly<Record<ArtifactRetentionClass, number>>;
  allowComplianceCleanup?: boolean;
}

export interface ArtifactRetentionDecisionV1 {
  readonly artifactId: string;
  readonly eligibleForCleanup: boolean;
  readonly reasonCode: string;
  readonly expiresAt?: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/i;
const CLOUD_ZONES: ReadonlySet<NodeTrustZone> = new Set(['public_cloud']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export class ArtifactLineageCatalog {
  private readonly records = new Map<string, ArtifactRecordV1>();

  registerArtifact(input: Omit<ArtifactRecordV1, 'schemaVersion'>): ArtifactRecordV1 {
    if (!isNonEmptyString(input.artifactId)) {
      throw new Error('artifactId must be a non-empty string.');
    }
    if (this.records.has(input.artifactId)) {
      throw new Error(`Artifact '${input.artifactId}' is already registered.`);
    }
    if (!ARTIFACT_ROLES.includes(input.role)) {
      throw new Error(`Unsupported artifact role '${String(input.role)}'.`);
    }
    if (!ARTIFACT_RETENTION_CLASSES.includes(input.retentionClass)) {
      throw new Error(`Unsupported retentionClass '${String(input.retentionClass)}'.`);
    }
    if (!isNonEmptyString(input.uri) || !SHA256_RE.test(input.sha256)) {
      throw new Error(`Artifact '${input.artifactId}' requires a valid uri and 64-hex sha256.`);
    }
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 0) {
      throw new Error(`Artifact '${input.artifactId}' sizeBytes must be a non-negative integer.`);
    }
    if (!isValidTenantId(input.tenantId)) {
      throw new Error(`Artifact '${input.artifactId}' has invalid tenantId '${input.tenantId}'.`);
    }
    if (!isNonEmptyString(input.producer?.nodeId)) {
      throw new Error(`Artifact '${input.artifactId}' requires producer.nodeId.`);
    }

    for (const parentId of input.parentArtifactIds) {
      const parent = this.records.get(parentId);
      if (!parent) {
        throw new Error(
          `Artifact '${input.artifactId}' references unknown parent artifact '${parentId}'.`,
        );
      }
      if (parent.tenantId !== input.tenantId) {
        throw new Error(
          `Cross-tenant lineage blocked: parent '${parentId}' belongs to a different tenant.`,
        );
      }
    }

    const frozen: ArtifactRecordV1 = Object.freeze({
      schemaVersion: ARTIFACT_LINEAGE_SCHEMA_VERSION,
      ...input,
      producer: Object.freeze({ ...input.producer }),
      parentArtifactIds: Object.freeze([...input.parentArtifactIds]),
      validationEvidenceIds: Object.freeze([...input.validationEvidenceIds]),
    });

    this.records.set(frozen.artifactId, frozen);
    return frozen;
  }

  getArtifact(artifactId: string): ArtifactRecordV1 | null {
    return this.records.get(artifactId) ?? null;
  }

  authorizeArtifactTransfer(request: ArtifactTransferRequestV1): ArtifactTransferAuthorizationV1 {
    const evaluatedAt = request.nowIso ?? new Date().toISOString();
    const record = this.records.get(request.artifactId);
    if (!record) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'artifact_not_found',
        message: `Artifact '${request.artifactId}' not found in catalog.`,
        crossNode: false,
        evaluatedAt,
      });
    }

    const crossNode = record.producer.nodeId !== request.consumerNodeId;

    if (!request.consumerAuthorized) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'consumer_unauthorized',
        message: `Consumer node '${request.consumerNodeId}' is not authorized to retrieve '${record.artifactId}'.`,
        crossNode,
        evaluatedAt,
      });
    }

    if (record.tenantId !== request.consumerTenantId) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'tenant_isolation_violation',
        message: `Cross-tenant artifact access blocked for '${record.artifactId}'.`,
        crossNode,
        evaluatedAt,
      });
    }

    if (record.workspaceId && record.workspaceId !== request.consumerWorkspaceId) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'workspace_isolation_violation',
        message: `Workspace mismatch for artifact '${record.artifactId}'.`,
        crossNode,
        evaluatedAt,
      });
    }

    if (crossNode && record.strictLocalOnly) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'strict_local_artifact_transfer_blocked',
        message: `Artifact '${record.artifactId}' is strict-local to '${record.producer.nodeId}' and cannot leave its origin node.`,
        crossNode,
        evaluatedAt,
      });
    }

    if (record.dataPolicy === 'local_only' && CLOUD_ZONES.has(request.consumerTrustZone)) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'local_only_cloud_transfer_blocked',
        message: `Artifact '${record.artifactId}' has local_only dataPolicy and cannot transfer to trust zone '${request.consumerTrustZone}'.`,
        crossNode,
        evaluatedAt,
      });
    }

    if (
      request.expectedSha256 &&
      request.expectedSha256.toLowerCase() !== record.sha256.toLowerCase()
    ) {
      return Object.freeze({
        allowed: false,
        reasonCode: 'artifact_checksum_mismatch',
        message: `Checksum verification failed for artifact '${record.artifactId}'.`,
        crossNode,
        evaluatedAt,
      });
    }

    const handoffRef: ArtifactHandoffReferenceV1 = Object.freeze({
      artifactId: record.artifactId,
      uri: record.uri,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      mimeType: record.mimeType,
      producerNodeId: record.producer.nodeId,
      version: record.version,
    });

    return Object.freeze({
      allowed: true,
      reasonCode: crossNode ? 'cross_node_handoff_authorized' : 'local_handoff_authorized',
      message: `Artifact '${record.artifactId}' handoff authorized to '${request.consumerNodeId}'.`,
      crossNode,
      handoffRef,
      evaluatedAt,
    });
  }

  traceArtifactLineage(artifactId: string): ArtifactLineageTraceV1 {
    const target = this.records.get(artifactId);
    if (!target) {
      throw new Error(`Cannot trace lineage for unknown artifact '${artifactId}'.`);
    }

    const visited = new Set<string>();
    const ordered: ArtifactRecordV1[] = [];
    const rootInputs: string[] = [];
    const nodes = new Set<string>();
    const producerVersions = new Set<string>();
    const evidenceIds = new Set<string>();

    const dfs = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const rec = this.records.get(id);
      if (!rec) return;
      for (const parentId of rec.parentArtifactIds) {
        dfs(parentId);
      }
      ordered.push(rec);
      if (rec.parentArtifactIds.length === 0) {
        rootInputs.push(rec.artifactId);
      }
      nodes.add(rec.producer.nodeId);
      if (rec.producer.agentId) {
        producerVersions.add(
          `${rec.producer.agentId}@${rec.producer.agentVersion ?? 'unpinned'}`,
        );
      }
      if (rec.producer.workerToolName) {
        producerVersions.add(
          `${rec.producer.workerToolName}@${rec.producer.workerToolVersion ?? 'unpinned'}`,
        );
      }
      for (const evId of rec.validationEvidenceIds) {
        evidenceIds.add(evId);
      }
    };

    dfs(artifactId);

    return Object.freeze({
      targetArtifactId: artifactId,
      rootInputArtifactIds: Object.freeze([...rootInputs]),
      orderedChain: Object.freeze(ordered),
      producingNodes: Object.freeze([...nodes]),
      producerVersions: Object.freeze([...producerVersions]),
      validationEvidenceIds: Object.freeze([...evidenceIds]),
    });
  }

  evaluateRetentionEligibility(
    artifactId: string,
    policy: ArtifactRetentionPolicyV1,
    nowMs = Date.now(),
  ): ArtifactRetentionDecisionV1 {
    const record = this.records.get(artifactId);
    if (!record) {
      return Object.freeze({
        artifactId,
        eligibleForCleanup: false,
        reasonCode: 'artifact_not_found',
      });
    }
    if (!isNonEmptyString(policy.approvedPolicyId)) {
      return Object.freeze({
        artifactId,
        eligibleForCleanup: false,
        reasonCode: 'unapproved_retention_policy',
      });
    }
    if (record.retentionClass === 'compliance' && policy.allowComplianceCleanup !== true) {
      return Object.freeze({
        artifactId,
        eligibleForCleanup: false,
        reasonCode: 'compliance_retention_protected',
      });
    }

    const ttlMs = policy.ttlMsByClass[record.retentionClass];
    const createdMs = Date.parse(record.createdAt);
    if (!Number.isFinite(createdMs) || !Number.isFinite(ttlMs) || ttlMs < 0) {
      return Object.freeze({
        artifactId,
        eligibleForCleanup: false,
        reasonCode: 'invalid_retention_window',
      });
    }

    const expiresMs = createdMs + ttlMs;
    const expiresAt = new Date(expiresMs).toISOString();
    if (nowMs < expiresMs) {
      return Object.freeze({
        artifactId,
        eligibleForCleanup: false,
        reasonCode: 'within_retention_window',
        expiresAt,
      });
    }

    return Object.freeze({
      artifactId,
      eligibleForCleanup: true,
      reasonCode: 'expired_under_approved_policy',
      expiresAt,
    });
  }
}
