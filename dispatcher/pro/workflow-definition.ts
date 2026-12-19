import crypto from 'node:crypto';
import type { AgentWorkflowSpec } from '../core/agent-workflow.js';
import {
  matchNodeCapabilityCandidates,
  type NodeCapabilityMatchCandidateV1,
  type NodeCapabilityMatchResultV1,
} from '../core/node-capability-matching.js';
import {
  validateNodeCapabilityRequirementSetV1,
  type NodeCapabilityRequirementSetV1,
} from '../core/node-capability-requirements.js';
import type {
  AgentRoutingRequirementsRequest,
  PermissionTier,
} from '../core/types.js';
import {
  PLACEMENT_SCOPES,
  PLACEMENT_STRATEGIES,
  type TaskPlacementScope,
  type TaskPlacementStrategy,
} from './task-contract.js';

export const WORKFLOW_DEFINITION_SCHEMA_VERSION = 1 as const;

export const MAX_WORKFLOW_NODES = 64;
export const MAX_WORKFLOW_EDGES = 128;
export const MAX_WORKFLOW_DEPTH = 16;
export const MAX_WORKFLOW_TAGS = 32;

export const WORKFLOW_NODE_KINDS = [
  'agent',
  'worker_tool',
  'condition',
  'quality_gate',
  'approval',
  'artifact',
  'subworkflow',
] as const;
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

export const WORKFLOW_FAILURE_POLICIES = ['stop', 'continue', 'fallback'] as const;
export type WorkflowFailurePolicy = (typeof WORKFLOW_FAILURE_POLICIES)[number];

export const WORKFLOW_FIELD_TYPES = [
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'artifact_ref',
] as const;
export type WorkflowFieldType = (typeof WORKFLOW_FIELD_TYPES)[number];

export interface WorkflowFieldSchemaV1 {
  type: WorkflowFieldType;
  required?: boolean;
  description?: string;
}

export interface WorkflowIOSchemaV1 {
  fields: Record<string, WorkflowFieldSchemaV1>;
}

export interface WorkflowPermissionRequirementsV1 {
  maxTier: PermissionTier;
  allowedTools?: string[];
  requireHumanApprovalForWrites?: boolean;
}

export interface WorkflowCompatibilityV1 {
  minKdkVersion?: string;
  migratedFromLegacySchemaVersion?: 1;
}

export interface WorkflowPlacementConfigV1 {
  scope: TaskPlacementScope;
  strategy: TaskPlacementStrategy;
  allowedNodes?: string[];
  allowedPools?: string[];
  defaultCapabilityRequirements?: NodeCapabilityRequirementSetV1;
}

export interface WorkflowNodeDefinitionV1 {
  id: string;
  kind: WorkflowNodeKind;
  description?: string;
  dependsOn: string[];
  timeoutSeconds?: number;
  failurePolicy?: WorkflowFailurePolicy;
  requiredPermissionTier?: PermissionTier;
  allowedNodes?: string[];
  capabilityRequirements?: NodeCapabilityRequirementSetV1;
  inputMappings?: Record<string, string>;
  outputFields?: string[];
  // Kind-specific configuration
  agentId?: string;
  agentRequirements?: AgentRoutingRequirementsRequest;
  taskPrompt?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  conditionExpression?: string;
  qualityGateValidatorIds?: string[];
  approverPolicy?: string;
  artifactName?: string;
  subworkflowId?: string;
  subworkflowVersion?: string;
  approvedSubworkflow?: boolean;
}

export interface WorkflowEdgeDefinitionV1 {
  from: string;
  to: string;
  condition?: string;
}

export interface WorkflowDefinitionV1 {
  schemaVersion: typeof WORKFLOW_DEFINITION_SCHEMA_VERSION;
  workflowId: string;
  name: string;
  owner: string;
  description: string;
  tags: string[];
  inputSchema: WorkflowIOSchemaV1;
  outputSchema: WorkflowIOSchemaV1;
  permissionRequirements: WorkflowPermissionRequirementsV1;
  compatibility: WorkflowCompatibilityV1;
  placement: WorkflowPlacementConfigV1;
  maxParallel: number;
  failurePolicy: WorkflowFailurePolicy;
  nodes: WorkflowNodeDefinitionV1[];
  edges: WorkflowEdgeDefinitionV1[];
}

