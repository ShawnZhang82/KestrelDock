import {
  buildDeclaredAgentCapabilityProfile,
  type AgentCapabilityProfile,
} from '../agent-capability-profile.js';
import {
  AgentQualityReportOptionsSchema,
  buildAgentQualityReport,
  type AgentQualityReport,
} from '../agent-quality-metrics.js';
import type { AgentRegistry, AgentRegistryEntry } from '../agent-registry.js';
import { inferPermissionProfileFromLegacy } from '../permission-profile.js';
import {
  AgentRoutingRequirementsSchema,
  planAgentRoute as buildAgentRoutePlan,
  type AgentRoutePlan,
} from '../agent-routing.js';
import type { LoadedConfig } from '../config.js';
import type { TaskSummaryView } from '../dispatcher.js';
import type {
  AgentExecutionCheckpointRecord,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedVerificationResultRecord,
} from '../execution-fabric-hook.js';
import type { McpClientPool } from '../mcp-client-pool.js';
import {
  assertDataPolicyCompliance,
  assertToolPermission,
  PolicyViolationError,
} from '../policy.js';
import type { RoleRegistry } from '../registry.js';
import type { StateStore } from '../state-store.js';
import type {
  ArtifactEntry,
  ExternalWorkerConfig,
  InferenceBackend,
  TaskRecord,
  TaskStatus,
} from '../types.js';
import {
  expandRoleAllowedWorkers,
  getRoleAllowedWorkers,
  parseWorkerRef,
  type SaveWorkerInput,
  type WorkerRegistry,
} from '../worker-registry.js';
import { buildAgentEffectivePreview, getEffectiveDelegationConfig, getSystemAssistantDefaultSoul } from '../agent-effective-config.js';

export interface AgentCatalogEntryView {
  id: string;
  version: string;
  active_version: string;
  owner: string;
  role: string;
  description: string;
  nickname?: string;
  avatar?: string;
  chat_pinned?: boolean;
  display_name?: string;
  name?: string;
  compatibility?: AgentRegistryEntry['compatibility'];
  preferred_worker?: string;
  network_scope?: 'local_only' | 'any';
  mcp_tools?: Array<{ server: string; allow: string[] }>;
  skills?: string[];
  persona_overlay?: string;
  reasoning_style?: AgentRegistryEntry['reasoning_style'];
  model_tier?: AgentRegistryEntry['model_tier'];
  focus_bias?: string[];
  memory_namespace?: string;
  allowed_workflows?: string[];
  source: AgentRegistryEntry['source'];
  chat_exposure: AgentRegistryEntry['chat_exposure'];
  has_local_override?: boolean;
  has_custom_soul?: boolean;
  delegation_enabled?: boolean;
  allowed_subagents?: string[];
  data_policy?: 'local_only' | 'cloud_allowed';
  enabled: boolean;
  effective_enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  deprecated: boolean;
  rollout_candidate: boolean;
  versions_count: number;
  declared_capability: {
    role: string;
    adapter: string | null;
    capability: string | null;
    backend: string | null;
    model_id: string | null;
    permission_tier: string;
    write_access: string;
    data_policy: string;
    sandbox_profile: string;
    built_in_tools: string[];
    mcp_tools: Array<{ server: string; allow: string[] }>;
    max_turns: number | null;
    max_retries: number | null;
    timeout_seconds: number | null;
  };
  verified_runtime_readiness: {
    overall_status: AgentCapabilityProfile['overall_status'];
    verification_requested: boolean;
    role: AgentCapabilityProfile['verified']['role'] | null;
    built_in_tools: AgentCapabilityProfile['verified']['built_in_tools'] | null;
    mcp_tools: AgentCapabilityProfile['verified']['mcp_tools'] | null;
    worker: AgentCapabilityProfile['verified']['worker'] | null;
    backend: AgentCapabilityProfile['verified']['backend'] | null;
    context_limits: AgentCapabilityProfile['verified']['context_limits'] | null;
  };
  links: {
    capabilities: string;
    quality_report: string;
    versions: string;
    runs: string;
  };
}

export interface AgentRunSummaryView {
  run_id: string;
  agent_id: string | null;
  agent_version: string | null;
  role: string;
  status: TaskStatus;
  node_id: string;
  trace_id: string | null;
  parent_run_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  error: { code: string; message: string } | null;
  stop_reason: string | null;
  effective_adapter?: string | null;
  fallback_reason?: string | null;
  turns_used: number | null;
  tool_calls_used: number | null;
  tokens_used: number | null;
  child_runs_count: number;
  artifacts_count: number;
  verification_outcome: PersistedVerificationResultRecord['outcome'] | null;
  recovery_action: PersistedRecoveryPlanRecord['action'] | null;
  links: {
    detail: string;
    trace_timeline: string | null;
    quality_report: string;
  };
}

