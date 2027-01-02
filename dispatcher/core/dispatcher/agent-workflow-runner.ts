import { randomUUID } from 'node:crypto';
import {
  AgentWorkflowSpecSchema,
  initialAgentWorkflowResult,
  parseAgentWorkflowResult,
  validateAgentWorkflowGraph,
  type AgentWorkflowExecutionResult,
  type AgentWorkflowNodeResult,
  type AgentWorkflowSpec,
} from '../agent-workflow.js';
import type { DispatchRuntimeOptions, TaskSummaryView } from '../dispatcher.js';
import {
  mergeNodeCapabilityRequirementSetsV1,
  type NodeCapabilityRequirementSetV1,
} from '../node-capability-requirements.js';
import type { NodeFederationManager } from '../node-federation.js';
import { PolicyViolationError } from '../policy.js';
import type { StateStore } from '../state-store.js';
import { getTenantFilterForPrincipal } from '../tenant-scope.js';
import type { AgentWorkflowRecord, TaskAuditContext } from '../types.js';

export interface AgentWorkflowRunnerDeps {
  stateStore: StateStore;
  nodeFederation: NodeFederationManager;
  dispatchTask: (
    rawRequest: unknown,
    runtimeOptions?: DispatchRuntimeOptions,
  ) => Promise<TaskSummaryView>;
  cancelTask: (
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ) => Promise<TaskSummaryView | null>;
  waitForTasks: (
    runIds: string[],
    mode?: 'any' | 'all',
    timeoutSeconds?: number,
  ) => Promise<{ completed: boolean; tasks: TaskSummaryView[] }>;
}

export class AgentWorkflowRunner {
  private readonly stateStore: StateStore;
  private readonly nodeFederation: NodeFederationManager;
  private readonly dispatchTaskFn: AgentWorkflowRunnerDeps['dispatchTask'];
  private readonly cancelTaskFn: AgentWorkflowRunnerDeps['cancelTask'];
  private readonly waitForTasksFn: AgentWorkflowRunnerDeps['waitForTasks'];
  private readonly activeAgentWorkflowRuns = new Map<string, Promise<void>>();
  private readonly cancelledAgentWorkflows = new Set<string>();

  constructor(deps: AgentWorkflowRunnerDeps) {
    this.stateStore = deps.stateStore;
    this.nodeFederation = deps.nodeFederation;
    this.dispatchTaskFn = deps.dispatchTask;
    this.cancelTaskFn = deps.cancelTask;
    this.waitForTasksFn = deps.waitForTasks;
  }