export interface WorkflowValidationIssueV1 {
  code: string;
  path: string;
  message: string;
}

export interface WorkflowValidationResultV1 {
  ok: boolean;
  issues: WorkflowValidationIssueV1[];
  topologicalOrder: string[];
  graphDepth: number;
  definitionHash?: string;
}

export interface WorkflowStagePlacementEvidenceV1 {
  nodeId: string;
  eligibleNodeIds: string[];
  rejectedNodeIds: string[];
  selectedNodeId: string | null;
  missingHardRequirements: string[];
  unknownHardRequirements: string[];
  unavailableSoftPreferences: string[];
}

export interface WorkflowPlacementResolutionV1 {
  ok: boolean;
  strategy: TaskPlacementStrategy;
  scope: TaskPlacementScope;
  evaluatedAt: string;
  sharedEligibleNodeIds?: string[];
  selectedSingleNodeId?: string | null;
  stages: WorkflowStagePlacementEvidenceV1[];
  issues: WorkflowValidationIssueV1[];
}

export interface LegacyWorkflowMigrationOptionsV1 {
  workflowId: string;
  owner: string;
  description?: string;
  tags?: string[];
  placementScope?: TaskPlacementScope;
  placementStrategy?: TaskPlacementStrategy;
  allowedNodes?: string[];
  allowedPools?: string[];
  maxTier?: PermissionTier;
}

const SAFE_ID_RE = /^[a-z][a-z0-9._:-]{0,63}$/;
const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;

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

function validateIOSchema(
  schema: WorkflowIOSchemaV1 | undefined,
  path: string,
  issues: WorkflowValidationIssueV1[],
): void {
  if (!schema || typeof schema !== 'object' || !schema.fields || typeof schema.fields !== 'object') {
    issues.push({
      code: 'invalid_io_schema',
      path,
      message: `${path} must define a fields object.`,
    });
    return;
  }
  for (const [fieldName, spec] of Object.entries(schema.fields)) {
    if (!isNonEmptyString(fieldName)) {
      issues.push({
        code: 'invalid_schema_field_name',
        path: `${path}.fields`,
        message: 'Schema field names must be non-empty strings.',
      });
      continue;
    }
    if (!spec || !WORKFLOW_FIELD_TYPES.includes(spec.type)) {
      issues.push({
        code: 'invalid_schema_field_type',
        path: `${path}.fields.${fieldName}`,
        message: `Field '${fieldName}' has unsupported type '${String(spec?.type)}'.`,
      });
    }
  }
}