export interface AgentRunDetailView {
  run: TaskSummaryView;
  agent_id: string | null;
  agent_version: string | null;
  role: string;
  status: TaskStatus;
  node_id: string;
  trace_id: string | null;
  parent_run_id: string | null;
  stop_reason: string | null;
  contract_summary: {
    contract_id: string;
    contract_hash: string;
    execution_mode: string;
    placement_scope: string;
    placement_strategy: string;
    objective: string | null;
    acceptance_criteria: string[];
    budget: Record<string, unknown> | null;
    permission_scope: Record<string, unknown> | null;
    frozen_at: string;
  } | null;
  plan_summary: PersistedAgentLocalPlanRecord | null;
  checkpoint: AgentExecutionCheckpointRecord | null;
  child_runs: Array<{
    run_id: string;
    agent_id: string | null;
    agent_version: string | null;
    role: string;
    status: TaskStatus;
    created_at: string;
    finished_at: string | null;
    stop_reason: string | null;
  }>;
  artifacts: ArtifactEntry[];
  verification_result: PersistedVerificationResultRecord | null;
  recovery_plan: PersistedRecoveryPlanRecord | null;
  links: {
    trace_timeline: string | null;
    quality_report: string;
    task_events: string;
  };
}


export interface AgentOperationsServiceDeps {
  config: LoadedConfig;
  stateStore: StateStore;
  getRegistry: () => RoleRegistry;
  agentRegistry: AgentRegistry;
  getBackends: () => Map<string, InferenceBackend>;
  mcpPool: McpClientPool;
  workerRegistry: WorkerRegistry;
  formatTaskView: (task: TaskRecord) => TaskSummaryView;
}

export class AgentOperationsService {
  private readonly config: LoadedConfig;
  private readonly stateStore: StateStore;
  private readonly getRegistry: () => RoleRegistry;
  private readonly agentRegistry: AgentRegistry;
  private readonly getBackends: () => Map<string, InferenceBackend>;
  private readonly mcpPool: McpClientPool;
  private readonly workerRegistry: WorkerRegistry;
  private readonly formatTaskViewFn: (task: TaskRecord) => TaskSummaryView;

  constructor(deps: AgentOperationsServiceDeps) {
    this.config = deps.config;
    this.stateStore = deps.stateStore;
    this.getRegistry = deps.getRegistry;
    this.agentRegistry = deps.agentRegistry;
    this.getBackends = deps.getBackends;
    this.mcpPool = deps.mcpPool;
    this.workerRegistry = deps.workerRegistry;
    this.formatTaskViewFn = deps.formatTaskView;
  }

  /**
  /**
   * P14.6 — Read-only Agent catalog view separating declared capabilities from verified runtime readiness.
   */
  public async listAgentCatalogView(
    options: { enabledOnly?: boolean; verify?: boolean } = {},
  ): Promise<AgentCatalogEntryView[]> {
    const agents = this.agentRegistry.listAgents({ enabledOnly: options.enabledOnly });
    const entries: AgentCatalogEntryView[] = [];
    for (const agent of agents) {
      const role = this.getRegistry().get(agent.role);
      const binding = role?.capability ? this.config.capabilityBindings[role.capability] ?? null : null;
      const profile = await this.getAgentCapabilityProfile(agent.id, {
        verify: options.verify === true,
        version: agent.version,
      });
      const versions = this.agentRegistry.listAgentVersions(agent.id);
      entries.push({
        id: agent.id,
        version: agent.version,
        active_version: agent.version,
        owner: agent.owner,
        role: agent.role,
        description: agent.description,
        ...(agent.nickname ? { nickname: agent.nickname } : {}),
        ...(agent.avatar ? { avatar: agent.avatar } : {}),
        chat_pinned: agent.chat_pinned !== false,
        display_name: agent.display_name || agent.name || agent.id,
        name: agent.display_name || agent.name || agent.id,
        compatibility: agent.compatibility,
        ...(agent.preferred_worker ? { preferred_worker: agent.preferred_worker } : {}),
        ...(agent.network_scope ? { network_scope: agent.network_scope } : {}),
        ...(agent.mcp_tools !== undefined
          ? { mcp_tools: agent.mcp_tools.map((m) => ({ server: m.server, allow: [...m.allow] })) }
          : {}),
        ...(agent.skills && agent.skills.length > 0 ? { skills: [...agent.skills] } : {}),
        ...(agent.persona_overlay ? { persona_overlay: agent.persona_overlay } : {}),
        ...(agent.reasoning_style ? { reasoning_style: agent.reasoning_style } : {}),
        ...(agent.model_tier ? { model_tier: agent.model_tier } : {}),
        ...(agent.focus_bias ? { focus_bias: [...agent.focus_bias] } : {}),
        ...(agent.memory_namespace ? { memory_namespace: agent.memory_namespace } : {}),
        ...(agent.allowed_workflows && agent.allowed_workflows.length > 0
          ? { allowed_workflows: [...agent.allowed_workflows] }
          : {}),
        source: agent.source,
        chat_exposure: agent.chat_exposure ?? (agent.source === 'local_registry' ? 'assistant' : 'subagent'),
        has_local_override: agent.has_local_override ?? false,
        has_custom_soul: Boolean(agent.soul && agent.soul.trim()),
        delegation_enabled: getEffectiveDelegationConfig(agent).enabled,
        ...(getEffectiveDelegationConfig(agent).allowedSubagents !== undefined
          ? { allowed_subagents: [...getEffectiveDelegationConfig(agent).allowedSubagents!] }
          : {}),
        data_policy: agent.data_policy ?? role?.data_policy,
        enabled: agent.enabled,
        effective_enabled: agent.effective_enabled,
        compatible: agent.compatible,
        compatibility_reason: agent.compatibility_reason ?? null,
        deprecated: Boolean(agent.deprecated),
        rollout_candidate: Boolean(agent.rollout_candidate),
        versions_count: versions.length,
        declared_capability: {
          role: agent.role,
          adapter: role?.adapter ?? null,
          capability: role?.capability ?? null,
          backend: binding?.backend ?? null,
          model_id: binding?.model_id ?? null,
          permission_tier: role?.permission_tier ?? 'read',
          write_access: role?.write_access ?? 'none',
          data_policy: role?.data_policy ?? 'local_only',
          sandbox_profile: role?.sandbox_profile ?? 'readonly_local_only',
          built_in_tools: role ? [...role.tools] : [],
          mcp_tools: role ? role.mcp_tools.map((m) => ({ server: m.server, allow: [...m.allow] })) : [],
          max_turns: role?.max_turns ?? null,
          max_retries: role?.max_retries ?? null,
          timeout_seconds: role?.timeout_seconds ?? null,
        },
        verified_runtime_readiness: profile
          ? {
              overall_status: profile.overall_status,
              verification_requested: profile.verification_requested,
              role: profile.verified.role,
              built_in_tools: profile.verified.built_in_tools,
              mcp_tools: profile.verified.mcp_tools,
              worker: profile.verified.worker,
              backend: profile.verified.backend,
              context_limits: profile.verified.context_limits,
            }
          : {
              overall_status: 'unavailable',
              verification_requested: options.verify === true,
              role: null,
              built_in_tools: null,
              mcp_tools: null,
              worker: null,
              backend: null,
              context_limits: null,
            },
        links: {
          capabilities: `/api/agents/${encodeURIComponent(agent.id)}/capabilities?verify=true`,
          quality_report: `/api/agents/quality?agent_id=${encodeURIComponent(agent.id)}`,
          versions: `/api/agents/${encodeURIComponent(agent.id)}/versions`,
          runs: `/api/agents/runs?agent_id=${encodeURIComponent(agent.id)}`,
        },
      });
    }
    return entries;
  }

