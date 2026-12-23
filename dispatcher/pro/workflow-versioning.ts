import crypto from 'node:crypto';
import type { PermissionTier, WorkerSelectionReason } from '../core/types.js';
import type { NodeCapabilityRequirementSetV1 } from '../core/node-capability-requirements.js';
import {
  validateWorkflowDefinitionV1,
  type WorkflowDefinitionV1,
  type WorkflowPlacementResolutionV1,
} from './workflow-definition.js';

export const WORKFLOW_VERSIONING_SCHEMA_VERSION = 1 as const;

export const WORKFLOW_LIFECYCLE_STATES = [
  'draft',
  'validated',
  'published',
  'deprecated',
  'archived',
] as const;
export type WorkflowLifecycleState = (typeof WORKFLOW_LIFECYCLE_STATES)[number];

export interface WorkflowVersionRecordV1 {
  readonly schemaVersion: typeof WORKFLOW_VERSIONING_SCHEMA_VERSION;
  readonly workflowId: string;
  readonly version: string;
  readonly state: WorkflowLifecycleState;
  readonly definition: Readonly<WorkflowDefinitionV1>;
  readonly definitionHash: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly validatedAt?: string;
  readonly publishedAt?: string;
  readonly deprecatedAt?: string;
  readonly deprecationReason?: string;
  readonly archivedAt?: string;
}

export interface WorkflowVersionAuditEventV1 {
  readonly eventId: string;
  readonly workflowId: string;
  readonly version: string;
  readonly action:
    | 'draft_created'
    | 'draft_updated'
    | 'validated'
    | 'published'
    | 'deprecated'
    | 'archived'
    | 'rolled_back';
  readonly fromState?: WorkflowLifecycleState;
  readonly toState: WorkflowLifecycleState;
  readonly reason?: string;
  readonly recordedAt: string;
}

export interface WorkflowCompatibilityIssueV1 {
  code: string;
  path: string;
  severity: 'breaking' | 'warning';
  message: string;
}

export interface WorkflowCompatibilityCheckResultV1 {
  compatible: boolean;
  requiresExplicitUpgrade: boolean;
  issues: WorkflowCompatibilityIssueV1[];
}

