import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { ChatCompletionRequest, ChatCompletionResponse, InferenceBackend } from '../../dispatcher/core/types.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/index.js';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function createMockBackend(
  handler: (req: ChatCompletionRequest, callIndex: number) => Promise<ChatCompletionResponse>,
): InferenceBackend {
  let callIndex = 0;
  return {
    name: 'mock_p14_backend',
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:19999/v1',
    apiKey: 'mock-key',
    isLocal: true,
    capabilities: {
      continuous_batching: false,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
    async healthCheck() {
      return {
        backend: 'mock_p14_backend',
        driver: 'openai_compat',
        baseUrl: 'http://127.0.0.1:19999/v1',
        ok: true,
        latencyMs: 1,
        models: ['mock-p14-model'],
      };
    },
    async chatCompletion(req: ChatCompletionRequest) {
      callIndex += 1;
      return handler(req, callIndex);
    },
  };
}

function makeContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    contractId: 'ctr_p14_runtime_test',
    objective: 'Run bounded verification under P14 execution fabric',
    inputReferences: [],
    acceptanceCriteria: ['Return a valid structured summary'],
    executionMode: 'deterministic',
    selector: { role: 'general/tool_runner' },
    placement: {
      scope: 'node_restricted',
      strategy: 'single_node',
      allowedNodes: ['local'],
      allowedTrustZones: ['private_lan'],
      dataLocality: 'strict_local',
    },
    budget: {
      maxTurns: 4,
      maxToolCalls: 4,
      maxWallTimeMs: 30_000,
      maxTokens: 10_000,
      maxOutputBytes: 262_144,
      maxConcurrency: 1,
      maxRetries: 0,
    },
    dataPolicy: 'local_only',
    permissionScope: {
      maxTier: 'execute',
      writeAccess: 'workspace_direct',
      allowNetworkEgress: false,
      allowedTools: ['shell_exec', 'fs_read', 'fs_list'],
    },
    constraintAuthorities: {
      objective: 'caller',
      acceptanceCriteria: 'caller',
      executionMode: 'caller',
      placement: 'caller',
      budget: 'caller',
      dataPolicy: 'role_policy',
      permissionScope: 'role_policy',
    },
    ...overrides,
  };
}