  /**
   * P14.6 — Filtered list of Agent runs with plan/checkpoint/verification/recovery summaries and trace/quality links.
   */
  public listAgentRuns(
    filter: {
      agentId?: string;
      agentVersion?: string;
      status?: TaskStatus;
      nodeId?: string;
      since?: string;
      until?: string;
      tenantId?: string;
      limit?: number;
    } = {},
  ): AgentRunSummaryView[] {
    const requestedLimit = Number.isFinite(filter.limit) ? Math.min(200, Math.max(1, Math.floor(filter.limit!))) : 50;
    const scanLimit = Math.min(500, Math.max(requestedLimit * 4, 200));
    const sinceMs = filter.since ? Date.parse(filter.since) : NaN;
    const untilMs = filter.until ? Date.parse(filter.until) : NaN;

    const tasks = this.stateStore.listTasks({
      status: filter.status,
      tenantId: filter.tenantId,
      limit: scanLimit,
    });

    const results: AgentRunSummaryView[] = [];
    for (const task of tasks) {
      const createdMs = Date.parse(task.createdAt);
      if (Number.isFinite(sinceMs) && Number.isFinite(createdMs) && createdMs < sinceMs) continue;
      if (Number.isFinite(untilMs) && Number.isFinite(createdMs) && createdMs > untilMs) continue;

      const view = this.formatTaskViewFn(task);
      const nodeId = task.auditContext?.originNodeId ?? view.node_id ?? 'local';
      let resolvedAgentId = view.agent_id ?? task.auditContext?.agentId ?? null;
      let resolvedAgentVersion = view.agent_version ?? null;
      if (!resolvedAgentId && task.taskContract) {
        try {
          const parsed = JSON.parse(task.taskContract.contractJson) as {
            selector?: { agentId?: unknown; agentVersion?: unknown };
          };
          if (typeof parsed.selector?.agentId === 'string') resolvedAgentId = parsed.selector.agentId;
          if (!resolvedAgentVersion && typeof parsed.selector?.agentVersion === 'string') {
            resolvedAgentVersion = parsed.selector.agentVersion;
          }
        } catch {
          // ignore
        }
      }

      if (filter.agentId && resolvedAgentId !== filter.agentId) continue;
      if (filter.agentVersion && resolvedAgentVersion !== filter.agentVersion) continue;
      if (filter.nodeId && nodeId !== filter.nodeId) continue;

      const traceId = task.auditContext?.traceId ?? null;
      const children = this.stateStore.listChildTasks(task.runId);
      const stopReason =
        task.agentCheckpoint?.stopReason
        ?? task.errorCode
        ?? (task.status === 'succeeded' ? 'objective_completed' : null);

      results.push({
        run_id: task.runId,
        agent_id: resolvedAgentId,
        agent_version: resolvedAgentVersion,
        role: task.role,
        status: task.status,
        node_id: nodeId,
        trace_id: traceId,
        parent_run_id: task.auditContext?.parentRunId ?? null,
        created_at: task.createdAt,
        started_at: task.startedAt,
        finished_at: task.finishedAt,
        summary: task.summary,
        error: view.error,
        stop_reason: stopReason,
        effective_adapter: view.metrics?.effectiveAdapter ?? null,
        fallback_reason: view.metrics?.fallbackReason ?? null,
        turns_used: task.agentCheckpoint?.turnsUsed ?? view.metrics?.turns ?? null,
        tool_calls_used: task.agentCheckpoint?.toolCallsUsed ?? view.metrics?.toolCalls ?? null,
        tokens_used: task.agentCheckpoint?.tokensUsed ?? null,
        child_runs_count: children.length,
        artifacts_count: view.artifacts.length,
        verification_outcome: task.verificationResult?.outcome ?? null,
        recovery_action: task.recoveryPlan?.action ?? null,
        links: {
          detail: `/api/agents/runs/${encodeURIComponent(task.runId)}`,
          trace_timeline: traceId ? `/api/traces/${encodeURIComponent(traceId)}/timeline` : null,
          quality_report: resolvedAgentId
            ? `/api/agents/quality?agent_id=${encodeURIComponent(resolvedAgentId)}`
            : '/api/agents/quality',
        },
      });

      if (results.length >= requestedLimit) break;
    }

    return results;
  }