export interface WorkflowStageRuntimeBindingV1 {
  readonly nodeId: string;
  readonly agentId?: string;
  readonly agentVersion?: string;
  readonly roleBinding?: string;
  readonly workerToolName?: string;
  readonly workerToolVersion?: string;
  readonly promptRef?: string;
  readonly skillRefs?: readonly string[];
  readonly modelId?: string;
  readonly backendName?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface WorkflowStageAssignmentV1 {
  readonly nodeId: string;
  readonly assignedNodeId: string;
  readonly assignedWorkerRef?: string;
  readonly workerSelectionReason?: WorkerSelectionReason;
  readonly requirementSnapshot?: NodeCapabilityRequirementSetV1;
  readonly reason: string;
  readonly assignedAt: string;
}

export interface WorkflowStageReassignmentV1 {
  readonly nodeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly reason: string;
  readonly reassignedAt: string;
}

export interface WorkflowRunSnapshotV1 {
  readonly schemaVersion: typeof WORKFLOW_VERSIONING_SCHEMA_VERSION;
  readonly runId: string;
  readonly workflowId: string;
  readonly pinnedVersion: string;
  readonly definitionHash: string;
  readonly definition: Readonly<WorkflowDefinitionV1>;
  readonly stageBindings: readonly WorkflowStageRuntimeBindingV1[];
  readonly placementSnapshot: Readonly<{
    scope: WorkflowDefinitionV1['placement']['scope'];
    strategy: WorkflowDefinitionV1['placement']['strategy'];
    defaultCapabilityRequirements?: WorkflowDefinitionV1['placement']['defaultCapabilityRequirements'];
    resolution: Readonly<WorkflowPlacementResolutionV1>;
    stageAssignments: readonly WorkflowStageAssignmentV1[];
    reassignmentHistory: readonly WorkflowStageReassignmentV1[];
  }>;
  readonly createdAt: string;
  readonly snapshotHash: string;
}

export interface CreateWorkflowRunSnapshotInputV1 {
  runId: string;
  versionRecord: WorkflowVersionRecordV1;
  stageBindings: WorkflowStageRuntimeBindingV1[];
  placementResolution: WorkflowPlacementResolutionV1;
  stageAssignments: WorkflowStageAssignmentV1[];
  nowIso?: string;
}

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;

const PERMISSION_TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  read: 0,
  write: 1,
  execute: 2,
  deploy: 3,
  admin: 4,
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

function deepCloneAndFreeze<T>(value: T): Readonly<T> {
  const cloned = JSON.parse(JSON.stringify(value)) as T;
  const freezeRec = (target: unknown): void => {
    if (target === null || typeof target !== 'object' || Object.isFrozen(target)) return;
    Object.freeze(target);
    if (Array.isArray(target)) {
      for (const item of target) freezeRec(item);
    } else {
      for (const val of Object.values(target as Record<string, unknown>)) freezeRec(val);
    }
  };
  freezeRec(cloned);
  return cloned as Readonly<T>;
}

function computeHash(value: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function checkWorkflowVersionCompatibility(
  previous: WorkflowDefinitionV1,
  next: WorkflowDefinitionV1,
): WorkflowCompatibilityCheckResultV1 {
  const issues: WorkflowCompatibilityIssueV1[] = [];

  // Input schema breaking checks: removed/retyped fields or newly required input fields
  const prevInputs = previous.inputSchema.fields;
  const nextInputs = next.inputSchema.fields;
  for (const [key, prevField] of Object.entries(prevInputs)) {
    const nextField = nextInputs[key];
    if (!nextField) {
      issues.push({
        code: 'breaking_input_field_removed',
        path: `inputSchema.fields.${key}`,
        severity: 'breaking',
        message: `Input field '${key}' was removed.`,
      });
    } else if (nextField.type !== prevField.type) {
      issues.push({
        code: 'breaking_input_field_type_changed',
        path: `inputSchema.fields.${key}`,
        severity: 'breaking',
        message: `Input field '${key}' changed type from '${prevField.type}' to '${nextField.type}'.`,
      });
    } else if (!prevField.required && nextField.required) {
      issues.push({
        code: 'breaking_input_field_became_required',
        path: `inputSchema.fields.${key}`,
        severity: 'breaking',
        message: `Optional input field '${key}' became required.`,
      });
    }
  }
  for (const [key, nextField] of Object.entries(nextInputs)) {
    if (!prevInputs[key] && nextField.required) {
      issues.push({
        code: 'breaking_new_required_input_field',
        path: `inputSchema.fields.${key}`,
        severity: 'breaking',
        message: `New required input field '${key}' breaks existing callers.`,
      });
    }
  }

  // Output schema breaking checks: removed or retyped output fields
  const prevOutputs = previous.outputSchema.fields;
  const nextOutputs = next.outputSchema.fields;
  for (const [key, prevField] of Object.entries(prevOutputs)) {
    const nextField = nextOutputs[key];
    if (!nextField) {
      issues.push({
        code: 'breaking_output_field_removed',
        path: `outputSchema.fields.${key}`,
        severity: 'breaking',
        message: `Output field '${key}' was removed.`,
      });
    } else if (nextField.type !== prevField.type) {
      issues.push({
        code: 'breaking_output_field_type_changed',
        path: `outputSchema.fields.${key}`,
        severity: 'breaking',
        message: `Output field '${key}' changed type from '${prevField.type}' to '${nextField.type}'.`,
      });
    }
  }

  // Permission ceiling widening requires explicit upgrade
  if (
    PERMISSION_TIER_RANK[next.permissionRequirements.maxTier] >
    PERMISSION_TIER_RANK[previous.permissionRequirements.maxTier]
  ) {
    issues.push({
      code: 'breaking_permission_tier_widened',
      path: 'permissionRequirements.maxTier',
      severity: 'breaking',
      message: `Permission maxTier widened from '${previous.permissionRequirements.maxTier}' to '${next.permissionRequirements.maxTier}'.`,
    });
  }

  if (previous.placement.strategy !== next.placement.strategy) {
    issues.push({
      code: 'placement_strategy_changed',
      path: 'placement.strategy',
      severity: 'warning',
      message: `Placement strategy changed from '${previous.placement.strategy}' to '${next.placement.strategy}'.`,
    });
  }

  const hasBreaking = issues.some((i) => i.severity === 'breaking');
  return {
    compatible: !hasBreaking,
    requiresExplicitUpgrade: hasBreaking,
    issues,
  };
}

export class WorkflowVersionRegistry {
  private readonly versionsByWorkflow = new Map<string, Map<string, WorkflowVersionRecordV1>>();
  private readonly activeVersionByWorkflow = new Map<string, string>();
  private readonly auditEvents: WorkflowVersionAuditEventV1[] = [];

  private recordAudit(
    event: Omit<WorkflowVersionAuditEventV1, 'eventId'>,
  ): WorkflowVersionAuditEventV1 {
    const full: WorkflowVersionAuditEventV1 = Object.freeze({
      eventId: `wf_ev_${this.auditEvents.length + 1}`,
      ...event,
    });
    this.auditEvents.push(full);
    return full;
  }

  private requireRecord(workflowId: string, version: string): WorkflowVersionRecordV1 {
    const record = this.versionsByWorkflow.get(workflowId)?.get(version);
    if (!record) {
      throw new Error(`Workflow '${workflowId}' version '${version}' not found.`);
    }
    return record;
  }

  createDraft(
    definition: WorkflowDefinitionV1,
    version: string,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    if (!SEMVER_RE.test(version)) {
      throw new Error(`Workflow version '${version}' must follow semver (e.g. 1.0.0).`);
    }
    const wfMap = this.versionsByWorkflow.get(definition.workflowId) ?? new Map();
    if (wfMap.has(version)) {
      throw new Error(
        `Workflow '${definition.workflowId}' version '${version}' already exists; cannot overwrite.`,
      );
    }

    const frozenDef = deepCloneAndFreeze(definition);
    const record: WorkflowVersionRecordV1 = Object.freeze({
      schemaVersion: WORKFLOW_VERSIONING_SCHEMA_VERSION,
      workflowId: definition.workflowId,
      version,
      state: 'draft',
      definition: frozenDef,
      definitionHash: computeHash(frozenDef),
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    wfMap.set(version, record);
    this.versionsByWorkflow.set(definition.workflowId, wfMap);
    this.recordAudit({
      workflowId: definition.workflowId,
      version,
      action: 'draft_created',
      toState: 'draft',
      recordedAt: nowIso,
    });
    return record;
  }

  updateDraft(
    workflowId: string,
    version: string,
    updatedDefinition: WorkflowDefinitionV1,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    const existing = this.requireRecord(workflowId, version);
    if (existing.state !== 'draft') {
      throw new Error(
        `Cannot mutate workflow '${workflowId}' version '${version}' in state '${existing.state}'; create a new draft version instead.`,
      );
    }
    if (updatedDefinition.workflowId !== workflowId) {
      throw new Error(
        `Updated definition workflowId '${updatedDefinition.workflowId}' does not match '${workflowId}'.`,
      );
    }

    const frozenDef = deepCloneAndFreeze(updatedDefinition);
    const updated: WorkflowVersionRecordV1 = Object.freeze({
      ...existing,
      definition: frozenDef,
      definitionHash: computeHash(frozenDef),
      updatedAt: nowIso,
    });

    this.versionsByWorkflow.get(workflowId)?.set(version, updated);
    this.recordAudit({
      workflowId,
      version,
      action: 'draft_updated',
      fromState: 'draft',
      toState: 'draft',
      recordedAt: nowIso,
    });
    return updated;
  }

  validateVersion(
    workflowId: string,
    version: string,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    const existing = this.requireRecord(workflowId, version);
    if (existing.state !== 'draft') {
      throw new Error(
        `Only 'draft' versions can be validated (current state: '${existing.state}').`,
      );
    }
    const validation = validateWorkflowDefinitionV1(existing.definition);
    if (!validation.ok) {
      throw new Error(
        `Workflow '${workflowId}@${version}' failed validation: ${validation.issues
          .map((i) => i.code)
          .join(', ')}`,
      );
    }

    const validated: WorkflowVersionRecordV1 = Object.freeze({
      ...existing,
      state: 'validated',
      definitionHash: validation.definitionHash ?? existing.definitionHash,
      validatedAt: nowIso,
      updatedAt: nowIso,
    });
    this.versionsByWorkflow.get(workflowId)?.set(version, validated);
    this.recordAudit({
      workflowId,
      version,
      action: 'validated',
      fromState: 'draft',
      toState: 'validated',
      recordedAt: nowIso,
    });
    return validated;
  }

  publishVersion(
    workflowId: string,
    version: string,
    options: { allowBreakingUpgrade?: boolean; nowIso?: string } = {},
  ): { record: WorkflowVersionRecordV1; compatibility?: WorkflowCompatibilityCheckResultV1 } {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const existing = this.requireRecord(workflowId, version);
    if (existing.state !== 'validated') {
      throw new Error(
        `Only 'validated' versions can be published (current state: '${existing.state}').`,
      );
    }

    let compatibility: WorkflowCompatibilityCheckResultV1 | undefined;
    const activeVersion = this.activeVersionByWorkflow.get(workflowId);
    if (activeVersion) {
      const currentActive = this.requireRecord(workflowId, activeVersion);
      compatibility = checkWorkflowVersionCompatibility(
        currentActive.definition,
        existing.definition,
      );
      if (compatibility.requiresExplicitUpgrade && options.allowBreakingUpgrade !== true) {
        throw new Error(
          `Publishing '${workflowId}@${version}' introduces breaking changes (${compatibility.issues
            .filter((i) => i.severity === 'breaking')
            .map((i) => i.code)
            .join(', ')}); pass allowBreakingUpgrade=true for explicit upgrade.`,
        );
      }
    }

    const published: WorkflowVersionRecordV1 = Object.freeze({
      ...existing,
      state: 'published',
      publishedAt: nowIso,
      updatedAt: nowIso,
    });
    this.versionsByWorkflow.get(workflowId)?.set(version, published);
    this.activeVersionByWorkflow.set(workflowId, version);
    this.recordAudit({
      workflowId,
      version,
      action: 'published',
      fromState: 'validated',
      toState: 'published',
      recordedAt: nowIso,
    });
    return { record: published, compatibility };
  }

  deprecateVersion(
    workflowId: string,
    version: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    if (!isNonEmptyString(reason)) {
      throw new Error('Deprecation requires a non-empty reason.');
    }
    const existing = this.requireRecord(workflowId, version);
    if (existing.state !== 'published') {
      throw new Error(
        `Only 'published' versions can be deprecated (current state: '${existing.state}').`,
      );
    }
    if (this.activeVersionByWorkflow.get(workflowId) === version) {
      throw new Error(
        `Cannot deprecate currently active version '${workflowId}@${version}'; publish or rollback to another version first.`,
      );
    }

    const deprecated: WorkflowVersionRecordV1 = Object.freeze({
      ...existing,
      state: 'deprecated',
      deprecatedAt: nowIso,
      deprecationReason: reason.trim(),
      updatedAt: nowIso,
    });
    this.versionsByWorkflow.get(workflowId)?.set(version, deprecated);
    this.recordAudit({
      workflowId,
      version,
      action: 'deprecated',
      fromState: 'published',
      toState: 'deprecated',
      reason: reason.trim(),
      recordedAt: nowIso,
    });
    return deprecated;
  }

  archiveVersion(
    workflowId: string,
    version: string,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    const existing = this.requireRecord(workflowId, version);
    if (this.activeVersionByWorkflow.get(workflowId) === version) {
      throw new Error(`Cannot archive currently active version '${workflowId}@${version}'.`);
    }
    if (existing.state === 'published') {
      throw new Error(
        `Published version '${workflowId}@${version}' must be deprecated before archiving.`,
      );
    }
    if (existing.state === 'archived') {
      return existing;
    }

    const archived: WorkflowVersionRecordV1 = Object.freeze({
      ...existing,
      state: 'archived',
      archivedAt: nowIso,
      updatedAt: nowIso,
    });
    this.versionsByWorkflow.get(workflowId)?.set(version, archived);
    this.recordAudit({
      workflowId,
      version,
      action: 'archived',
      fromState: existing.state,
      toState: 'archived',
      recordedAt: nowIso,
    });
    return archived;
  }

  rollbackToVersion(
    workflowId: string,
    targetVersion: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): WorkflowVersionRecordV1 {
    if (!isNonEmptyString(reason)) {
      throw new Error('Rollback requires a non-empty reason.');
    }
    const target = this.requireRecord(workflowId, targetVersion);
    if (!target.publishedAt || (target.state !== 'published' && target.state !== 'deprecated')) {
      throw new Error(
        `Cannot rollback to '${workflowId}@${targetVersion}': target must be a previously published version (state: '${target.state}').`,
      );
    }

    const restored: WorkflowVersionRecordV1 = Object.freeze({
      ...target,
      state: 'published',
      updatedAt: nowIso,
    });
    this.versionsByWorkflow.get(workflowId)?.set(targetVersion, restored);
    this.activeVersionByWorkflow.set(workflowId, targetVersion);
    this.recordAudit({
      workflowId,
      version: targetVersion,
      action: 'rolled_back',
      fromState: target.state,
      toState: 'published',
      reason: reason.trim(),
      recordedAt: nowIso,
    });
    return restored;
  }

  getActivePublishedVersion(workflowId: string): WorkflowVersionRecordV1 | null {
    const active = this.activeVersionByWorkflow.get(workflowId);
    if (!active) return null;
    return this.versionsByWorkflow.get(workflowId)?.get(active) ?? null;
  }

  getVersion(workflowId: string, version: string): WorkflowVersionRecordV1 | null {
    return this.versionsByWorkflow.get(workflowId)?.get(version) ?? null;
  }

  listVersions(workflowId: string): WorkflowVersionRecordV1[] {
    return [...(this.versionsByWorkflow.get(workflowId)?.values() ?? [])];
  }

  getAuditEvents(workflowId?: string): readonly WorkflowVersionAuditEventV1[] {
    if (!workflowId) return Object.freeze([...this.auditEvents]);
    return Object.freeze(this.auditEvents.filter((e) => e.workflowId === workflowId));
  }
}

export function createWorkflowRunSnapshot(
  input: CreateWorkflowRunSnapshotInputV1,
): WorkflowRunSnapshotV1 {
  if (!isNonEmptyString(input.runId)) {
    throw new Error('runId must be a non-empty string.');
  }
  if (input.versionRecord.state !== 'published') {
    throw new Error(
      `Cannot create run snapshot from workflow version in state '${input.versionRecord.state}'; only published versions may be pinned for execution.`,
    );
  }
  if (!input.placementResolution.ok) {
    throw new Error('Cannot create run snapshot with an invalid or unresolvable placement resolution.');
  }

  const nodeIds = new Set(input.versionRecord.definition.nodes.map((n) => n.id));
  const assignedIds = new Set(input.stageAssignments.map((a) => a.nodeId));
  for (const nodeId of nodeIds) {
    if (!assignedIds.has(nodeId)) {
      throw new Error(`Missing initial node assignment for workflow stage '${nodeId}'.`);
    }
  }

  const createdAt = input.nowIso ?? new Date().toISOString();
  const baseSnapshot = {
    schemaVersion: WORKFLOW_VERSIONING_SCHEMA_VERSION,
    runId: input.runId,
    workflowId: input.versionRecord.workflowId,
    pinnedVersion: input.versionRecord.version,
    definitionHash: input.versionRecord.definitionHash,
    definition: deepCloneAndFreeze(input.versionRecord.definition),
    stageBindings: deepCloneAndFreeze(input.stageBindings),
    placementSnapshot: deepCloneAndFreeze({
      scope: input.versionRecord.definition.placement.scope,
      strategy: input.versionRecord.definition.placement.strategy,
      defaultCapabilityRequirements:
        input.versionRecord.definition.placement.defaultCapabilityRequirements,
      resolution: input.placementResolution,
      stageAssignments: input.stageAssignments,
      reassignmentHistory: [] as WorkflowStageReassignmentV1[],
    }),
    createdAt,
  };

  const snapshotHash = computeHash(baseSnapshot);
  return Object.freeze({
    ...baseSnapshot,
    snapshotHash,
  });
}

export function recordStageReassignment(
  snapshot: WorkflowRunSnapshotV1,
  reassignment: WorkflowStageReassignmentV1,
): WorkflowRunSnapshotV1 {
  if (!isNonEmptyString(reassignment.reason)) {
    throw new Error('Stage reassignment must include a non-empty reason.');
  }
  const existingAssignment = snapshot.placementSnapshot.stageAssignments.find(
    (a) => a.nodeId === reassignment.nodeId,
  );
  if (!existingAssignment) {
    throw new Error(`Stage '${reassignment.nodeId}' not found in workflow run snapshot.`);
  }
  if (existingAssignment.assignedNodeId !== reassignment.fromNodeId) {
    throw new Error(
      `Stage '${reassignment.nodeId}' is currently assigned to '${existingAssignment.assignedNodeId}', not '${reassignment.fromNodeId}'.`,
    );
  }

  const nextAssignments: WorkflowStageAssignmentV1[] =
    snapshot.placementSnapshot.stageAssignments.map((a) =>
      a.nodeId === reassignment.nodeId
        ? {
            nodeId: a.nodeId,
            assignedNodeId: reassignment.toNodeId,
            reason: reassignment.reason,
            assignedAt: reassignment.reassignedAt,
          }
        : a,
    );

  const nextHistory: WorkflowStageReassignmentV1[] = [
    ...snapshot.placementSnapshot.reassignmentHistory,
    { ...reassignment },
  ];

  const nextBase = {
    schemaVersion: snapshot.schemaVersion,
    runId: snapshot.runId,
    workflowId: snapshot.workflowId,
    pinnedVersion: snapshot.pinnedVersion,
    definitionHash: snapshot.definitionHash,
    definition: snapshot.definition,
    stageBindings: snapshot.stageBindings,
    placementSnapshot: deepCloneAndFreeze({
      ...snapshot.placementSnapshot,
      stageAssignments: nextAssignments,
      reassignmentHistory: nextHistory,
    }),
    createdAt: snapshot.createdAt,
  };

  return Object.freeze({
    ...nextBase,
    snapshotHash: computeHash(nextBase),
  });
}
