import { PiWorkerAdapter } from '../../../adapters/pi-worker.js';
import { buildRemoteBlackboardContextText } from '../../agent-memory-consolidator.js';
import { buildAgentProfileOverlayText, type AgentDefinition } from '../../agent-registry.js';
import { AgentRoutingRequirementsSchema, type AgentRoutePlan } from '../../agent-routing.js';
import { detectDeviceInfo } from '../../device-identity.js';
import { LifecycleManager } from '../../lifecycle-manager.js';
import { validateNodeCapabilityRequirementSetV1, type NodeCapabilityRequirementSetV1 } from '../../node-capability-requirements.js';
import { encodeFederatedRunId } from '../../node-federation.js';
import { assertNoForbiddenOverrides, PolicyViolationError } from '../../policy.js';
import { collectNodeResourceProfile } from '../../resource-profile.js';
import { getTenantFilterForPrincipal } from '../../tenant-scope.js';
import type { ProjectRecord, RoleDefinition, TaskAuditContext } from '../../types.js';
import type { NodeWorkerRouteCandidateEvidence, RoleWorkerRoutePreference, SelectedRoleWorker } from '../../worker-candidates.js';
import { buildNodeWorkerHealthProfile } from '../../worker-health.js';
import { getRoleAllowedWorkers, getRoleDefaultWorkerRef } from '../../worker-registry.js';
import {
  normalizeTaskAuditContext,
  readResourceRequirements,
  readStorageRequirementBytes,
  recordBatchVirtualLoad,
  toNodeStorageCapacity,
  type AgentRoutingDecision,
  type BatchRoutingState,
  type DispatchRuntimeOptions,
  type PlannedDispatchItem,
  type PlannedLocalDispatchItem,
  type PlannedRemoteDispatchItem,
  type TaskExecutionEngineDeps,
  type TaskSummaryView,
} from './types-and-helpers.js';

export interface TaskDispatchPlannerHost {
  executeLocalPlannedDispatch: (planned: PlannedLocalDispatchItem) => Promise<TaskSummaryView>;
}

/**
 * P57 Wave 3b (BUG-020): Cohesive Task Dispatch Planning, Agent/Worker Routing,
 * Federated Failover & Remote Dispatch Service extracted from TaskExecutionEngine.
 */
export class TaskDispatchPlanner {
  constructor(
    private readonly deps: TaskExecutionEngineDeps,
    private readonly host: TaskDispatchPlannerHost,
  ) {}

  public recordPolicyViolationAudit(
    error: unknown,
    auditContext?: Partial<TaskAuditContext>,
  ): void {
    if (!(error instanceof PolicyViolationError)) return;
    try {
      const correlationId = auditContext && typeof auditContext.correlationId === 'string'
        ? auditContext.correlationId : undefined;
      this.deps.stateStore.recordOperationsEvent({
        sourceEventType: error.code === 'ssrf_blocked' ? 'ssrf_blocked' : 'policy_denied',
        nodeId: this.deps.nodeFederation.localNodeId,
        resource: { kind: 'system', id: 'dispatcher' },
        ...(correlationId ? { correlationId } : {}),
        details: { policyCode: error.code },
      });
    } catch {
      // Recording is best-effort and must never mask the original policy decision.
    }
  }