  /**
   * P14.6 — Detailed observability view for a single Agent run (plan, turns, tool calls,
   * child runs, artifacts, budgets, verification evidence, recovery plan, stop reason, links).
   */
  public getAgentRunDetail(runId: string, tenantId?: string): AgentRunDetailView | null {
    const task = this.stateStore.getTask(runId);
    if (!task) return null;
    if (tenantId !== undefined && task.auditContext?.tenantId !== tenantId) {
      return null;
    }
    const view = this.formatTaskViewFn(task);
    const nodeId = task.auditContext?.originNodeId ?? view.node_id ?? 'local';
    let resolvedAgentId = view.agent_id ?? task.auditContext?.agentId ?? null;
    let resolvedAgentVersion = view.agent_version ?? null;
    let contractSummary: AgentRunDetailView['contract_summary'] = null;
    if (task.taskContract) {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(task.taskContract.contractJson) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const selector = parsed?.['selector'] as Record<string, unknown> | undefined;
      if (!resolvedAgentId && typeof selector?.['agentId'] === 'string') {
        resolvedAgentId = selector['agentId'];
      }
      if (!resolvedAgentVersion && typeof selector?.['agentVersion'] === 'string') {
        resolvedAgentVersion = selector['agentVersion'];
      }
      contractSummary = {
        contract_id: task.taskContract.contractId,
        contract_hash: task.taskContract.contractHash,
        execution_mode: task.taskContract.executionMode,
        placement_scope: task.taskContract.placementScope,
        placement_strategy: task.taskContract.placementStrategy,
        objective: typeof parsed?.['objective'] === 'string' ? parsed['objective'] : null,
        acceptance_criteria: Array.isArray(parsed?.['acceptanceCriteria'])
          ? (parsed!['acceptanceCriteria'] as unknown[]).filter((c): c is string => typeof c === 'string')
          : [],
        budget:
          parsed?.['budget'] && typeof parsed['budget'] === 'object' && !Array.isArray(parsed['budget'])
            ? (parsed['budget'] as Record<string, unknown>)
            : null,
        permission_scope:
          parsed?.['permissionScope'] && typeof parsed['permissionScope'] === 'object' && !Array.isArray(parsed['permissionScope'])
            ? (parsed['permissionScope'] as Record<string, unknown>)
            : null,
        frozen_at: task.taskContract.frozenAt,
      };
    }

    const childRows = this.stateStore
      .listChildTasks(runId)
      .filter((child) => tenantId === undefined || child.auditContext?.tenantId === tenantId);
    const childRuns = childRows.map((child) => {
      const childView = this.formatTaskViewFn(child);
      return {
        run_id: child.runId,
        agent_id: childView.agent_id ?? child.auditContext?.agentId ?? null,
        agent_version: childView.agent_version ?? null,
        role: child.role,
        status: child.status,
        created_at: child.createdAt,
        finished_at: child.finishedAt,
        stop_reason:
          child.agentCheckpoint?.stopReason
          ?? child.errorCode
          ?? (child.status === 'succeeded' ? 'objective_completed' : null),
      };
    });

    const traceId = task.auditContext?.traceId ?? null;
    const stopReason =
      task.agentCheckpoint?.stopReason
      ?? task.errorCode
      ?? (task.status === 'succeeded' ? 'objective_completed' : null);

    return {
      run: view,
      agent_id: resolvedAgentId,
      agent_version: resolvedAgentVersion,
      role: task.role,
      status: task.status,
      node_id: nodeId,
      trace_id: traceId,
      parent_run_id: task.auditContext?.parentRunId ?? null,
      stop_reason: stopReason,
      contract_summary: contractSummary,
      plan_summary: task.agentPlan ?? null,
      checkpoint: task.agentCheckpoint ?? null,
      child_runs: childRuns,
      artifacts: view.artifacts,
      verification_result: task.verificationResult ?? null,
      recovery_plan: task.recoveryPlan ?? null,
      links: {
        trace_timeline: traceId ? `/api/traces/${encodeURIComponent(traceId)}/timeline` : null,
        quality_report: resolvedAgentId
          ? `/api/agents/quality?agent_id=${encodeURIComponent(resolvedAgentId)}`
          : '/api/agents/quality',
        task_events: `/api/tasks/${encodeURIComponent(runId)}/events`,
      },
    };
  }