describe('P14.1 + P14.2 Agent Execution Fabric runtime integration', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let prevPiBin: string | undefined;

  beforeEach(async () => {
    prevPiBin = process.env['KESTRELDOCK_PI_BIN'];
    // Force PiWorkerAdapter fallback to in-process GenericAgentAdapter so mock
    // backends are exercised deterministically even when `pi` is installed on PATH.
    process.env['KESTRELDOCK_PI_BIN'] = '';
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p14-fabric-'));
  });

  afterEach(async () => {
    if (dispatcher) {
      dispatcher.shutdown();
      dispatcher = null;
    }
    if (prevPiBin === undefined) {
      delete process.env['KESTRELDOCK_PI_BIN'];
    } else {
      process.env['KESTRELDOCK_PI_BIN'] = prevPiBin;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  function createProDispatcher(extraBackends?: Map<string, InferenceBackend>): {
    dispatcher: KestrelDockDispatcher;
    store: StateStore;
  } {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const d = createRuntimeDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            projectsDir: path.join(tmpDir, 'projects'),
            outputsDir: path.join(tmpDir, 'outputs'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
          security: {
            ...baseCfg.security,
            lightweightToolRunner: false,
          },
        },
        stateStore: store,
        ...(extraBackends ? { backends: extraBackends } : {}),
        executionFabric: new ProAgentExecutionFabric(),
      },
    );
    dispatcher = d;
    return { dispatcher: d, store };
  }

  it('automatically adapts legacy dispatch requests into frozen TaskContract snapshots and persists terminal Agent checkpoints', async () => {
    const { dispatcher: d, store } = createProDispatcher();
    await d.init();

    const view = await d.dispatchTask({
      role: 'general/tool_runner',
      task: 'Run pwd through legacy dispatch under Pro fabric',
      wait_seconds: 10,
      inputs: {
        workspace: PROJECT_ROOT,
        tool: 'shell_exec',
        tool_args: { command: 'pwd' },
      },
    });

    assert.equal(view.status, 'succeeded');
    assert.ok(view.task_contract, 'Expected frozen task_contract metadata on TaskSummaryView');
    assert.equal(view.task_contract.execution_mode, 'deterministic');
    assert.match(view.task_contract.contract_hash, /^[0-9a-f]{64}$/);
    assert.ok(view.agent_checkpoint, 'Expected agent_checkpoint on TaskSummaryView');
    assert.equal(view.agent_checkpoint.state, 'completed');
    assert.equal(view.agent_checkpoint.stopReason, 'objective_completed');
    assert.equal(view.agent_checkpoint.resumable, false);

    const stored = store.getTask(view.run_id);
    assert.ok(stored?.taskContract);
    assert.equal(stored.taskContract.contractHash, view.task_contract.contract_hash);
    const events = store.getEvents(view.run_id);
    assert.ok(events.some((ev) => ev.eventType === 'task_contract_frozen'));
    assert.ok(events.some((ev) => ev.eventType === 'agent_execution_event'));
  });

  it('rejects explicit task_contract on non-Pro dispatchers, invalid contracts, and role-policy escalation', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const storeNoPro = new StateStore(path.join(tmpDir, 'lite.sqlite'), path.join(tmpDir, 'runs-lite'));
    const liteDispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs-lite'),
            workspacesDir: path.join(tmpDir, 'ws-lite'),
            sqliteDb: path.join(tmpDir, 'lite.sqlite'),
          },
        },
        stateStore: storeNoPro,
      },
    );
    await liteDispatcher.init();
    try {
      await assert.rejects(
        () =>
          liteDispatcher.dispatchTask({
            role: 'general/tool_runner',
            task: 'Should require Pro fabric',
            task_contract: makeContract(),
            inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
          }),
        (err: unknown) => err instanceof PolicyViolationError && err.code === 'pro_feature_required',
      );
    } finally {
      liteDispatcher.shutdown();
    }

    const { dispatcher: pro } = createProDispatcher();
    await pro.init();

    // Malformed contract fails closed before task creation
    await assert.rejects(
      () =>
        pro.dispatchTask({
          role: 'general/tool_runner',
          task: 'Malformed contract',
          task_contract: { schemaVersion: 1, objective: '' },
          inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_task_contract',
    );

    // Contract exceeding role permission tier / data policy fails closed
    await assert.rejects(
      () =>
        pro.dispatchTask({
          role: 'general/tool_runner',
          task: 'Escalated contract',
          task_contract: makeContract({
            contractId: 'ctr_escalated',
            dataPolicy: 'cloud_allowed',
            permissionScope: {
              maxTier: 'admin',
              writeAccess: 'workspace_direct',
              allowNetworkEgress: false,
            },
          }),
          inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'contract_exceeds_role_policy',
    );
  });

  it('enforces parent-to-child TaskContract non-escalation via auditContext.parentRunId', async () => {
    const { dispatcher: d } = createProDispatcher();
    await d.init();

    const parent = await d.dispatchTask({
      role: 'general/tool_runner',
      task: 'Parent bounded contract task',
      wait_seconds: 10,
      task_contract: makeContract({
        contractId: 'ctr_parent',
        budget: {
          maxTurns: 4,
          maxToolCalls: 4,
          maxWallTimeMs: 20_000,
          maxTokens: 10_000,
          maxOutputBytes: 100_000,
          maxConcurrency: 1,
          maxRetries: 0,
        },
        permissionScope: {
          maxTier: 'execute',
          writeAccess: 'isolated_worktree',
          allowNetworkEgress: false,
          allowedTools: ['shell_exec', 'fs_read'],
        },
      }),
      inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
    });
    assert.equal(parent.status, 'succeeded');

    // Narrower child succeeds
    const validChild = await d.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Narrower child contract task',
        wait_seconds: 10,
        task_contract: makeContract({
          contractId: 'ctr_child_ok',
          budget: {
            maxTurns: 2,
            maxToolCalls: 2,
            maxWallTimeMs: 10_000,
            maxTokens: 5_000,
            maxOutputBytes: 50_000,
            maxConcurrency: 1,
            maxRetries: 0,
          },
          permissionScope: {
            maxTier: 'execute',
            writeAccess: 'artifacts_only',
            allowNetworkEgress: false,
            allowedTools: ['shell_exec'],
          },
        }),
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
      },
      { auditContext: { parentRunId: parent.run_id } },
    );
    assert.equal(validChild.status, 'succeeded');

    // Child trying to widen placement scope, writeAccess, or budget fails closed
    await assert.rejects(
      () =>
        d.dispatchTask(
          {
            role: 'general/tool_runner',
            task: 'Escalated child task',
            task_contract: makeContract({
              contractId: 'ctr_child_bad',
              placement: {
                scope: 'fleet_portable',
                strategy: 'single_node',
                allowedTrustZones: ['private_lan'],
                dataLocality: 'prefer_local',
              },
              budget: {
                maxTurns: 8,
                maxToolCalls: 10,
                maxWallTimeMs: 60_000,
                maxTokens: 50_000,
                maxOutputBytes: 500_000,
                maxConcurrency: 2,
                maxRetries: 0,
              },
              permissionScope: {
                maxTier: 'execute',
                writeAccess: 'workspace_direct',
                allowNetworkEgress: false,
                allowedTools: ['shell_exec'],
              },
            }),
            inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
          },
          { auditContext: { parentRunId: parent.run_id } },
        ),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'child_contract_escalation',
    );
  });

  it('enforces P14.2 token and tool-call budgets inside GenericAgentAdapter and persists exact stop reasons', async () => {
    const tokenExhaustionBackend = createMockBackend(async () => ({
      model: 'mock-p14-model',
      content: JSON.stringify({
        summary: 'Attempted response exceeding token limit',
        findings: [],
        recommended_files: [],
        notes: [],
      }),
      finishReason: 'stop',
      usage: {
        promptTokens: 300,
        completionTokens: 250,
        totalTokens: 550,
        cachedTokens: 0,
        reasoningTokens: 0,
        ttftMs: 5,
        tokPerSec: 100,
      },
    }));

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const backends = new Map<string, InferenceBackend>();
    for (const key of Object.keys(baseCfg.backends)) {
      backends.set(key, tokenExhaustionBackend);
    }

    const { dispatcher: d, store } = createProDispatcher(backends);
    await d.init();

    // Budget maxTokens=200 < mock response 550 tokens -> must stop with budget_exhausted
    const view = await d.dispatchTask({
      role: 'coding/scout',
      task: 'Inspect repository under strict 200-token budget',
      wait_seconds: 15,
      task_contract: makeContract({
        contractId: 'ctr_token_budget',
        executionMode: 'agent',
        selector: { role: 'coding/scout' },
        budget: {
          maxTurns: 3,
          maxToolCalls: 2,
          maxWallTimeMs: 30_000,
          maxTokens: 200,
          maxOutputBytes: 65_536,
          maxConcurrency: 1,
          maxRetries: 0,
        },
        permissionScope: {
          maxTier: 'read',
          writeAccess: 'none',
          allowNetworkEgress: false,
        },
      }),
      inputs: { workspace: PROJECT_ROOT },
    });

    assert.equal(view.status, 'failed');
    assert.equal(view.error?.code, 'budget_exhausted');
    assert.ok(view.agent_checkpoint);
    assert.equal(view.agent_checkpoint.state, 'failed');
    assert.equal(view.agent_checkpoint.stopReason, 'token_limit_reached');
    assert.equal(view.agent_checkpoint.tokensUsed, 550);
    assert.equal(view.agent_checkpoint.resumable, false);

    const events = store.getEvents(view.run_id);
    const budgetEvent = events.find(
      (ev) => ev.eventType === 'agent_execution_event' && ev.payload['eventType'] === 'budget_exceeded',
    );
    assert.ok(budgetEvent, 'Expected sanitized budget_exceeded agent_execution_event');
  });

  it('enforces P14.2 tool-call budget limit before invoking excess tools and evaluates checkpoint replay safety', async () => {
    let modelCalls = 0;
    const toolLoopBackend = createMockBackend(async () => {
      modelCalls += 1;
      return {
        model: 'mock-p14-model',
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: `call_a_${modelCalls}`,
            type: 'function',
            function: { name: 'list_files', arguments: JSON.stringify({ path: '.' }) },
          },
          {
            id: `call_b_${modelCalls}`,
            type: 'function',
            function: { name: 'list_files', arguments: JSON.stringify({ path: 'dispatcher' }) },
          },
        ],
        usage: {
          promptTokens: 20,
          completionTokens: 20,
          totalTokens: 40,
          cachedTokens: 0,
          reasoningTokens: 0,
          ttftMs: 2,
          tokPerSec: 100,
        },
      };
    });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const backends = new Map<string, InferenceBackend>();
    for (const key of Object.keys(baseCfg.backends)) {
      backends.set(key, toolLoopBackend);
    }

    const { dispatcher: d } = createProDispatcher(backends);
    await d.init();

    // Allow only 1 tool call, but model asks for 2 -> second tool call must trip tool_call_limit_reached
    const view = await d.dispatchTask({
      role: 'coding/scout',
      task: 'Test tool call budget cap',
      wait_seconds: 15,
      task_contract: makeContract({
        contractId: 'ctr_tool_budget',
        executionMode: 'agent',
        selector: { role: 'coding/scout' },
        budget: {
          maxTurns: 4,
          maxToolCalls: 1,
          maxWallTimeMs: 30_000,
          maxTokens: 50_000,
          maxOutputBytes: 65_536,
          maxConcurrency: 1,
          maxRetries: 0,
        },
        permissionScope: {
          maxTier: 'read',
          writeAccess: 'none',
          allowNetworkEgress: false,
        },
      }),
      inputs: { workspace: PROJECT_ROOT },
    });

    assert.equal(view.status, 'failed');
    assert.equal(view.error?.code, 'budget_exhausted');
    assert.equal(view.agent_checkpoint?.stopReason, 'tool_call_limit_reached');

    // Replay safety evaluation: unknown_outcome / dispatched non-idempotent blocks automatic resume
    const fabric = new ProAgentExecutionFabric();
    const blocked = fabric.evaluateResumeSafety({
      schemaVersion: 1,
      runId: 'run_resume_test',
      contractId: 'ctr_resume_test',
      state: 'running',
      turnsUsed: 1,
      toolCallsUsed: 1,
      tokensUsed: 100,
      outputBytesUsed: 0,
      retriesUsed: 0,
      elapsedMs: 100,
      toolCalls: [
        {
          callId: 'c1',
          toolName: 'shell_exec',
          idempotency: 'non_idempotent',
          state: 'unknown_outcome',
          attempt: 1,
        },
      ],
      resumable: false,
      updatedAt: new Date().toISOString(),
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reasonCode, 'unknown_side_effect_outcome');

    const safe = fabric.evaluateResumeSafety({
      schemaVersion: 1,
      runId: 'run_resume_safe',
      contractId: 'ctr_resume_safe',
      state: 'checkpointed',
      turnsUsed: 1,
      toolCallsUsed: 1,
      tokensUsed: 100,
      outputBytesUsed: 64,
      retriesUsed: 0,
      elapsedMs: 100,
      toolCalls: [
        {
          callId: 'c2',
          toolName: 'fs_read',
          idempotency: 'idempotent',
          state: 'failed',
          attempt: 1,
        },
      ],
      resumable: true,
      updatedAt: new Date().toISOString(),
    });
    assert.equal(safe.allowed, true);
    assert.equal(safe.reasonCode, 'safe_to_resume');
  });

  it('supports P14.3 constrained local plan revisions and bounded child delegation through Dispatcher with trace/artifact propagation and anti-bypass guards', async () => {
    const { dispatcher: d, store } = createProDispatcher();
    await d.init();

    const parent = await d.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Parent coordinator task for P14.3 delegation test',
        wait_seconds: 10,
        task_contract: makeContract({
          contractId: 'ctr_p14_3_parent',
          budget: {
            maxTurns: 4,
            maxToolCalls: 4,
            maxWallTimeMs: 30_000,
            maxTokens: 20_000,
            maxOutputBytes: 131_072,
            maxConcurrency: 2,
            maxRetries: 0,
          },
        }),
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
      },
      {
        auditContext: {
          traceId: 'trace-p14-3-delegation-001',
          tenantId: 'tenant-alpha',
          initiator: 'remote_mcp',
          initiatorId: 'client-alpha',
        },
      },
    );
    assert.equal(parent.status, 'succeeded');

    // 1. Create and revise bounded local execution plan
    const planV1 = d.updateTaskLocalPlan(
      parent.run_id,
      {
        planId: 'plan_alpha_1',
        steps: [
          { stepId: 's1', title: 'Inspect workspace', kind: 'tool_call', status: 'completed', toolName: 'shell_exec' },
          { stepId: 's2', title: 'Delegate child check', kind: 'delegate_agent', status: 'pending', targetAgentId: 'builtin:general/tool_runner' },
        ],
      },
      'tenant-alpha',
    );
    assert.equal(planV1.revision, 1);
    assert.match(planV1.planHash, /^[0-9a-f]{64}$/);

    const planV2 = d.updateTaskLocalPlan(
      parent.run_id,
      {
        revisionReason: 'Mark delegation step in progress after observation',
        steps: [
          { stepId: 's1', title: 'Inspect workspace', kind: 'tool_call', status: 'completed', toolName: 'shell_exec', observation: 'pwd verified' },
          { stepId: 's2', title: 'Delegate child check', kind: 'delegate_agent', status: 'in_progress', targetAgentId: 'builtin:general/tool_runner' },
          { stepId: 's3', title: 'Synthesize result', kind: 'synthesize', status: 'pending' },
        ],
      },
      'tenant-alpha',
    );
    assert.equal(planV2.revision, 2);
    assert.notEqual(planV2.planHash, planV1.planHash);

    // Cross-tenant plan mutation is concealed as task_not_found
    assert.throws(
      () =>
        d.updateTaskLocalPlan(
          parent.run_id,
          { steps: [{ stepId: 'x', title: 'Unauthorized', kind: 'verify', status: 'pending' }] },
          'tenant-beta',
        ),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'task_not_found',
    );

    // 2. Direct Agent-to-Agent network bypass is hard-denied
    const bypass = await d.delegateChildTask(
      parent.run_id,
      {
        targetAgentId: 'builtin:general/tool_runner',
        task: 'Attempt direct peer HTTP bypass',
        transportChannel: 'direct_http',
        directEndpointUrl: 'http://10.0.0.5:9000/agent',
      },
      { auditContext: { tenantId: 'tenant-alpha' } },
    );
    assert.equal(bypass.decision, 'denied');
    assert.equal(bypass.child_task, null);
    assert.ok(bypass.issues.some((i) => i.code === 'direct_agent_network_bypass_blocked'));

    // 3. Unregistered target agent escalates cleanly
    const unknownAgent = await d.delegateChildTask(
      parent.run_id,
      {
        targetAgentId: 'custom:nonexistent_agent',
        task: 'Delegate to unregistered agent',
      },
      { auditContext: { tenantId: 'tenant-alpha' } },
    );
    assert.equal(unknownAgent.decision, 'escalated');
    assert.equal(unknownAgent.escalation_reason, 'no_compatible_agent');
    assert.equal(unknownAgent.child_task, null);

    // 4. Compliant child delegation succeeds through KDK Dispatcher with trace + artifact ref propagation
    const sampleSha = 'a'.repeat(64);
    const delegated = await d.delegateChildTask(
      parent.run_id,
      {
        targetAgentId: 'builtin:general/tool_runner',
        task: 'Run bounded child shell check via Dispatcher',
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
        artifactReferences: [{ kind: 'artifact', ref: 'parent-report.md', sha256: sampleSha, readOnly: true }],
        policy: { maxDepth: 2, maxTotalChildren: 1, maxConcurrentChildren: 1 },
        wait_seconds: 10,
      },
      { auditContext: { tenantId: 'tenant-alpha' } },
    );
    assert.equal(delegated.decision, 'approved');
    assert.equal(delegated.depth, 1);
    assert.ok(delegated.envelope_hash);
    assert.ok(delegated.child_task);
    assert.equal(delegated.child_task.status, 'succeeded');
    assert.equal(delegated.child_task.audit_context?.traceId, 'trace-p14-3-delegation-001');
    assert.equal(delegated.child_task.audit_context?.parentRunId, parent.run_id);
    assert.equal(delegated.child_task.audit_context?.tenantId, 'tenant-alpha');

    // Propagated artifact ref is assembled into the child's scoped task context
    const childCtx = d.assembleTaskContext(delegated.child_task.run_id);
    assert.ok(
      childCtx.entries.some(
        (e) => e.payload.kind === 'artifact_ref' && e.payload.artifactName === 'parent-report.md' && e.payload.sha256 === sampleSha,
      ),
    );

    // 5. Exceeding maxTotalChildren (policy=1) escalates instead of spawning a second child
    const overLimit = await d.delegateChildTask(
      parent.run_id,
      {
        targetAgentId: 'builtin:general/tool_runner',
        task: 'Second child exceeding maxTotalChildren=1',
        policy: { maxDepth: 2, maxTotalChildren: 1, maxConcurrentChildren: 1 },
      },
      { auditContext: { tenantId: 'tenant-alpha' } },
    );
    assert.equal(overLimit.decision, 'escalated');
    assert.equal(overLimit.escalation_reason, 'delegation_limit_exceeded');
    assert.equal(overLimit.child_task, null);

    const parentEvents = store.getEvents(parent.run_id);
    assert.ok(parentEvents.some((ev) => ev.eventType === 'agent_plan_updated'));
    assert.ok(parentEvents.some((ev) => ev.eventType === 'agent_delegation_evaluated'));
  });

  it('enforces P14.4 tenant-isolated scoped context assembly, long-term opt-in governance, and bounded prompt injection into GenericAgentAdapter', async () => {
    let capturedUserPrompt = '';
    const captureBackend = createMockBackend(async (req) => {
      const userMsg = req.messages.find((m) => m.role === 'user');
      capturedUserPrompt = typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content ?? '');
      return {
        model: 'mock-p14-model',
        content: JSON.stringify({
          summary: 'Verified scoped context injection without cross-tenant leakage',
          findings: [],
          open_questions: [],
        }),
        finishReason: 'stop',
        usage: {
          promptTokens: 50,
          completionTokens: 40,
          totalTokens: 90,
          cachedTokens: 0,
          reasoningTokens: 0,
          ttftMs: 2,
          tokPerSec: 100,
        },
      };
    });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const backends = new Map<string, InferenceBackend>();
    for (const key of Object.keys(baseCfg.backends)) {
      backends.set(key, captureBackend);
    }
    const { dispatcher: d, store } = createProDispatcher(backends);
    await d.init();

    // Long-term memory without explicit expiry fails closed
    assert.throws(
      () =>
        d.putScopedContext({
          id: 'lt_no_exp',
          scope: 'long_term',
          tenantId: 'tenant-alpha',
          provenance: { sourceKind: 'memory_store', producerId: 'user', createdAt: new Date().toISOString() },
          payload: { kind: 'state_kv', key: 'pref', value: 'concise' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_context_entry',
    );

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();

    // Same-tenant workflow shared entry (should be injected)
    d.putScopedContext({
      id: 'wf_alpha_shared',
      scope: 'workflow_shared',
      tenantId: 'tenant-alpha',
      workflowId: 'wf_p14_4_shared',
      priority: 80,
      provenance: { sourceKind: 'workflow_node', producerId: 'node_upstream', createdAt: nowIso },
      payload: {
        kind: 'structured_summary',
        title: 'Alpha Upstream Finding',
        summary: 'ALPHA_ONLY_WORKFLOW_CONTEXT_FACT',
      },
    });

    // Cross-tenant workflow shared entry on same workflowId (MUST be rejected!)
    d.putScopedContext({
      id: 'wf_beta_secret',
      scope: 'workflow_shared',
      tenantId: 'tenant-beta',
      workflowId: 'wf_p14_4_shared',
      priority: 100,
      provenance: { sourceKind: 'workflow_node', producerId: 'node_beta', createdAt: nowIso },
      payload: {
        kind: 'structured_summary',
        title: 'Beta Secret',
        summary: 'BETA_CROSS_TENANT_SECRET_MUST_NOT_LEAK',
      },
    });

    // Opt-in long-term memory entry for tenant-alpha
    d.putScopedContext({
      id: 'lt_alpha_pref',
      scope: 'long_term',
      tenantId: 'tenant-alpha',
      expiresAt: futureIso,
      priority: 60,
      provenance: { sourceKind: 'memory_store', producerId: 'mem_alpha', createdAt: nowIso },
      payload: { kind: 'state_kv', key: 'style', value: 'strict_json' },
    });

    const view = await d.dispatchTask(
      {
        role: 'coding/scout',
        task: 'Verify P14.4 scoped context injection',
        wait_seconds: 15,
        inputs: { workspace: PROJECT_ROOT },
      },
      {
        auditContext: {
          tenantId: 'tenant-alpha',
          workflowId: 'wf_p14_4_shared',
          initiator: 'remote_mcp',
          initiatorId: 'client-alpha',
        },
      },
    );

    assert.equal(view.status, 'succeeded');
    assert.ok(capturedUserPrompt.includes('ALPHA_ONLY_WORKFLOW_CONTEXT_FACT'));
    assert.ok(!capturedUserPrompt.includes('BETA_CROSS_TENANT_SECRET_MUST_NOT_LEAK'));
    // Default execution does not enable opt-in long-term memory unless explicitly opted in
    assert.ok(!capturedUserPrompt.includes('strict_json'));

    // Explicit opt-in assembly includes long-term memory for tenant-alpha and rejects tenant-beta
    const optInBundle = d.assembleTaskContext(view.run_id, { allowLongTermMemory: true });
    assert.ok(optInBundle.entries.some((e) => e.id === 'wf_alpha_shared'));
    assert.ok(optInBundle.entries.some((e) => e.id === 'lt_alpha_pref'));
    assert.ok(optInBundle.rejected.some((r) => r.id === 'wf_beta_secret' && r.reasonCode === 'tenant_mismatch'));

    // Cross-tenant deletion cannot delete tenant-alpha's entry
    assert.equal(d.deleteScopedContext('lt_alpha_pref', 'tenant-beta'), false);
    assert.equal(d.deleteScopedContext('lt_alpha_pref', 'tenant-alpha'), true);

    const events = store.getEvents(view.run_id);
    assert.ok(events.some((ev) => ev.eventType === 'context_assembled'));
  });

  it('enforces P14.5 deterministic result verification, blocks self-evaluation, isolates quality metrics, and plans bounded recovery', async () => {
    const { dispatcher: d, store } = createProDispatcher();
    await d.init();

    // Register two compatible Agents sharing general/tool_runner so alternate-Agent recovery can be verified
    d.registerAgent({
      id: 'p14_primary_agent',
      version: '1.0.0',
      owner: 'platform',
      role: 'general/tool_runner',
      description: 'Primary tool runner agent for P14.5 test',
    });
    d.registerAgent({
      id: 'p14_backup_agent',
      version: '1.0.0',
      owner: 'platform',
      role: 'general/tool_runner',
      description: 'Alternate tool runner agent for P14.5 recovery routing',
    });

    const view = await d.dispatchTask({
      role: 'general/tool_runner',
      agent_id: 'p14_primary_agent',
      task: 'Run deterministic pwd check under TaskContract acceptance criteria',
      wait_seconds: 10,
      task_contract: makeContract({
        contractId: 'ctr_p14_5_verify',
        selector: { agentId: 'p14_primary_agent', agentVersion: '1.0.0' },
        acceptanceCriteria: ['Must produce non-empty output', 'Independent evaluator approval'],
        budget: {
          maxTurns: 2,
          maxToolCalls: 4,
          maxWallTimeMs: 30_000,
          maxTokens: 20_000,
          maxOutputBytes: 131_072,
          maxConcurrency: 1,
          maxRetries: 2,
        },
      }),
      inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
    });

    assert.equal(view.status, 'succeeded');
    // Automatic pre-success deterministic verification ran and recorded evidence
    assert.ok(view.verification_result, 'Expected persisted verification_result on succeeded Pro run');
    assert.equal(view.verification_result.accepted, true);
    assert.equal(view.verification_result.qualityMetricsIsolation.separatedFromHistoricalQualityMetrics, true);
    assert.equal(view.verification_result.qualityMetricsIsolation.mutatesHistoricalMetrics, false);

    // 1. Self-declared success without any deterministic validators must be overridden and rejected
    const noValidatorDecision = d.verifyTaskResult(view.run_id, {
      validators: [],
      agentDeclaredSuccess: true,
    });
    assert.equal(noValidatorDecision.accepted, false);
    assert.equal(noValidatorDecision.selfDeclarationOverridden, true);
    assert.ok(noValidatorDecision.failedChecks.includes('deterministic_check_required'));

    // 2. Self-evaluation by producer agent must be blocked
    const selfEvalDecision = d.verifyTaskResult(view.run_id, {
      validators: [
        { id: 'non_empty', kind: 'non_empty_output', criterion: 'Must produce non-empty output', required: true },
      ],
      evaluatorVerdicts: [
        {
          evaluatorAgentId: 'p14_primary_agent',
          evaluatorRunId: 'eval_self_1',
          criterion: 'Independent evaluator approval',
          verdict: 'pass',
          rationale: 'Looks good to myself',
          evaluatedAt: new Date().toISOString(),
        },
      ],
    });
    assert.equal(selfEvalDecision.accepted, false);
    assert.ok(
      selfEvalDecision.failedChecks.some((c) => c.startsWith('evaluator_self_eval_blocked:')),
      'Expected self-evaluation to be blocked',
    );

    // 3. Deterministic validator + independent evaluator Agent passes all criteria
    const independentPass = d.verifyTaskResult(view.run_id, {
      validators: [
        { id: 'non_empty', kind: 'non_empty_output', criterion: 'Must produce non-empty output', required: true },
      ],
      evaluatorVerdicts: [
        {
          evaluatorAgentId: 'p14_backup_agent',
          evaluatorRunId: 'eval_ind_1',
          criterion: 'Independent evaluator approval',
          verdict: 'pass',
          rationale: 'Verified independently against contract.',
          evaluatedAt: new Date().toISOString(),
        },
      ],
    });
    assert.equal(independentPass.accepted, true);
    assert.equal(independentPass.outcome, 'accepted');
    assert.equal(independentPass.uncoveredCriteria.length, 0);

    // 4. Recovery planning: model timeout retries within cap -> routes to alternate Agent -> escalates human
    const timeoutReject = d.verifyTaskResult(view.run_id, {
      validators: [{ id: 'non_empty', kind: 'non_empty_output', required: true }],
      requireAllCriteriaCovered: false,
      errorSignal: { code: 'execution_timeout', timedOut: true, message: 'Timed out waiting for model' },
    });
    assert.equal(timeoutReject.accepted, false);
    assert.equal(timeoutReject.classifiedError?.category, 'timeout');

    const retryPlan = d.planTaskRecovery(view.run_id, {
      decision: timeoutReject,
      policy: {
        maxRetries: 2,
        allowRetryOnCategories: ['timeout'],
        allowAlternateAgentRouting: true,
        allowHumanEscalation: true,
      },
    });
    assert.equal(retryPlan.action, 'retry_same_agent');
    assert.equal(retryPlan.targetAgentId, 'p14_primary_agent');
    assert.equal(retryPlan.remainingRetries, 1);

    // When retries are capped to 0, routes to discovered alternate compatible Agent
    const alternatePlan = d.planTaskRecovery(view.run_id, {
      decision: timeoutReject,
      policy: {
        maxRetries: 0,
        allowRetryOnCategories: ['timeout'],
        allowAlternateAgentRouting: true,
        allowHumanEscalation: true,
      },
    });
    assert.equal(alternatePlan.action, 'route_alternate_agent');
    assert.equal(alternatePlan.targetAgentId, 'p14_backup_agent');

    // Uncertain side effects NEVER auto-retry or reroute -> must escalate to human
    const uncertainDecision = d.verifyTaskResult(view.run_id, {
      validators: [{ id: 'non_empty', kind: 'non_empty_output', required: true }],
      requireAllCriteriaCovered: false,
      hasUncertainSideEffect: true,
      sideEffectDetails: 'Non-idempotent shell_exec timed out mid-flight',
    });
    assert.equal(uncertainDecision.outcome, 'escalated');
    assert.equal(uncertainDecision.classifiedError?.category, 'uncertain_side_effect');

    const escalatePlan = d.planTaskRecovery(view.run_id, {
      decision: uncertainDecision,
      policy: {
        maxRetries: 3,
        allowRetryOnCategories: ['tool_error', 'timeout', 'uncertain_side_effect'],
        allowAlternateAgentRouting: true,
        allowHumanEscalation: true,
      },
    });
    assert.equal(escalatePlan.action, 'escalate_human');
    assert.equal(escalatePlan.category, 'uncertain_side_effect');

    // Persisted recovery_plan and audit events are observable
    const refreshed = d.getTask(view.run_id);
    assert.equal(refreshed?.recovery_plan?.action, 'escalate_human');
    const events = store.getEvents(view.run_id);
    assert.ok(events.some((ev) => ev.eventType === 'task_result_verified'));
    assert.ok(events.some((ev) => ev.eventType === 'task_recovery_planned'));
  });
});
