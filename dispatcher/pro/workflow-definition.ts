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
import type { SelectedRoleWorker } from '../core/worker-candidates.js';
import type {
  AgentRoutingRequirementsRequest,
  PermissionTier,
} from '../core/types.js';
import { extractTemplateVariables } from '../core/workflow-template.js';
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

export const WORKFLOW_RUNTIME_DEPENDENCIES_SCHEMA_VERSION = 1 as const;
export const MAX_RUNTIME_BINARIES = 32;
export const MAX_RUNTIME_CUSTOM_TOOLS = 32;
export const MAX_RUNTIME_PYTHON_PACKAGES = 64;
export const MAX_RUNTIME_FONTS = 16;
export const MAX_RUNTIME_NETWORK_EGRESS = 16;

export interface WorkflowBinaryDependencyV1 {
  name: string;
  minVersion?: string;
  optional?: boolean;
}

export interface WorkflowCustomToolDependencyV1 {
  name: string;
  runtime?: 'bash' | 'python' | 'node';
  sha256?: string;
}

export interface WorkflowPythonEnvDependencyV1 {
  envId: string;
  manager?: 'uv' | 'venv';
  minPython?: string;
  packages: string[];
}

export interface WorkflowFontDependencyV1 {
  family: string;
  fallbackFamilies?: string[];
}

export interface WorkflowNetworkEgressDependencyV1 {
  host: string;
  port?: number;
  required?: boolean;
  reason: string;
}

export interface WorkflowRuntimeDependenciesV1 {
  schemaVersion: typeof WORKFLOW_RUNTIME_DEPENDENCIES_SCHEMA_VERSION;
  binaries?: WorkflowBinaryDependencyV1[];
  customTools?: WorkflowCustomToolDependencyV1[];
  pythonEnv?: WorkflowPythonEnvDependencyV1;
  fonts?: WorkflowFontDependencyV1[];
  networkEgress?: WorkflowNetworkEgressDependencyV1[];
}

export const WORKFLOW_NODE_KINDS = [
  'agent',
  'worker_tool',
  'compete',
  'team',
  'condition',
  'quality_gate',
  'approval',
  'artifact',
  'subworkflow',
] as const;
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

export const WORKFLOW_TEAM_STAGE_MODES = ['collaborative', 'pipeline', 'debate', 'supervisor'] as const;
export type WorkflowTeamStageMode = (typeof WORKFLOW_TEAM_STAGE_MODES)[number];

export interface WorkflowTeamStageConfigV1 {
  teamId: string;
  modeOverride?: WorkflowTeamStageMode;
  targetNode?: string;
  maxDurationSeconds?: number;
}

export const WORKFLOW_COMPETE_STRATEGIES = ['first_verified', 'judge_best', 'synthesize'] as const;
export type WorkflowCompeteStrategy = (typeof WORKFLOW_COMPETE_STRATEGIES)[number];

export interface WorkflowCompeteCandidateV1 {
  id: string;
  agentId?: string;
  roleId?: string;
  workerRef?: string;
  personaHint?: string;
  taskPromptOverride?: string;
}

export interface WorkflowCompeteConfigV1 {
  candidates: WorkflowCompeteCandidateV1[];
  selectionStrategy: WorkflowCompeteStrategy;
  judgeAgentId?: string;
  judgeRoleId?: string;
  rubric?: string[];
  maxConcurrent?: number;
}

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
  /**
   * Optional default applied to `run.inputs` by `startWorkflowRun` when the
   * caller omits the field. Must be a non-null JSON value matching `type`
   * (enforced by `validateIOSchema`). Defaults only fill OPTIONAL fields the
   * caller left `undefined`; they never satisfy `required: true`.
   */
  default?: unknown;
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

export type WorkflowRoleReadinessPolicy = 'auto' | 'required' | 'off';

export interface WorkflowPlacementConfigV1 {
  scope: TaskPlacementScope;
  strategy: TaskPlacementStrategy;
  allowedNodes?: string[];
  allowedPools?: string[];
  defaultCapabilityRequirements?: NodeCapabilityRequirementSetV1;
  /** P24.1: Controls automatic worker.role.<role>.readiness == "ready" injection (default 'auto'). */
  roleReadinessPolicy?: WorkflowRoleReadinessPolicy;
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
  runtimeDependencies?: WorkflowRuntimeDependenciesV1;
  inputMappings?: Record<string, string>;
  outputFields?: string[];
  // Kind-specific configuration
  agentId?: string;
  /** P24.1: Direct role selector (e.g. "copywriting/drafter"), alternative to agentId / agentRequirements. */
  roleId?: string;
  agentRequirements?: AgentRoutingRequirementsRequest;
  taskPrompt?: string;
  /** P34.3: Optional per-stage turn ceiling (tighten-only budget). */
  maxTurns?: number;
  /** P34.3: Optional tighten-only MCP server/tool allowlist subset for agent stages. */
  mcpTools?: Array<{ server: string; allow: string[] }>;
  acceptDegradedFulfillment?: boolean;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  /** P36.2: Multi-agent Best-of-N competition configuration (kind === 'compete'). */
  competeConfig?: WorkflowCompeteConfigV1;
  /** P40.3: Multi-agent Workgroup (Team) stage configuration (kind === 'team'). */
  teamConfig?: WorkflowTeamStageConfigV1;
  /** P37.1: Optional Shared Blackboard key/prefix write allowlist for this stage. */
  blackboardWriteNamespaces?: string[];
  conditionExpression?: string;
  qualityGateValidatorIds?: string[];
  /** P16/P34: Persisted quality gate policy (survives Hub restarts while awaiting approval). */
  qualityGatePolicy?: {
    gateId?: string;
    requireTechnicalValidity?: boolean;
    requireContentQuality?: boolean;
    minContentQualityScore?: number;
    impactFlags?: Array<'customer_visible' | 'paid' | 'irreversible' | 'high_impact'>;
    requireHumanApproval?: boolean;
    maxReworkIterations?: number;
    escalateOnReworkExhausted?: boolean;
    /** Explicit upstream stage IDs to reset when bounded rework triggers (defaults to node.dependsOn). */
    reworkTargetStageIds?: string[];
  };
  approverPolicy?: string;
  artifactName?: string;
  subworkflowId?: string;
  subworkflowVersion?: string;
  approvedSubworkflow?: boolean;
  /**
   * P44: When true, the stage is pinned to the coordinator's local node —
   * placement resolution, failover and dispatch must never assign or route it
   * to a remote node, regardless of placement candidates. Used by
   * control-plane workflows whose stages require local runtime context.
   */
  localOnly?: boolean;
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
  runtimeDependencies?: WorkflowRuntimeDependenciesV1;
  maxParallel: number;
  failurePolicy: WorkflowFailurePolicy;
  nodes: WorkflowNodeDefinitionV1[];
  edges?: WorkflowEdgeDefinitionV1[];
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

export interface WorkflowStageDependencyDiffV1 {
  status: 'ready' | 'missing_dependencies' | 'node_offline' | 'incompatible';
  missingBinaries: string[];
  missingCustomTools: string[];
  mismatchedCustomTools: string[];
  missingPythonEnvs: string[];
  missingFonts: boolean;
  missingInternetEgress: boolean;
  missingRoles?: string[];
  incompatibleConstraints?: string[];
  workerIssues?: Array<{ worker: string; state: string; hint: string }>;
  backendSummaryHint?: string;
  suggestedRecipe?: string;
}

export interface ResolveWorkflowPlacementOptionsV1 {
  stageRoleBindings?: Readonly<Record<string, string>>;
}

export interface WorkflowStagePlacementEvidenceV1 {
  nodeId: string;
  eligibleNodeIds: string[];
  rejectedNodeIds: string[];
  selectedNodeId: string | null;
  selectedWorker?: SelectedRoleWorker;
  requirementSnapshot?: NodeCapabilityRequirementSetV1;
  missingHardRequirements: string[];
  unknownHardRequirements: string[];
  unavailableSoftPreferences: string[];
  dependencyDiff?: Record<string, WorkflowStageDependencyDiffV1>;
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
      continue;
    }
    if (spec.default !== undefined && !defaultMatchesFieldType(spec.default, spec.type)) {
      issues.push({
        code: 'invalid_schema_field_default',
        path: `${path}.fields.${fieldName}`,
        message: `Field '${fieldName}' default value does not match declared type '${spec.type}'.`,
      });
    }
  }
}