export function validateWorkflowDefinitionV1(
  def: WorkflowDefinitionV1,
): WorkflowValidationResultV1 {
  const issues: WorkflowValidationIssueV1[] = [];

  if (def.schemaVersion !== WORKFLOW_DEFINITION_SCHEMA_VERSION) {
    issues.push({
      code: 'unsupported_schema_version',
      path: 'schemaVersion',
      message: `Expected schemaVersion ${WORKFLOW_DEFINITION_SCHEMA_VERSION}.`,
    });
  }
  if (!isNonEmptyString(def.workflowId) || !SAFE_ID_RE.test(def.workflowId)) {
    issues.push({
      code: 'invalid_workflow_id',
      path: 'workflowId',
      message: 'workflowId must match safe identifier pattern.',
    });
  }
  if (!isNonEmptyString(def.name)) {
    issues.push({ code: 'missing_name', path: 'name', message: 'Workflow name is required.' });
  }
  if (!isNonEmptyString(def.owner)) {
    issues.push({ code: 'missing_owner', path: 'owner', message: 'Workflow owner is required.' });
  }
  if (!Array.isArray(def.tags) || def.tags.length > MAX_WORKFLOW_TAGS) {
    issues.push({
      code: 'invalid_tags',
      path: 'tags',
      message: `tags must be an array with at most ${MAX_WORKFLOW_TAGS} entries.`,
    });
  }

  validateIOSchema(def.inputSchema, 'inputSchema', issues);
  validateIOSchema(def.outputSchema, 'outputSchema', issues);

  if (!PLACEMENT_SCOPES.includes(def.placement.scope)) {
    issues.push({
      code: 'invalid_placement_scope',
      path: 'placement.scope',
      message: `Unsupported placement scope '${String(def.placement.scope)}'.`,
    });
  }
  if (!PLACEMENT_STRATEGIES.includes(def.placement.strategy)) {
    issues.push({
      code: 'invalid_placement_strategy',
      path: 'placement.strategy',
      message: `Unsupported placement strategy '${String(def.placement.strategy)}'.`,
    });
  }
  if (
    def.placement.scope === 'node_restricted' &&
    (!Array.isArray(def.placement.allowedNodes) || def.placement.allowedNodes.length === 0)
  ) {
    issues.push({
      code: 'missing_allowed_nodes',
      path: 'placement.allowedNodes',
      message: 'node_restricted workflow requires a non-empty allowedNodes list.',
    });
  }
  if (
    def.placement.scope === 'pool_restricted' &&
    (!Array.isArray(def.placement.allowedPools) || def.placement.allowedPools.length === 0)
  ) {
    issues.push({
      code: 'missing_allowed_pools',
      path: 'placement.allowedPools',
      message: 'pool_restricted workflow requires a non-empty allowedPools list.',
    });
  }
  if (
    def.placement.defaultCapabilityRequirements !== undefined &&
    !validateNodeCapabilityRequirementSetV1(def.placement.defaultCapabilityRequirements)
  ) {
    issues.push({
      code: 'invalid_default_capability_requirements',
      path: 'placement.defaultCapabilityRequirements',
      message: 'Workflow default capability requirements failed P13.7 schema validation.',
    });
  }

  if (!Number.isInteger(def.maxParallel) || def.maxParallel < 1 || def.maxParallel > 16) {
    issues.push({
      code: 'invalid_max_parallel',
      path: 'maxParallel',
      message: 'maxParallel must be an integer between 1 and 16.',
    });
  }
  if (!WORKFLOW_FAILURE_POLICIES.includes(def.failurePolicy)) {
    issues.push({
      code: 'invalid_failure_policy',
      path: 'failurePolicy',
      message: `Unsupported failurePolicy '${String(def.failurePolicy)}'.`,
    });
  }

  // Node count & node-level validation
  if (!Array.isArray(def.nodes) || def.nodes.length === 0) {
    issues.push({
      code: 'empty_nodes',
      path: 'nodes',
      message: 'Workflow must contain at least one node.',
    });
  } else if (def.nodes.length > MAX_WORKFLOW_NODES) {
    issues.push({
      code: 'max_nodes_exceeded',
      path: 'nodes',
      message: `Workflow node count (${def.nodes.length}) exceeds limit (${MAX_WORKFLOW_NODES}).`,
    });
  }

  if (!Array.isArray(def.edges)) {
    issues.push({ code: 'invalid_edges', path: 'edges', message: 'edges must be an array.' });
  } else if (def.edges.length > MAX_WORKFLOW_EDGES) {
    issues.push({
      code: 'max_edges_exceeded',
      path: 'edges',
      message: `Workflow edge count (${def.edges.length}) exceeds limit (${MAX_WORKFLOW_EDGES}).`,
    });
  }

  const nodeMap = new Map<string, WorkflowNodeDefinitionV1>();
  const workflowAllowedNodes =
    Array.isArray(def.placement.allowedNodes) && def.placement.allowedNodes.length > 0
      ? new Set(def.placement.allowedNodes)
      : null;
  const maxWorkflowTierRank = PERMISSION_TIER_RANK[def.permissionRequirements.maxTier];

  for (let i = 0; i < (def.nodes ?? []).length; i += 1) {
    const node = def.nodes[i];
    if (!node) continue;
    const basePath = `nodes[${i}]`;

    if (!isNonEmptyString(node.id) || !NODE_ID_RE.test(node.id)) {
      issues.push({
        code: 'invalid_node_id',
        path: `${basePath}.id`,
        message: `Invalid node id '${String(node.id)}'.`,
      });
    } else if (nodeMap.has(node.id)) {
      issues.push({
        code: 'duplicate_node_id',
        path: `${basePath}.id`,
        message: `Duplicate node id '${node.id}'.`,
      });
    } else {
      nodeMap.set(node.id, node);
    }

    if (!WORKFLOW_NODE_KINDS.includes(node.kind)) {
      issues.push({
        code: 'invalid_node_kind',
        path: `${basePath}.kind`,
        message: `Unsupported node kind '${String(node.kind)}'.`,
      });
    }

    // Permission ceiling check
    if (
      node.requiredPermissionTier &&
      PERMISSION_TIER_RANK[node.requiredPermissionTier] > maxWorkflowTierRank
    ) {
      issues.push({
        code: 'node_permission_escalation',
        path: `${basePath}.requiredPermissionTier`,
        message: `Node '${node.id}' tier '${node.requiredPermissionTier}' exceeds workflow maxTier '${def.permissionRequirements.maxTier}'.`,
      });
    }

    // Node placement override cannot widen workflow allowedNodes
    if (Array.isArray(node.allowedNodes) && node.allowedNodes.length > 0 && workflowAllowedNodes) {
      const escaped = node.allowedNodes.filter((n) => !workflowAllowedNodes.has(n));
      if (escaped.length > 0) {
        issues.push({
          code: 'node_placement_widening',
          path: `${basePath}.allowedNodes`,
          message: `Node '${node.id}' specifies nodes outside workflow allowedNodes: ${escaped.join(', ')}.`,
        });
      }
    }

    // Node capability requirements check (P13.7 schema)
    if (
      node.capabilityRequirements !== undefined &&
      !validateNodeCapabilityRequirementSetV1(node.capabilityRequirements)
    ) {
      issues.push({
        code: 'invalid_node_capability_requirements',
        path: `${basePath}.capabilityRequirements`,
        message: `Node '${node.id}' capabilityRequirements failed P13.7 schema validation.`,
      });
    }

    // Kind-specific contract checks
    switch (node.kind) {
      case 'agent': {
        const hasId = isNonEmptyString(node.agentId);
        const hasReq = node.agentRequirements !== undefined;
        if (hasId === hasReq) {
          issues.push({
            code: 'invalid_agent_node_selector',
            path: basePath,
            message: `Agent node '${node.id}' must specify exactly one of agentId or agentRequirements.`,
          });
        }
        if (!isNonEmptyString(node.taskPrompt)) {
          issues.push({
            code: 'missing_agent_task_prompt',
            path: `${basePath}.taskPrompt`,
            message: `Agent node '${node.id}' requires a non-empty taskPrompt.`,
          });
        }
        break;
      }
      case 'worker_tool': {
        if (!isNonEmptyString(node.toolName)) {
          issues.push({
            code: 'missing_worker_tool_name',
            path: `${basePath}.toolName`,
            message: `worker_tool node '${node.id}' requires a non-empty toolName.`,
          });
        }
        break;
      }
      case 'condition': {
        if (!isNonEmptyString(node.conditionExpression)) {
          issues.push({
            code: 'missing_condition_expression',
            path: `${basePath}.conditionExpression`,
            message: `condition node '${node.id}' requires a non-empty conditionExpression.`,
          });
        }
        break;
      }
      case 'quality_gate': {
        if (!Array.isArray(node.qualityGateValidatorIds) || node.qualityGateValidatorIds.length === 0) {
          issues.push({
            code: 'missing_quality_gate_validators',
            path: `${basePath}.qualityGateValidatorIds`,
            message: `quality_gate node '${node.id}' requires at least one validator ID.`,
          });
        }
        break;
      }
      case 'approval': {
        if (!isNonEmptyString(node.approverPolicy)) {
          issues.push({
            code: 'missing_approver_policy',
            path: `${basePath}.approverPolicy`,
            message: `approval node '${node.id}' requires an approverPolicy.`,
          });
        }
        break;
      }
      case 'artifact': {
        if (!isNonEmptyString(node.artifactName)) {
          issues.push({
            code: 'missing_artifact_name',
            path: `${basePath}.artifactName`,
            message: `artifact node '${node.id}' requires an artifactName.`,
          });
        }
        break;
      }
      case 'subworkflow': {
        if (!isNonEmptyString(node.subworkflowId)) {
          issues.push({
            code: 'missing_subworkflow_id',
            path: `${basePath}.subworkflowId`,
            message: `subworkflow node '${node.id}' requires a subworkflowId.`,
          });
        }
        if (node.approvedSubworkflow !== true) {
          issues.push({
            code: 'unapproved_subworkflow',
            path: `${basePath}.approvedSubworkflow`,
            message: `subworkflow node '${node.id}' must reference an explicitly approved subworkflow.`,
          });
        }
        break;
      }
    }
  }

  // Single-node strategy consistency check across node-level allowedNodes
  if (def.placement.strategy === 'single_node') {
    let intersection: Set<string> | null = workflowAllowedNodes ? new Set(workflowAllowedNodes) : null;
    for (const node of def.nodes ?? []) {
      if (Array.isArray(node.allowedNodes) && node.allowedNodes.length > 0) {
        const nodeSet = new Set(node.allowedNodes);
        if (intersection === null) {
          intersection = nodeSet;
        } else {
          intersection = new Set([...intersection].filter((id) => nodeSet.has(id)));
        }
      }
    }
    if (intersection !== null && intersection.size === 0) {
      issues.push({
        code: 'single_node_placement_conflict',
        path: 'placement.strategy',
        message: 'single_node strategy has no common allowed node across workflow stages.',
      });
    }
  }

  // Build adjacency & dependency maps and check missing endpoints / self loops
  const depsByNode = new Map<string, Set<string>>();
  const dependentsByNode = new Map<string, Set<string>>();
  for (const id of nodeMap.keys()) {
    depsByNode.set(id, new Set());
    dependentsByNode.set(id, new Set());
  }

  for (const node of def.nodes ?? []) {
    if (!nodeMap.has(node.id)) continue;
    for (const dep of node.dependsOn ?? []) {
      if (dep === node.id) {
        issues.push({
          code: 'self_dependency',
          path: `nodes.${node.id}.dependsOn`,
          message: `Node '${node.id}' cannot depend on itself.`,
        });
        continue;
      }
      if (!nodeMap.has(dep)) {
        issues.push({
          code: 'missing_dependency_node',
          path: `nodes.${node.id}.dependsOn`,
          message: `Node '${node.id}' depends on unknown node '${dep}'.`,
        });
        continue;
      }
      depsByNode.get(node.id)?.add(dep);
      dependentsByNode.get(dep)?.add(node.id);
    }
  }

  for (let i = 0; i < (def.edges ?? []).length; i += 1) {
    const edge = def.edges[i];
    if (!edge) continue;
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      issues.push({
        code: 'missing_edge_endpoint',
        path: `edges[${i}]`,
        message: `Edge '${edge.from}' -> '${edge.to}' references an unknown node.`,
      });
      continue;
    }
    if (edge.from === edge.to) {
      issues.push({
        code: 'self_edge',
        path: `edges[${i}]`,
        message: `Edge '${edge.from}' -> '${edge.to}' forms a self-loop.`,
      });
      continue;
    }
    depsByNode.get(edge.to)?.add(edge.from);
    dependentsByNode.get(edge.from)?.add(edge.to);
  }

  // Validate inputMappings reference valid $input.<field> or declared upstream dependency
  const inputFieldNames = new Set(Object.keys(def.inputSchema?.fields ?? {}));
  for (const node of def.nodes ?? []) {
    if (!node.inputMappings) continue;
    const nodeDeps = depsByNode.get(node.id) ?? new Set<string>();
    for (const [targetKey, sourceExpr] of Object.entries(node.inputMappings)) {
      if (sourceExpr.startsWith('$input.')) {
        const field = sourceExpr.slice('$input.'.length);
        if (!inputFieldNames.has(field)) {
          issues.push({
            code: 'unknown_input_schema_mapping',
            path: `nodes.${node.id}.inputMappings.${targetKey}`,
            message: `Mapping '${sourceExpr}' references undeclared inputSchema field '${field}'.`,
          });
        }
      } else if (sourceExpr.startsWith('$node.')) {
        const parts = sourceExpr.slice('$node.'.length).split('.');
        const sourceNodeId = parts[0] ?? '';
        if (!nodeDeps.has(sourceNodeId)) {
          issues.push({
            code: 'unlinked_node_mapping',
            path: `nodes.${node.id}.inputMappings.${targetKey}`,
            message: `Mapping '${sourceExpr}' references node '${sourceNodeId}' which is not a dependency of '${node.id}'.`,
          });
        }
      }
    }
  }

  // Kahn's topological sort + cycle detection + longest-path depth calculation
  const inDegree = new Map<string, number>();
  const depthByNode = new Map<string, number>();
  const queue: string[] = [];

  for (const [id, deps] of depsByNode.entries()) {
    inDegree.set(id, deps.size);
    if (deps.size === 0) {
      depthByNode.set(id, 1);
      queue.push(id);
    }
  }
  queue.sort();

  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    topologicalOrder.push(current);
    const currentDepth = depthByNode.get(current) ?? 1;

    const nextIds = [...(dependentsByNode.get(current) ?? [])].sort();
    for (const nextId of nextIds) {
      const prevBest = depthByNode.get(nextId) ?? 1;
      if (currentDepth + 1 > prevBest) {
        depthByNode.set(nextId, currentDepth + 1);
      }
      const remaining = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, remaining);
      if (remaining === 0) {
        queue.push(nextId);
        queue.sort();
      }
    }
  }

  if (topologicalOrder.length !== nodeMap.size) {
    issues.push({
      code: 'workflow_cycle_detected',
      path: 'nodes',
      message: 'Workflow graph contains a cycle and is not a valid DAG.',
    });
  }

  const graphDepth =
    depthByNode.size > 0 ? Math.max(...depthByNode.values()) : 0;
  if (graphDepth > MAX_WORKFLOW_DEPTH) {
    issues.push({
      code: 'max_graph_depth_exceeded',
      path: 'nodes',
      message: `Workflow graph depth (${graphDepth}) exceeds limit (${MAX_WORKFLOW_DEPTH}).`,
    });
  }

  const ok = issues.length === 0;
  return {
    ok,
    issues,
    topologicalOrder: ok ? topologicalOrder : [],
    graphDepth,
    definitionHash: ok
      ? crypto.createHash('sha256').update(stableStringify(def)).digest('hex')
      : undefined,
  };
}