  public listAgents(options: { enabledOnly?: boolean; explicitOnly?: boolean } = {}): AgentRegistryEntry[] {
    return this.agentRegistry.listAgents(options);
  }

  public registerAgent(input: unknown): AgentRegistryEntry {
    return this.agentRegistry.registerAgent(input);
  }

  public listAgentVersions(agentId: string) {
    return this.agentRegistry.listAgentVersions(agentId);
  }

  public upsertAgent(input: Parameters<AgentRegistry['upsertAgent']>[0]) {
    return this.agentRegistry.upsertAgent(input);
  }

  public updateAgentPersona(id: string, patch: Record<string, unknown>): { agent: Record<string, unknown> } {
    this.agentRegistry.updateAgentPersona(id, patch);
    return this.getAgentConfigView(id)!;
  }

  public deleteAgent(id: string): { deleted: boolean; id: string; tombstoned?: boolean } {
    return this.agentRegistry.deleteAgent(id);
  }

  public getAgentConfigView(id: string): { agent: Record<string, unknown> } | null {
    const full = this.agentRegistry.getEffectiveAgentDefinition(id);
    if (!full) return null;
    const d = full.definition;
    const role = this.getRegistry().get(d.role);
    const delegation = getEffectiveDelegationConfig(d);
    const entry = this.agentRegistry.getAgent(id);
    const chatExposure = d.chat_exposure ?? (full.source === 'local_registry' ? 'assistant' : 'subagent');
    const independent = full.source === 'local_registry' || chatExposure === 'assistant' || full.has_local_override;
    const effective = role
      ? buildAgentEffectivePreview({
          role,
          agent: d,
          chatExposure,
          independent,
          subjectId: id,
          roleRegistry: this.getRegistry(),
        })
      : undefined;
    if (effective && entry) {
      effective.display_name = entry.display_name ?? effective.display_name;
      if (entry.avatar) effective.avatar = entry.avatar;
    }
    return {
      agent: {
        id: d.id,
        version: d.version,
        owner: d.owner,
        ...(d.compatibility ? { compatibility: d.compatibility } : {}),
        role: d.role,
        enabled: d.enabled,
        description: d.description,
        ...(d.soul ? { soul: d.soul } : {}),
        ...(d.persona_overlay ? { persona_overlay: d.persona_overlay } : {}),
        ...(d.skills !== undefined ? { skills: [...d.skills] } : {}),
        ...(d.mcp_tools !== undefined ? { mcp_tools: d.mcp_tools.map((m) => ({ server: m.server, allow: [...m.allow] })) } : {}),
        ...(d.memory_namespace ? { memory_namespace: d.memory_namespace } : {}),
        ...(d.reasoning_style ? { reasoning_style: d.reasoning_style } : {}),
        ...(d.model_tier ? { model_tier: d.model_tier } : {}),
        ...(d.focus_bias ? { focus_bias: [...d.focus_bias] } : {}),
        ...(d.preferred_worker ? { preferred_worker: d.preferred_worker } : {}),
        ...(d.network_scope ? { network_scope: d.network_scope } : {}),
        ...(d.data_policy ? { data_policy: d.data_policy } : {}),
        federation_exposure: d.federation_exposure ?? 'off',
        chat_pinned: entry?.chat_pinned ?? true,
        ...(d.federation_allowed_callers ? { federation_allowed_callers: [...d.federation_allowed_callers] } : {}),
        ...(d.federation_max_concurrent !== undefined ? { federation_max_concurrent: d.federation_max_concurrent } : {}),
        ...(d.model_backend ? { model_backend: d.model_backend } : {}),
        ...(d.model_id ? { model_id: d.model_id } : {}),
        ...(d.extra_tools ? { extra_tools: [...d.extra_tools] } : {}),
        ...(d.tools !== undefined ? { tools: [...d.tools] } : {}),
        ...(entry?.nickname ? { nickname: entry.nickname } : {}),
        ...(entry?.avatar ? { avatar: entry.avatar } : {}),
        ...(entry?.display_name ? { display_name: entry.display_name, name: entry.display_name } : {}),
        ...(d.max_turns !== undefined ? { max_turns: d.max_turns } : {}),
        subagent_policy: d.subagent_policy ?? (d.id === 'general-assistant' || (d.chat_exposure ?? (full.source === 'local_registry' ? 'assistant' : 'subagent')) === 'assistant' ? 'auto_review' : 'auto_all'),
        ...(d.allowed_workflows !== undefined ? { allowed_workflows: [...d.allowed_workflows] } : {}),
        chat_exposure: d.chat_exposure ?? (full.source === 'local_registry' ? 'assistant' : 'subagent'),
        delegation_enabled: delegation.enabled,
        ...(delegation.allowedSubagents !== undefined ? { allowed_subagents: delegation.allowedSubagents } : {}),
        data_policy_inherited: !d.data_policy,
        permission_profile: d.permission_profile ?? null,
        effective_permission_profile: d.permission_profile ?? null,
        recommended_permission_profile: inferPermissionProfileFromLegacy({
          write_access: role?.write_access,
          permission_tier: role?.permission_tier,
          sandbox_profile: role?.sandbox_profile,
        }),
        effective_data_policy: d.data_policy ?? role?.data_policy,
        effective_soul: d.soul ?? (getSystemAssistantDefaultSoul(d.id) ?? role?.soulContent ?? ''),
        ...(effective ? { effective } : {}),
        source: full.source,
        has_local_override: full.has_local_override,
      },
    };
  }

