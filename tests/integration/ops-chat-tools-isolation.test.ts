import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { OpsQueryRuntimeHook } from '../../dispatcher/core/ops-types.js';
import type {
  CapabilityBinding,
  ChatCompletionRequest,
  InferenceBackend,
  PreparedWorkspace,
  RoleDefinition,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

function mockNormalPlatform() {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: 'mock_normal',
      sample: async () => ({
        pressureLevel: 'normal' as const,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

function makeWorkspace(workdir: string): PreparedWorkspace {
  return {
    workdir,
    sourcePath: workdir,
    baseRevision: 'HEAD',
    isDirty: false,
    isIsolatedWorktree: false,
    cleanup: async () => {},
  };
}

function makeCapability(): CapabilityBinding {
  return {
    capability: 'coding_deep',
    backend: 'local_primary',
    model_id: 'mock-qwen',
    adapter: null,
    reasoning_mode: 'off',
    thinking_budget: 0,
    max_context_tokens: 65536,
    max_output_tokens: 8192,
  };
}

function makeRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'ops/operator',
    group: 'ops',
    name: 'operator',
    description: 'fleet operator',
    enabled: true,
    groupEnabled: true,
    source: 'builtin',
    adapter: 'generic_agent',
    capability: 'coding_deep',
    data_policy: 'local_only',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'SOUL.md',
    soulContent: 'You are the fleet operator.',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: [],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    write_access: 'none',
    allow_nested_subagents: false,
    idempotent: true,
    max_retries: 0,
    timeout_seconds: 60,
    max_turns: 4,
    result_schema: 'schemas/generic-report.json',
    configHash: 'hash',
    ...overrides,
  };
}

function makeMockBackend(
  handler: (req: ChatCompletionRequest, callIndex: number) => {
    content: string;
    finishReason?: string | null;
    toolCalls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
  },
): { backend: InferenceBackend; requests: ChatCompletionRequest[] } {
  const requests: ChatCompletionRequest[] = [];
  let calls = 0;
  const backend: InferenceBackend = {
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
      latencyMs: 1,
      models: ['mock-qwen'],
    }),
    chatCompletion: async (req) => {
      requests.push(req);
      calls += 1;
      const out = handler(req, calls);
      return {
        content: out.content,
        finishReason: out.finishReason ?? 'stop',
        toolCalls: out.toolCalls,
        model: req.model,
        usage: {
          promptTokens: 200,
          completionTokens: 50,
          cachedTokens: 100,
          reasoningTokens: 0,
          totalTokens: 250,
        },
      };
    },
  };
  return { backend, requests };
}

function makeOpsQueryHook() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const hook: OpsQueryRuntimeHook = {
    fleetOverview: async (args) => {
      calls.push({ method: 'fleetOverview', args });
      return { scope: 'hub_fleet', hub_node_id: 'kdk-hub', counts: { online: 5 } };
    },
    nodeDiagnostics: async (args) => {
      calls.push({ method: 'nodeDiagnostics', args });
      return { node_id: args.node_id, online: true };
    },
    localDiagnosticRunbook: async (args) => {
      calls.push({ method: 'localDiagnosticRunbook', args });
      return { runbookId: args.runbook_id, status: 'completed' };
    },
    storageOverview: async () => {
      calls.push({ method: 'storageOverview', args: {} });
      return { scope: 'local_node' };
    },
    incidentList: async (args) => {
      calls.push({ method: 'incidentList', args });
      return { items: [] };
    },
    autonomyStatus: async () => {
      calls.push({ method: 'autonomyStatus', args: {} });
      return { source: 'defaults' };
    },
  };
  return { hook, calls };
}

function buildCtx(
  store: StateStore,
  workdir: string,
  runId: string,
  role: RoleDefinition,
  backend: InferenceBackend,
  extra: Record<string, unknown>,
): WorkerExecutionContext {
  const { runDir, artifactsDir } = store.ensureRunDirs(runId);
  return {
    runId,
    role,
    request: { role: role.id, task: 'fleet status check' },
    workspace: makeWorkspace(workdir),
    runDir,
    artifactsDir,
    prePipelineArtifacts: [],
    prePipelineSummaryText: '',
    backend,
    capability: makeCapability(),
    platform: mockNormalPlatform() as unknown as WorkerExecutionContext['platform'],
    structuredOutputMode: 'extract_markdown',
    resultSchema: {},
    toolCommandProfiles: {},
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onPid: () => {},
    onEvent: () => {},
    ...extra,
  } as unknown as WorkerExecutionContext;
}

