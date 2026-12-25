import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AgentOperationsService } from '../../dispatcher/core/dispatcher/agent-operations-service.js';
import { AgentWorkflowRunner } from '../../dispatcher/core/dispatcher/agent-workflow-runner.js';
import { ExecutionFabricService } from '../../dispatcher/core/dispatcher/execution-fabric-service.js';
import { FleetDeploymentService } from '../../dispatcher/core/dispatcher/fleet-deployment-service.js';
import { ObservabilityService } from '../../dispatcher/core/dispatcher/observability-service.js';
import { TaskExecutionEngine } from '../../dispatcher/core/dispatcher/task-execution-engine.js';
import { WorktreeApprovalService } from '../../dispatcher/core/dispatcher/worktree-approval-service.js';
import type { LoadedConfig } from '../../dispatcher/core/config.js';
import type { DeploymentTransportProvider } from '../../dispatcher/core/deployment-transport.js';
import type { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

describe('dispatcher/core/dispatcher Batch 1 modular services', () => {
  let tmpDir: string;
  let stateStore: StateStore;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-dispatcher-mods-'));
    stateStore = new StateStore(
      path.join(tmpDir, 'state.sqlite'),
      path.join(tmpDir, 'runs'),
      { nodeId: 'kdk-hub-test' },
    );
  });

  afterEach(async () => {
    stateStore.close();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('FleetDeploymentService lists registered providers and diagnoses unknown nodes cleanly', () => {
    const fakeProviders = [
      { provider: 'kdk_agent' },
      { provider: 'ssh' },
    ] as unknown as DeploymentTransportProvider[];
    const fakeFederation = {
      localNodeId: 'kdk-hub-test',
      getNode: () => null,
      listNodes: () => [],
    } as unknown as NodeFederationManager;
    const fakeConfig = {
      paths: { nodesFile: path.join(tmpDir, 'nodes.yaml') },
    } as unknown as LoadedConfig;

    const service = new FleetDeploymentService({
      config: fakeConfig,
      deploymentProviders: fakeProviders,
      nodeFederation: fakeFederation,
      getStatus: async () => {
        throw new Error('not called in transport diagnostic');
      },
    });

    assert.deepEqual(service.getRegisteredDeploymentProviders(), ['kdk_agent', 'ssh']);
    const diag = service.diagnoseDeploymentTransport('missing-node');
    assert.equal(diag.node_id, 'missing-node');
    assert.equal(diag.ok, false);
    assert.equal(diag.reason_code, 'node_not_found');
    assert.deepEqual(diag.registered_providers, ['kdk_agent', 'ssh']);
    assert.equal(service.canUseDeploymentCoreForSsh('missing-node'), false);
  });

  it('AgentOperationsService returns empty agent runs and null detail for unknown runs', () => {
    const service = new AgentOperationsService({
      config: { paths: {} } as unknown as LoadedConfig,
      stateStore,
      getRegistry: () => ({ get: () => undefined, list: () => [] }) as never,
      agentRegistry: {
        listAgents: () => [],
      } as never,
      getBackends: () => new Map(),
      mcpPool: { getStatuses: () => [] } as never,
      workerRegistry: { list: () => [] } as never,
      formatTaskView: () => {
        throw new Error('not called');
      },
    });

    assert.deepEqual(service.listAgents(), []);
    assert.deepEqual(service.listAgentRuns({ limit: 10 }), []);
    assert.equal(service.getAgentRunDetail('run_nonexistent'), null);
    const report = service.getAgentQualityReport({});
    assert.ok(Array.isArray(report.cohorts));
  });

  it('AgentWorkflowRunner queries empty workflows and returns null for unknown workflow IDs', () => {
    const runner = new AgentWorkflowRunner({
      stateStore,
      nodeFederation: { localNodeId: 'kdk-hub-test', listNodes: () => [] } as unknown as NodeFederationManager,
      dispatchTask: async () => {
        throw new Error('not called');
      },
      cancelTask: async () => null,
      waitForTasks: async () => ({ completed: true, tasks: [] }),
    });

    assert.deepEqual(runner.listAgentWorkflows(10), []);
    assert.equal(runner.getAgentWorkflow('awf_missing'), null);
    assert.equal(runner.getAgentWorkflowEvents('awf_missing'), null);
  });

  it('WorktreeApprovalService rejects unknown run IDs with explicit errors', async () => {
    const service = new WorktreeApprovalService({
      stateStore,
      platform: {} as never,
      dispatchTask: async () => {
        throw new Error('not called');
      },
      formatTaskView: () => {
        throw new Error('not called');
      },
    });

    await assert.rejects(
      () => service.getPatchPreview('run_missing'),
      /Unknown run_id: run_missing/,
    );
    await assert.rejects(
      () => service.rejectPatch('run_missing', { note: 'not needed' }),
      /Unknown run_id: run_missing/,
    );
  });

  it('ExecutionFabricService persists and deletes scoped context entries and rejects unknown runs for plans', () => {
    const service = new ExecutionFabricService({
      stateStore,
      getRegistry: () => ({ get: () => undefined, list: () => [] }) as never,
      agentRegistry: { listAgents: () => [] } as never,
      nodeFederation: { localNodeId: 'kdk-hub-test', listNodes: () => [] } as unknown as NodeFederationManager,
      dispatchTask: async () => {
        throw new Error('not called');
      },
      formatTaskView: () => {
        throw new Error('not called');
      },
    });

    service.putScopedContext({
      id: 'ctx_mod_1',
      scope: 'task',
      runId: 'run_mod_ctx',
      tenantId: 'tenant-a',
      provenance: {
        sourceKind: 'agent',
        producerId: 'unit-test',
        createdAt: new Date().toISOString(),
        sourceRunId: 'run_mod_ctx',
      },
      payload: {
        kind: 'state_kv',
        key: 'checkpoint',
        value: 'v1',
      },
    });
    assert.equal(stateStore.listContextEntries({ runId: 'run_mod_ctx' }).length, 1);
    assert.equal(service.deleteScopedContext('ctx_mod_1', 'tenant-a'), true);
    assert.equal(stateStore.listContextEntries({ runId: 'run_mod_ctx' }).length, 0);

    assert.throws(
      () => service.updateTaskLocalPlan('run_missing', { steps: [] }),
      /Execution fabric|Unknown run_id/i,
    );
  });

  it('ObservabilityService exposes metric definitions, local samples, and trace events', async () => {
    const service = new ObservabilityService({
      config: { paths: {}, security: { allowedWorkspaces: [] } } as unknown as LoadedConfig,
      stateStore,
      getRegistry: () => ({ get: () => undefined, list: () => [] }) as never,
      getBackends: () => new Map(),
      adapters: new Map(),
      mcpPool: { getStatuses: () => [] } as never,
      workerRegistry: { listWorkers: () => [] } as never,
      toolReadinessProber: {} as never,
      nodeFederation: { localNodeId: 'kdk-hub-test', listNodes: () => [] } as unknown as NodeFederationManager,
      projectManager: { listProjects: () => [] } as never,
      scheduler: {} as never,
      getRecoveredRunIds: () => [],
    });

    const defs = service.getMetricDefinitions();
    assert.ok(defs.definitions.length > 0);
    const samples = service.listMetricSamples({ limit: 10 });
    assert.equal(samples.scope, 'local_node');
    assert.deepEqual(samples.samples, []);
    const latest = service.listLatestMetricSamples({});
    assert.equal(latest.scope, 'local_node');
    assert.deepEqual(latest.samples, []);
    const traceEvents = service.getTraceEvents('trace_nonexistent');
    assert.deepEqual(traceEvents.events, []);
    const taskEvents = await service.getTaskEvents('run_nonexistent');
    assert.equal(taskEvents, null);
  });

  it('TaskExecutionEngine formats persisted task views and handles missing runs in cancelTask/getArtifact', async () => {
    const engine = new TaskExecutionEngine({
      config: {
        dispatcher: {
          artifactMaxChunkBytes: 65536,
          pollIntervalMs: 1000,
        },
        security: { allowedWorkspaces: [tmpDir] },
      } as unknown as LoadedConfig,
      stateStore,
      getRegistry: () => ({ get: () => undefined, list: () => [] }) as never,
      agentRegistry: { listAgents: () => [] } as never,
      getBackends: () => new Map(),
      adapters: new Map(),
      mcpPool: { getStatuses: () => [] } as never,
      workerRegistry: { listWorkers: () => [] } as never,
      toolReadinessProber: {} as never,
      nodeFederation: { localNodeId: 'kdk-hub-test', listNodes: () => [] } as unknown as NodeFederationManager,
      projectManager: { getProject: () => null, listProjects: () => [] } as never,
      platform: {} as never,
      scheduler: { getQueuePosition: () => null } as never,
      validator: {} as never,
      deploymentProviders: [],
      retryTimers: new Map(),
      isClosed: () => false,
      assembleTaskContext: () => {
        throw new Error('not called');
      },
      planAgentRoute: async () => {
        throw new Error('not called');
      },
      queryNodeCapabilitySnapshot: async () => {
        throw new Error('not called');
      },
    });

    const created = stateStore.createTask({
      runId: 'run_exec_mod_1',
      batchId: null,
      role: 'general/tool_runner',
      task: 'Verify task formatting',
      requestJson: JSON.stringify({ task: 'Verify task formatting' }),
      affinityKey: 'default',
      priority: 1,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
    });
    const view = engine.formatTaskView(created);
    assert.equal(view.run_id, 'run_exec_mod_1');
    assert.equal(view.role, 'general/tool_runner');
    assert.equal(view.status, 'queued');

    assert.equal(await engine.cancelTask('run_nonexistent'), null);
    await assert.rejects(
      () => engine.getArtifact('run_nonexistent', 'report.md'),
      /ENOENT|Unknown run_id|not found/i,
    );
  });
});