function defaultMatchesFieldType(value: unknown, type: WorkflowFieldType): boolean {
  if (value === null || value === undefined) return false;
  switch (type) {
    case 'string':
    case 'artifact_ref':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

const SAFE_BINARY_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_TOOL_NAME_RE = /^[a-z0-9_-]{1,64}$/;
const SAFE_ENV_ID_RE = /^[a-z0-9_-]{1,48}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function validateWorkflowRuntimeDependenciesV1(
  deps: unknown,
  basePath: string,
  issues: WorkflowValidationIssueV1[],
): void {
  if (deps === undefined) return;
  if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) {
    issues.push({
      code: 'invalid_runtime_dependencies',
      path: basePath,
      message: `${basePath} must be an object.`,
    });
    return;
  }
  const d = deps as WorkflowRuntimeDependenciesV1;
  if (d.schemaVersion !== WORKFLOW_RUNTIME_DEPENDENCIES_SCHEMA_VERSION) {
    issues.push({
      code: 'unsupported_runtime_dependencies_schema_version',
      path: `${basePath}.schemaVersion`,
      message: `Expected runtimeDependencies.schemaVersion ${WORKFLOW_RUNTIME_DEPENDENCIES_SCHEMA_VERSION}.`,
    });
  }
  if (d.binaries !== undefined) {
    if (!Array.isArray(d.binaries) || d.binaries.length > MAX_RUNTIME_BINARIES) {
      issues.push({
        code: 'invalid_runtime_binaries',
        path: `${basePath}.binaries`,
        message: `binaries must be an array with at most ${MAX_RUNTIME_BINARIES} entries.`,
      });
    } else {
      d.binaries.forEach((b, i) => {
        if (!b || typeof b !== 'object' || !isNonEmptyString(b.name) || !SAFE_BINARY_NAME_RE.test(b.name)) {
          issues.push({
            code: 'invalid_runtime_binary_name',
            path: `${basePath}.binaries[${i}].name`,
            message: 'Binary dependency name must match safe pattern.',
          });
        }
      });
    }
  }
  if (d.customTools !== undefined) {
    if (!Array.isArray(d.customTools) || d.customTools.length > MAX_RUNTIME_CUSTOM_TOOLS) {
      issues.push({
        code: 'invalid_runtime_custom_tools',
        path: `${basePath}.customTools`,
        message: `customTools must be an array with at most ${MAX_RUNTIME_CUSTOM_TOOLS} entries.`,
      });
    } else {
      d.customTools.forEach((t, i) => {
        if (!t || typeof t !== 'object' || !isNonEmptyString(t.name) || !SAFE_TOOL_NAME_RE.test(t.name)) {
          issues.push({
            code: 'invalid_runtime_custom_tool_name',
            path: `${basePath}.customTools[${i}].name`,
            message: 'Custom tool name must match safe lowercase slug pattern.',
          });
        }
        if (t?.sha256 !== undefined && (!isNonEmptyString(t.sha256) || !SHA256_HEX_RE.test(t.sha256))) {
          issues.push({
            code: 'invalid_runtime_custom_tool_sha256',
            path: `${basePath}.customTools[${i}].sha256`,
            message: 'Custom tool sha256 must be a 64-character lowercase hex digest.',
          });
        }
      });
    }
  }
  if (d.pythonEnv !== undefined) {
    const pe = d.pythonEnv;
    if (!pe || typeof pe !== 'object' || Array.isArray(pe)) {
      issues.push({
        code: 'invalid_runtime_python_env',
        path: `${basePath}.pythonEnv`,
        message: 'pythonEnv must be an object.',
      });
    } else {
      if (!isNonEmptyString(pe.envId) || !SAFE_ENV_ID_RE.test(pe.envId)) {
        issues.push({
          code: 'invalid_runtime_python_env_id',
          path: `${basePath}.pythonEnv.envId`,
          message: 'pythonEnv.envId must match safe lowercase slug pattern.',
        });
      }
      if (pe.manager !== undefined && pe.manager !== 'uv' && pe.manager !== 'venv') {
        issues.push({
          code: 'invalid_runtime_python_manager',
          path: `${basePath}.pythonEnv.manager`,
          message: "pythonEnv.manager must be 'uv' or 'venv'.",
        });
      }
      if (!Array.isArray(pe.packages) || pe.packages.length === 0 || pe.packages.length > MAX_RUNTIME_PYTHON_PACKAGES) {
        issues.push({
          code: 'invalid_runtime_python_packages',
          path: `${basePath}.pythonEnv.packages`,
          message: `pythonEnv.packages must contain 1..${MAX_RUNTIME_PYTHON_PACKAGES} entries.`,
        });
      }
    }
  }
  if (d.fonts !== undefined) {
    if (!Array.isArray(d.fonts) || d.fonts.length > MAX_RUNTIME_FONTS) {
      issues.push({
        code: 'invalid_runtime_fonts',
        path: `${basePath}.fonts`,
        message: `fonts must be an array with at most ${MAX_RUNTIME_FONTS} entries.`,
      });
    } else {
      d.fonts.forEach((f, i) => {
        if (!f || typeof f !== 'object' || !isNonEmptyString(f.family)) {
          issues.push({
            code: 'invalid_runtime_font_family',
            path: `${basePath}.fonts[${i}].family`,
            message: 'Font dependency requires a non-empty family name.',
          });
        }
      });
    }
  }
  if (d.networkEgress !== undefined) {
    if (!Array.isArray(d.networkEgress) || d.networkEgress.length > MAX_RUNTIME_NETWORK_EGRESS) {
      issues.push({
        code: 'invalid_runtime_network_egress',
        path: `${basePath}.networkEgress`,
        message: `networkEgress must be an array with at most ${MAX_RUNTIME_NETWORK_EGRESS} entries.`,
      });
    } else {
      d.networkEgress.forEach((e, i) => {
        if (!e || typeof e !== 'object' || !isNonEmptyString(e.host)) {
          issues.push({
            code: 'invalid_runtime_egress_host',
            path: `${basePath}.networkEgress[${i}].host`,
            message: 'networkEgress entry requires a non-empty host.',
          });
        }
        if (e?.port !== undefined && (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535)) {
          issues.push({
            code: 'invalid_runtime_egress_port',
            path: `${basePath}.networkEgress[${i}].port`,
            message: 'networkEgress port must be an integer between 1 and 65535.',
          });
        }
        if (!e || !isNonEmptyString(e.reason)) {
          issues.push({
            code: 'missing_runtime_egress_reason',
            path: `${basePath}.networkEgress[${i}].reason`,
            message: 'networkEgress entry requires a human-readable reason.',
          });
        }
      });
    }
  }
}

/** Compiles declarative runtimeDependencies into P13.7 NodeCapabilityRequirementSetV1 hard requirements. */
export function compileRuntimeDependenciesToCapabilityRequirementsV1(
  deps?: WorkflowRuntimeDependenciesV1,
): NodeCapabilityRequirementSetV1 {
  const hardRequirements: NodeCapabilityRequirementSetV1['hardRequirements'] = [];
  if (!deps) {
    return { schemaVersion: 1, hardRequirements, softPreferences: [] };
  }
  for (const bin of deps.binaries ?? []) {
    if (bin.optional) continue;
    hardRequirements.push({
      key: `binary.${bin.name}.available`,
      operator: 'equals',
      value: true,
      unit: 'none',
      minimumEvidenceState: 'declared',
    });
  }
  for (const tool of deps.customTools ?? []) {
    hardRequirements.push({
      key: `tool.custom.${tool.name}.available`,
      operator: 'equals',
      value: true,
      unit: 'none',
      minimumEvidenceState: 'declared',
    });
    if (tool.sha256) {
      hardRequirements.push({
        key: `tool.custom.${tool.name}.sha256`,
        operator: 'equals',
        value: tool.sha256,
        unit: 'none',
        minimumEvidenceState: 'declared',
      });
    }
  }
  if (deps.pythonEnv) {
    hardRequirements.push({
      key: `runtime.python_env.${deps.pythonEnv.envId}.ready`,
      operator: 'equals',
      value: true,
      unit: 'none',
      minimumEvidenceState: 'declared',
    });
  }
  if ((deps.fonts ?? []).length > 0) {
    hardRequirements.push({
      key: 'font.cjk.available',
      operator: 'equals',
      value: true,
      unit: 'none',
      minimumEvidenceState: 'declared',
    });
  }
  if ((deps.networkEgress ?? []).some((e) => e.required !== false)) {
    hardRequirements.push({
      key: 'network.egress.internet',
      operator: 'equals',
      value: true,
      unit: 'none',
      minimumEvidenceState: 'declared',
    });
  }
  return {
    schemaVersion: 1,
    hardRequirements,
    softPreferences: [],
  };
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

  validateWorkflowRuntimeDependenciesV1(def.runtimeDependencies, 'runtimeDependencies', issues);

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

  if (def.edges !== undefined && !Array.isArray(def.edges)) {
    issues.push({ code: 'invalid_edges', path: 'edges', message: 'edges must be an array.' });
  } else if (Array.isArray(def.edges) && def.edges.length > MAX_WORKFLOW_EDGES) {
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
      node.maxTurns !== undefined &&
      (!Number.isInteger(node.maxTurns) || node.maxTurns < 1 || node.maxTurns > 64)
    ) {
      issues.push({
        code: 'invalid_max_turns',
        path: `${basePath}.maxTurns`,
        message: `maxTurns must be an integer between 1 and 64.`,
      });
    }
    if (node.localOnly !== undefined && typeof node.localOnly !== 'boolean') {
      issues.push({
        code: 'invalid_local_only_flag',
        path: `${basePath}.localOnly`,
        message: `Node '${node.id}' localOnly must be a boolean when specified.`,
      });
    }
    if (node.mcpTools !== undefined) {
      if (!Array.isArray(node.mcpTools)) {
        issues.push({
          code: 'invalid_mcp_tools',
          path: `${basePath}.mcpTools`,
          message: 'mcpTools must be an array of { server, allow } entries.',
        });
      } else {
        for (let m = 0; m < node.mcpTools.length; m += 1) {
          const entry = node.mcpTools[m];
          if (
            !entry ||
            !isNonEmptyString(entry.server) ||
            !Array.isArray(entry.allow) ||
            !entry.allow.every((tool) => isNonEmptyString(tool))
          ) {
            issues.push({
              code: 'invalid_mcp_tools',
              path: `${basePath}.mcpTools[${m}]`,
              message: 'Each mcpTools entry must specify a non-empty server and string[] allow list.',
            });
          }
        }
      }
    }
    if (node.kind === 'compete') {
      const cc = node.competeConfig;
      if (!cc || typeof cc !== 'object' || Array.isArray(cc)) {
        issues.push({
          code: 'missing_compete_config',
          path: `${basePath}.competeConfig`,
          message: `Compete node '${node.id}' must define competeConfig.`,
        });
      } else {
        if (!WORKFLOW_COMPETE_STRATEGIES.includes(cc.selectionStrategy)) {
          issues.push({
            code: 'invalid_compete_strategy',
            path: `${basePath}.competeConfig.selectionStrategy`,
            message: `Invalid compete selectionStrategy '${String(cc.selectionStrategy)}'.`,
          });
        }
        if (!Array.isArray(cc.candidates) || cc.candidates.length < 2 || cc.candidates.length > 6) {
          issues.push({
            code: 'invalid_compete_candidates',
            path: `${basePath}.competeConfig.candidates`,
            message: `Compete node '${node.id}' must define between 2 and 6 candidates.`,
          });
        } else {
          const seenIds = new Set<string>();
          for (let ci = 0; ci < cc.candidates.length; ci += 1) {
            const cand = cc.candidates[ci];
            if (!cand || !isNonEmptyString(cand.id) || !NODE_ID_RE.test(cand.id)) {
              issues.push({
                code: 'invalid_compete_candidate_id',
                path: `${basePath}.competeConfig.candidates[${ci}].id`,
                message: `Compete candidate id at index ${ci} is invalid.`,
              });
            } else if (seenIds.has(cand.id)) {
              issues.push({
                code: 'duplicate_compete_candidate_id',
                path: `${basePath}.competeConfig.candidates[${ci}].id`,
                message: `Duplicate compete candidate id '${cand.id}'.`,
              });
            } else {
              seenIds.add(cand.id);
            }
            if (!cand || (!isNonEmptyString(cand.agentId) && !isNonEmptyString(cand.roleId))) {
              issues.push({
                code: 'missing_compete_candidate_target',
                path: `${basePath}.competeConfig.candidates[${ci}]`,
                message: `Compete candidate '${cand?.id ?? ci}' must specify agentId or roleId.`,
              });
            }
          }
        }
        if (
          cc.maxConcurrent !== undefined &&
          (!Number.isInteger(cc.maxConcurrent) || cc.maxConcurrent < 1 || cc.maxConcurrent > 6)
        ) {
          issues.push({
            code: 'invalid_compete_concurrency',
            path: `${basePath}.competeConfig.maxConcurrent`,
            message: 'competeConfig.maxConcurrent must be an integer between 1 and 6.',
          });
        }
      }
    }
    if (node.kind === 'team') {
      const tc = node.teamConfig;
      if (!tc || typeof tc !== 'object' || Array.isArray(tc)) {
        issues.push({
          code: 'missing_team_config',
          path: `${basePath}.teamConfig`,
          message: `Team node '${node.id}' must define teamConfig.`,
        });
      } else {
        if (!isNonEmptyString(tc.teamId) || tc.teamId.trim().length > 96) {
          issues.push({
            code: 'invalid_team_id',
            path: `${basePath}.teamConfig.teamId`,
            message: `Team node '${node.id}' requires a valid teamConfig.teamId.`,
          });
        }
        if (
          tc.modeOverride !== undefined &&
          !WORKFLOW_TEAM_STAGE_MODES.includes(tc.modeOverride)
        ) {
          issues.push({
            code: 'invalid_team_mode_override',
            path: `${basePath}.teamConfig.modeOverride`,
            message: `Invalid teamConfig.modeOverride '${String(tc.modeOverride)}'.`,
          });
        }
        if (
          tc.maxDurationSeconds !== undefined &&
          (!Number.isInteger(tc.maxDurationSeconds) || tc.maxDurationSeconds < 5 || tc.maxDurationSeconds > 3600)
        ) {
          issues.push({
            code: 'invalid_team_max_duration',
            path: `${basePath}.teamConfig.maxDurationSeconds`,
            message: 'teamConfig.maxDurationSeconds must be an integer between 5 and 3600.',
          });
        }
      }
      if (!isNonEmptyString(node.taskPrompt)) {
        issues.push({
          code: 'missing_team_task_prompt',
          path: `${basePath}.taskPrompt`,
          message: `Team node '${node.id}' requires a non-empty taskPrompt.`,
        });
      }
    }
    if (node.qualityGatePolicy !== undefined) {
      const gp = node.qualityGatePolicy;
      if (!gp || typeof gp !== 'object' || Array.isArray(gp)) {
        issues.push({
          code: 'invalid_quality_gate_policy',
          path: `${basePath}.qualityGatePolicy`,
          message: 'qualityGatePolicy must be a plain object.',
        });
      } else {
        if (
          gp.minContentQualityScore !== undefined &&
          (typeof gp.minContentQualityScore !== 'number' ||
            !Number.isFinite(gp.minContentQualityScore) ||
            gp.minContentQualityScore < 0 ||
            gp.minContentQualityScore > 100)
        ) {
          issues.push({
            code: 'invalid_quality_gate_policy',
            path: `${basePath}.qualityGatePolicy.minContentQualityScore`,
            message: 'minContentQualityScore must be a number between 0 and 100.',
          });
        }
        if (
          gp.maxReworkIterations !== undefined &&
          (!Number.isInteger(gp.maxReworkIterations) || gp.maxReworkIterations < 0 || gp.maxReworkIterations > 5)
        ) {
          issues.push({
            code: 'invalid_quality_gate_policy',
            path: `${basePath}.qualityGatePolicy.maxReworkIterations`,
            message: 'maxReworkIterations must be an integer between 0 and 5.',
          });
        }
      }
    }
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

    validateWorkflowRuntimeDependenciesV1(
      node.runtimeDependencies,
      `${basePath}.runtimeDependencies`,
      issues,
    );

    if (node.acceptDegradedFulfillment !== undefined && typeof node.acceptDegradedFulfillment !== 'boolean') {
      issues.push({
        code: 'invalid_degraded_fulfillment_policy',
        path: `${basePath}.acceptDegradedFulfillment`,
        message: `Node '${node.id}' acceptDegradedFulfillment must be a boolean.`,
      });
    }

    // Kind-specific contract checks
    switch (node.kind) {
      case 'agent': {
        const hasId = isNonEmptyString(node.agentId);
        const hasReq = node.agentRequirements !== undefined;
        const hasRole = isNonEmptyString(node.roleId);
        const selectorCount = (hasId ? 1 : 0) + (hasReq ? 1 : 0) + (hasRole ? 1 : 0);
        if (selectorCount !== 1) {
          issues.push({
            code: 'invalid_agent_node_selector',
            path: basePath,
            message: `Agent node '${node.id}' must specify exactly one of agentId, roleId, or agentRequirements.`,
          });
        }
        if (hasRole && !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){0,2}$/.test(node.roleId!.trim())) {
          issues.push({
            code: 'invalid_agent_role_id',
            path: `${basePath}.roleId`,
            message: `Agent node '${node.id}' has invalid roleId '${node.roleId}'.`,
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
    const reworkTargets = node.qualityGatePolicy?.reworkTargetStageIds;
    if (reworkTargets !== undefined) {
      if (!Array.isArray(reworkTargets) || reworkTargets.length === 0) {
        issues.push({
          code: 'invalid_quality_gate_policy',
          path: `nodes.${node.id}.qualityGatePolicy.reworkTargetStageIds`,
          message: `qualityGatePolicy.reworkTargetStageIds on '${node.id}' must be a non-empty array of stage IDs.`,
        });
      } else {
        for (const tid of reworkTargets) {
          if (typeof tid !== 'string' || !nodeMap.has(tid) || tid === node.id) {
            issues.push({
              code: 'invalid_quality_gate_policy',
              path: `nodes.${node.id}.qualityGatePolicy.reworkTargetStageIds`,
              message: `qualityGatePolicy.reworkTargetStageIds on '${node.id}' references invalid or self stage '${String(tid)}'.`,
            });
          }
        }
      }
    }
  }

  // Single-source-of-truth: auto-derive edges from dependsOn when edges is omitted
  const effectiveEdges: WorkflowEdgeDefinitionV1[] = Array.isArray(def.edges)
    ? def.edges
    : (() => {
        const derived: WorkflowEdgeDefinitionV1[] = [];
        for (const node of def.nodes ?? []) {
          for (const dep of node.dependsOn ?? []) {
            derived.push({ from: dep, to: node.id });
          }
        }
        return derived;
      })();

  if (effectiveEdges.length > MAX_WORKFLOW_EDGES) {
    issues.push({
      code: 'max_edges_exceeded',
      path: 'edges',
      message: `Derived workflow edge count (${effectiveEdges.length}) exceeds limit (${MAX_WORKFLOW_EDGES}).`,
    });
  }

  for (let i = 0; i < effectiveEdges.length; i += 1) {
    const edge = effectiveEdges[i];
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

  // Validate inputMappings and {{...}} prompt template variables against inputSchema / upstream deps
  const inputFieldNames = new Set(Object.keys(def.inputSchema?.fields ?? {}));
  for (const node of def.nodes ?? []) {
    const nodeDeps = depsByNode.get(node.id) ?? new Set<string>();
    if (node.inputMappings) {
      for (const [targetKey, sourceExpr] of Object.entries(node.inputMappings)) {
        if (sourceExpr.startsWith('$input.') || sourceExpr.startsWith('inputs.')) {
          const field = sourceExpr.startsWith('$input.')
            ? sourceExpr.slice('$input.'.length)
            : sourceExpr.slice('inputs.'.length);
          if (!inputFieldNames.has(field)) {
            issues.push({
              code: 'unknown_input_schema_mapping',
              path: `nodes.${node.id}.inputMappings.${targetKey}`,
              message: `Mapping '${sourceExpr}' references undeclared inputSchema field '${field}'.`,
            });
          }
        } else if (sourceExpr.startsWith('$node.') || sourceExpr.startsWith('nodes.')) {
          const rest = sourceExpr.startsWith('$node.')
            ? sourceExpr.slice('$node.'.length)
            : sourceExpr.slice('nodes.'.length);
          const parts = rest.split('.');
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
    if (typeof node.taskPrompt === 'string' && node.taskPrompt.includes('{{')) {
      for (const token of extractTemplateVariables(node.taskPrompt)) {
        if (token.startsWith('$input.') || token.startsWith('inputs.')) {
          const rootField = (token.startsWith('$input.') ? token.slice('$input.'.length) : token.slice('inputs.'.length)).split('.')[0] ?? '';
          if (inputFieldNames.size > 0 && !inputFieldNames.has(rootField)) {
            issues.push({
              code: 'unknown_prompt_variable',
              path: `nodes.${node.id}.taskPrompt`,
              message: `Prompt variable '{{${token}}}' references undeclared inputSchema field '${rootField}'.`,
            });
          }
        } else if (token.startsWith('$node.') || token.startsWith('nodes.')) {
          const rest = token.startsWith('$node.') ? token.slice('$node.'.length) : token.slice('nodes.'.length);
          const sourceNodeId = rest.split('.')[0] ?? '';
          if (!nodeDeps.has(sourceNodeId)) {
            issues.push({
              code: 'unlinked_prompt_variable',
              path: `nodes.${node.id}.taskPrompt`,
              message: `Prompt variable '{{${token}}}' references node '${sourceNodeId}' which is not a dependency of '${node.id}'.`,
            });
          }
        } else {
          const rootField = token.split('.')[0] ?? '';
          if (inputFieldNames.size > 0 && !inputFieldNames.has(rootField)) {
            issues.push({
              code: 'unknown_prompt_variable',
              path: `nodes.${node.id}.taskPrompt`,
              message: `Prompt variable '{{${token}}}' references undeclared inputSchema field '${rootField}'.`,
            });
          }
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

function normalizeRoleCapabilitySegment(roleId: string): string | null {
  const trimmed = roleId.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){1,2}$/.test(trimmed)) {
    return trimmed.toLowerCase().replaceAll('/', '_').slice(0, 64);
  }
  return null;
}

function getSnapshotCapabilities(
  snapshot: unknown,
): ReadonlyArray<{ key: string; value?: unknown }> {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const caps = (snapshot as { capabilities?: unknown }).capabilities;
  if (!Array.isArray(caps)) return [];
  return caps.filter(
    (f): f is { key: string; value?: unknown } =>
      Boolean(f) && typeof f === 'object' && typeof (f as { key?: unknown }).key === 'string',
  );
}

function selectWorkflowStageWorker(
  snapshot: unknown,
  roleId: string | undefined,
): SelectedRoleWorker | undefined {
  if (!snapshot || !roleId) return undefined;
  const segment = normalizeRoleCapabilitySegment(roleId);
  if (!segment) return undefined;
  const facts = getSnapshotCapabilities(snapshot);
  const readyFact = facts.find((fact) => fact.key === `worker.role.${segment}.ready_workers`);
  if (!readyFact || !Array.isArray(readyFact.value)) return undefined;
  const ready = readyFact.value.filter((worker): worker is string => typeof worker === 'string').slice(0, 32);
  const defaultWorker = facts.find((fact) => fact.key === `worker.role.${segment}.default_worker`)?.value;
  if (typeof defaultWorker === 'string' && ready.includes(defaultWorker)) {
    return { workerRef: defaultWorker, selectionReason: 'role_default' };
  }
  const first = ready[0];
  return first ? { workerRef: first, selectionReason: 'role_available_fallback' } : undefined;
}

export function resolveWorkflowPlacementV1(
  def: WorkflowDefinitionV1,
  candidates: NodeCapabilityMatchCandidateV1[],
  now = Date.now(),
  options?: ResolveWorkflowPlacementOptionsV1,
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

  const workflowDepReqs = compileRuntimeDependenciesToCapabilityRequirementsV1(def.runtimeDependencies);
  const roleReadinessPolicy: WorkflowRoleReadinessPolicy = def.placement.roleReadinessPolicy ?? 'auto';
  const fleetReportsRoleReadiness = candidates.some((c) =>
    getSnapshotCapabilities(c.snapshot).some(
      (f) => f.key.startsWith('worker.role.') && f.key.endsWith('.readiness'),
    ),
  );
  const candidateSnapshotByNodeId = new Map(candidates.map((c) => [c.nodeId, c.snapshot]));
  const stageRoleIds = new Map<string, string | undefined>();
  const stageSoftScoreByNode = new Map<string, Map<string, number>>();

  for (const node of def.nodes) {
    const nodeDepReqs = compileRuntimeDependenciesToCapabilityRequirementsV1(node.runtimeDependencies);
    const mergedDeps = mergeCapabilityRequirements(workflowDepReqs, nodeDepReqs);

    // P24.1: Implicit custom_tool_run dependency detection even when omitted from runtimeDependencies
    const implicitReqs: NodeCapabilityRequirementSetV1['hardRequirements'] = [];
    if (
      node.kind === 'worker_tool' &&
      node.toolName === 'custom_tool_run' &&
      typeof node.toolArgs?.['name'] === 'string' &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(node.toolArgs['name'].trim())
    ) {
      const slug = node.toolArgs['name'].trim().toLowerCase();
      const availKey = `tool.custom.${slug}.available`;
      const alreadyDeclared = mergedDeps.hardRequirements.some((r) => r.key === availKey);
      if (!alreadyDeclared) {
        implicitReqs.push({
          key: availKey,
          operator: 'equals',
          value: true,
          unit: 'none',
          minimumEvidenceState: 'declared',
        });
      }
    }

    const baseReqs = mergeCapabilityRequirements(
      def.placement.defaultCapabilityRequirements,
      node.capabilityRequirements,
    );
    const depsWithImplicit =
      implicitReqs.length > 0
        ? mergeCapabilityRequirements(mergedDeps, {
            schemaVersion: 1,
            hardRequirements: implicitReqs,
            softPreferences: [],
          })
        : mergedDeps;

    // P24.1: Automatic role-readiness requirement injection for agent & worker_tool stages
    let autoRoleReqs: NodeCapabilityRequirementSetV1 | undefined;
    let resolvedRoleId: string | undefined;
    if (roleReadinessPolicy !== 'off') {
      let explicitRoleOnNode = false;
      if (node.kind === 'agent') {
        if (isNonEmptyString(node.roleId)) {
          resolvedRoleId = node.roleId.trim();
          explicitRoleOnNode = true;
        } else if (options?.stageRoleBindings?.[node.id]) {
          resolvedRoleId = options.stageRoleBindings[node.id];
        }
      } else if (node.kind === 'worker_tool') {
        resolvedRoleId = 'general/tool_runner';
      }

      const shouldInjectRole =
        Boolean(resolvedRoleId) &&
        (roleReadinessPolicy === 'required' || explicitRoleOnNode || fleetReportsRoleReadiness);

      if (shouldInjectRole && resolvedRoleId) {
        const seg = normalizeRoleCapabilitySegment(resolvedRoleId);
        if (seg) {
          const roleKey = `worker.role.${seg}.readiness`;
          const alreadyHasRoleReq =
            baseReqs.hardRequirements.some((r) => r.key === roleKey) ||
            depsWithImplicit.hardRequirements.some((r) => r.key === roleKey);
          if (!alreadyHasRoleReq) {
            autoRoleReqs = {
              schemaVersion: 1,
              hardRequirements: [
                {
                  key: roleKey,
                  operator: 'equals',
                  value: 'ready',
                  unit: 'none',
                  minimumEvidenceState: 'declared',
                },
              ],
              softPreferences: [],
            };
          }
        }
      }
    }

    const effectiveReqs = mergeCapabilityRequirements(
      mergeCapabilityRequirements(baseReqs, depsWithImplicit),
      autoRoleReqs,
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
    stageEvidence.requirementSnapshot = effectiveReqs;
    stageSoftScoreByNode.set(
      node.id,
      new Map(match.candidates.map((c) => [c.nodeId, c.softPreferenceScorePercent])),
    );
    const selectedWorker = selectWorkflowStageWorker(
      match.selection ? candidateSnapshotByNodeId.get(match.selection.nodeId) : undefined,
      resolvedRoleId,
    );
    if (selectedWorker) stageEvidence.selectedWorker = selectedWorker;
    const shouldBuildDiff =
      depsWithImplicit.hardRequirements.length > 0 ||
      Boolean(autoRoleReqs) ||
      effectiveReqs.hardRequirements.some(
        (r) =>
          r.key === 'backend.summary.health' ||
          r.key.startsWith('worker.role.') ||
          r.key.startsWith('worker.external.') ||
          r.key.startsWith('worker.adapter.'),
      );
    if (shouldBuildDiff) {
      const diffByNode: Record<string, WorkflowStageDependencyDiffV1> = {};
      for (const cand of match.candidates) {
        const snap = candidateSnapshotByNodeId.get(cand.nodeId);
        const isNodeOffline =
          !snap ||
          cand.reasonCodes.includes('snapshot_unavailable') ||
          cand.reasonCodes.includes('snapshot_invalid') ||
          cand.unknownEvidence.some((u) => u.reasonCode === 'snapshot_invalid');

        if (isNodeOffline) {
          diffByNode[cand.nodeId] = {
            status: 'node_offline',
            missingBinaries: [],
            missingCustomTools: [],
            mismatchedCustomTools: [],
            missingPythonEnvs: [],
            missingFonts: false,
            missingInternetEgress: false,
            suggestedRecipe: 'node offline or capability snapshot unavailable; verify connectivity and kdk serve health',
          };
          continue;
        }

        const missingBinaries: string[] = [];
        const missingCustomTools: string[] = [];
        const mismatchedCustomTools: string[] = [];
        const missingPythonEnvs: string[] = [];
        const missingRoles: string[] = [];
        const incompatibleConstraints: string[] = [];
        const workerIssues: Array<{ worker: string; state: string; hint: string }> = [];
        const seenWorkerIssues = new Set<string>();
        let missingFonts = false;
        let missingInternetEgress = false;
        let backendSummaryHint: string | undefined;

        const failedKeys = [
          ...cand.hardRequirementFailures.map((f) => f.key),
          ...cand.unknownEvidence.map((u) => u.key),
        ];
        for (const k of failedKeys) {
          let handled = false;
          const binM = /^binary\.([a-z0-9_-]+)\.available$/.exec(k);
          if (binM && binM[1]) {
            if (!missingBinaries.includes(binM[1])) missingBinaries.push(binM[1]);
            handled = true;
          }
          const ctAvail = /^tool\.custom\.([a-z0-9_-]+)\.available$/.exec(k);
          if (ctAvail && ctAvail[1]) {
            if (!missingCustomTools.includes(ctAvail[1])) missingCustomTools.push(ctAvail[1]);
            handled = true;
          }
          const ctSha = /^tool\.custom\.([a-z0-9_-]+)\.sha256$/.exec(k);
          if (ctSha && ctSha[1]) {
            if (!mismatchedCustomTools.includes(ctSha[1])) mismatchedCustomTools.push(ctSha[1]);
            handled = true;
          }
          const pyM = /^runtime\.python_env\.([a-z0-9_-]+)\.ready$/.exec(k);
          if (pyM && pyM[1]) {
            if (!missingPythonEnvs.includes(pyM[1])) missingPythonEnvs.push(pyM[1]);
            handled = true;
          }
          const roleM = /^worker\.role\.([a-z0-9_-]+)\.readiness$/.exec(k);
          if (roleM && roleM[1]) {
            if (!missingRoles.includes(roleM[1])) missingRoles.push(roleM[1]);
            handled = true;
          }
          const extM = /^worker\.external\.([a-z0-9_-]+)\.(?:available|state)$/.exec(k);
          if (extM && extM[1]) {
            const wId = extM[1];
            if (!seenWorkerIssues.has(`ext:${wId}`)) {
              seenWorkerIssues.add(`ext:${wId}`);
              const stateFact = getSnapshotCapabilities(snap).find((f) => f.key === `worker.external.${wId}.state`);
              const wState = typeof stateFact?.value === 'string' ? stateFact.value : 'unavailable';
              const hint =
                wState === 'auth_missing'
                  ? `authenticate external worker '${wId}' (e.g. CLI login or API key env)`
                  : wState === 'auth_failed'
                    ? `re-authenticate or update API key for '${wId}' (circuit cooling down)`
                    : wState === 'quota_exceeded'
                      ? `external worker '${wId}' hit rate/quota limit (wait for cooldown or check billing)`
                      : wState === 'binary_missing'
                        ? `install executable for external worker '${wId}' on PATH`
                        : wState === 'env_missing'
                          ? `set required environment variables for external worker '${wId}'`
                          : wState === 'disabled'
                            ? `enable external worker '${wId}'`
                            : `register and configure external worker '${wId}'`;
              workerIssues.push({ worker: wId, state: wState, hint });
            }
            handled = true;
          }
          const adapterM = /^worker\.adapter\.([a-z0-9_-]+)\.(?:available|state)$/.exec(k);
          if (adapterM && adapterM[1]) {
            const aId = adapterM[1];
            if (!seenWorkerIssues.has(`adapter:${aId}`)) {
              seenWorkerIssues.add(`adapter:${aId}`);
              const stateFact = getSnapshotCapabilities(snap).find((f) => f.key === `worker.adapter.${aId}.state`);
              const aState = typeof stateFact?.value === 'string' ? stateFact.value : 'unavailable';
              const hint =
                aState === 'degraded_fallback'
                  ? `install '${aId === 'pi_worker' ? 'pi' : aId}' CLI for native OS-sandboxed execution or allow generic_agent fallback`
                  : `install or enable built-in adapter '${aId}'`;
              workerIssues.push({ worker: `builtin:${aId}`, state: aState, hint });
            }
            handled = true;
          }
          if (k === 'font.cjk.available') {
            missingFonts = true;
            handled = true;
          }
          if (k === 'network.egress.internet') {
            missingInternetEgress = true;
            handled = true;
          }
          if (k === 'backend.summary.health') {
            const activeFact = getSnapshotCapabilities(snap).find((f) => f.key === 'backend.summary.active_health');
            if (activeFact?.value === 'ready') {
              backendSummaryHint =
                "Node bound backends are ready (backend.summary.active_health == 'ready') while an unbound backend is offline; replace legacy backend.summary.health == 'ready' with backend.summary.active_health == 'ready' or rely on automatic role readiness.";
            }
            handled = true;
          }
          if (!handled && !incompatibleConstraints.includes(k)) {
            incompatibleConstraints.push(k);
          }
        }

        const hasGap =
          missingBinaries.length > 0 ||
          missingCustomTools.length > 0 ||
          mismatchedCustomTools.length > 0 ||
          missingPythonEnvs.length > 0 ||
          missingRoles.length > 0 ||
          workerIssues.length > 0 ||
          missingFonts ||
          missingInternetEgress ||
          Boolean(backendSummaryHint);

        const isIncompatible = !hasGap && (incompatibleConstraints.length > 0 || cand.status !== 'eligible');

        let suggestedRecipe: string | undefined;
        if (hasGap) {
          const hints: string[] = [];
          if (missingRoles.length > 0) hints.push(`enable/bind ready roles: ${missingRoles.join(', ')}`);
          if (workerIssues.length > 0) {
            hints.push(`fix workers: ${workerIssues.map((wi) => `${wi.worker} (${wi.state}: ${wi.hint})`).join('; ')}`);
          }
          if (missingBinaries.length > 0) hints.push(`install binaries: ${missingBinaries.join(', ')}`);
          if (missingPythonEnvs.length > 0) hints.push(`provision uv env: ${missingPythonEnvs.join(', ')}`);
          if (missingCustomTools.length > 0 || mismatchedCustomTools.length > 0) {
            hints.push(`sync custom tools: ${[...new Set([...missingCustomTools, ...mismatchedCustomTools])].join(', ')}`);
          }
          if (missingFonts) hints.push('install CJK fonts (fonts-noto-cjk)');
          if (missingInternetEgress) hints.push('enable outbound internet egress or use offline fallback');
          if (backendSummaryHint) hints.push('use backend.summary.active_health or role readiness instead of backend.summary.health');
          if (incompatibleConstraints.length > 0) hints.push(`incompatible constraints: ${incompatibleConstraints.join(', ')}`);
          suggestedRecipe = hints.join(' | ');
        } else if (isIncompatible) {
          suggestedRecipe =
            incompatibleConstraints.length > 0
              ? `incompatible node capabilities: ${incompatibleConstraints.join(', ')}`
              : 'node rejected by non-dependency hard requirements';
        }

        diffByNode[cand.nodeId] = {
          status: hasGap ? 'missing_dependencies' : isIncompatible ? 'incompatible' : 'ready',
          missingBinaries,
          missingCustomTools,
          mismatchedCustomTools,
          missingPythonEnvs,
          missingFonts,
          missingInternetEgress,
          ...(missingRoles.length > 0 ? { missingRoles } : {}),
          ...(workerIssues.length > 0 ? { workerIssues } : {}),
          ...(incompatibleConstraints.length > 0 ? { incompatibleConstraints } : {}),
          ...(backendSummaryHint ? { backendSummaryHint } : {}),
          ...(suggestedRecipe ? { suggestedRecipe } : {}),
        };
      }
      stageEvidence.dependencyDiff = diffByNode;
    }
    stageRoleIds.set(node.id, resolvedRoleId);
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
    if (selectedSingleNodeId) {
      const commonSnapshot = candidateSnapshotByNodeId.get(selectedSingleNodeId);
      for (const stage of stages) {
        stage.selectedNodeId = selectedSingleNodeId;
        const selectedWorker = selectWorkflowStageWorker(commonSnapshot, stageRoleIds.get(stage.nodeId));
        if (selectedWorker) stage.selectedWorker = selectedWorker;
        else delete stage.selectedWorker;
      }
    }
    if (sharedEligibleNodeIds.length === 0) {
      issues.push({
        code: 'no_common_single_node',
        path: 'placement.strategy',
        message: 'No single node satisfies hard capability requirements for all stages.',
      });
    }
  } else if (stages.length > 0) {
    // Capability-aware & wave-aware load spreading for per_stage / multi_node placement:
    // 1) For single-stage and multi-stage heavy LLM waves (agent / compete / team), prefer
    //    idle higher-capacity / GPU / higher-RAM nodes over low-spec CPU VPS nodes when soft
    //    preference scores are tied (avoiding alphabetical bias toward e.g. 1GB 'gcp-us').
    // 2) Within multi-stage parallel waves, spread stages across distinct eligible nodes
    //    weighted by live + wave-assigned load ratio (active + queued + assigned) / capacity.
    const nodeById = new Map(def.nodes.map((n) => [n.id, n]));
    const depthMemo = new Map<string, number>();
    const computeWaveDepth = (id: string, visiting = new Set<string>()): number => {
      const cached = depthMemo.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const nd = nodeById.get(id);
      let d = 0;
      if (nd && nd.dependsOn.length > 0) {
        for (const dep of nd.dependsOn) {
          d = Math.max(d, computeWaveDepth(dep, visiting) + 1);
        }
      }
      visiting.delete(id);
      depthMemo.set(id, d);
      return d;
    };

    const extractNodeComputeProfile = (
      nodeId: string,
    ): { capacity: number; active: number; queued: number; hwTierScore: number } => {
      const snap = candidateSnapshotByNodeId.get(nodeId);
      const caps = getSnapshotCapabilities(snap);
      let capacity = 2;
      let active = 0;
      let queued = 0;
      let hasGpu = false;
      let memGb = 0;
      let cores = 0;
      for (const fact of caps) {
        if (
          (fact.key === 'worker.slots.model.limit' ||
            fact.key === 'runtime.scheduler.effective_model_limit' ||
            fact.key === 'worker.model.concurrency') &&
          typeof fact.value === 'number' &&
          fact.value > 0
        ) {
          capacity = Math.max(1, Math.round(fact.value));
        } else if (
          (fact.key === 'worker.slots.model.active' ||
            fact.key === 'runtime.scheduler.active_model_workers') &&
          typeof fact.value === 'number' &&
          fact.value >= 0
        ) {
          active = Math.round(fact.value);
        } else if (fact.key === 'worker.queue.depth' && typeof fact.value === 'number' && fact.value >= 0) {
          queued = Math.round(fact.value);
        } else if (fact.key === 'gpu.present' && fact.value === true) {
          hasGpu = true;
        } else if (fact.key === 'memory.total_bytes' && typeof fact.value === 'number' && fact.value > 0) {
          memGb = Math.round(fact.value / (1024 * 1024 * 1024));
        } else if (
          memGb === 0 &&
          fact.key === 'memory.available_bytes' &&
          typeof fact.value === 'number' &&
          fact.value > 0
        ) {
          memGb = Math.round(fact.value / (1024 * 1024 * 1024));
        } else if (fact.key === 'cpu.logical_cores' && typeof fact.value === 'number' && fact.value > 0) {
          cores = Math.round(fact.value);
        }
      }
      const hwTierScore =
        (hasGpu ? 1000 : 0) + capacity * 50 + Math.min(memGb, 256) * 2 + Math.min(cores, 64);
      return { capacity, active, queued, hwTierScore };
    };

    const waves = new Map<number, WorkflowStagePlacementEvidenceV1[]>();
    for (const st of stages) {
      const nd = nodeById.get(st.nodeId);
      if (!nd) continue;
      if (nd.kind !== 'agent' && nd.kind !== 'compete' && nd.kind !== 'team') continue;
      if (st.eligibleNodeIds.length < 2) continue;
      if (nd.allowedNodes && nd.allowedNodes.length === 1) continue;
      const wave = computeWaveDepth(st.nodeId);
      const bucket = waves.get(wave) ?? [];
      bucket.push(st);
      waves.set(wave, bucket);
    }

    for (const waveStages of waves.values()) {
      const assignedInWave = new Map<string, number>();
      const isMultiStageWave = waveStages.length >= 2;
      for (const st of waveStages) {
        const softMap = stageSoftScoreByNode.get(st.nodeId);
        const topSoftScore = st.selectedNodeId ? (softMap?.get(st.selectedNodeId) ?? 0) : 0;

        // Preserve original eligible order; for single-stage waves only tie-break among nodes
        // with the same top explicit softPreference score so explicit softPreferences always win.
        const rawCandidates = st.selectedNodeId && st.eligibleNodeIds.includes(st.selectedNodeId)
          ? [st.selectedNodeId, ...st.eligibleNodeIds.filter((id) => id !== st.selectedNodeId)]
          : [...st.eligibleNodeIds];
        const orderedCandidates = isMultiStageWave
          ? rawCandidates
          : rawCandidates.filter((id) => (softMap?.get(id) ?? 0) >= topSoftScore);

        let bestNodeId = orderedCandidates[0] ?? rawCandidates[0]!;
        let bestLoadRatio = Number.POSITIVE_INFINITY;
        let bestAssigned = Number.POSITIVE_INFINITY;
        let bestHwTier = -1;
        for (const candId of orderedCandidates) {
          const assigned = assignedInWave.get(candId) ?? 0;
          const { capacity, active, queued, hwTierScore } = extractNodeComputeProfile(candId);
          const loadRatio = (active + queued + assigned) / capacity;
          const betterLoad = loadRatio < bestLoadRatio - 1e-9;
          const tiedLoad = Math.abs(loadRatio - bestLoadRatio) <= 1e-9;
          const betterAssigned = tiedLoad && assigned < bestAssigned;
          const tiedAssigned = tiedLoad && assigned === bestAssigned;
          const betterHw = tiedAssigned && hwTierScore > bestHwTier;
          if (betterLoad || betterAssigned || betterHw) {
            bestLoadRatio = loadRatio;
            bestAssigned = assigned;
            bestHwTier = hwTierScore;
            bestNodeId = candId;
          }
        }
        assignedInWave.set(bestNodeId, (assignedInWave.get(bestNodeId) ?? 0) + 1);
        if (bestNodeId !== st.selectedNodeId) {
          st.selectedNodeId = bestNodeId;
          const snap = candidateSnapshotByNodeId.get(bestNodeId);
          const selectedWorker = selectWorkflowStageWorker(snap, stageRoleIds.get(st.nodeId));
          if (selectedWorker) st.selectedWorker = selectedWorker;
          else delete st.selectedWorker;
        }
      }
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
    const isToolRunnerNode =
      Boolean(node.inputs?.tool) &&
      (node.agent_id === 'builtin:general/tool_runner' || node.agent_id === 'role:general/tool_runner');
    if (isToolRunnerNode && node.inputs?.tool) {
      return {
        id: node.id,
        kind: 'worker_tool',
        description: node.description,
        dependsOn: [...node.depends_on],
        timeoutSeconds: node.timeout_seconds,
        capabilityRequirements: node.capability_requirements,
        toolName: node.inputs.tool,
        toolArgs: node.inputs.tool_args ? { ...node.inputs.tool_args } : undefined,
      };
    }
    return {
      id: node.id,
      kind: 'agent',
      description: node.description,
      dependsOn: [...node.depends_on],
      timeoutSeconds: node.timeout_seconds,
      capabilityRequirements: node.capability_requirements,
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