function mergeCapabilityRequirements(
  defaults: NodeCapabilityRequirementSetV1 | undefined,
  override: NodeCapabilityRequirementSetV1 | undefined,
): NodeCapabilityRequirementSetV1 {
  if (!defaults && !override) {
    return { schemaVersion: 1, hardRequirements: [], softPreferences: [] };
  }
  if (!defaults) return override as NodeCapabilityRequirementSetV1;
  if (!override) return defaults;

  return {
    schemaVersion: 1,
    hardRequirements: [...defaults.hardRequirements, ...override.hardRequirements],
    softPreferences: [...defaults.softPreferences, ...override.softPreferences],
  };
}

function summarizeStageMatch(
  nodeId: string,
  match: NodeCapabilityMatchResultV1,
): WorkflowStagePlacementEvidenceV1 {
  const missingHard = new Set<string>();
  const unknownHard = new Set<string>();
  const unavailableSoft = new Set<string>();

  for (const candidate of match.candidates) {
    for (const failure of candidate.hardRequirementFailures) {
      missingHard.add(`${failure.key}:${failure.reasonCode}`);
    }
    for (const unknown of candidate.unknownEvidence) {
      unknownHard.add(`${unknown.key}:${unknown.reasonCode}`);
    }
    for (const soft of candidate.softPreferenceEvaluation.preferences) {
      if (soft.state !== 'matched') {
        unavailableSoft.add(`${soft.key}:${soft.reasonCode}`);
      }
    }
  }

  return {
    nodeId,
    eligibleNodeIds: [...match.eligibleNodeIds],
    rejectedNodeIds: [...match.rejectedNodeIds],
    selectedNodeId: match.selection?.nodeId ?? null,
    missingHardRequirements: [...missingHard].sort(),
    unknownHardRequirements: [...unknownHard].sort(),
    unavailableSoftPreferences: [...unavailableSoft].sort(),
  };
}

