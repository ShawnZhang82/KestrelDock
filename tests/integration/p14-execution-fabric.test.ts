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

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p14-fabric-'));
  });

  afterEach(async () => {
    if (dispatcher) {
      dispatcher.shutdown();
      dispatcher = null;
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
});
