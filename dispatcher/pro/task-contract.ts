/**
 * P14.1 — Versioned Task Contract, execution-mode resolution, placement policy,
 * legacy DispatchRequest adapter, immutable snapshot hashing, and non-escalating
 * parent-to-child constraint inheritance validation.
 *
 * Lives strictly under dispatcher/pro and depends only on dispatcher/core.
 */
import crypto from 'node:crypto';
import {
  validateNodeCapabilityRequirementSetV1,
  type NodeCapabilityRequirementSetV1,
} from '../core/node-capability-requirements.js';
import type {
  AgentRoutingRequirementsRequest,
  DataPolicy,
  DispatchRequest,
  NodeTrustZone,
  PermissionTier,
  WriteAccess,
} from '../core/types.js';

export const TASK_CONTRACT_SCHEMA_VERSION = 1 as const;

export const EXECUTION_MODES = ['deterministic', 'agent', 'workflow', 'hybrid'] as const;
export type TaskExecutionMode = (typeof EXECUTION_MODES)[number];

export const PLACEMENT_SCOPES = ['fleet_portable', 'pool_restricted', 'node_restricted'] as const;
export type TaskPlacementScope = (typeof PLACEMENT_SCOPES)[number];

export const PLACEMENT_STRATEGIES = ['single_node', 'per_stage', 'multi_node'] as const;
export type TaskPlacementStrategy = (typeof PLACEMENT_STRATEGIES)[number];

export const DATA_LOCALITY_POLICIES = ['any', 'prefer_local', 'strict_local'] as const;
export type TaskDataLocalityPolicy = (typeof DATA_LOCALITY_POLICIES)[number];

export const CONTRACT_CONSTRAINT_SOURCES = [
  'caller',
  'parent_contract',
  'role_policy',
  'project_policy',
  'platform_default',
] as const;
export type ConstraintAuthoritySource = (typeof CONTRACT_CONSTRAINT_SOURCES)[number];

export const MAX_ACCEPTANCE_CRITERIA = 32;
export const MAX_INPUT_REFERENCES = 64;
export const MAX_ALLOWED_NODES = 64;
export const MAX_ALLOWED_POOLS = 32;
export const MAX_ALLOWED_TOOLS = 128;

export interface TaskInputReferenceV1 {
  kind: 'artifact' | 'workspace_path' | 'project' | 'uri';
  ref: string;
  sha256?: string;
  readOnly?: boolean;
}

export interface TaskSelectorV1 {
  role?: string;
  agentId?: string;
  agentVersion?: string;
  agentRequirements?: AgentRoutingRequirementsRequest;
  workflowId?: string;
}

export interface TaskPlacementPolicyV1 {
  scope: TaskPlacementScope;
  strategy: TaskPlacementStrategy;
  allowedNodes?: string[];
  allowedPools?: string[];
  allowedTrustZones?: NodeTrustZone[];
  dataLocality: TaskDataLocalityPolicy;
  capabilityRequirements?: NodeCapabilityRequirementSetV1;
}

export interface TaskBudgetV1 {
  maxTurns?: number;
  maxToolCalls?: number;
  maxWallTimeMs?: number;
  maxTokens?: number;
  maxOutputBytes?: number;
  maxConcurrency?: number;
  maxRetries?: number;
}

export interface TaskPermissionScopeV1 {
  maxTier: PermissionTier;
  writeAccess: WriteAccess;
  allowNetworkEgress: boolean;
  allowedTools?: string[];
}

export interface ConstraintAuthorityMapV1 {
  objective: ConstraintAuthoritySource;
  acceptanceCriteria: ConstraintAuthoritySource;
  executionMode: ConstraintAuthoritySource;
  placement: ConstraintAuthoritySource;
  budget: ConstraintAuthoritySource;
  dataPolicy: ConstraintAuthoritySource;
  permissionScope: ConstraintAuthoritySource;
}