  private toAgentWorkflowView(record: import('../types.js').AgentWorkflowRecord): AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  } {
    let spec: AgentWorkflowSpec | null = null;
    try { spec = AgentWorkflowSpecSchema.parse(JSON.parse(record.specJson)); } catch { /* malformed persisted specs fail closed */ }
    return { ...record, spec, execution: parseAgentWorkflowResult(record.resultJson) };
  }

  public createAgentWorkflow(
    rawSpec: unknown,
    auditContext?: Partial<TaskAuditContext>,
  ): ReturnType<AgentWorkflowRunner['getAgentWorkflow']> {
    const parsed = AgentWorkflowSpecSchema.safeParse(rawSpec);
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_workflow', 'Agent workflow specification failed schema validation');
    }
    try { validateAgentWorkflowGraph(parsed.data); } catch (error) {
      throw new PolicyViolationError('invalid_agent_workflow_graph', error instanceof Error ? error.message : 'Invalid workflow dependency graph');
    }
    const workflowId = `wf_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const batchId = `awb_${randomUUID().slice(0, 12)}`;
    const initial = initialAgentWorkflowResult(parsed.data);
    this.stateStore.createAgentWorkflow({
      workflowId,
      batchId,
      tenantId: getTenantFilterForPrincipal(auditContext) ?? null,
      spec: { ...parsed.data },
      result: initial as unknown as Record<string, unknown>,
      maxParallel: parsed.data.max_parallel,
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_queued', {
      nodeCount: parsed.data.nodes.length,
      dependencyEdgeCount: parsed.data.nodes.reduce((sum, node) => sum + node.depends_on.length, 0),
      maxParallel: parsed.data.max_parallel,
      failurePolicy: parsed.data.failure_policy,
    });
    this.launchAgentWorkflowRun(workflowId);
    return this.getAgentWorkflow(workflowId);
  }

  public getAgentWorkflow(workflowId: string, tenantId?: string): (AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  }) | null {
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record || (tenantId !== undefined && record.tenantId !== tenantId)) return null;
    return this.toAgentWorkflowView(record);
  }

  public listAgentWorkflows(limit = 50, tenantId?: string): Array<AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  }> {
    return this.stateStore.listAgentWorkflows(limit, tenantId).map((record) => this.toAgentWorkflowView(record));
  }

  public getAgentWorkflowEvents(workflowId: string, limit = 100, afterId = 0, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const fetched = this.stateStore.getAgentWorkflowEvents(workflowId, safeLimit + 1, afterId);
    const events = fetched.slice(0, safeLimit);
    const nextId = events.at(-1)?.id ?? afterId;
    return {
      workflow_id: workflowId,
      events,
      next_after_id: nextId,
      has_more: fetched.length > safeLimit,
    };
  }

  public async waitForAgentWorkflow(workflowId: string, timeoutSeconds = 25, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const running = this.activeAgentWorkflowRuns.get(workflowId);
    const bounded = Math.max(0, Math.min(300, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 25));
    if (running && bounded > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          running,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, bounded * 1000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return this.getAgentWorkflow(workflowId, tenantId);
  }

  public resumeAgentWorkflow(workflowId: string, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return null;
    if (record.status !== 'partial') {
      throw new PolicyViolationError('workflow_not_resumable', 'Only partial Agent workflows can be explicitly resumed');
    }
    const view = this.toAgentWorkflowView(record);
    if (!view.spec || !view.execution) {
      throw new PolicyViolationError('workflow_state_invalid', 'Persisted Agent workflow state is invalid');
    }
    this.cancelledAgentWorkflows.delete(workflowId);
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_resume_requested', {
      pendingNodes: Object.values(view.execution.nodes).filter((node) => node.status === 'pending').map((node) => node.nodeId),
      replayExistingChildren: false,
    });
    this.launchAgentWorkflowRun(workflowId);
    return this.getAgentWorkflow(workflowId, tenantId);
  }

  public async cancelAgentWorkflow(workflowId: string, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return null;
    if (['succeeded', 'failed', 'cancelled'].includes(record.status)) return this.getAgentWorkflow(workflowId, tenantId);
    const view = await this.cancelAgentWorkflowInternal(workflowId);
    return view ? this.toAgentWorkflowView(view) : null;
  }

  private async cancelAgentWorkflowInternal(workflowId: string) {
    this.cancelledAgentWorkflows.add(workflowId);
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return null;
    const view = this.toAgentWorkflowView(record);
    const execution: AgentWorkflowExecutionResult = view.execution ?? {
      version: 1,
      nodes: {} as Record<string, AgentWorkflowNodeResult>,
      cancelRequested: true,
    };
    execution.cancelRequested = true;
    const alreadyRequested = record.status === 'cancelled';
    this.stateStore.updateAgentWorkflow(workflowId, 'cancelled', {
      result: execution as unknown as Record<string, unknown>,
      errorCode: 'workflow_cancelled',
    });
    if (!alreadyRequested) {
      this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_cancel_requested', {});
    }
    const cancelActiveFrom = async (state: AgentWorkflowExecutionResult, except: Set<string>) => {
      const batch = Object.values(state.nodes).filter(
        (node) => node.runId && ['queued', 'running'].includes(node.status) && !except.has(node.runId),
      );
      for (const node of batch) {
        const rid = node.runId!;
        except.add(rid);
        try { await this.cancelTaskFn(rid); } catch { /* best-effort child cancellation */ }
      }
    };
    const cancelledRunIds = new Set<string>();
    await cancelActiveFrom(execution, cancelledRunIds);

    // Second sweep catches child tasks committed concurrently while the first batch was cancelling.
    const afterRecord = this.stateStore.getAgentWorkflow(workflowId);
    const afterExec = afterRecord ? parseAgentWorkflowResult(afterRecord.resultJson) : null;
    if (afterExec?.nodes) {
      for (const [nid, n] of Object.entries(afterExec.nodes)) {
        if (!execution.nodes[nid]) execution.nodes[nid] = { ...n };
      }
      await cancelActiveFrom(afterExec, cancelledRunIds);
    }
    for (const node of Object.values(execution.nodes)) {
      if (['pending', 'queued', 'running'].includes(node.status)) {
        node.status = node.runId ? 'cancelled' : 'blocked';
        node.errorCode = 'workflow_cancelled';
        node.finishedAt = new Date().toISOString();
      }
    }
    const updated = this.stateStore.updateAgentWorkflow(workflowId, 'cancelled', {
      result: execution as unknown as Record<string, unknown>,
      errorCode: 'workflow_cancelled',
    });
    if (!alreadyRequested) {
      this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_cancelled', {});
    }
    return updated;
  }

  private launchAgentWorkflowRun(workflowId: string): void {
    if (this.activeAgentWorkflowRuns.has(workflowId)) return;
    const run = this.executeAgentWorkflow(workflowId).catch(() => {
      try {
        const current = this.stateStore.getAgentWorkflow(workflowId);
        if (current && !['succeeded', 'failed', 'cancelled'].includes(current.status)) {
          this.stateStore.updateAgentWorkflow(workflowId, 'failed', { errorCode: 'workflow_runner_failed' });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_runner_failed', {
            errorCode: 'workflow_runner_failed',
          });
        }
      } catch { /* failure handler must never rethrow */ }
    });
    this.activeAgentWorkflowRuns.set(workflowId, run);
    const cleanup = () => {
      try {
        if (this.activeAgentWorkflowRuns.get(workflowId) === run) {
          this.activeAgentWorkflowRuns.delete(workflowId);
        }
        this.cancelledAgentWorkflows.delete(workflowId);
      } catch { /* cleanup is best-effort */ }
    };
    void run.then(cleanup, cleanup);
  }

  private async executeAgentWorkflow(workflowId: string): Promise<void> {
    let record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return;
    const view = this.toAgentWorkflowView(record);
    if (!view.spec || !view.execution) {
      this.stateStore.updateAgentWorkflow(workflowId, 'failed', { errorCode: 'workflow_state_invalid' });
      return;
    }
    const spec = view.spec;
    const order = validateAgentWorkflowGraph(spec);
    let execution = view.execution;
    if (execution.cancelRequested || this.cancelledAgentWorkflows.has(workflowId)) {
      await this.cancelAgentWorkflow(workflowId);
      return;
    }
    this.stateStore.updateAgentWorkflow(workflowId, 'running', {
      result: execution as unknown as Record<string, unknown>,
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_started', {
      resumed: record.status === 'partial',
    });

    const persist = () => {
      const latestRecord = this.stateStore.getAgentWorkflow(workflowId);
      const latestExecution = parseAgentWorkflowResult(latestRecord?.resultJson ?? null);
      if (latestExecution?.cancelRequested) execution.cancelRequested = true;
      if (this.cancelledAgentWorkflows.has(workflowId)) execution.cancelRequested = true;
      const persistStatus = latestRecord?.status === 'cancelled'
        ? 'cancelled'
        : (execution.cancelRequested ? 'cancelled' : 'running');
      this.stateStore.updateAgentWorkflow(workflowId, persistStatus, {
        result: execution as unknown as Record<string, unknown>,
      });
    };
    const isCancelRequested = () => this.cancelledAgentWorkflows.has(workflowId) || execution.cancelRequested;
    const setNode = (nodeId: string, patch: Partial<AgentWorkflowNodeResult>) => {
      const current = execution.nodes[nodeId];
      if (!current) return;
      execution.nodes[nodeId] = { ...current, ...patch };
      persist();
    };

    // Recover child run IDs that committed locally before the workflow result was
    // updated. Remote dispatch uncertainty is never replayed automatically.
    // BUG-151: Paginate both child tasks and intent events so large workflows (>100 tasks / >501 events) never truncate.
    const seenChildRunIds = new Set<string>();
    const PAGE_SIZE = 200;
    for (let offset = 0; offset < 10_000; offset += PAGE_SIZE) {
      const page = this.stateStore.listTasks({ batchId: record.batchId, limit: PAGE_SIZE, offset });
      for (const child of page) {
        if (seenChildRunIds.has(child.runId)) continue;
        seenChildRunIds.add(child.runId);
        const context = child.auditContext;
        if (context?.workflowId !== workflowId || !context.workflowNodeId) continue;
        const current = execution.nodes[context.workflowNodeId];
        if (current && !current.runId) {
          setNode(context.workflowNodeId, { runId: child.runId, status: 'queued' });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_recovered', {
            nodeId: context.workflowNodeId,
            runId: child.runId,
          });
        }
      }
      if (page.length < PAGE_SIZE) break;
    }
    const intentNodeIds = new Set<string>();
    let afterEventId = 0;
    for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
      const eventPage = this.stateStore.getAgentWorkflowEvents(workflowId, 500, afterEventId);
      if (eventPage.length === 0) break;
      for (const event of eventPage) {
        afterEventId = Math.max(afterEventId, event.id);
        if (event.eventType === 'workflow_node_dispatch_intent') {
          intentNodeIds.add(String(event.payload['nodeId'] ?? ''));
        }
      }
      if (eventPage.length < 500) break;
    }
    for (const node of Object.values(execution.nodes)) {
      if (!node.runId && ['queued', 'running'].includes(node.status) && !intentNodeIds.has(node.nodeId)) {
        setNode(node.nodeId, { status: 'pending', startedAt: null });
      }
    }
    for (const nodeId of intentNodeIds) {
      const current = execution.nodes[nodeId];
      if (current && !current.runId && current.status === 'pending') {
        setNode(nodeId, {
          status: 'failed',
          errorCode: 'workflow_dispatch_outcome_unknown_no_replay',
          finishedAt: new Date().toISOString(),
        });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_outcome_unknown', {
          nodeId,
          replay: false,
          errorCode: 'workflow_dispatch_outcome_unknown_no_replay',
        });
      }
    }

    const syncChildStates = async (): Promise<void> => {
      const runIds = Object.values(execution.nodes)
        .filter((node) => node.runId && ['queued', 'running'].includes(node.status))
        .map((node) => node.runId!);
      if (runIds.length === 0) return;
      const page = await this.waitForTasksFn(runIds, 'all', 0);
      for (const task of page.tasks) {
        const node = Object.values(execution.nodes).find((candidate) => candidate.runId === task.run_id);
        if (!node) continue;
        const mapped = task.status === 'succeeded' ? 'succeeded'
          : task.status === 'cancelled' ? 'cancelled'
          : ['failed', 'timed_out'].includes(task.status) ? 'failed'
          : task.status === 'running' ? 'running' : 'queued';
        if (mapped !== node.status || node.summary !== task.summary || node.errorCode !== (task.error?.code ?? null)) {
          setNode(node.nodeId, {
            status: mapped,
            summary: task.summary,
            errorCode: task.error?.code ?? null,
            finishedAt: ['succeeded', 'failed', 'cancelled'].includes(mapped) ? task.finished_at : null,
          });
          if (['succeeded', 'failed', 'cancelled'].includes(mapped)) {
            this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_completed', {
              nodeId: node.nodeId,
              runId: task.run_id,
              status: mapped,
              errorCode: task.error?.code ?? null,
            });
          }
        }
      }
    };

    while (true) {
      record = this.stateStore.getAgentWorkflow(workflowId);
      if (!record) return;
      if (this.cancelledAgentWorkflows.has(workflowId)) {
        await this.cancelAgentWorkflowInternal(workflowId);
        return;
      }
      const latestExecution = parseAgentWorkflowResult(record.resultJson);
      if (latestExecution?.cancelRequested) {
        execution.cancelRequested = true;
        await this.cancelAgentWorkflowInternal(workflowId);
        return;
      }
      await syncChildStates();
      if (isCancelRequested()) {
        await this.cancelAgentWorkflowInternal(workflowId);
        return;
      }

      let changed = false;
      for (const nodeId of order) {
        if (isCancelRequested()) {
          await this.cancelAgentWorkflowInternal(workflowId);
          return;
        }
        const nodeSpec = spec.nodes.find((candidate) => candidate.id === nodeId);
        const nodeState = execution.nodes[nodeId];
        if (!nodeSpec || !nodeState || nodeState.status !== 'pending') continue;
        const dependencyStates = nodeSpec.depends_on.map((dependency) => execution.nodes[dependency]);
        if (dependencyStates.some((dependency) => dependency && ['failed', 'cancelled', 'blocked'].includes(dependency.status))) {
          setNode(nodeId, { status: 'blocked', errorCode: 'workflow_dependency_failed', finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_blocked', {
            nodeId, reasonCode: 'workflow_dependency_failed',
          });
          changed = true;
          continue;
        }
        const failureAlreadyObserved = Object.values(execution.nodes).some((item) =>
          ['failed', 'cancelled', 'blocked'].includes(item.status),
        );
        if (spec.failure_policy === 'stop' && failureAlreadyObserved) {
          setNode(nodeId, { status: 'blocked', errorCode: 'workflow_failure_policy_stop', finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_blocked', {
            nodeId, reasonCode: 'workflow_failure_policy_stop',
          });
          changed = true;
          continue;
        }
        if (!dependencyStates.every((dependency) => dependency?.status === 'succeeded')) continue;
        const activeNodes = Object.values(execution.nodes).filter((item) =>
          ['queued', 'running'].includes(item.status) && item.runId,
        );
        if (activeNodes.length >= spec.max_parallel) break;

        const correlationId = `wf_${workflowId.slice(-32)}_${nodeId}`.slice(0, 96);
        const now = new Date().toISOString();
        setNode(nodeId, { status: 'queued', startedAt: now, errorCode: null });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatch_intent', {
          nodeId,
          correlationId,
          replaySafe: 'persistent_scoped_idempotency',
        });

        const dependencyEntries = nodeSpec.depends_on.map((dependency) => execution.nodes[dependency]).filter(Boolean);
        const dependencyRunIds = dependencyEntries.map((dependency) => dependency!.runId).filter((id): id is string => Boolean(id));
        const dependencyViews = dependencyRunIds.length > 0
          ? (await this.waitForTasksFn(dependencyRunIds, 'all', 0)).tasks
          : [];
        const handoff = dependencyViews.map((dependencyTask) => {
          const node = dependencyEntries.find((entry) => entry?.runId === dependencyTask.run_id);
          let result: unknown = dependencyTask.result;
          if (result !== null && Buffer.byteLength(JSON.stringify(result), 'utf8') > 4096) result = null;
          return {
            node_id: node?.nodeId ?? dependencyTask.run_id,
            run_id: dependencyTask.run_id,
            status: dependencyTask.status,
            summary: dependencyTask.summary?.slice(0, 4000) ?? null,
            result,
            artifacts: dependencyTask.artifacts.slice(0, 20).map((artifact) => ({ name: artifact.name, mime_type: artifact.mimeType })),
          };
        });
        let handoffJson = JSON.stringify(handoff);
        while (Buffer.byteLength(handoffJson, 'utf8') > 12 * 1024 && handoff.length > 0) {
          const last = handoff[handoff.length - 1];
          if (last) {
            last.result = null;
            last.summary = last.summary?.slice(0, 1000) ?? null;
            last.artifacts = [];
          }
          handoffJson = JSON.stringify(handoff);
          if (Buffer.byteLength(handoffJson, 'utf8') > 12 * 1024 && handoff.length > 1) handoff.pop();
          else break;
        }
        const originalInputs = nodeSpec.inputs ? { ...nodeSpec.inputs } : {};
        const originalExtra = originalInputs.extra ? { ...originalInputs.extra } : {};
        if (Object.prototype.hasOwnProperty.call(originalExtra, 'kestreldock_workflow')) {
          setNode(nodeId, { status: 'failed', errorCode: 'workflow_reserved_input_collision', finishedAt: new Date().toISOString() });
          continue;
        }
        originalExtra['kestreldock_workflow'] = {
          workflow_id: workflowId,
          node_id: nodeId,
          dependencies: handoff,
        };
        originalInputs.extra = originalExtra;
        const enrichedTask = handoff.length > 0
          ? `${nodeSpec.task}\n\nCompleted Agent workflow dependency context (JSON):\n${handoffJson}`
          : nodeSpec.task;
        const childRequest: Record<string, unknown> = {
          ...(nodeSpec.agent_id ? { agent_id: nodeSpec.agent_id } : {}),
          ...(nodeSpec.agent_requirements ? { agent_requirements: nodeSpec.agent_requirements } : {}),
          task: enrichedTask,
          inputs: originalInputs,
          wait_seconds: 0,
          batch_id: record.batchId,
          ...(nodeSpec.timeout_seconds ? { timeout_seconds: nodeSpec.timeout_seconds } : {}),
        };
        try {
          let inheritedCapabilityRequirements: NodeCapabilityRequirementSetV1 | undefined;
          try {
            inheritedCapabilityRequirements = mergeNodeCapabilityRequirementSetsV1(
              view.spec.capability_requirements,
              nodeSpec.capability_requirements,
            );
          } catch {
            throw new PolicyViolationError(
              'invalid_inherited_capability_requirements',
              'Workflow parent and child capability requirements could not be safely merged',
            );
          }
          if (isCancelRequested()) {
            await this.cancelAgentWorkflowInternal(workflowId);
            return;
          }
          const child = await this.dispatchTaskFn(childRequest, {
            inheritedCapabilityRequirements,
            auditContext: {
              initiator: 'system',
              initiatorId: 'agent-workflow',
              tenantId: record.tenantId,
              originNodeId: this.nodeFederation.localNodeId,
              parentRunId: null,
              workflowId,
              workflowNodeId: nodeId,
              correlationId,
            },
          });
          if (isCancelRequested() && !['succeeded', 'failed', 'cancelled', 'timed_out'].includes(child.status)) {
            try { await this.cancelTaskFn(child.run_id); } catch { /* best-effort child cancellation */ }
          }
          const childStatus: AgentWorkflowNodeResult['status'] = child.status === 'succeeded' ? 'succeeded'
            : child.status === 'failed' || child.status === 'timed_out' ? 'failed'
            : child.status === 'cancelled' ? 'cancelled'
            : child.status === 'running' ? 'running' : 'queued';
          setNode(nodeId, {
            runId: child.run_id,
            status: childStatus,
            summary: child.summary,
            errorCode: child.error?.code ?? null,
            finishedAt: ['succeeded', 'failed', 'cancelled'].includes(childStatus) ? child.finished_at : null,
          });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatched', {
            nodeId,
            runId: child.run_id,
            status: childStatus,
            agentId: child.agent_id ?? null,
            routeStatus: child.agent_route_status ?? null,
          });
          if (['succeeded', 'failed', 'cancelled'].includes(childStatus)) {
            this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_completed', {
              nodeId, runId: child.run_id, status: childStatus, errorCode: child.error?.code ?? null,
            });
          }
        } catch (error) {
          const errorCode = error instanceof PolicyViolationError ? error.code : 'workflow_node_dispatch_failed';
          setNode(nodeId, { status: 'failed', errorCode, finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatch_failed', { nodeId, errorCode });
        }
        changed = true;
      }

      if (isCancelRequested()) {
        await this.cancelAgentWorkflowInternal(workflowId);
        return;
      }
      const activeIds = Object.values(execution.nodes)
        .filter((node) => node.runId && ['queued', 'running'].includes(node.status))
        .map((node) => node.runId!);
      const pending = Object.values(execution.nodes).some((node) => node.status === 'pending');
      if (activeIds.length > 0) {
        await this.waitForTasksFn(activeIds, 'any', 2);
        continue;
      }
      if (pending && changed) continue;
      if (pending && !changed) {
        for (const node of Object.values(execution.nodes)) {
          if (node.status === 'pending') {
            node.status = 'blocked';
            node.errorCode = 'workflow_dependencies_unresolved';
            node.finishedAt = new Date().toISOString();
          }
        }
        persist();
      }
      break;
    }

    const statuses = Object.values(execution.nodes).map((node) => node.status);
    const succeededCount = statuses.filter((status) => status === 'succeeded').length;
    const failedCount = statuses.filter((status) => ['failed', 'blocked'].includes(status)).length;
    const cancelledCount = statuses.filter((status) => status === 'cancelled').length;
    const finalStatus = this.cancelledAgentWorkflows.has(workflowId) || execution.cancelRequested
      ? 'cancelled'
      : succeededCount === statuses.length ? 'succeeded'
      : succeededCount === 0 && cancelledCount === statuses.length ? 'cancelled'
      : succeededCount === 0 && failedCount > 0 ? 'failed'
      : 'partial';
    this.stateStore.updateAgentWorkflow(workflowId, finalStatus, {
      result: execution as unknown as Record<string, unknown>,
      ...(finalStatus === 'failed' ? { errorCode: 'workflow_nodes_failed' } : {}),
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_completed', {
      status: finalStatus,
      succeeded: succeededCount,
      failedOrBlocked: failedCount,
      cancelled: cancelledCount,
    });
    this.cancelledAgentWorkflows.delete(workflowId);
  }
}