export function resolveWorkflowPlacementV1(
  def: WorkflowDefinitionV1,
  candidates: NodeCapabilityMatchCandidateV1[],
  now = Date.now(),
): WorkflowPlacementResolutionV1 {
  const evaluatedAt = new Date(now).toISOString();
  const validation = validateWorkflowDefinitionV1(def);
  if (!validation.ok) {
    return {
      ok: false,
      strategy: def.placement.strategy,
      scope: def.placement.scope,
      evaluatedAt,
      stages: [],
      issues: validation.issues,
    };
  }

  const issues: WorkflowValidationIssueV1[] = [];
  const stages: WorkflowStagePlacementEvidenceV1[] = [];
  const workflowAllowed =
    Array.isArray(def.placement.allowedNodes) && def.placement.allowedNodes.length > 0
      ? new Set(def.placement.allowedNodes)
      : null;

  for (const node of def.nodes) {
    const effectiveReqs = mergeCapabilityRequirements(
      def.placement.defaultCapabilityRequirements,
      node.capabilityRequirements,
    );

    const nodeAllowed =
      Array.isArray(node.allowedNodes) && node.allowedNodes.length > 0
        ? new Set(node.allowedNodes)
        : workflowAllowed;

    const scopedCandidates = nodeAllowed
      ? candidates.filter((c) => nodeAllowed.has(c.nodeId))
      : candidates;

    const match = matchNodeCapabilityCandidates(scopedCandidates, effectiveReqs, now);
    if (match.validationStatus !== 'valid') {
      issues.push({
        code: `placement_match_invalid:${match.reasonCode ?? 'unknown'}`,
        path: `nodes.${node.id}`,
        message: `Placement matching failed for node '${node.id}': ${match.reasonCode ?? 'invalid'}.`,
      });
      continue;
    }

    const stageEvidence = summarizeStageMatch(node.id, match);
    stages.push(stageEvidence);

    if (stageEvidence.eligibleNodeIds.length === 0) {
      issues.push({
        code: 'unresolvable_stage_placement',
        path: `nodes.${node.id}`,
        message: `No eligible node satisfies hard capability requirements for stage '${node.id}'.`,
      });
    }
  }

  let sharedEligibleNodeIds: string[] | undefined;
  let selectedSingleNodeId: string | null | undefined;

  if (def.placement.strategy === 'single_node' && stages.length > 0) {
    let common = new Set(stages[0]?.eligibleNodeIds ?? []);
    for (let i = 1; i < stages.length; i += 1) {
      const stageSet = new Set(stages[i]?.eligibleNodeIds ?? []);
      common = new Set([...common].filter((id) => stageSet.has(id)));
    }
    sharedEligibleNodeIds = [...common].sort();
    selectedSingleNodeId = sharedEligibleNodeIds[0] ?? null;
    if (sharedEligibleNodeIds.length === 0) {
      issues.push({
        code: 'no_common_single_node',
        path: 'placement.strategy',
        message: 'No single node satisfies hard capability requirements for all stages.',
      });
    }
  }

  return {
    ok: issues.length === 0,
    strategy: def.placement.strategy,
    scope: def.placement.scope,
    evaluatedAt,
    sharedEligibleNodeIds,
    selectedSingleNodeId,
    stages,
    issues,
  };
}