export interface TaskContractV1 {
  schemaVersion: typeof TASK_CONTRACT_SCHEMA_VERSION;
  contractId: string;
  objective: string;
  inputReferences: TaskInputReferenceV1[];
  acceptanceCriteria: string[];
  executionMode: TaskExecutionMode;
  selector: TaskSelectorV1;
  placement: TaskPlacementPolicyV1;
  budget: TaskBudgetV1;
  dataPolicy: DataPolicy;
  permissionScope: TaskPermissionScopeV1;
  deadlineAt?: string;
  parentContractId?: string;
  constraintAuthorities: ConstraintAuthorityMapV1;
}

export interface TaskContractValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface TaskContractValidationResult {
  ok: boolean;
  issues: TaskContractValidationIssue[];
}

export interface FrozenTaskContractSnapshotV1 {
  readonly schemaVersion: typeof TASK_CONTRACT_SCHEMA_VERSION;
  readonly contractId: string;
  readonly contractHash: string;
  readonly frozenAt: string;
  readonly contract: Readonly<TaskContractV1>;
}

const PERMISSION_TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  read: 0,
  write: 1,
  execute: 2,
  deploy: 3,
  admin: 4,
};

const WRITE_ACCESS_RANK: Readonly<Record<WriteAccess, number>> = {
  none: 0,
  artifacts_only: 1,
  isolated_worktree: 2,
  workspace_direct: 3,
};

const PLACEMENT_SCOPE_RANK: Readonly<Record<TaskPlacementScope, number>> = {
  node_restricted: 0,
  pool_restricted: 1,
  fleet_portable: 2,
};

const DATA_LOCALITY_RANK: Readonly<Record<TaskDataLocalityPolicy, number>> = {
  strict_local: 0,
  prefer_local: 1,
  any: 2,
};

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function isNonEmptyString(value: unknown, maxLen = 4096): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function isPositiveSafeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function isNonNegativeSafeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isValidIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validateUniqueSafeStringList(
  value: unknown,
  path: string,
  maxItems: number,
  issues: TaskContractValidationIssue[],
): void {
  if (!Array.isArray(value)) {
    issues.push({ code: 'invalid_list', path, message: 'Must be an array of identifiers' });
    return;
  }
  if (value.length === 0 || value.length > maxItems) {
    issues.push({
      code: 'invalid_list_length',
      path,
      message: `Must contain between 1 and ${maxItems} entries`,
    });
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || !SAFE_ID_PATTERN.test(item)) {
      issues.push({
        code: 'invalid_identifier',
        path: `${path}[${i}]`,
        message: 'Identifier contains invalid characters or length',
      });
      continue;
    }
    if (seen.has(item)) {
      issues.push({
        code: 'duplicate_identifier',
        path: `${path}[${i}]`,
        message: `Duplicate identifier '${item}'`,
      });
    }
    seen.add(item);
  }
}

