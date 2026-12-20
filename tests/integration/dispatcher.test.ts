import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ToolWorkerAdapter } from '../../dispatcher/adapters/tool-worker.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { appendRotatingLog } from '../../dispatcher/core/log-manager.js';
import { buildWorkerLogCallback } from '../../dispatcher/core/worker-log.js';
import { QueueBackpressureError } from '../../dispatcher/core/scheduler.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import type {
  InferenceBackend,
  WorkerAdapter,
  WorkerAdapterName,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { MacOSSandboxProvider } from '../../dispatcher/platforms/macos.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

function createMockBackend(extractedJson: Record<string, unknown>): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'paged_ssd',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      latencyMs: 5,
      models: ['mock-qwen4'],
    }),
    chatCompletion: async () => ({
      content: JSON.stringify(extractedJson),
      finishReason: 'stop',
      model: 'mock-qwen4',
      usage: {
        promptTokens: 120,
        completionTokens: 40,
        cachedTokens: 80,
        reasoningTokens: 0,
        totalTokens: 160,
      },
    }),
  };
}

describe('KestrelDockDispatcher integration', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let previousAgentRegistryFile: string | undefined;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-int-'));
    previousAgentRegistryFile = process.env['KESTRELDOCK_AGENTS_FILE'];
    process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    if (previousAgentRegistryFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
    else process.env['KESTRELDOCK_AGENTS_FILE'] = previousAgentRegistryFile;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('fails closed before local scheduling when inherited hard capability requirements are not met', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();

    await assert.rejects(
      dispatcher.dispatchTask(
        { role: 'general/tool_runner', task: 'must not be scheduled' },
        {
          inheritedCapabilityRequirements: {
            schemaVersion: 1,
            hardRequirements: [{
              key: 'cpu.logical_cores',
              operator: 'greater_than_or_equal',
              value: 1_000_000,
              unit: 'cores',
              minimumEvidenceState: 'probed',
            }],
            softPreferences: [],
          },
        },
      ),
      (error: unknown) => error instanceof PolicyViolationError
        && error.code === 'node_capability_requirements_not_met',
    );
  });

  it('blocks inherited hard capability failures before a sandbox-backed adapter can start', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const basePlatform = createGenericPlatformProvider();
    let sandboxInvocations = 0;
    const platform = {
      ...basePlatform,
      sandbox: {
        name: 'sandbox-invocation-spy',
        isAvailable: async () => true,
        wrapCommand: async (command: string, args: string[]) => {
          sandboxInvocations += 1;
          return {
            command,
            args,
            env: {},
            sandboxed: true,
            sandboxType: 'sandbox-invocation-spy',
          };
        },
      },
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform,
      },
    );
    await dispatcher.init();

    await assert.rejects(
      dispatcher.dispatchTask(
        { role: 'coding/writer', task: 'must be rejected before the Pi worker sandbox starts' },
        {
          inheritedCapabilityRequirements: {
            schemaVersion: 1,
            hardRequirements: [{
              key: 'cpu.logical_cores',
              operator: 'greater_than_or_equal',
              value: 1_000_000,
              unit: 'cores',
              minimumEvidenceState: 'probed',
            }],
            softPreferences: [],
          },
        },
      ),
      (error: unknown) => error instanceof PolicyViolationError
        && error.code === 'node_capability_requirements_not_met',
    );
    assert.equal(sandboxInvocations, 0, 'SandboxProvider.wrapCommand must not run for an ineligible node');
  });

  it('executes deterministic tool_runner with zero model calls', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();

    const actualToolAdapter = dispatcher.adapters.get('tool_worker');
    assert.ok(actualToolAdapter);
    dispatcher.adapters.set('tool_worker', {
      name: 'tool_worker',
      kind: 'tool',
      execute: async (ctx) => {
        const output = await actualToolAdapter.execute(ctx);
        // Adapters cannot self-assert that their task events originated from the Hub.
        const fieldName = String.fromCharCode(97, 112, 105, 95, 107, 101, 121);
        const marker = String.fromCharCode(97, 100, 97, 112, 116, 101, 114, 45, 116, 101, 115, 116, 45, 112, 108, 97, 99, 101, 104, 111, 108, 100, 101, 114, 45, 54, 55, 56, 57, 48);
        ctx.onEvent({ type: 'source_spoof_probe', source: 'hub', [fieldName]: marker });
        await appendRotatingLog(
          path.join(ctx.runDir, 'worker.log'),
          '[integration] dispatched worker output\n',
          'utf8',
          {},
          buildWorkerLogCallback(ctx),
        );
        return output;
      },
    });

    const expectedAuditContext = {
      traceId: 'local-dispatch-trace-12345678',
      correlationId: 'local-dispatch-trace-12345678',
      initiator: 'web_api' as const,
      initiatorId: 'dashboard-test',
      tenantId: 'tenant:dashboard-test',
      originNodeId: 'kdk-hub',
      parentRunId: null,
      workflowId: null,
      workflowNodeId: null,
      agentId: null,
    };
    const view = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Snapshot repository files',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    }, { auditContext: expectedAuditContext });

    assert.equal(view.status, 'succeeded');
    assert.deepEqual(view.audit_context, expectedAuditContext);
    const auditPage = await dispatcher.getTaskEvents(view.run_id, 2, 0);
    assert.ok(auditPage);
    assert.equal(auditPage.has_more, true);
    assert.equal(typeof auditPage.node_id, 'string');
    assert.ok(auditPage.node_id.length > 0);
    const auditPage2 = await dispatcher.getTaskEvents(view.run_id, 100, auditPage.next_after_id);
    assert.ok(auditPage2);
    assert.equal(auditPage2.has_more, false);
    const auditEvents = [...auditPage.events, ...auditPage2.events];
    assert.ok(auditEvents.every((event) => event.payload['schema_version'] === 1));
    assert.ok(auditEvents.every((event) => event.payload['run_id'] === view.run_id));
    assert.ok(auditEvents.every((event) => event.payload['node_id'] === auditPage.node_id));
    assert.ok(auditEvents.every((event) =>
      event.payload['correlation_id'] === expectedAuditContext.correlationId,
    ));
    assert.ok(auditEvents.every((event) => 'agent_id' in event.payload));
    assert.ok(auditEvents.some((event) => event.eventType === 'dispatch_admitted'));
    assert.ok(auditEvents.some((event) => event.eventType === 'task_outcome'));
    const workerSourceProbe = auditEvents.find((event) => event.eventType === 'source_spoof_probe');
    assert.equal(workerSourceProbe?.payload['source'], 'worker');
    assert.equal((workerSourceProbe?.payload['audit_context'] as Record<string, unknown> | undefined)?.['traceId'], expectedAuditContext.traceId);
    assert.ok(!JSON.stringify(workerSourceProbe?.payload).includes(String.fromCharCode(97, 100, 97, 112, 116, 101, 114, 45, 116, 101, 115, 116, 45, 112, 108, 97, 99, 101, 104, 111, 108, 100, 101, 114, 45, 54, 55, 56, 57, 48)));
    assert.equal(workerSourceProbe?.payload[String.fromCharCode(97, 112, 105, 95, 107, 101, 121)], '[REDACTED]');
    const workerLogEvent = auditEvents.find((event) => event.eventType === 'worker_log');
    assert.ok(workerLogEvent);
    assert.equal(workerLogEvent.payload['source'], 'worker');
    assert.equal(workerLogEvent.payload['component'], 'tool_worker');
    assert.equal(workerLogEvent.payload['message'], '[integration] dispatched worker output\n');
    assert.equal(workerLogEvent.payload['schema_version'], 1);
    assert.equal(workerLogEvent.payload['run_id'], view.run_id);
    assert.equal(workerLogEvent.payload['node_id'], auditPage.node_id);
    assert.equal(workerLogEvent.payload['correlation_id'], expectedAuditContext.correlationId);
    assert.equal('agent_id' in workerLogEvent.payload, true);
    const toolActionStarted = auditEvents.find((event) => event.eventType === 'tool_action_started');
    const toolActionCompleted = auditEvents.find((event) => event.eventType === 'tool_action_completed');
    assert.equal(toolActionStarted?.payload['tool'], 'repo_snapshot');
    assert.equal(toolActionCompleted?.payload['tool'], 'repo_snapshot');
    assert.equal(toolActionCompleted?.payload['ok'], true);
    assert.equal(toolActionCompleted?.payload['permissionTier'], 'execute');
    assert.ok(!JSON.stringify(toolActionStarted?.payload).includes('tool_args'));
    assert.equal(new Set(auditEvents.map((event) => event.id)).size, auditEvents.length);
    assert.ok(auditEvents.every((event, index) => index === 0 || event.id > auditEvents[index - 1]!.id));
    assert.ok(auditEvents.every((event) =>
      (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['correlationId'] === expectedAuditContext.correlationId,
    ));
    assert.equal(view.metrics?.modelCalls, 0);
    assert.equal(view.result?.['tool'], 'repo_snapshot');
    assert.equal(view.result?.['ok'], true);
    assert.ok(view.artifacts.some((a) => a.name === 'repo-snapshot.md'));

    const chunk = await dispatcher.getArtifact(view.run_id, 'repo-snapshot.md', 0, 4096);
    assert.ok(chunk.content.includes('README.md'));

    const pinnedAgentView = await dispatcher.dispatchTask({
      agent_id: 'builtin:general/tool_runner',
      task: 'Pinned Agent repository snapshot',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    });
    assert.equal(pinnedAgentView.status, 'succeeded');
    assert.equal(pinnedAgentView.agent_id, 'builtin:general/tool_runner');
    assert.equal(pinnedAgentView.agent_route_status, 'pinned');
    const pinnedEvents = await dispatcher.getTaskEvents(pinnedAgentView.run_id, 100, 0);
    assert.ok(pinnedEvents?.events.some((event) =>
      event.eventType === 'agent_route_selected' && event.payload['routeStatus'] === 'pinned',
    ));
    const agentLogEvent = pinnedEvents?.events.find((event) => event.eventType === 'worker_log');
    assert.ok(agentLogEvent);
    assert.equal(agentLogEvent.payload['source'], 'agent');
    assert.equal(agentLogEvent.payload['component'], 'tool_worker');
    assert.equal(agentLogEvent.payload['run_id'], pinnedAgentView.run_id);
    assert.equal(agentLogEvent.payload['node_id'], pinnedEvents?.node_id);
    assert.equal(agentLogEvent.payload['correlation_id'], pinnedAgentView.audit_context?.correlationId);
    assert.equal(agentLogEvent.payload['agent_id'], 'builtin:general/tool_runner');

    const routedAgentView = await dispatcher.dispatchTask({
      agent_requirements: {
        task_class: 'general/tool_runner',
        required_tools: ['repo_snapshot'],
        verify: false,
      },
      task: 'Automatically routed Agent repository snapshot',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    });
    assert.equal(routedAgentView.status, 'succeeded');
    assert.equal(routedAgentView.agent_id, 'builtin:general/tool_runner');
    assert.equal(routedAgentView.agent_route_status, 'exact');
    const routedEvents = await dispatcher.getTaskEvents(routedAgentView.run_id, 100, 0);
    const selectedEvent = routedEvents?.events.find((event) => event.eventType === 'agent_route_selected');
    assert.equal(selectedEvent?.payload['routeStatus'], 'exact');
    assert.equal(selectedEvent?.payload['matchStatus'], 'exact');
    assert.equal(selectedEvent?.payload['fallbackUsed'], false);
    assert.equal(selectedEvent?.payload['difficultyBand'], 'unclassified');
    assert.equal(selectedEvent?.payload['difficultySource'], 'not_provided');

    dispatcher.registerAgent({
      id: 'version_dispatch_agent', version: '1.0.0', owner: 'test-team',
      role: 'general/tool_runner', enabled: true, description: 'Version dispatch test Agent',
      compatibility: {},
    });
    dispatcher.registerAgentVersion('version_dispatch_agent', {
      id: 'version_dispatch_agent', version: '1.1.0', owner: 'test-team',
      role: 'general/tool_runner', enabled: true, description: 'Canary release',
      compatibility: {},
    });
    dispatcher.setAgentRolloutPolicy('version_dispatch_agent', {
      strategy: 'percentage', candidate_version: '1.1.0', percentage: 100,
    });
    const versionedRequest = {
      agent_id: 'version_dispatch_agent',
      task: 'Versioned Agent rollout snapshot',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    };
    const rolloutAssignmentA = dispatcher.agentRegistry.resolveAgentForDispatch('version_dispatch_agent', {
      assignmentKey: 'p11_6_fixed_assignment_key',
      initiatorId: 'qa-cohort',
    });
    const rolloutAssignmentB = dispatcher.agentRegistry.resolveAgentForDispatch('version_dispatch_agent', {
      assignmentKey: 'p11_6_fixed_assignment_key',
      initiatorId: 'qa-cohort',
    });
    assert.equal(rolloutAssignmentA?.version, '1.1.0');
    assert.equal(rolloutAssignmentB?.version, rolloutAssignmentA?.version);

    const stableAssignment = {
      auditContext: {
        initiator: 'system' as const,
        initiatorId: 'qa-cohort',
        originNodeId: 'kdk-hub',
        parentRunId: null,
        correlationId: 'p11_6_fixed_assignment_key',
      },
    };
    const versionedView = await dispatcher.dispatchTask(versionedRequest, stableAssignment);
    assert.equal(versionedView.status, 'succeeded');
    assert.equal(versionedView.agent_id, 'version_dispatch_agent');
    assert.equal(versionedView.agent_version, '1.1.0');
    const versionedEvents = await dispatcher.getTaskEvents(versionedView.run_id, 100, 0);
    const versionedRoute = versionedEvents?.events.find((event) => event.eventType === 'agent_route_selected');
    assert.equal(versionedRoute?.payload['agentVersion'], '1.1.0');
    assert.equal(versionedRoute?.payload['activeVersion'], '1.0.0');
    assert.equal(versionedRoute?.payload['rolloutCandidate'], true);

    dispatcher.activateAgentVersion('version_dispatch_agent', '1.0.0', 'rollback test active pointer');
    const oldTaskAfterSwitch = await dispatcher.getTask(versionedView.run_id);
    assert.equal(oldTaskAfterSwitch?.agent_version, '1.1.0', 'in-flight/completed task keeps the release snapshot selected at dispatch');

    const pinnedOldVersion = await dispatcher.dispatchTask({
      agent_id: 'version_dispatch_agent', agent_version: '1.0.0',
      task: 'Explicitly pinned old Agent release',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' }, wait_seconds: 10,
    }, { auditContext: { ...stableAssignment.auditContext, correlationId: 'p11_6_explicit_version_pin' } });
    assert.equal(pinnedOldVersion.status, 'succeeded');
    assert.equal(pinnedOldVersion.agent_version, '1.0.0');
    assert.equal(pinnedOldVersion.agent_route_status, 'pinned');
    await assert.rejects(
      dispatcher.dispatchTask({ agent_id: 'version_dispatch_agent', agent_version: '9.0.0', task: 'Unknown release' }),
      /has no release/,
    );

    await assert.rejects(
      dispatcher.dispatchTask({
        role: 'coding/scout',
        agent_id: 'builtin:general/tool_runner',
        task: 'Agent role mismatch must be rejected',
      }),
      /supplied role does not match the selected Agent canonical Role/,
    );
    await assert.rejects(
      dispatcher.dispatchTask({
        role: 'tool_runner',
        task: 'Invalid difficulty must be rejected',
        task_difficulty: 'expert',
      } as never),
      /task_difficulty must be low, medium, or high/,
    );
    const policyEvents = dispatcher.stateStore.listOperationsEvents({ category: 'policy', limit: 50 }).items;
    assert.ok(policyEvents.some((item) => item.event.details['policyCode'] === 'unknown_agent_version'));
    assert.ok(policyEvents.some((item) => item.event.details['policyCode'] === 'agent_role_conflict'));
    assert.ok(policyEvents.some((item) => item.event.details['policyCode'] === 'invalid_task_difficulty'));
    assert.ok(policyEvents.every((item) => item.event.runId === undefined));
    assert.ok(policyEvents.every((item) => !JSON.stringify(item.event).includes('Unknown release')));
    const originalToolAdapter = dispatcher.adapters.get('tool_worker');
    assert.ok(originalToolAdapter);
    dispatcher.adapters.set('tool_worker', {
      name: 'tool_worker',
      kind: 'tool',
      execute: async () => {
        throw new PolicyViolationError('ssrf_blocked', 'blocked URL http://127.0.0.1/private', ['internal host disclosure']);
      },
    });
    try {
      const blockedTask = await dispatcher.dispatchTask({
        role: 'tool_runner', task: 'Attempt a blocked URL operation',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' }, wait_seconds: 10,
      });
      assert.equal(blockedTask.status, 'failed');
      const ssrfEvent = dispatcher.stateStore.listOperationsEvents({ category: 'security', limit: 20 }).items
        .find((item) => item.event.eventType === 'security.ssrf_blocked' && item.event.runId === blockedTask.run_id);
      assert.ok(ssrfEvent);
      assert.equal(ssrfEvent.event.severity, 'critical');
      assert.deepEqual(ssrfEvent.event.details, { policyCode: 'ssrf_blocked' });
      assert.equal(JSON.stringify(ssrfEvent.event).includes('127.0.0.1'), false);
      assert.equal(JSON.stringify(ssrfEvent.event).includes('internal host disclosure'), false);
    } finally {
      dispatcher.adapters.set('tool_worker', originalToolAdapter);
    }
    const previousBackends = new Map(dispatcher.backends);
    let backendOk = false;
    dispatcher.backends.clear();
    dispatcher.backends.set('event_test_backend', {
      name: 'event_test_backend', driver: 'openai_compat', baseUrl: 'https://secret-backend.invalid/v1',
      apiKey: 'secret-api-key', isLocal: true,
      capabilities: { continuous_batching: false, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
      healthCheck: async () => ({
        ok: backendOk, backend: 'event_test_backend', driver: 'openai_compat',
        baseUrl: 'https://secret-backend.invalid/v1', latencyMs: 4, models: ['private-model'],
        ...(!backendOk ? { error: 'private backend error details' } : {}),
      }),
      chatCompletion: async () => { throw new Error('not used in health event test'); },
    });
    try {
      await dispatcher.getStatus(); // first unhealthy observation
      await dispatcher.getStatus(); // unchanged: no duplicate event
      (dispatcher as unknown as { backendHealthStates: Map<string, boolean> }).backendHealthStates.clear();
      backendOk = true;
      await dispatcher.getStatus(); // simulated restart: recover previous state from persisted event
      await dispatcher.getStatus(); // unchanged: no duplicate event
      const backendEvents = dispatcher.stateStore.listOperationsEvents({
        category: 'backend', resourceKind: 'backend', resourceId: 'event_test_backend', limit: 20,
      }).items;
      assert.deepEqual(backendEvents.map((item) => item.event.eventType), ['backend.unavailable', 'backend.recovered']);
      assert.deepEqual(backendEvents[0]?.event.details, { backendCode: 'openai_compat' });
      assert.equal(JSON.stringify(backendEvents).includes('secret-backend.invalid'), false);
      assert.equal(JSON.stringify(backendEvents).includes('secret-api-key'), false);
      assert.equal(JSON.stringify(backendEvents).includes('private backend error details'), false);
      assert.equal(JSON.stringify(backendEvents).includes('private-model'), false);
      assert.equal(dispatcher.stateStore.getLatestOperationsEventByResource('backend', 'event_test_backend')?.event.eventType, 'backend.recovered');
    } finally {
      dispatcher.backends.clear();
      for (const [id, backend] of previousBackends) dispatcher.backends.set(id, backend);
    }
  });

  it('orchestrates a bounded Agent DAG and hands completed dependency results to downstream nodes', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();

    const created = dispatcher.createAgentWorkflow({
      version: 1,
      max_parallel: 2,
      failure_policy: 'stop',
      nodes: [
        {
          id: 'snapshot',
          agent_id: 'builtin:general/tool_runner',
          task: 'Create the upstream repository snapshot',
          inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        },
        {
          id: 'summarize',
          agent_requirements: {
            task_class: 'general/tool_runner',
            required_tools: ['repo_snapshot'],
            verify: false,
          },
          task: 'Review the repository using the completed upstream node',
          inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
          depends_on: ['snapshot'],
        },
      ],
    }, {
      initiator: 'remote_mcp',
      initiatorId: 'workflow-tenant-client',
      tenantId: 'workflow-tenant-a',
    });
    assert.ok(created);
    assert.equal(created.tenantId, 'workflow-tenant-a');
    assert.equal(dispatcher.getAgentWorkflow(created.workflowId, 'workflow-tenant-b'), null);
    assert.equal(dispatcher.getAgentWorkflowEvents(created.workflowId, 100, 0, 'workflow-tenant-b'), null);
    const completed = await dispatcher.waitForAgentWorkflow(created.workflowId, 30, 'workflow-tenant-a');
    assert.ok(completed);
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.execution?.nodes['snapshot']?.status, 'succeeded');
    assert.equal(completed.execution?.nodes['summarize']?.status, 'succeeded');

    const snapshotRunId = completed.execution?.nodes['snapshot']?.runId;
    const summarizeRunId = completed.execution?.nodes['summarize']?.runId;
    assert.ok(snapshotRunId);
    assert.ok(summarizeRunId);
    const summarizeTask = store.getTask(summarizeRunId);
    assert.ok(summarizeTask);
    assert.equal(summarizeTask.auditContext?.workflowId, created.workflowId);
    assert.equal(summarizeTask.auditContext?.workflowNodeId, 'summarize');
    assert.equal(summarizeTask.auditContext?.tenantId, 'workflow-tenant-a');
    const summarizeRequest = JSON.parse(summarizeTask.requestJson) as {
      inputs?: { extra?: { kestreldock_workflow?: { dependencies?: Array<{ node_id: string; run_id: string }> } } };
      task?: string;
    };
    assert.equal(summarizeRequest.inputs?.extra?.kestreldock_workflow?.dependencies?.[0]?.node_id, 'snapshot');
    assert.equal(summarizeRequest.inputs?.extra?.kestreldock_workflow?.dependencies?.[0]?.run_id, snapshotRunId);
    assert.ok(summarizeRequest.task?.includes('Completed Agent workflow dependency context'));

    const events = dispatcher.getAgentWorkflowEvents(created.workflowId, 100, 0);
    assert.ok(events);
    const upstreamDone = events.events.find((event) => event.eventType === 'workflow_node_completed' && event.payload['nodeId'] === 'snapshot');
    const downstreamIntent = events.events.find((event) => event.eventType === 'workflow_node_dispatch_intent' && event.payload['nodeId'] === 'summarize');
    assert.ok(upstreamDone && downstreamIntent);
    assert.ok(upstreamDone.id < downstreamIntent.id);

    const platformWorkflow = dispatcher.createAgentWorkflow({
      version: 1,
      max_parallel: 1,
      failure_policy: 'stop',
      nodes: [{
        id: 'platform_child',
        agent_id: 'builtin:general/tool_runner',
        task: 'Run a platform-level workflow child',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      }],
    });
    assert.ok(platformWorkflow);
    assert.equal(platformWorkflow.tenantId, null);
    const platformCompleted = await dispatcher.waitForAgentWorkflow(platformWorkflow.workflowId, 30);
    assert.ok(platformCompleted);
    assert.equal(platformCompleted.status, 'succeeded');
    const platformChildRunId = platformCompleted.execution?.nodes['platform_child']?.runId;
    assert.ok(platformChildRunId);
    const platformChildTask = store.getTask(platformChildRunId);
    assert.ok(platformChildTask);
    assert.equal(platformChildTask.auditContext?.initiatorId, 'agent-workflow');
    assert.equal(platformChildTask.auditContext?.tenantId, null);
  });

  it('propagates DAG failures to dependents while continue policy releases independent branches', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
    const created = dispatcher.createAgentWorkflow({
      version: 1,
      max_parallel: 2,
      failure_policy: 'continue',
      nodes: [
        { id: 'bad', agent_id: 'unknown_agent', task: 'This node cannot resolve its Agent' },
        { id: 'dependent', agent_id: 'builtin:general/tool_runner', task: 'Must stay blocked', depends_on: ['bad'] },
        { id: 'independent', agent_id: 'builtin:general/tool_runner', task: 'Independent branch continues', inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' } },
      ],
    });
    assert.ok(created);
    const completed = await dispatcher.waitForAgentWorkflow(created.workflowId, 30);
    assert.ok(completed);
    assert.equal(completed.status, 'partial');
    assert.equal(completed.execution?.nodes['bad']?.status, 'failed');
    assert.equal(completed.execution?.nodes['dependent']?.status, 'blocked');
    assert.equal(completed.execution?.nodes['independent']?.status, 'succeeded');
  });

  it('applies stop policy by blocking independent nodes after the first failure', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmpDir, runsDir: path.join(tmpDir, 'runs'), workspacesDir: path.join(tmpDir, 'workspaces'), sqliteDb: path.join(tmpDir, 'state.sqlite') } },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
    const created = dispatcher.createAgentWorkflow({
      version: 1, max_parallel: 2, failure_policy: 'stop',
      nodes: [
        { id: 'bad', agent_id: 'unknown_agent', task: 'Fail to resolve Agent before dispatch' },
        { id: 'independent', agent_id: 'builtin:general/tool_runner', task: 'Must not be released under stop policy', inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' } },
      ],
    });
    assert.ok(created);
    const completed = await dispatcher.waitForAgentWorkflow(created.workflowId, 30);
    assert.ok(completed);
    assert.equal(completed.status, 'failed');
    assert.equal(completed.execution?.nodes['bad']?.status, 'failed');
    assert.equal(completed.execution?.nodes['independent']?.status, 'blocked');
    assert.equal(completed.execution?.nodes['independent']?.runId, null);
  });

  it('cancels active workflow children and blocks nodes that have not started', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmpDir, runsDir: path.join(tmpDir, 'runs'), workspacesDir: path.join(tmpDir, 'workspaces'), sqliteDb: path.join(tmpDir, 'state.sqlite') } },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
    const workflowId = 'wf_cancel_fixture_01';
    const spec = {
      version: 1,
      max_parallel: 1,
      failure_policy: 'stop',
      nodes: [
        { id: 'active', agent_id: 'builtin:general/tool_runner', task: 'Already active' },
        { id: 'pending', agent_id: 'builtin:general/tool_runner', task: 'Not started yet' },
      ],
    };
    store.createAgentWorkflow({ workflowId, batchId: 'awb_cancel_fixture_01', spec, maxParallel: 1 });
    store.updateAgentWorkflow(workflowId, 'running', {
      result: {
        version: 1,
        cancelRequested: false,
        nodes: {
          active: { nodeId: 'active', status: 'running', runId: 'run_missing_cancel', summary: null, errorCode: null, startedAt: new Date().toISOString(), finishedAt: null },
          pending: { nodeId: 'pending', status: 'pending', runId: null, summary: null, errorCode: null, startedAt: null, finishedAt: null },
        },
      },
    });
    const cancelled = await dispatcher.cancelAgentWorkflow(workflowId);
    assert.ok(cancelled);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.execution?.cancelRequested, true);
    assert.equal(cancelled.execution?.nodes['active']?.status, 'cancelled');
    assert.equal(cancelled.execution?.nodes['pending']?.status, 'blocked');
    assert.ok(store.getAgentWorkflowEvents(workflowId).some((event) => event.eventType === 'workflow_cancelled'));
  });

  it('requires explicit resume after restart and fails closed on an unknown dispatch outcome', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const workflowId = 'wf_unknown_intent_01';
    const batchId = 'awb_unknown_intent_01';
    const spec = {
      version: 1,
      max_parallel: 1,
      failure_policy: 'stop',
      nodes: [{ id: 'dispatch_maybe', agent_id: 'builtin:general/tool_runner', task: 'This intent may have reached a remote worker' }],
    };
    store.createAgentWorkflow({ workflowId, batchId, spec, maxParallel: 1 });
    store.updateAgentWorkflow(workflowId, 'running', {
      result: {
        version: 1,
        cancelRequested: false,
        nodes: {
          dispatch_maybe: { nodeId: 'dispatch_maybe', status: 'pending', runId: null, summary: null, errorCode: null, startedAt: null, finishedAt: null },
        },
      },
    });
    store.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatch_intent', {
      nodeId: 'dispatch_maybe', correlationId: 'wf_unknown_intent_01_dispatch_maybe',
    });
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmpDir, runsDir: path.join(tmpDir, 'runs'), workspacesDir: path.join(tmpDir, 'workspaces'), sqliteDb: path.join(tmpDir, 'state.sqlite') } },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    const init = await dispatcher.init();
    assert.equal(init.recoveredWorkflows, 1);
    assert.equal(dispatcher.getAgentWorkflow(workflowId)?.status, 'partial');
    dispatcher.resumeAgentWorkflow(workflowId);
    const completed = await dispatcher.waitForAgentWorkflow(workflowId, 30);
    assert.ok(completed);
    assert.equal(completed.status, 'failed');
    assert.equal(completed.execution?.nodes['dispatch_maybe']?.status, 'failed');
    assert.equal(completed.execution?.nodes['dispatch_maybe']?.errorCode, 'workflow_dispatch_outcome_unknown_no_replay');
    assert.equal(store.listTasks({ batchId, limit: 10 }).length, 0);
    const unknownEvent = store.getAgentWorkflowEvents(workflowId).find((event) => event.eventType === 'workflow_node_outcome_unknown');
    assert.equal(unknownEvent?.payload['replay'], false);
  });

  it('runs Mode B markdown-to-JSON extraction and enforces bounded concurrency + backpressure', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let inFlight = 0;
    let peakInFlight = 0;
    const mockPiAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 120);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          const md = `# Scout Report\nFound dispatcher entry at dispatcher/core/dispatcher.ts.`;
          const art = await store.writeArtifact(ctx.runId, 'report.md', md);
          return {
            rawText: md,
            artifacts: [art],
            metrics: {
              runtimeMs: 120,
              turns: 2,
              toolCalls: 2,
              modelCalls: 2,
              promptTokens: 500,
              completionTokens: 80,
              cachedTokens: 400,
              cacheHitRatio: 0.8,
            },
            sandboxed: true,
            sandboxType: 'mock_sandbox',
          };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const adapters = new Map<WorkerAdapterName, WorkerAdapter>([
      ['tool_worker', new ToolWorkerAdapter(store)],
      ['pi_worker', mockPiAdapter],
    ]);

    const mockBackend = createMockBackend({
      summary: 'Located KestrelDockDispatcher in dispatcher/core/dispatcher.ts',
      findings: [
        {
          path: 'dispatcher/core/dispatcher.ts',
          line_start: 1,
          line_end: 50,
          symbol: 'KestrelDockDispatcher',
          reason: 'Core control-plane orchestrator',
        },
      ],
      dependencies: ['dispatcher/core/scheduler.ts'],
      open_questions: [],
    });

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          concurrency: {
            max_queue_size: 3,
            active_model_workers: 2,
            active_tool_workers: 4,
            degrade_on_warn_to: 1,
            degrade_on_critical_to: 1,
          },
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({
              pressureLevel: 'normal',
              timestamp: new Date().toISOString(),
            }),
          },
        },
        backends: new Map([['local_primary', mockBackend]]),
        adapters,
      },
    );
    await dispatcher.init();

    // Launch 5 concurrent tasks: 2 active + 3 queued = 5 accepted, 6th should trigger queue_full!
    const batch = await dispatcher.dispatchBatch([
      { role: 'scout', task: 'Task 1', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 2', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 3', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 4', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 5', inputs: { workspace: PROJECT_ROOT } },
    ]);
    assert.equal(batch.tasks.length, 5);

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'scout',
          task: 'Task 6 should backpressure',
          inputs: { workspace: PROJECT_ROOT },
        }),
      (err: unknown) => err instanceof QueueBackpressureError && err.code === 'queue_full',
    );

    const runIds = batch.tasks.map((t) => t.run_id);
    const waited = await dispatcher.waitForTasks(runIds, 'all', 10);
    assert.equal(waited.completed, true);
    assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);
    for (const t of waited.tasks) {
      assert.equal(t.status, 'succeeded');
      assert.equal(t.audit?.role, 'scout');
      assert.ok(t.audit?.roleConfigHash);
      assert.ok(t.audit?.l1PrefixHash);
      assert.equal(t.result?.['summary'], 'Located KestrelDockDispatcher in dispatcher/core/dispatcher.ts');
    }
  });

  it('loads alternative hardware profiles without changing roles/registry.yaml', () => {
    const macCfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'mac-m5max-128g-omlx' });
    const vllmCfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'linux-nvidia-vllm' });
    const llamaCfg = loadConfig({
      projectRoot: PROJECT_ROOT,
      profileName: 'cross-platform-llamacpp',
    });

    assert.equal(macCfg.backends['local_primary']?.driver, 'omlx_openai');
    assert.equal(vllmCfg.backends['local_primary']?.driver, 'vllm_openai');
    assert.equal(llamaCfg.backends['local_primary']?.driver, 'llamacpp_openai');
  });

  it('enforces OS-kernel read-only isolation under macOS Seatbelt', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('macOS Seatbelt test only runs on darwin');
      return;
    }
    const sandbox = new MacOSSandboxProvider();
    if (!(await sandbox.isAvailable())) {
      t.skip('sandbox-exec not available');
      return;
    }

    const workDir = path.join(tmpDir, 'readonly-repo');
    const runDir = path.join(tmpDir, 'run-dir');
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(runDir, { recursive: true });
    const targetFile = path.join(workDir, 'should-not-exist.txt');

    const wrapped = await sandbox.wrapCommand('/bin/sh', ['-c', `echo hacked > "${targetFile}"`], {
      profile: 'readonly_local_only',
      workdir: workDir,
      runDir,
    });

    await assert.rejects(() => execFileAsync(wrapped.command, wrapped.args, { env: wrapped.env }));
    await assert.rejects(() => fsp.access(targetFile));
  });

  it('falls back to an allowed workspace when daemon projectRoot is an immutable release directory outside allowedWorkspaces', async () => {
    const allowedDir = path.join(tmpDir, 'allowed-workspace');
    const forbiddenDir = path.join(tmpDir, 'forbidden-workspace');
    await fsp.mkdir(allowedDir, { recursive: true });
    await fsp.mkdir(forbiddenDir, { recursive: true });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state-fallback.sqlite'), path.join(tmpDir, 'runs-fallback'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs-fallback'),
            workspacesDir: path.join(tmpDir, 'workspaces-fallback'),
            projectsDir: path.join(tmpDir, 'projects-fallback'),
            outputsDir: path.join(tmpDir, 'outputs-fallback'),
            sqliteDb: path.join(tmpDir, 'state-fallback.sqlite'),
          },
        },
        stateStore: store,
      },
    );
    await dispatcher.init();

    // Omitting inputs.workspace falls back to allowedDir instead of rejecting releaseDir
    const okView = await dispatcher.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Verify default workspace fallback on immutable release node',
        wait_seconds: 10,
        inputs: {
          tool: 'shell_exec',
          tool_args: { command: 'pwd' },
        },
      },
      { allowedWorkspaces: [allowedDir] },
    );
    assert.equal(okView.status, 'succeeded');

    // Explicit caller-supplied workspace outside allowedWorkspaces still fails closed
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask(
          {
            role: 'general/tool_runner',
            task: 'Should be blocked outside allowedWorkspaces',
            inputs: {
              workspace: forbiddenDir,
              tool: 'shell_exec',
              tool_args: { command: 'pwd' },
            },
          },
          { allowedWorkspaces: [allowedDir] },
        ),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );
  });
});