test('ops/operator run mounts ops query tools, executes ops_fleet_overview via hook, and returns final reply', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-chat-'));
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    const { hook, calls } = makeOpsQueryHook();
    const { backend, requests } = makeMockBackend((_req, callIndex) => {
      if (callIndex === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'tc_fleet_1',
              type: 'function',
              function: { name: 'ops_fleet_overview', arguments: '{"refresh":true}' },
            },
          ],
        };
      }
      return { content: '共 5 个在线节点', finishReason: 'stop' };
    });

    const adapter = new GenericAgentAdapter(store);
    const ctx = buildCtx(store, tmpDir, 'run_ops_chat_1', makeRole(), backend, { opsQuery: hook });
    const out = await adapter.execute(ctx);

    const firstTools = (requests[0]?.tools ?? []).map((t) => t.function.name);
    assert.ok(firstTools.includes('ops_fleet_overview'), `ops tools advertised: ${firstTools.join(',')}`);
    assert.ok(firstTools.includes('ops_node_status'));
    assert.ok(firstTools.includes('ops_local_diagnostic_runbook'));
    assert.ok(firstTools.includes('ops_storage_overview'));
    assert.ok(firstTools.includes('ops_list_incidents'));
    assert.ok(firstTools.includes('ops_autonomy_status'));

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { method: 'fleetOverview', args: { refresh: true } });

    const secondMessages = requests[1]?.messages ?? [];
    const toolMessage = secondMessages.find((m) => m.role === 'tool' && m.name === 'ops_fleet_overview');
    assert.ok(toolMessage, 'fleet result fed back into the next LLM turn');
    assert.ok(String(toolMessage?.content ?? '').includes('kdk-hub'));

    assert.ok(out.rawText.includes('共 5 个在线节点'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ops query tool errors are returned as tool results instead of crashing the chat loop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-chat-'));
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    const { hook } = makeOpsQueryHook();
    hook.nodeDiagnostics = async () => {
      throw new Error('probe timeout');
    };
    const { backend, requests } = makeMockBackend((_req, callIndex) => {
      if (callIndex === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'tc_node_1',
              type: 'function',
              function: { name: 'ops_node_status', arguments: '{"node_id":"kdk-node-9"}' },
            },
          ],
        };
      }
      return { content: 'node status unavailable', finishReason: 'stop' };
    });

    const adapter = new GenericAgentAdapter(store);
    const ctx = buildCtx(store, tmpDir, 'run_ops_chat_2', makeRole(), backend, { opsQuery: hook });
    const out = await adapter.execute(ctx);

    const secondMessages = requests[1]?.messages ?? [];
    const toolMessage = secondMessages.find((m) => m.role === 'tool' && m.name === 'ops_node_status');
    assert.ok(toolMessage, 'error surfaced as tool result');
    assert.ok(String(toolMessage?.content ?? '').includes('probe timeout'));
    assert.ok(out.rawText.includes('node status unavailable'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('general-assistant run never receives ops_* tool definitions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-chat-'));
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    const { backend, requests } = makeMockBackend(() => ({
      content: 'general reply without ops tools',
      finishReason: 'stop',
    }));

    const adapter = new GenericAgentAdapter(store);
    const ctx = buildCtx(
      store,
      tmpDir,
      'run_ops_chat_3',
      makeRole({ id: 'general/researcher', group: 'general', name: 'researcher' }),
      backend,
      {},
    );
    const out = await adapter.execute(ctx);

    const firstTools = (requests[0]?.tools ?? []).map((t) => t.function.name);
    assert.equal(firstTools.filter((n) => n.startsWith('ops_')).length, 0, `ops tools leaked: ${firstTools.join(',')}`);
    assert.ok(out.rawText.includes('general reply'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ops/operator role without the opsQuery hook mounts zero ops_* tools and denies rogue calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-chat-'));
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    const { backend, requests } = makeMockBackend((_req, callIndex) => {
      if (callIndex === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'tc_rogue_1',
              type: 'function',
              function: { name: 'ops_fleet_overview', arguments: '{}' },
            },
          ],
        };
      }
      return { content: 'done without ops access', finishReason: 'stop' };
    });

    const adapter = new GenericAgentAdapter(store);
    const ctx = buildCtx(
      store,
      tmpDir,
      'run_ops_chat_4',
      makeRole({ tools: ['read'] }),
      backend,
      {},
    );
    const out = await adapter.execute(ctx, { enableWorkspaceTools: true });

    const firstTools = (requests[0]?.tools ?? []).map((t) => t.function.name);
    assert.equal(firstTools.filter((n) => n.startsWith('ops_')).length, 0, `ops tools leaked: ${firstTools.join(',')}`);

    const secondMessages = requests[1]?.messages ?? [];
    const toolMessage = secondMessages.find((m) => m.role === 'tool' && m.name === 'ops_fleet_overview');
    assert.ok(toolMessage, 'rogue ops call answered with a tool result, not a crash');
    assert.ok(String(toolMessage?.content ?? '').includes('Unauthorized or unknown tool'));
    assert.ok(out.rawText.includes('done without ops access'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