export function fromLegacyAgentWorkflowSpec(
  legacy: AgentWorkflowSpec,
  options: LegacyWorkflowMigrationOptionsV1,
): WorkflowDefinitionV1 {
  const edges: WorkflowEdgeDefinitionV1[] = [];
  const nodes: WorkflowNodeDefinitionV1[] = legacy.nodes.map((node) => {
    for (const dep of node.depends_on) {
      edges.push({ from: dep, to: node.id });
    }
    return {
      id: node.id,
      kind: 'agent',
      description: node.description,
      dependsOn: [...node.depends_on],
      timeoutSeconds: node.timeout_seconds,
      agentId: node.agent_id,
      agentRequirements: node.agent_requirements,
      taskPrompt: node.task,
    };
  });

  return {
    schemaVersion: WORKFLOW_DEFINITION_SCHEMA_VERSION,
    workflowId: options.workflowId,
    name: legacy.name ?? options.workflowId,
    owner: options.owner,
    description: options.description ?? `Migrated from P11.4 AgentWorkflowSpec v${legacy.version}`,
    tags: options.tags ? [...options.tags] : ['migrated-v1'],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: {
      maxTier: options.maxTier ?? 'write',
    },
    compatibility: {
      migratedFromLegacySchemaVersion: 1,
    },
    placement: {
      scope: options.placementScope ?? 'fleet_portable',
      strategy: options.placementStrategy ?? 'per_stage',
      allowedNodes: options.allowedNodes ? [...options.allowedNodes] : undefined,
      allowedPools: options.allowedPools ? [...options.allowedPools] : undefined,
    },
    maxParallel: legacy.max_parallel,
    failurePolicy: legacy.failure_policy,
    nodes,
    edges,
  };
}