export function validateTaskContractV1(contract: TaskContractV1): TaskContractValidationResult {
  const issues: TaskContractValidationIssue[] = [];
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return {
      ok: false,
      issues: [{ code: 'invalid_contract', path: '', message: 'TaskContract must be a plain object' }],
    };
  }

  for (const requiredObj of ['selector', 'placement', 'budget', 'permissionScope', 'constraintAuthorities'] as const) {
    const val = (contract as unknown as Record<string, unknown>)[requiredObj];
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      issues.push({
        code: 'missing_required_section',
        path: requiredObj,
        message: `${requiredObj} must be a non-null object`,
      });
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }

  if (contract.schemaVersion !== TASK_CONTRACT_SCHEMA_VERSION) {
    issues.push({
      code: 'unsupported_schema_version',
      path: 'schemaVersion',
      message: `Expected schemaVersion ${TASK_CONTRACT_SCHEMA_VERSION}`,
    });
  }

  if (!isNonEmptyString(contract.contractId, 128) || !SAFE_ID_PATTERN.test(contract.contractId)) {
    issues.push({ code: 'invalid_contract_id', path: 'contractId', message: 'Invalid contractId' });
  }

  if (!isNonEmptyString(contract.objective, 16_384)) {
    issues.push({ code: 'invalid_objective', path: 'objective', message: 'Objective must be a non-empty string' });
  }

  if (!Array.isArray(contract.inputReferences) || contract.inputReferences.length > MAX_INPUT_REFERENCES) {
    issues.push({
      code: 'invalid_input_references',
      path: 'inputReferences',
      message: `inputReferences must be an array with at most ${MAX_INPUT_REFERENCES} items`,
    });
  } else {
    for (let i = 0; i < contract.inputReferences.length; i += 1) {
      const ref = contract.inputReferences[i]!;
      if (!['artifact', 'workspace_path', 'project', 'uri'].includes(ref.kind) || !isNonEmptyString(ref.ref, 1024)) {
        issues.push({
          code: 'invalid_input_reference',
          path: `inputReferences[${i}]`,
          message: 'Input reference must have a valid kind and non-empty ref',
        });
      }
      if (ref.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(ref.sha256)) {
        issues.push({
          code: 'invalid_sha256',
          path: `inputReferences[${i}].sha256`,
          message: 'sha256 must be a 64-char lowercase hex digest',
        });
      }
    }
  }

  if (!Array.isArray(contract.acceptanceCriteria) || contract.acceptanceCriteria.length > MAX_ACCEPTANCE_CRITERIA) {
    issues.push({
      code: 'invalid_acceptance_criteria',
      path: 'acceptanceCriteria',
      message: `acceptanceCriteria must be an array with at most ${MAX_ACCEPTANCE_CRITERIA} items`,
    });
  } else {
    for (let i = 0; i < contract.acceptanceCriteria.length; i += 1) {
      if (!isNonEmptyString(contract.acceptanceCriteria[i], 2048)) {
        issues.push({
          code: 'invalid_acceptance_criterion',
          path: `acceptanceCriteria[${i}]`,
          message: 'Acceptance criterion must be a non-empty string',
        });
      }
    }
  }

  if (!(EXECUTION_MODES as readonly string[]).includes(contract.executionMode)) {
    issues.push({ code: 'invalid_execution_mode', path: 'executionMode', message: 'Unsupported executionMode' });
  }

  // Selector conflict and completeness checks
  const sel = contract.selector;
  const hasAgentPin = isNonEmptyString(sel.agentId, 128);
  const hasAgentReqs = sel.agentRequirements !== undefined;
  const hasWorkflow = isNonEmptyString(sel.workflowId, 128);
  const hasRole = isNonEmptyString(sel.role, 128);

  if (hasAgentPin && hasAgentReqs) {
    issues.push({
      code: 'conflicting_selector',
      path: 'selector',
      message: 'Cannot specify both agentId and agentRequirements simultaneously',
    });
  }
  if (sel.agentVersion !== undefined && !hasAgentPin) {
    issues.push({
      code: 'orphan_agent_version',
      path: 'selector.agentVersion',
      message: 'agentVersion requires agentId to be specified',
    });
  }
  if (contract.executionMode === 'deterministic' && (hasAgentReqs || hasWorkflow)) {
    issues.push({
      code: 'mode_selector_conflict',
      path: 'selector',
      message: 'deterministic mode cannot specify agentRequirements or workflowId',
    });
  }
  if (contract.executionMode === 'workflow' && !hasWorkflow) {
    issues.push({
      code: 'missing_workflow_selector',
      path: 'selector.workflowId',
      message: 'workflow mode requires selector.workflowId',
    });
  }
  if (contract.executionMode === 'agent' && hasWorkflow) {
    issues.push({
      code: 'mode_selector_conflict',
      path: 'selector.workflowId',
      message: 'agent mode cannot specify selector.workflowId (use workflow or hybrid mode)',
    });
  }
  if (!hasRole && !hasAgentPin && !hasAgentReqs && !hasWorkflow) {
    issues.push({
      code: 'missing_selector',
      path: 'selector',
      message: 'At least one of role, agentId, agentRequirements, or workflowId must be specified',
    });
  }

  // Placement policy checks
  const p = contract.placement;
  if (!(PLACEMENT_SCOPES as readonly string[]).includes(p.scope)) {
    issues.push({ code: 'invalid_placement_scope', path: 'placement.scope', message: 'Unsupported placement scope' });
  }
  if (!(PLACEMENT_STRATEGIES as readonly string[]).includes(p.strategy)) {
    issues.push({ code: 'invalid_placement_strategy', path: 'placement.strategy', message: 'Unsupported placement strategy' });
  }
  if (!(DATA_LOCALITY_POLICIES as readonly string[]).includes(p.dataLocality)) {
    issues.push({ code: 'invalid_data_locality', path: 'placement.dataLocality', message: 'Unsupported dataLocality' });
  }
  if (p.scope === 'node_restricted') {
    if (!p.allowedNodes || p.allowedNodes.length === 0) {
      issues.push({
        code: 'missing_allowed_nodes',
        path: 'placement.allowedNodes',
        message: 'node_restricted placement requires a non-empty allowedNodes list',
      });
    } else {
      validateUniqueSafeStringList(p.allowedNodes, 'placement.allowedNodes', MAX_ALLOWED_NODES, issues);
    }
  } else if (p.allowedNodes !== undefined) {
    validateUniqueSafeStringList(p.allowedNodes, 'placement.allowedNodes', MAX_ALLOWED_NODES, issues);
  }

  if (p.scope === 'pool_restricted') {
    if (!p.allowedPools || p.allowedPools.length === 0) {
      issues.push({
        code: 'missing_allowed_pools',
        path: 'placement.allowedPools',
        message: 'pool_restricted placement requires a non-empty allowedPools list',
      });
    } else {
      validateUniqueSafeStringList(p.allowedPools, 'placement.allowedPools', MAX_ALLOWED_POOLS, issues);
    }
  } else if (p.allowedPools !== undefined) {
    validateUniqueSafeStringList(p.allowedPools, 'placement.allowedPools', MAX_ALLOWED_POOLS, issues);
  }

  if (p.allowedTrustZones !== undefined) {
    if (!Array.isArray(p.allowedTrustZones) || p.allowedTrustZones.length === 0) {
      issues.push({
        code: 'invalid_trust_zones',
        path: 'placement.allowedTrustZones',
        message: 'allowedTrustZones must be a non-empty array when provided',
      });
    } else {
      for (let i = 0; i < p.allowedTrustZones.length; i += 1) {
        const z = p.allowedTrustZones[i];
        if (z !== 'private_lan' && z !== 'public_cloud') {
          issues.push({
            code: 'invalid_trust_zone',
            path: `placement.allowedTrustZones[${i}]`,
            message: 'Trust zone must be private_lan or public_cloud',
          });
        }
      }
      if (contract.dataPolicy === 'local_only' && p.allowedTrustZones.includes('public_cloud')) {
        issues.push({
          code: 'data_policy_trust_zone_conflict',
          path: 'placement.allowedTrustZones',
          message: 'local_only dataPolicy cannot permit public_cloud trust zone',
        });
      }
    }
  }

  if (p.capabilityRequirements !== undefined && !validateNodeCapabilityRequirementSetV1(p.capabilityRequirements)) {
    issues.push({
      code: 'invalid_capability_requirements',
      path: 'placement.capabilityRequirements',
      message: 'capabilityRequirements failed P13.7 NodeCapabilityRequirementSetV1 validation',
    });
  }

  // Budget checks
  const b = contract.budget;
  if (b.maxTurns !== undefined && !isPositiveSafeInt(b.maxTurns, 1000)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxTurns', message: 'maxTurns must be 1..1000' });
  }
  if (b.maxToolCalls !== undefined && !isNonNegativeSafeInt(b.maxToolCalls, 10_000)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxToolCalls', message: 'maxToolCalls must be 0..10000' });
  }
  if (b.maxWallTimeMs !== undefined && !isPositiveSafeInt(b.maxWallTimeMs, 86_400_000)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxWallTimeMs', message: 'maxWallTimeMs must be 1..86400000' });
  }
  if (b.maxTokens !== undefined && !isPositiveSafeInt(b.maxTokens, 100_000_000)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxTokens', message: 'maxTokens must be 1..100000000' });
  }
  if (b.maxOutputBytes !== undefined && !isPositiveSafeInt(b.maxOutputBytes, 512 * 1024 * 1024)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxOutputBytes', message: 'maxOutputBytes out of bounds' });
  }
  if (b.maxConcurrency !== undefined && !isPositiveSafeInt(b.maxConcurrency, 64)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxConcurrency', message: 'maxConcurrency must be 1..64' });
  }
  if (b.maxRetries !== undefined && !isNonNegativeSafeInt(b.maxRetries, 10)) {
    issues.push({ code: 'invalid_budget', path: 'budget.maxRetries', message: 'maxRetries must be 0..10' });
  }

  // Data policy & permission scope
  if (contract.dataPolicy !== 'local_only' && contract.dataPolicy !== 'cloud_allowed') {
    issues.push({ code: 'invalid_data_policy', path: 'dataPolicy', message: 'Unsupported dataPolicy' });
  }
  const perm = contract.permissionScope;
  if (!(perm.maxTier in PERMISSION_TIER_RANK)) {
    issues.push({ code: 'invalid_permission_tier', path: 'permissionScope.maxTier', message: 'Unsupported maxTier' });
  }
  if (!(perm.writeAccess in WRITE_ACCESS_RANK)) {
    issues.push({ code: 'invalid_write_access', path: 'permissionScope.writeAccess', message: 'Unsupported writeAccess' });
  }
  if (typeof perm.allowNetworkEgress !== 'boolean') {
    issues.push({ code: 'invalid_network_egress', path: 'permissionScope.allowNetworkEgress', message: 'Must be boolean' });
  }
  if (perm.allowedTools !== undefined) {
    validateUniqueSafeStringList(perm.allowedTools, 'permissionScope.allowedTools', MAX_ALLOWED_TOOLS, issues);
  }

  if (contract.deadlineAt !== undefined && !isValidIsoTimestamp(contract.deadlineAt)) {
    issues.push({ code: 'invalid_deadline', path: 'deadlineAt', message: 'deadlineAt must be a valid ISO-8601 timestamp' });
  }

  // Constraint authority sources
  const auth = contract.constraintAuthorities;
  for (const key of [
    'objective',
    'acceptanceCriteria',
    'executionMode',
    'placement',
    'budget',
    'dataPolicy',
    'permissionScope',
  ] as const) {
    if (!(CONTRACT_CONSTRAINT_SOURCES as readonly string[]).includes(auth[key])) {
      issues.push({
        code: 'invalid_constraint_authority',
        path: `constraintAuthorities.${key}`,
        message: 'Unsupported constraint authority source',
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export function freezeTaskContractSnapshot(
  contract: TaskContractV1,
  options: { frozenAt?: string } = {},
): FrozenTaskContractSnapshotV1 {
  const validation = validateTaskContractV1(contract);
  if (!validation.ok) {
    throw new RangeError(
      `Cannot freeze invalid TaskContractV1: ${validation.issues.map((i) => `${i.path}:${i.code}`).join(', ')}`,
    );
  }
  const cloned = structuredClone(contract);
  const canonicalJson = JSON.stringify(canonicalize(cloned));
  const contractHash = crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
  return Object.freeze({
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    contractId: cloned.contractId,
    contractHash,
    frozenAt: options.frozenAt ?? new Date().toISOString(),
    contract: deepFreeze(cloned),
  });
}

export interface LegacyDispatchAdapterOptions {
  contractId?: string;
  defaultDataPolicy?: DataPolicy;
  defaultPermissionScope?: TaskPermissionScopeV1;
}

/** Backward-compatible adapter from legacy DispatchRequest into TaskContractV1. */
export function fromLegacyDispatchRequest(
  request: DispatchRequest,
  options: LegacyDispatchAdapterOptions = {},
): TaskContractV1 {
  const isDeterministicTool =
    request.role === 'tool_runner'
    || request.role === 'general/tool_runner'
    || Boolean(request.inputs?.tool);

  const executionMode: TaskExecutionMode = isDeterministicTool ? 'deterministic' : 'agent';
  const inputReferences: TaskInputReferenceV1[] = [];
  if (request.project) {
    inputReferences.push({ kind: 'project', ref: request.project });
  }
  if (request.inputs?.workspace) {
    inputReferences.push({ kind: 'workspace_path', ref: request.inputs.workspace });
  }
  for (const p of request.inputs?.paths ?? []) {
    inputReferences.push({ kind: 'workspace_path', ref: p });
  }

  const targetNode = request.target_node?.trim();
  const hasExplicitNode = Boolean(targetNode && targetNode !== 'auto');
  const dataPolicy: DataPolicy = options.defaultDataPolicy ?? 'local_only';

  const placement: TaskPlacementPolicyV1 = hasExplicitNode
    ? {
        scope: 'node_restricted',
        strategy: 'single_node',
        allowedNodes: [targetNode!],
        allowedTrustZones: dataPolicy === 'local_only' ? ['private_lan'] : undefined,
        dataLocality: 'strict_local',
      }
    : {
        scope: 'fleet_portable',
        strategy: 'single_node',
        allowedTrustZones: dataPolicy === 'local_only' ? ['private_lan'] : undefined,
        dataLocality: 'prefer_local',
      };

  const selector: TaskSelectorV1 = {
    ...(request.role ? { role: request.role } : {}),
    ...(request.agent_id ? { agentId: request.agent_id } : {}),
    ...(request.agent_version ? { agentVersion: request.agent_version } : {}),
    ...(request.agent_requirements ? { agentRequirements: request.agent_requirements } : {}),
  };

  const budget: TaskBudgetV1 = {
    ...(request.timeout_seconds !== undefined ? { maxWallTimeMs: request.timeout_seconds * 1000 } : {}),
  };

  const permissionScope: TaskPermissionScopeV1 = options.defaultPermissionScope ?? {
    maxTier: 'read',
    writeAccess: 'artifacts_only',
    allowNetworkEgress: false,
  };

  return {
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    contractId: options.contractId ?? `ctr_${crypto.randomBytes(8).toString('hex')}`,
    objective: request.task,
    inputReferences,
    acceptanceCriteria: request.constraints?.focus ? [request.constraints.focus] : [],
    executionMode,
    selector,
    placement,
    budget,
    dataPolicy,
    permissionScope,
    constraintAuthorities: {
      objective: 'caller',
      acceptanceCriteria: request.constraints?.focus ? 'caller' : 'platform_default',
      executionMode: 'platform_default',
      placement: hasExplicitNode ? 'caller' : 'platform_default',
      budget: request.timeout_seconds !== undefined ? 'caller' : 'platform_default',
      dataPolicy: options.defaultDataPolicy ? 'role_policy' : 'platform_default',
      permissionScope: options.defaultPermissionScope ? 'role_policy' : 'platform_default',
    },
  };
}

export interface ChildInheritanceViolation {
  code: string;
  field: string;
  message: string;
}

export interface ChildInheritanceValidationResult {
  ok: boolean;
  violations: ChildInheritanceViolation[];
}

function checkSubset(
  parentAllowed: readonly string[] | undefined,
  childAllowed: readonly string[] | undefined,
  field: string,
  code: string,
  violations: ChildInheritanceViolation[],
): void {
  if (!parentAllowed) return;
  if (!childAllowed || childAllowed.length === 0) {
    violations.push({
      code,
      field,
      message: `Child must preserve parent restriction on ${field}`,
    });
    return;
  }
  const parentSet = new Set(parentAllowed);
  const extra = childAllowed.filter((item) => !parentSet.has(item));
  if (extra.length > 0) {
    violations.push({
      code,
      field,
      message: `Child widens ${field} beyond parent: ${extra.join(', ')}`,
    });
  }
}

/**
 * Enforces P14.1 non-escalation invariant:
 * child Agent contracts cannot widen parent placement, trust zones, data policy,
 * permission scope, budgets, or deadline.
 */
export function validateChildContractInheritance(
  parent: TaskContractV1,
  child: TaskContractV1,
): ChildInheritanceValidationResult {
  const violations: ChildInheritanceViolation[] = [];

  if (parent.dataPolicy === 'local_only' && child.dataPolicy !== 'local_only') {
    violations.push({
      code: 'data_policy_widened',
      field: 'dataPolicy',
      message: 'Child cannot relax local_only dataPolicy to cloud_allowed',
    });
  }

  if (PLACEMENT_SCOPE_RANK[child.placement.scope] > PLACEMENT_SCOPE_RANK[parent.placement.scope]) {
    violations.push({
      code: 'placement_scope_widened',
      field: 'placement.scope',
      message: `Child scope '${child.placement.scope}' widens parent scope '${parent.placement.scope}'`,
    });
  }

  if (DATA_LOCALITY_RANK[child.placement.dataLocality] > DATA_LOCALITY_RANK[parent.placement.dataLocality]) {
    violations.push({
      code: 'data_locality_widened',
      field: 'placement.dataLocality',
      message: `Child dataLocality '${child.placement.dataLocality}' relaxes parent '${parent.placement.dataLocality}'`,
    });
  }

  checkSubset(parent.placement.allowedNodes, child.placement.allowedNodes, 'placement.allowedNodes', 'allowed_nodes_widened', violations);
  checkSubset(parent.placement.allowedPools, child.placement.allowedPools, 'placement.allowedPools', 'allowed_pools_widened', violations);
  checkSubset(
    parent.placement.allowedTrustZones,
    child.placement.allowedTrustZones,
    'placement.allowedTrustZones',
    'trust_zones_widened',
    violations,
  );

  if (PERMISSION_TIER_RANK[child.permissionScope.maxTier] > PERMISSION_TIER_RANK[parent.permissionScope.maxTier]) {
    violations.push({
      code: 'permission_tier_escalated',
      field: 'permissionScope.maxTier',
      message: `Child maxTier '${child.permissionScope.maxTier}' exceeds parent '${parent.permissionScope.maxTier}'`,
    });
  }
  if (WRITE_ACCESS_RANK[child.permissionScope.writeAccess] > WRITE_ACCESS_RANK[parent.permissionScope.writeAccess]) {
    violations.push({
      code: 'write_access_escalated',
      field: 'permissionScope.writeAccess',
      message: `Child writeAccess '${child.permissionScope.writeAccess}' exceeds parent '${parent.permissionScope.writeAccess}'`,
    });
  }
  if (!parent.permissionScope.allowNetworkEgress && child.permissionScope.allowNetworkEgress) {
    violations.push({
      code: 'network_egress_escalated',
      field: 'permissionScope.allowNetworkEgress',
      message: 'Child cannot enable network egress when parent forbids it',
    });
  }
  checkSubset(
    parent.permissionScope.allowedTools,
    child.permissionScope.allowedTools,
    'permissionScope.allowedTools',
    'allowed_tools_widened',
    violations,
  );

  const budgetKeys = [
    'maxTurns',
    'maxToolCalls',
    'maxWallTimeMs',
    'maxTokens',
    'maxOutputBytes',
    'maxConcurrency',
    'maxRetries',
  ] as const;
  for (const key of budgetKeys) {
    const pVal = parent.budget[key];
    const cVal = child.budget[key];
    if (pVal !== undefined && (cVal === undefined || cVal > pVal)) {
      violations.push({
        code: 'budget_widened',
        field: `budget.${key}`,
        message: `Child budget.${key} (${String(cVal)}) exceeds parent limit (${pVal})`,
      });
    }
  }

  if (parent.deadlineAt !== undefined) {
    const parentDeadline = Date.parse(parent.deadlineAt);
    const childDeadline = child.deadlineAt !== undefined ? Date.parse(child.deadlineAt) : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(childDeadline) || childDeadline > parentDeadline) {
      violations.push({
        code: 'deadline_widened',
        field: 'deadlineAt',
        message: 'Child deadlineAt cannot be omitted or later than parent deadlineAt',
      });
    }
  }

  return { ok: violations.length === 0, violations };
}