  public prepareRemoteDispatch(
    nodeId: string,
    rawRecord: Record<string, unknown>,
    role: RoleDefinition | undefined,
    dispatchOpts?: DispatchRuntimeOptions,
    plannedWorker?: SelectedRoleWorker,
    selectedAgent?: AgentDefinition,
    auditContext?: Partial<TaskAuditContext>,
  ): { remotePayload: Record<string, unknown> } {
    const node = this.deps.nodeFederation.getNode(nodeId);
    if (!node) {
      throw new PolicyViolationError(
        'unknown_node',
        `Unknown compute node '${nodeId}'. Use list_nodes or \`kdk node list\` to see registered nodes.`,
      );
    }
    if (
      dispatchOpts?.readOnlyMode &&
      (role?.write_access === 'isolated_worktree' ||
        (role?.write_access === 'workspace_direct' && role.adapter !== 'tool_worker'))
    ) {
      throw new PolicyViolationError(
        'readonly_endpoint_violation',
        `Role '${role.id}' requires write_access='${role.write_access}' and is blocked on read-only endpoints`,
      );
    }
    if (role) {
      this.deps.nodeFederation.assertRoleAllowedOnNode(role, node);
    } else if (!node.enabled) {
      throw new PolicyViolationError('node_disabled', `Compute node '${nodeId}' is disabled.`);
    }

    const requestedInputs =
      rawRecord['inputs'] && typeof rawRecord['inputs'] === 'object' && !Array.isArray(rawRecord['inputs'])
        ? (rawRecord['inputs'] as Record<string, unknown>)
        : undefined;
    const requestedTool = typeof requestedInputs?.['tool'] === 'string' ? requestedInputs['tool'].trim() : '';
    if (
      requestedTool === 'shell_exec' &&
      !dispatchOpts?.allowReadOnlyShell &&
      (node.readonly_only || node.allow_remote_shell === false)
    ) {
      throw new PolicyViolationError(
        'remote_shell_disabled',
        node.readonly_only
          ? `Compute node '${nodeId}' is configured as readonly_only and cannot execute shell_exec.`
          : `Compute node '${nodeId}' has allow_remote_shell=false and cannot execute shell_exec.`,
      );
    }

    const remotePayload: Record<string, unknown> = { ...rawRecord };
    delete remotePayload['target_node'];
    delete remotePayload['project'];
    // Agent selection is a Hub-side routing decision. The Worker receives only the
    // canonical Role/task and independently enforces its own Role policy.
    delete remotePayload['agent_id'];
    delete remotePayload['agent_version'];
    delete remotePayload['agent_requirements'];

    // P39 + P40.1: Propagate Hub-side Agent Soul overlay, persistent memory, extra shared skills,
    // and read-only Shared Workflow Blackboard snapshot to remote federated worker nodes in a
    // bounded, tighten-only context block inside `task`.
    // The remote worker still enforces its own canonical Role tools, sandbox, and data_policy.
    if (typeof remotePayload['task'] === 'string' && remotePayload['task'].trim()) {
      const overlaySections: string[] = [];
      if (selectedAgent) {
        const queryHint = String(remotePayload['task'] ?? '').slice(0, 400);
        const memEntries = selectedAgent.memory_namespace
          ? (() => {
              const searched = this.deps.stateStore
                .searchAgentMemory(selectedAgent.memory_namespace, {
                  query: queryHint,
                  includeProposed: false,
                  tenantId: auditContext?.tenantId ?? undefined,
                  limit: 12,
                })
                .map((h) => h.entry);
              const activeRules = this.deps.stateStore
                .listAgentMemoryEntries(selectedAgent.memory_namespace, {
                  kind: 'rule',
                  tenantId: auditContext?.tenantId ?? undefined,
                  limit: 6,
                })
                .filter((e) => e.status === 'active');
              const seenKeys = new Set(activeRules.map((r) => r.entryKey));
              return [...activeRules, ...searched.filter((e) => !seenKeys.has(e.entryKey))].slice(0, 12);
            })()
          : [];
        if (selectedAgent.soul?.trim()) {
          overlaySections.push(
            ['## Agent Soul（个人人格设定）', selectedAgent.soul.trim().slice(0, 12000)].join('\n'),
          );
        }
        const profileBlock = buildAgentProfileOverlayText(selectedAgent, memEntries);
        if (profileBlock) {
          overlaySections.push(profileBlock);
        }
        if (role && selectedAgent.skills && selectedAgent.skills.length > 0) {
          try {
            const baseSkillCount = role.skillContents.length;
            const mergedSkills = this.deps.getRegistry().resolveSkillsForRole(role, selectedAgent.skills);
            const extraSkills = mergedSkills.slice(baseSkillCount);
            if (extraSkills.length > 0) {
              const skillLines: string[] = ['### Agent-Scoped Shared Skills'];
              let budget = 0;
              for (const sk of extraSkills) {
                const header = `#### Skill: ${sk.name ?? sk.id ?? 'skill'}`;
                const chunk = `${header}\n${sk.content.trim()}`;
                if (budget + chunk.length > 6000) {
                  const remaining = Math.max(0, 6000 - budget);
                  if (remaining > 120) {
                    skillLines.push(`${chunk.slice(0, remaining)}\n...(truncated)`);
                  }
                  break;
                }
                skillLines.push(chunk);
                budget += chunk.length;
              }
              if (skillLines.length > 1) {
                overlaySections.push(skillLines.join('\n\n'));
              }
            }
          } catch {
            // Best-effort: skill compatibility is already enforced fail-closed at Agent registration.
          }
        }
        if (selectedAgent.allowed_workflows && selectedAgent.allowed_workflows.length > 0) {
          overlaySections.push(
            [
              '### Allowlisted Workflow Triggers (Hub-Enforced)',
              `- Authorized published workflows: ${selectedAgent.allowed_workflows.join(', ')}`,
              '- If the user asks to launch one of these workflows and no local `invoke_workflow` tool is mounted on this worker, include `"invoke_workflow_request": { "workflow_id": "<id>", "inputs": { ... }, "wait_seconds": 25 }` in your structured JSON output; Hub will validate the allowlist, start the workflow, and surface any approval gate directly to the operator.',
            ].join('\n'),
          );
        }
      }
      const remoteBbRunId = dispatchOpts?.blackboardContext?.workflowRunId?.trim();
      if (remoteBbRunId) {
        try {
          const wfRun = this.deps.stateStore.getWorkflowRun(remoteBbRunId);
          const tenantFilter = auditContext?.tenantId ?? undefined;
          const visibleRun =
            wfRun && (tenantFilter === undefined || wfRun.tenantId === tenantFilter) ? wfRun : null;
          const bbText = buildRemoteBlackboardContextText(
            visibleRun?.blackboard ?? null,
            dispatchOpts?.blackboardContext?.writeNamespaces,
          );
          if (bbText) {
            overlaySections.push(bbText);
          }
        } catch {
          // Best-effort snapshot injection
        }
      }
      if (overlaySections.length > 0) {
        remotePayload['task'] =
          `${overlaySections.join('\n\n')}\n\n---\n\n### User Request\n${remotePayload['task']}`;
      }
    }

    if (plannedWorker) {
      const currentConstraints = remotePayload['constraints'];
      const constraints = currentConstraints && typeof currentConstraints === 'object' && !Array.isArray(currentConstraints)
        ? { ...(currentConstraints as Record<string, unknown>) }
        : {};
      constraints['worker'] = plannedWorker.workerRef;
      remotePayload['constraints'] = constraints;
    }

    if (node.default_workspace) {
      const inp =
        remotePayload['inputs'] &&
        typeof remotePayload['inputs'] === 'object' &&
        !Array.isArray(remotePayload['inputs'])
          ? { ...(remotePayload['inputs'] as Record<string, unknown>) }
          : {};
      if (!inp['workspace']) {
        inp['workspace'] = node.default_workspace;
      }
      remotePayload['inputs'] = inp;
    }

    return { remotePayload };
  }