  public listTombstonedAgentIds(): string[] {
    return this.agentRegistry.getTombstonedAgentIds();
  }

  public reloadAgents(): { agent_count: number } {
    this.agentRegistry.reload(this.getRegistry());
    return { agent_count: this.agentRegistry.listAgents().length };
  }

  public restoreLastAgentBackup(): { restored: boolean; agent_count: number } {
    const result = this.agentRegistry.restoreLastBackup();
    return { restored: result.restored, agent_count: result.agentCount };
  }

  public registerAgentVersion(
    agentId: string,
    input: unknown,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.registerAgentVersion(agentId, input);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'release_registered',
      actor,
      fromVersion,
      toVersion: release.version,
      reason: 'registered new immutable Agent release',
      payload: { role: release.role },
    });
    return release;
  }

  public activateAgentVersion(
    agentId: string,
    version: string,
    reason: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
    allowDeprecated = false,
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.activateAgentVersion(agentId, version, { reason, allowDeprecated });
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_activated',
      actor,
      fromVersion,
      toVersion: version,
      reason,
      payload: { role: release.role, allowDeprecated },
    });
    return release;
  }

  public rollbackAgentVersion(
    agentId: string,
    version: string,
    reason: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
    allowDeprecated = false,
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.activateAgentVersion(agentId, version, { reason, allowDeprecated });
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_rolled_back',
      actor,
      fromVersion,
      toVersion: version,
      reason,
      payload: { role: release.role, allowDeprecated },
    });
    return release;
  }

  public setAgentRolloutPolicy(
    agentId: string,
    policy: unknown,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const previous = this.agentRegistry.getAgentRolloutPolicy(agentId) ?? null;
    const current = this.agentRegistry.setAgentRolloutPolicy(agentId, policy);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'rollout_changed',
      actor,
      fromVersion: previous?.candidate_version ?? null,
      toVersion: current?.candidate_version ?? null,
      reason: 'Agent rollout policy updated',
      payload: current ? {
        strategy: current.strategy,
        candidateVersion: current.candidate_version,
        percentage: current.strategy === 'percentage' ? current.percentage : null,
        allowlistCount: current.strategy === 'allowlist' ? current.initiator_ids.length : null,
      } : { strategy: null },
    });
    if (!current) return null;
    return current.strategy === 'percentage'
      ? { strategy: current.strategy, candidate_version: current.candidate_version, percentage: current.percentage }
      : { strategy: current.strategy, candidate_version: current.candidate_version, allowlist_count: current.initiator_ids.length };
  }

  public deprecateAgentVersion(
    agentId: string,
    version: string,
    note: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const release = this.agentRegistry.deprecateAgentVersion(agentId, version, note);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_deprecated',
      actor,
      fromVersion: version,
      toVersion: version,
      reason: note,
      payload: { role: release.role },
    });
    return release;
  }

  public getAgentRegistryEvents(agentId: string, limit = 100, afterId = 0) {
    return this.stateStore.getAgentRegistryEvents(agentId, limit, afterId);
  }

  public async getAgentCapabilityProfile(
    agentId: string,
    options: { verify?: boolean; version?: string } = {},
  ): Promise<AgentCapabilityProfile | null> {
    const agent = options.version
      ? this.agentRegistry.getAgentVersion(agentId, options.version)
      : this.agentRegistry.getAgent(agentId);
    if (!agent) return null;
    const role = this.getRegistry().get(agent.role);
    if (!role) return null;
    const binding = role.capability ? this.config.capabilityBindings[role.capability] ?? null : null;
    const profile = buildDeclaredAgentCapabilityProfile(agent, role, binding);
    const verify = options.verify === true;
    profile.verification_requested = verify;

    for (const tool of role.tools) {
      try {
        assertToolPermission(tool, role.permission_tier ?? 'read', 'dispatch_admission');
        profile.verified.built_in_tools.allowed.push(tool);
      } catch (error) {
        profile.verified.built_in_tools.denied.push({
          name: tool,
          reason_code: error instanceof PolicyViolationError ? error.code : 'tool_permission_check_failed',
        });
      }
    }
    if (profile.verified.built_in_tools.allowed.length > 0 && profile.verified.built_in_tools.denied.length === 0) {
      profile.verified.built_in_tools.status = 'verified';
    } else if (profile.verified.built_in_tools.allowed.length > 0) {
      profile.verified.built_in_tools.status = 'partial';
    } else if (profile.verified.built_in_tools.denied.length > 0) {
      profile.verified.built_in_tools.status = 'unavailable';
    }

    const registeredWorkers = (() => {
      try {
        return this.workerRegistry.listWorkers();
      } catch {
        return [];
      }
    })();
    const workerById = new Map(registeredWorkers.map((entry) => [entry.id, entry]));
    const allowedWorkerRefs = expandRoleAllowedWorkers(
      role,
      registeredWorkers.map((entry) => entry.id),
    );
    const eligibleWorkers: NonNullable<AgentCapabilityProfile['verified']['worker']['eligible_workers']> = allowedWorkerRefs.map((ref) => {
      const parsed = parseWorkerRef(ref);
      if (parsed.kind === 'builtin') {
        return {
          worker_ref: ref,
          adapter: parsed.adapterName,
          worker_id: null,
          available: true,
          enabled: true,
          effective_network_policy: 'local_only',
          reason_code: null,
        };
      }
      const entry = workerById.get(parsed.workerId);
      if (!entry) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: false,
          enabled: false,
          effective_network_policy: null,
          reason_code: 'worker_not_registered',
        };
      }
      const networkPolicy = entry.network_policy ?? 'allow_egress';
      if (role.data_policy === 'local_only' && networkPolicy === 'allow_egress') {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: entry.available,
          enabled: entry.enabled,
          effective_network_policy: networkPolicy,
          reason_code: 'role_data_policy_forbids_egress',
        };
      }
      if (!entry.enabled) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: entry.available,
          enabled: false,
          effective_network_policy: networkPolicy,
          reason_code: 'worker_disabled',
        };
      }
      if (!entry.available) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: false,
          enabled: true,
          effective_network_policy: networkPolicy,
          reason_code: 'worker_executable_not_found',
        };
      }
      return {
        worker_ref: ref,
        adapter: 'cli_worker',
        worker_id: parsed.workerId,
        available: true,
        enabled: true,
        effective_network_policy: networkPolicy,
        reason_code: null,
      };
    });
    profile.verified.worker.eligible_workers = eligibleWorkers;

    if (role.adapter === 'cli_worker') {
      try {
        const worker = role.worker_id
          ? workerById.get(role.worker_id)
          : undefined;
        if (!role.worker_id) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_id_not_configured';
        } else if (!worker) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_not_registered';
        } else if (!worker.enabled) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_disabled';
        } else if (!worker.available) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_executable_not_found';
        } else {
          profile.verified.worker.status = 'verified';
          profile.verified.worker.reason_code = null;
          profile.verified.worker.evidence = 'executable_resolution';
        }
      } catch {
        profile.verified.worker.status = 'unavailable';
        profile.verified.worker.reason_code = 'worker_registry_unavailable';
      }
    } else {
      profile.verified.worker.status = 'not_required';
    }

    if (!role.capability) {
      profile.verified.backend.status = 'not_required';
      profile.verified.context_limits.status = 'not_required';
    } else if (!binding) {
      profile.verified.backend.status = 'unavailable';
      profile.verified.backend.reason_code = 'capability_binding_missing';
    } else {
      const backend = this.getBackends().get(binding.backend);
      if (!backend) {
        profile.verified.backend.status = 'unavailable';
        profile.verified.backend.reason_code = 'backend_not_configured';
      } else if (verify && agent.effective_enabled) {
        try {
          assertDataPolicyCompliance(role, backend);
        } catch {
          profile.verified.backend.status = 'unavailable';
          profile.verified.backend.reason_code = 'data_policy_backend_mismatch';
        }
        if (profile.verified.backend.status !== 'unavailable') {
          try {
            const health = await backend.healthCheck();
            profile.verified.backend.health_ok = health.ok;
            profile.verified.backend.latency_ms = Number.isFinite(health.latencyMs)
              ? Math.max(0, health.latencyMs)
              : null;
            profile.verified.backend.evidence = 'backend_health_check';
            if (!health.ok) {
              profile.verified.backend.status = 'unavailable';
              profile.verified.backend.reason_code = 'backend_health_failed';
            } else if (health.models.length === 0) {
              profile.verified.backend.status = 'partial';
              profile.verified.backend.reason_code = 'backend_model_list_empty';
            } else if (!health.models.includes(binding.model_id)) {
              profile.verified.backend.model_available = false;
              profile.verified.backend.status = 'unavailable';
              profile.verified.backend.reason_code = 'model_not_advertised';
            } else {
              profile.verified.backend.model_available = true;
              profile.verified.backend.status = 'verified';
              profile.verified.backend.reason_code = null;
            }
          } catch {
            profile.verified.backend.status = 'unavailable';
            profile.verified.backend.reason_code = 'backend_health_check_failed';
          }
        }
      } else if (verify && !agent.effective_enabled) {
        profile.verified.backend.reason_code = 'agent_disabled_probe_skipped';
      }
    }

    if (role.mcp_tools.length === 0) {
      profile.verified.mcp_tools.status = 'not_required';
    } else if (verify && agent.effective_enabled) {
      try {
        const resolved = await this.mcpPool.resolveToolsForRole(role);
        const resolvedSet = new Set(resolved.map((tool) => `${tool.serverId}/${tool.toolName}`));
        profile.verified.mcp_tools.resolved = resolved.map((tool) => tool.qualifiedName);
        const missing = role.mcp_tools.flatMap((item) => item.allow.includes('*')
          ? (resolved.some((tool) => tool.serverId === item.server) ? [] : [`${item.server}/*`])
          : item.allow.filter((toolName) => !resolvedSet.has(`${item.server}/${toolName}`))
            .map((toolName) => `${item.server}/${toolName}`));
        profile.verified.mcp_tools.missing = [...new Set(missing)].sort();
        profile.verified.mcp_tools.evidence = 'live_mcp_discovery';
        profile.verified.mcp_tools.status = profile.verified.mcp_tools.missing.length === 0
          ? 'verified'
          : resolved.length > 0 ? 'partial' : 'unavailable';
        profile.verified.mcp_tools.reason_code = profile.verified.mcp_tools.missing.length > 0
          ? 'mcp_binding_tools_missing'
          : null;
      } catch (error) {
        profile.verified.mcp_tools.status = 'unavailable';
        profile.verified.mcp_tools.reason_code = error instanceof PolicyViolationError
          ? error.code
          : 'mcp_discovery_failed';
      }
    } else if (verify && !agent.effective_enabled) {
      profile.verified.mcp_tools.reason_code = 'agent_disabled_probe_skipped';
    }

    const componentStatuses = [
      profile.verified.role.status,
      profile.verified.built_in_tools.status,
      profile.verified.mcp_tools.status,
      profile.verified.worker.status,
      profile.verified.backend.status,
      profile.verified.context_limits.status,
    ];
    profile.overall_status = !agent.effective_enabled || componentStatuses.includes('unavailable')
      ? 'unavailable'
      : componentStatuses.every((status) => status === 'verified' || status === 'not_required')
        ? 'verified'
        : 'partial';
    return profile;
  }

  public getAgentQualityReport(rawOptions: unknown): AgentQualityReport {
    const parsed = AgentQualityReportOptionsSchema.safeParse(rawOptions ?? {});
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_quality_query', 'Agent quality report options failed validation');
    }
    const options = parsed.data;
    const generatedAt = new Date();
    const since = new Date(generatedAt.getTime() - options.days * 24 * 60 * 60 * 1000);
    const page = this.stateStore.listAgentQualitySamples(since.toISOString(), options.limit);
    return buildAgentQualityReport(page.samples, options, page.truncated, generatedAt);
  }

  public async saveWorker(input: SaveWorkerInput): Promise<ExternalWorkerConfig> {
    const existing = this.workerRegistry.getWorker(input.id);
    const mode = input.inference_mode ?? existing?.inference_mode;
    if (mode === 'local_backend') {
      const backendName = input.backend === null ? undefined : input.backend ?? existing?.backend;
      const modelId = input.model_id === null ? undefined : input.model_id ?? existing?.model_id;
      const backend = backendName ? this.config.backends[backendName] : undefined;
      if (!backend || !modelId) {
        throw new PolicyViolationError(
          'invalid_worker_inference',
          `Local Backend Worker '${input.id}' requires an existing backend and model_id.`,
        );
      }
      if (!backend.is_local) {
        throw new PolicyViolationError(
          'invalid_worker_inference',
          `Worker '${input.id}' requires a local Backend, but '${backendName}' is not local.`,
        );
      }
      if (backend.models !== undefined) {
        const model = backend.models.find((entry) => entry.id === modelId);
        if (!model?.enabled) {
          throw new PolicyViolationError(
            'invalid_worker_inference',
            `Worker '${input.id}' model '${modelId}' is not enabled on Backend '${backendName}'.`,
          );
        }
      }
    }
    return this.workerRegistry.saveWorker(input);
  }

  public async planAgentRoute(
    rawRequirements: unknown,
    routingContext: { assignmentKey?: string; initiatorId?: string | null } = {},
  ): Promise<AgentRoutePlan> {
    const parsed = AgentRoutingRequirementsSchema.safeParse(rawRequirements);
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_requirements', 'Agent routing requirements failed schema validation');
    }
    const requirements = parsed.data;
    const matching = this.agentRegistry.listAgents().filter((agent) =>
      this.agentRegistry.listAgentVersions(agent.id).some((version) =>
        version.role === requirements.task_class || version.role.split('/')[0] === requirements.task_class,
      ),
    ).sort((a, b) => Number(b.effective_enabled) - Number(a.effective_enabled) || a.id.localeCompare(b.id));
    const candidateLimit = 32;
    const candidates = matching.slice(0, candidateLimit);
    const candidatesTruncated = matching.length > candidateLimit;
    const profiles: AgentCapabilityProfile[] = [];
    let cursor = 0;
    const concurrency = Math.min(4, candidates.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < candidates.length) {
        const current = candidates[cursor++];
        if (!current) continue;
        const resolved = this.agentRegistry.resolveAgentForDispatch(current.id, {
          assignmentKey: routingContext.assignmentKey,
          initiatorId: routingContext.initiatorId,
        });
        const profile = await this.getAgentCapabilityProfile(current.id, {
          verify: requirements.verify && resolved?.effective_enabled === true,
          version: resolved?.version ?? current.version,
        });
        if (profile) profiles.push(profile);
      }
    }));
    return buildAgentRoutePlan(profiles, requirements, { candidatesTruncated });
  }
}