  public decorateRemoteTaskView(
    nodeId: string,
    remoteView: TaskSummaryView,
    agentRouting?: AgentRoutingDecision,
    activeProject?: ProjectRecord | null,
  ): TaskSummaryView {
    const baseView: TaskSummaryView = {
      ...remoteView,
      run_id: encodeFederatedRunId(nodeId, remoteView.run_id),
      node_id: nodeId,
      agent_id: agentRouting?.agentId ?? null,
      agent_version: agentRouting?.agentVersion ?? null,
      agent_route_status: agentRouting?.routeStatus ?? null,
    };
    return activeProject
      ? {
          ...baseView,
          work_mode: 'project',
          project_id: activeProject.id,
          project_dir: activeProject.root_path,
        }
      : baseView;
  }

  public async dispatchRemotePlannedItem(
    plan: PlannedRemoteDispatchItem,
  ): Promise<TaskSummaryView> {
    try {
      const remoteView = await this.deps.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
        plan.targetNodeId,
        'dispatch_task',
        { ...plan.remotePayload, verbose: true },
        {
          auditContext: plan.auditContext,
          inheritedCapabilityRequirements: plan.inheritedCapabilityRequirements,
        },
      );
      return this.decorateRemoteTaskView(
        plan.targetNodeId,
        remoteView,
        plan.agentRouting,
        plan.activeProject,
      );
    } catch (err) {
      // P54.3 + BUG-124: Fail over read-only/idempotent auto-routed tasks across up to 2 backup candidates
      // (including 'local') on transient transport/node errors. Policy violations NEVER silently fail over.
      const fo = plan.failover;
      if (!fo?.canFailover || err instanceof PolicyViolationError) {
        throw err;
      }
      const excludedNodes: string[] = [plan.targetNodeId];
      let lastErr: unknown = err;
      const MAX_FAILOVER_HOPS = 2;
      for (let hop = 0; hop < MAX_FAILOVER_HOPS; hop += 1) {
        const fallback = await this.deps.nodeFederation.selectBestNodeForRole({
          role: fo.role,
          workerPreference: fo.workerPreference,
          requiredAvailableBytes: fo.requiredAvailableBytes,
          resourceRequirements: fo.resourceRequirements,
          localStats: fo.localStats,
          excludeNodeIds: excludedNodes,
        });
        if (!fallback.target) {
          break;
        }
        if (fallback.target === 'local') {
          if (!fo.localFallbackPlan) {
            break;
          }
          return this.host.executeLocalPlannedDispatch({
            ...fo.localFallbackPlan,
            ...(fallback.selectedWorker ? { plannedWorker: fallback.selectedWorker } : {}),
            routeRequirements: fallback.requirements,
            routeCandidates: fallback.candidates,
          });
        }
        excludedNodes.push(fallback.target);
        try {
          const { remotePayload: backupPayload } = this.prepareRemoteDispatch(
            fallback.target,
            fo.rawRecord,
            fo.role,
            fo.dispatchOpts,
            fallback.selectedWorker,
            fo.selectedRouteAgent ?? undefined,
            plan.auditContext,
          );
          const backupView = await this.deps.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
            fallback.target,
            'dispatch_task',
            { ...backupPayload, verbose: true },
            {
              auditContext: plan.auditContext,
              inheritedCapabilityRequirements: plan.inheritedCapabilityRequirements,
            },
          );
          return this.decorateRemoteTaskView(
            fallback.target,
            backupView,
            plan.agentRouting,
            plan.activeProject,
          );
        } catch (hopErr) {
          lastErr = hopErr;
          if (hopErr instanceof PolicyViolationError) {
            throw hopErr;
          }
        }
      }
      throw lastErr;
    }
  }

  public async planDispatchItem(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
    batchRoutingState?: BatchRoutingState,
  ): Promise<PlannedDispatchItem> {
    // Correlation and initiator metadata are generated/validated out-of-band;
    // callers cannot grant themselves an identity through the task payload.
    const auditContext = normalizeTaskAuditContext(
      dispatchOpts.auditContext,
      this.deps.nodeFederation.localNodeId,
    );
    dispatchOpts = { ...dispatchOpts, auditContext };
    if (dispatchOpts.inheritedCapabilityRequirements !== undefined
      && !validateNodeCapabilityRequirementSetV1(dispatchOpts.inheritedCapabilityRequirements)) {
      throw new PolicyViolationError(
        'invalid_inherited_capability_requirements',
        'Trusted inherited capability requirements failed validation',
      );
    }
    if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      throw new PolicyViolationError('invalid_request', 'Task request must be an object');
    }
    const rawRecord: Record<string, unknown> = { ...(rawRequest as Record<string, unknown>) };
    const callerProvidedRole = rawRecord['role'] !== undefined;
    const overrideScan = { ...rawRecord };
    // Agent requirements are validated by AgentRoutingRequirementsSchema; their
    // descriptive backend/model criteria are not execution overrides.
    delete overrideScan['agent_requirements'];
    assertNoForbiddenOverrides(overrideScan);

    let selectedAgentId: string | null = null;
    let selectedAgentVersion: string | null = null;
    let agentRoutePlan: AgentRoutePlan | null = null;
    let agentRouteStatus: 'exact' | 'partial' | 'pinned' | null = null;
    const requestedAgentId = rawRecord['agent_id'];
    const requestedAgentVersion = rawRecord['agent_version'];
    const agentRequirements = rawRecord['agent_requirements'];
    if (requestedAgentVersion !== undefined && requestedAgentId === undefined) {
      throw new PolicyViolationError('invalid_agent_version', 'agent_version requires agent_id');
    }
    if ((requestedAgentId !== undefined && agentRequirements !== undefined) ||
        (requestedAgentVersion !== undefined && agentRequirements !== undefined)) {
      throw new PolicyViolationError('invalid_agent_route', 'Specify an Agent pin or Agent requirements, not both');
    }
    if (requestedAgentId !== undefined) {
      if (typeof requestedAgentId !== 'string') {
        throw new PolicyViolationError('invalid_agent_id', 'agent_id must be a string');
      }
      const agent = this.deps.agentRegistry.resolveAgentForDispatch(requestedAgentId, {
        assignmentKey: auditContext.correlationId,
        initiatorId: auditContext.initiatorId,
        requestedVersion: typeof requestedAgentVersion === 'string' ? requestedAgentVersion : undefined,
      });
      if (!agent) {
        throw new PolicyViolationError(
          requestedAgentVersion !== undefined ? 'unknown_agent_version' : 'unknown_agent',
          requestedAgentVersion !== undefined
            ? `Agent '${requestedAgentId}' has no release '${String(requestedAgentVersion)}'`
            : `Unknown Agent '${requestedAgentId}'`,
        );
      }
      if (!agent.effective_enabled) {
        throw new PolicyViolationError('agent_unavailable', `Agent '${requestedAgentId}' release is disabled, deprecated or incompatible with this runtime`);
      }
      if (typeof rawRecord['role'] === 'string') {
        const providedRole = this.deps.getRegistry().get(rawRecord['role'].trim());
        if (!providedRole || providedRole.id !== agent.role) {
          throw new PolicyViolationError('agent_role_conflict', 'The supplied role does not match the selected Agent canonical Role');
        }
      }
      rawRecord['role'] = agent.role;
      selectedAgentId = agent.id;
      selectedAgentVersion = agent.version;
      agentRouteStatus = 'pinned';
    } else if (agentRequirements !== undefined) {
      agentRoutePlan = await this.deps.planAgentRoute(agentRequirements, {
        assignmentKey: auditContext.correlationId,
        initiatorId: auditContext.initiatorId,
      });
      if (!agentRoutePlan.selected_agent_id || !agentRoutePlan.selected_agent_version || !agentRoutePlan.selected_role) {
        const explanation = agentRoutePlan.candidates.slice(0, 8)
          .map((candidate) => `${candidate.agent_id}:${candidate.status}:${candidate.reasons.join('+')}`)
          .join('; ');
        throw new PolicyViolationError(
          'agent_route_unavailable',
          `No acceptable Agent route for task class '${agentRoutePlan.task_class}'. ${explanation || 'No compatible Agent candidates were found.'}`,
        );
      }
      if (typeof rawRecord['role'] === 'string') {
        const providedRole = this.deps.getRegistry().get(rawRecord['role'].trim());
        if (!providedRole || providedRole.id !== agentRoutePlan.selected_role) {
          throw new PolicyViolationError('agent_role_conflict', 'The supplied role does not match the Agent selected by the routing requirements');
        }
      }
      rawRecord['role'] = agentRoutePlan.selected_role;
      rawRecord['agent_id'] = agentRoutePlan.selected_agent_id;
      selectedAgentId = agentRoutePlan.selected_agent_id;
      selectedAgentVersion = agentRoutePlan.selected_agent_version;
      agentRouteStatus = agentRoutePlan.status === 'partial' ? 'partial' : 'exact';
    }

    const roleName = rawRecord['role'];
    if (typeof roleName !== 'string' || !roleName.trim()) {
      throw new PolicyViolationError('invalid_request', 'Missing required "role" field');
    }

    // Resolve optional Project Mode binding (when `project` is specified).
    // When omitted, task executes in Daily Session mode (~/.kestreldock/{outputs,conversations}).
    let activeProject: ProjectRecord | null = null;
    if (typeof rawRecord['project'] === 'string' && rawRecord['project'].trim()) {
      activeProject = this.deps.projectManager.requireProject(rawRecord['project'].trim(), {
        tenantId: getTenantFilterForPrincipal(auditContext),
      });
      rawRecord['project'] = activeProject.id;
      const existingInputs =
        rawRecord['inputs'] &&
        typeof rawRecord['inputs'] === 'object' &&
        !Array.isArray(rawRecord['inputs'])
          ? { ...(rawRecord['inputs'] as Record<string, unknown>) }
          : {};
      if (!existingInputs['workspace']) {
        existingInputs['workspace'] = activeProject.root_path;
      }
      rawRecord['inputs'] = existingInputs;
    }

    let requestedNode =
      typeof rawRecord['target_node'] === 'string' && rawRecord['target_node'].trim()
        ? rawRecord['target_node'].trim()
        : undefined;

    if (!requestedNode && activeProject && !this.deps.projectManager.isLocalProject(activeProject)) {
      requestedNode = activeProject.node_id;
    }

    const agentRouting: AgentRoutingDecision = {
      agentId: selectedAgentId,
      agentVersion: selectedAgentVersion,
      routeStatus: agentRouteStatus,
    };

    const selectedRouteAgent = selectedAgentId
      ? (selectedAgentVersion
          ? this.deps.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)
          : this.deps.agentRegistry.getAgent(selectedAgentId))
      : undefined;

    const remoteTargetAgentId = typeof rawRecord['remote_target_agent_id'] === 'string' && rawRecord['remote_target_agent_id'].trim()
      ? rawRecord['remote_target_agent_id'].trim()
      : undefined;
    if (remoteTargetAgentId) {
      if (!requestedNode || requestedNode === 'local' || requestedNode === 'auto' || requestedNode === this.deps.nodeFederation.localNodeId) {
        throw new PolicyViolationError('remote_agent_target_required', 'remote_target_agent_id requires an explicit remote target_node');
      }
      if (requestedAgentId !== undefined || rawRecord['agent_requirements'] !== undefined) {
        throw new PolicyViolationError('invalid_agent_route', 'remote_target_agent_id cannot be combined with local agent_id or agent_requirements');
      }
    }

    // Explicit remote node routing (or automatic routing for remote-bound project)
    if (requestedNode && requestedNode !== 'local' && requestedNode !== 'auto' && requestedNode !== this.deps.nodeFederation.localNodeId) {
      const maybeRole = this.deps.getRegistry().get(roleName.trim());
      const { remotePayload } = this.prepareRemoteDispatch(
        requestedNode,
        rawRecord,
        maybeRole,
        dispatchOpts,
        undefined,
        selectedRouteAgent,
        auditContext,
      );
      if (batchRoutingState) {
        recordBatchVirtualLoad(batchRoutingState, requestedNode, maybeRole);
      }
      return {
        kind: 'remote',
        targetNodeId: requestedNode,
        remotePayload,
        agentRouting,
        activeProject,
        auditContext,
        inheritedCapabilityRequirements: dispatchOpts.inheritedCapabilityRequirements,
      };
    }

    const role = this.deps.getRegistry().requireEnabled(roleName.trim());
    const rawConstraints = rawRecord['constraints'];
    const constraintRecord = rawConstraints && typeof rawConstraints === 'object' && !Array.isArray(rawConstraints)
      ? rawConstraints as Record<string, unknown>
      : {};
    const taskWorker = typeof constraintRecord['worker'] === 'string' ? constraintRecord['worker'] : undefined;
    const workerPreference: RoleWorkerRoutePreference = taskWorker
      ? {
          workerRef: taskWorker,
          selectionReason: 'task_constraint',
          allowAlternative: false,
          networkScope: constraintRecord['network_scope'] === 'local_only' ? 'local_only' : 'any',
        }
      : selectedRouteAgent?.preferred_worker
        ? {
            workerRef: selectedRouteAgent.preferred_worker,
            selectionReason: 'agent_preference',
            allowAlternative: false,
            networkScope: constraintRecord['network_scope'] === 'local_only' || selectedRouteAgent.network_scope === 'local_only' ? 'local_only' : 'any',
          }
        : {
            workerRef: getRoleDefaultWorkerRef(role),
            selectionReason: role.default_worker ? 'role_default' : 'role_legacy',
            allowAlternative: true,
            networkScope: constraintRecord['network_scope'] === 'local_only' ? 'local_only' : 'any',
          };
    if (agentRoutePlan?.required_backend) workerPreference.requiredBackend = agentRoutePlan.required_backend;
    if (agentRoutePlan?.required_model_id) workerPreference.requiredModelId = agentRoutePlan.required_model_id;
    let plannedWorker: SelectedRoleWorker | undefined;
    let routeRequirements: NodeCapabilityRequirementSetV1 | undefined;
    let routeCandidates: NodeWorkerRouteCandidateEvidence[] | undefined;

    // Automatic load-aware multi-node routing:
    // - Explicit `target_node: "auto"` always evaluates federated peers.
    // - Omitted `target_node` on a thin hub (no healthy local LLM backend) automatically offloads
    //   model-backed roles to a healthy policy-compliant federated peer node when available.
    const requiredAvailableBytes = readStorageRequirementBytes(rawRecord['inputs']);
    const resourceRequirements = readResourceRequirements(rawRecord['inputs']);
    const hasStorageRequirement = requiredAvailableBytes !== null;
    const hasResourceRequirements = resourceRequirements !== null;
    if (requestedNode === 'auto'
      || (requestedNode === undefined
        && (role.adapter !== 'tool_worker' || hasStorageRequirement || hasResourceRequirements))) {
      const stats = this.deps.scheduler.getStats();
      const backendChecksPromise = batchRoutingState
        ? (batchRoutingState.backendChecksPromise ??= Promise.all(
            Array.from(this.deps.getBackends().values()).map((b) => b.healthCheck()),
          ))
        : Promise.all(Array.from(this.deps.getBackends().values()).map((b) => b.healthCheck()));
      const backendChecks = await backendChecksPromise;
      const backendsOk = backendChecks.length === 0 || backendChecks.some((b) => b.ok);
      if (requestedNode === 'auto' || !backendsOk || hasStorageRequirement || hasResourceRequirements) {
        const localCapacityPromise = batchRoutingState
          ? (batchRoutingState.localCapacityPromise ??= new LifecycleManager({
              config: this.deps.config,
              stateStore: this.deps.stateStore,
              projectManager: this.deps.projectManager,
            }).readFilesystemCapacity())
          : new LifecycleManager({
              config: this.deps.config,
              stateStore: this.deps.stateStore,
              projectManager: this.deps.projectManager,
            }).readFilesystemCapacity();
        const localCapacitySample = await localCapacityPromise;
        const localStorageCapacity = toNodeStorageCapacity(localCapacitySample);
        const localResourceProfile = collectNodeResourceProfile({
          device: detectDeviceInfo(),
          scheduler: {
            activeModel: stats.activeModel,
            activeTool: stats.activeTool,
            queuedTotal: stats.queuedTotal,
            queuedModel: stats.queuedModel,
            queuedTool: stats.queuedTool,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeToolLimit: stats.activeToolLimit,
            maxQueueSize: stats.maxQueueSize,
          },
          storageCapacity: localStorageCapacity,
          backendReady: backendsOk,
        });
        await this.deps.workerRegistry.refreshWorkerAuth();
        const localPiAdapter = this.deps.adapters.get('pi_worker');
        const localPiStatus =
          localPiAdapter instanceof PiWorkerAdapter
            ? localPiAdapter.getRuntimeStatus()
            : { available: false, resolvedPath: null, fallbackEnabled: true };
        const localToolReadiness = this.deps.toolReadinessProber.getCachedSnapshot();
        const localWorkerHealth = buildNodeWorkerHealthProfile({
          backends: backendChecks,
          roles: this.deps.getRegistry().listAll().map((r) => ({
            id: r.id,
            enabled: r.enabled && r.groupEnabled,
            adapter: r.adapter,
            capability: r.capability,
            data_policy: r.data_policy,
            tools: r.tools,
            allowed_workers: getRoleAllowedWorkers(r),
            default_worker: getRoleDefaultWorkerRef(r),
          })),
          builtinAdapters: {
            pi_worker: {
              available: localPiStatus.available,
              fallback_enabled: localPiStatus.fallbackEnabled,
              resolved_path: localPiStatus.resolvedPath,
            },
          },
          externalWorkers: this.deps.workerRegistry.listWorkers().map((w) => ({
            id: w.id,
            enabled: w.enabled,
            available: w.available,
            network_policy: w.network_policy ?? 'allow_egress',
            state: w.state,
            use_node_backend_proxy: w.use_node_backend_proxy,
            protocol: w.protocol,
            acp_default_model: w.acp_default_model,
            inference_mode: w.inference_mode,
            backend: w.backend,
            model_id: w.model_id,
            execution_verified_at: w.execution_verified_at,
            execution_verification_source: w.execution_verification_source,
            execution_verification_state: w.execution_verification_state,
            ...(w.auth_hint ? { auth_hint: w.auth_hint } : {}),
          })),
          capabilityBindings: Object.fromEntries(
            Object.entries(this.deps.config.capabilityBindings).map(([capability, binding]) => [
              capability,
              {
            backend: binding.backend,
            model_id: binding.model_id,
            is_local: this.deps.getBackends().get(binding.backend)?.isLocal,
            supports_tools: this.deps.backendRouter?.getModelHealthSnapshots(binding.backend)
              .find((model) => model.model_id === binding.model_id)?.supports_tools,
          },
            ]),
          ),
          scheduler: {
            activeModel: stats.activeModel,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeTool: stats.activeTool,
            activeToolLimit: stats.activeToolLimit,
            queuedTotal: stats.queuedTotal,
            maxQueueSize: stats.maxQueueSize,
          },
          toolReadiness: localToolReadiness,
          modelSnapshots: this.deps.backendRouter?.getModelHealthSnapshots(),
          sampledAt: new Date().toISOString(),
        });
        const decision = await this.deps.nodeFederation.selectBestNodeForRole({
          role,
          workerPreference,
          requiredAvailableBytes,
          resourceRequirements,
          virtualLoadByNode: batchRoutingState?.virtualLoadByNode,
          localStats: {
            pressureLevel: stats.pressureLevel,
            activeModelWorkers: stats.activeModel,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeToolWorkers: stats.activeTool,
            maxToolWorkers: stats.activeToolLimit,
            queuedJobs: stats.queuedTotal,
            backendsOk,
            storageCapacity: localStorageCapacity,
            resourceProfile: localResourceProfile,
            workerHealth: localWorkerHealth,
          },
        });
        if (decision.target === null) {
          // Keep the legacy local fallback when automatic offload is opportunistic.
          // Explicit auto routing and declared capacity constraints remain fail-closed.
          if (requestedNode === 'auto' || hasStorageRequirement || hasResourceRequirements) {
            const errorCode = decision.reasonCode.includes('storage')
              ? 'insufficient_storage_capacity' : 'insufficient_worker_resources';
            throw new PolicyViolationError(errorCode, decision.reason);
          }
        } else if (decision.target === 'local') {
          plannedWorker = decision.selectedWorker;
          routeRequirements = decision.requirements;
          routeCandidates = decision.candidates;
        } else if (decision.target !== 'local') {
          const { remotePayload } = this.prepareRemoteDispatch(
            decision.target,
            rawRecord,
            role,
            dispatchOpts,
            decision.selectedWorker,
            selectedRouteAgent,
            auditContext,
          );
          if (batchRoutingState) {
            recordBatchVirtualLoad(batchRoutingState, decision.target, role);
          }
          return {
            kind: 'remote',
            targetNodeId: decision.target,
            remotePayload,
            agentRouting,
            activeProject,
            auditContext,
            inheritedCapabilityRequirements: dispatchOpts.inheritedCapabilityRequirements,
            failover: {
              canFailover: role.write_access === 'none' || role.idempotent === true,
              role,
              rawRecord,
              dispatchOpts,
              workerPreference,
              requiredAvailableBytes,
              resourceRequirements,
              selectedRouteAgent,
              localStats: {
                pressureLevel: stats.pressureLevel,
                activeModelWorkers: stats.activeModel,
                effectiveModelLimit: stats.effectiveModelLimit,
                activeToolWorkers: stats.activeTool,
                maxToolWorkers: stats.activeToolLimit,
                queuedJobs: stats.queuedTotal,
                backendsOk,
                storageCapacity: localStorageCapacity,
                resourceProfile: localResourceProfile,
                workerHealth: localWorkerHealth,
              },
              localFallbackPlan: {
                kind: 'local',
                role,
                rawRecord,
                callerProvidedRole,
                requestedAgentId,
                requestedAgentVersion,
                agentRequirements,
                selectedAgentId,
                selectedAgentVersion,
                agentRoutePlan,
                agentRouteStatus,
                activeProject,
                requestedNode,
                auditContext,
                dispatchOpts,
              },
            },
          };
        }
      }
    }

    if (batchRoutingState) {
      recordBatchVirtualLoad(batchRoutingState, 'local', role);
    }

    return {
      kind: 'local',
      role,
      rawRecord,
      callerProvidedRole,
      requestedAgentId,
      requestedAgentVersion,
      agentRequirements,
      selectedAgentId,
      selectedAgentVersion,
      agentRoutePlan,
      agentRouteStatus,
      activeProject,
      requestedNode,
      ...(plannedWorker ? { plannedWorker } : {}),
      ...(routeRequirements ? { routeRequirements } : {}),
      ...(routeCandidates ? { routeCandidates } : {}),
      auditContext,
      dispatchOpts,
    };
  }
}
