import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { PiWorkerAdapter } from '../../dispatcher/adapters/pi-worker.js';
import { AgentRegistry, narrowRoleMcpTools } from '../../dispatcher/core/agent-registry.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  CapabilityBinding,
  ChatCompletionRequest,
  InferenceBackend,
  ResolvedMcpTool,
  RoleDefinition,
  RoleMcpToolBinding,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import type { McpClientPool } from '../../dispatcher/core/mcp-client-pool.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

function makeRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'copywriting/drafter',
    group: 'copywriting',
    name: 'drafter',
    description: 'Test drafter role',
    source: 'builtin',
    groupEnabled: true,
    enabled: true,
    adapter: 'generic_agent',
    capability: 'general_research',
    data_policy: 'cloud_allowed',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'SOUL.md',
    soulContent: 'You are a test drafter.',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['read'],
    mcp_tools: [
      { server: 'context7', allow: ['query-docs', 'resolve-library-id'] },
      { server: 'fetch', allow: ['fetch'] },
    ],
    sandbox_profile: 'readonly_local_only',
    write_access: 'artifacts_only',
    permission_tier: 'write',
    allow_nested_subagents: false,
    idempotent: true,
    max_retries: 0,
    timeout_seconds: 60,
    max_turns: 4,
    result_schema: 'schemas/generic-report.json',
    configHash: 'p33-test-hash',
    ...overrides,
  };
}

function makeCapability(): CapabilityBinding {
  return {
    capability: 'general_research',
    backend: 'mock_backend',
    model_id: 'mock-model',
    adapter: null,
    reasoning_mode: 'off',
    max_context_tokens: 32768,
    max_output_tokens: 1024,
  };
}

function makeMockMcpPool(
  tools: ResolvedMcpTool[],
  callImpl: (serverId: string, toolName: string, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string; durationMs: number }>,
): McpClientPool {
  return {
    resolveToolsForRole: async () => tools,
    callTool: callImpl,
  } as unknown as McpClientPool;
}

describe('P33 tighten-only MCP scoping and runtime call guards', () => {
  it('narrowRoleMcpTools enforces strict tighten-only subset semantics', () => {
    const ceiling: RoleMcpToolBinding[] = [
      { server: 'context7', allow: ['query-docs', 'resolve-library-id'] },
      { server: 'fetch', allow: ['fetch'] },
    ];

    // undefined -> inherit full role ceiling
    assert.deepEqual(narrowRoleMcpTools(ceiling, undefined, 'agent_a'), ceiling);

    // [] -> explicitly disable all MCP tools
    assert.deepEqual(narrowRoleMcpTools(ceiling, [], 'agent_fast'), []);

    // strict subset -> allowed & normalized
    assert.deepEqual(
      narrowRoleMcpTools(ceiling, [{ server: 'fetch', allow: ['fetch'] }], 'agent_fetch'),
      [{ server: 'fetch', allow: ['fetch'] }],
    );

    // wildcard role ceiling allows specific tool narrowing
    assert.deepEqual(
      narrowRoleMcpTools([{ server: 'docs', allow: ['*'] }], [{ server: 'docs', allow: ['search'] }], 'agent_wild'),
      [{ server: 'docs', allow: ['search'] }],
    );

    // widening server rejected
    assert.throws(
      () => narrowRoleMcpTools(ceiling, [{ server: 'evil', allow: ['exec'] }], 'agent_bad'),
      /server 'evil' is not authorized/i,
    );

    // widening tool rejected
    assert.throws(
      () => narrowRoleMcpTools(ceiling, [{ server: 'fetch', allow: ['delete_all'] }], 'agent_bad'),
      /tool 'fetch\/delete_all' is not authorized/i,
    );
  });

  it('AgentRegistry allows independent MCP on explicit local Agents with pool validator, keeps narrowRoleMcpTools ceiling and [] disable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p33-reg-'));
    try {
      const role = makeRole({
        mcp_tools: [
          { server: 'context7', allow: ['query-docs'] },
          { server: 'pool_broken_srv', allow: ['*'] },
        ],
      });
      const roleRegistry = new RoleRegistry(new Map([[role.id, role]]), new Map(), 'p33-hash');
      const agentRegistry = new AgentRegistry(roleRegistry, path.join(tmpDir, 'agents.yaml'), {
        validateMcpBindings: (_id, _dp, binds) => {
          for (const b of binds) {
            if (b.server === 'pool_broken_srv') throw new Error('mcp_server_not_found');
          }
        },
      });

      const fast = agentRegistry.upsertAgent({
        id: 'fast_drafter',
        role: role.id,
        mcp_tools: [],
      });
      assert.deepEqual(fast.mcp_tools, []);

      assert.throws(() => narrowRoleMcpTools(role.mcp_tools, [{ server: 'fetch', allow: ['fetch'] }]), /not authorized by its role/i);
      // P64: Independent configured Agents bind any pool-validated MCP server directly
      const independentDrafter = agentRegistry.upsertAgent({
        id: 'independent_drafter',
        role: role.id,
        mcp_tools: [{ server: 'fetch', allow: ['fetch'] }],
      });
      assert.deepEqual(independentDrafter.mcp_tools, [{ server: 'fetch', allow: ['fetch'] }]);
      const narrowed = agentRegistry.upsertAgent({
        id: 'narrowed_drafter',
        role: role.id,
        mcp_tools: [{ server: 'context7', allow: ['query-docs'] }],
      });
      assert.deepEqual(narrowed.mcp_tools, [{ server: 'context7', allow: ['query-docs'] }]);
      assert.throws(
        () => agentRegistry.upsertAgent({ id: 'unknown_mcp_agent', role: role.id, mcp_tools: [{ server: 'pool_broken_srv', allow: ['*'] }] }),
        /mcp_server_not_found/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates identical MCP calls, trips failure circuit breaker, enforces MCP cap, and injects final-turn wrap-up hint', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p33-guards-'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    try {
      const runDir = path.join(tmpDir, 'runs', 'run_p33');
      const artifactsDir = path.join(runDir, 'artifacts');
      fs.mkdirSync(artifactsDir, { recursive: true });
      store.createTask({
        runId: 'run_p33',
        batchId: null,
        role: 'copywriting/drafter',
        task: 'Test guards',
        requestJson: JSON.stringify({ role: 'copywriting/drafter', task: 'Test guards' }),
        affinityKey: 'p33',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 60,
        sourceWorkspace: tmpDir,
      });

      const events: Array<Record<string, unknown>> = [];
      let realCalls = 0;
      let sawWrapUpHint = false;
      const toolCallsByTurn: Array<{ name: string; args: string }> = [
        // Turn 1: identical call twice (different key order) -> 2nd should dedupe
        { name: 'mcp__fetch__fetch', args: '{"url":"https://a.test","mode":"text"}' },
        { name: 'mcp__fetch__fetch', args: '{"mode":"text","url":"https://a.test"}' },
        // Turn 2: failing tool twice -> 3rd call should trip circuit breaker
        { name: 'mcp__context7__query-docs', args: '{"q":"1"}' },
        { name: 'mcp__context7__query-docs', args: '{"q":"2"}' },
        { name: 'mcp__context7__query-docs', args: '{"q":"3"}' },
      ];
      let turnIndex = 0;

      const backend: InferenceBackend = {
        name: 'mock_backend',
        driver: 'omlx_openai',
        baseUrl: 'http://127.0.0.1:8800/v1',
        apiKey: 'mock',
        isLocal: true,
        capabilities: {
          continuous_batching: true,
          prefix_cache: 'none',
          dynamic_lora: false,
          native_grammar: false,
        },
        healthCheck: async () => ({
          ok: true,
          backend: 'mock_backend',
          driver: 'omlx_openai',
          baseUrl: 'http://127.0.0.1:8800/v1',
          latencyMs: 1,
          models: ['mock-model'],
        }),
        chatCompletion: async (req: ChatCompletionRequest) => {
          turnIndex += 1;
          if (req.messages.some((m) => typeof m.content === 'string' && m.content.includes('1 tool-call turn remaining'))) {
            sawWrapUpHint = true;
          }
          if (turnIndex === 1) {
            return {
              content: '',
              finishReason: 'tool_calls',
              model: 'mock-model',
              usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
              toolCalls: [
                { id: 'c1', type: 'function', function: { name: toolCallsByTurn[0]!.name, arguments: toolCallsByTurn[0]!.args } },
                { id: 'c2', type: 'function', function: { name: toolCallsByTurn[1]!.name, arguments: toolCallsByTurn[1]!.args } },
              ],
            };
          }
          if (turnIndex === 2) {
            return {
              content: '',
              finishReason: 'tool_calls',
              model: 'mock-model',
              usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
              toolCalls: [
                { id: 'c3', type: 'function', function: { name: toolCallsByTurn[2]!.name, arguments: toolCallsByTurn[2]!.args } },
                { id: 'c4', type: 'function', function: { name: toolCallsByTurn[3]!.name, arguments: toolCallsByTurn[3]!.args } },
                { id: 'c5', type: 'function', function: { name: toolCallsByTurn[4]!.name, arguments: toolCallsByTurn[4]!.args } },
              ],
            };
          }
          return {
            content: 'Final guarded report.',
            finishReason: 'stop',
            model: 'mock-model',
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
          };
        },
      };

      const mcpPool = makeMockMcpPool(
        [
          { serverId: 'fetch', toolName: 'fetch', qualifiedName: 'mcp__fetch__fetch', description: 'fetch', inputSchema: {} },
          { serverId: 'context7', toolName: 'query-docs', qualifiedName: 'mcp__context7__query-docs', description: 'docs', inputSchema: {} },
        ],
        async (serverId) => {
          realCalls += 1;
          if (serverId === 'fetch') {
            return { ok: true, text: 'FETCHED_OK', durationMs: 5 };
          }
          return { ok: false, text: 'MCP_FAIL', durationMs: 5 };
        },
      );

      const adapter = new GenericAgentAdapter(store);
      const role = makeRole({ max_turns: 3 });
      const ctx: WorkerExecutionContext = {
        runId: 'run_p33',
        role,
        request: { role: role.id, task: 'Exercise guards', inputs: { workspace: tmpDir } },
        workspace: { workdir: tmpDir, sourcePath: tmpDir, baseRevision: 'HEAD', isDirty: false, isIsolatedWorktree: false, cleanup: async () => {} },
        runDir,
        artifactsDir,
        prePipelineArtifacts: [],
        prePipelineSummaryText: '',
        backend,
        capability: makeCapability(),
        extractorBackend: backend,
        extractorCapability: makeCapability(),
        platform: createGenericPlatformProvider(),
        structuredOutputMode: 'extract_markdown',
        resultSchema: {},
        toolCommandProfiles: {},
        mcpPool,
        timeoutMs: 15000,
        signal: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
        onPid: () => {},
      };

      const out = await adapter.execute(ctx);
      assert.equal(out.rawText, 'Final guarded report.');
      // 1 real fetch (2nd deduped) + 2 real failing context7 (3rd circuit-opened) = 3 total real calls
      assert.equal(realCalls, 3);
      assert.ok(events.some((e) => e['type'] === 'mcp_tool_deduped'));
      assert.ok(events.some((e) => e['type'] === 'mcp_tool_circuit_open'));
      assert.equal(sawWrapUpHint, true);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops extra MCP calls at the per-run ceiling without aborting final synthesis', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p33-cap-'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    try {
      const runDir = path.join(tmpDir, 'runs', 'run_p33_cap');
      const artifactsDir = path.join(runDir, 'artifacts');
      fs.mkdirSync(artifactsDir, { recursive: true });
      store.createTask({
        runId: 'run_p33_cap',
        batchId: null,
        role: 'copywriting/drafter',
        task: 'Test cap',
        requestJson: JSON.stringify({ role: 'copywriting/drafter', task: 'Test cap' }),
        affinityKey: 'p33_cap',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 60,
        sourceWorkspace: tmpDir,
      });

      const events: Array<Record<string, unknown>> = [];
      let realCalls = 0;
      let turnIndex = 0;

      const backend: InferenceBackend = {
        name: 'mock_backend',
        driver: 'omlx_openai',
        baseUrl: 'http://127.0.0.1:8800/v1',
        apiKey: 'mock',
        isLocal: true,
        capabilities: {
          continuous_batching: true,
          prefix_cache: 'none',
          dynamic_lora: false,
          native_grammar: false,
        },
        healthCheck: async () => ({
          ok: true,
          backend: 'mock_backend',
          driver: 'omlx_openai',
          baseUrl: 'http://127.0.0.1:8800/v1',
          latencyMs: 1,
          models: ['mock-model'],
        }),
        chatCompletion: async () => {
          turnIndex += 1;
          if (turnIndex === 1) {
            // max_turns=2 -> maxMcpCallsPerRun = max(4, min(24, 4)) = 4; emit 6 distinct calls
            return {
              content: '',
              finishReason: 'tool_calls',
              model: 'mock-model',
              usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
              toolCalls: [1, 2, 3, 4, 5, 6].map((i) => ({
                id: `cap_${i}`,
                type: 'function' as const,
                function: { name: 'mcp__fetch__fetch', arguments: JSON.stringify({ url: `https://example.test/${i}` }) },
              })),
            };
          }
          return {
            content: 'Synthesized after cap.',
            finishReason: 'stop',
            model: 'mock-model',
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
          };
        },
      };

      const mcpPool = makeMockMcpPool(
        [{ serverId: 'fetch', toolName: 'fetch', qualifiedName: 'mcp__fetch__fetch', description: 'fetch', inputSchema: {} }],
        async () => {
          realCalls += 1;
          return { ok: true, text: `ok-${realCalls}`, durationMs: 2 };
        },
      );

      const adapter = new GenericAgentAdapter(store);
      const role = makeRole({ max_turns: 2 });
      const out = await adapter.execute({
        runId: 'run_p33_cap',
        role,
        request: { role: role.id, task: 'Hit cap', inputs: { workspace: tmpDir } },
        workspace: { workdir: tmpDir, sourcePath: tmpDir, baseRevision: 'HEAD', isDirty: false, isIsolatedWorktree: false, cleanup: async () => {} },
        runDir,
        artifactsDir,
        prePipelineArtifacts: [],
        prePipelineSummaryText: '',
        backend,
        capability: makeCapability(),
        extractorBackend: backend,
        extractorCapability: makeCapability(),
        platform: createGenericPlatformProvider(),
        structuredOutputMode: 'extract_markdown',
        resultSchema: {},
        toolCommandProfiles: {},
        mcpPool,
        timeoutMs: 15000,
        signal: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
        onPid: () => {},
      });
      assert.equal(out.rawText, 'Synthesized after cap.');
      assert.equal(realCalls, 4);
      assert.equal(events.filter((e) => e['type'] === 'mcp_tool_limit_reached').length, 2);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('pi_worker skips role_uses_mcp_tools fallback when effective role mcp_tools is narrowed to []', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p33-pi-'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    try {
      let fallbackInvoked = false;
      const fakeFallback = {
        name: 'generic_agent' as const,
        kind: 'model' as const,
        execute: async () => {
          fallbackInvoked = true;
          throw new Error('should not fallback');
        },
      };
      const adapter = new PiWorkerAdapter(store, {
        piBinary: 'nonexistent-pi-binary-for-test',
        fallbackAdapter: fakeFallback as unknown as GenericAgentAdapter,
      });
      const events: Array<Record<string, unknown>> = [];
      const narrowedRole = makeRole({
        adapter: 'pi_worker',
        mcp_tools: narrowRoleMcpTools([{ server: 'context7', allow: ['query-docs'] }], [], 'fast_agent'),
      });
      await assert.rejects(
        () =>
          adapter.execute({
            runId: 'run_p33_pi',
            role: narrowedRole,
            request: { role: narrowedRole.id, task: 'No fallback check', inputs: { workspace: tmpDir } },
            workspace: { workdir: tmpDir, sourcePath: tmpDir, baseRevision: 'HEAD', isDirty: false, isIsolatedWorktree: false, cleanup: async () => {} },
            runDir: tmpDir,
            artifactsDir: tmpDir,
            prePipelineArtifacts: [],
            prePipelineSummaryText: '',
            backend: {} as InferenceBackend,
            capability: makeCapability(),
            extractorBackend: {} as InferenceBackend,
            extractorCapability: makeCapability(),
            platform: createGenericPlatformProvider(),
            structuredOutputMode: 'extract_markdown',
            resultSchema: {},
            toolCommandProfiles: {},
            timeoutMs: 5000,
            signal: new AbortController().signal,
            onEvent: (ev) => events.push(ev),
            onPid: () => {},
          }),
        // Note: falls back for missing binary, NOT for role_uses_mcp_tools
        /should not fallback|not found/i,
      );
      assert.equal(events.some((e) => e['reason'] === 'role_uses_mcp_tools'), false);
      // Either missing-binary fallback or direct error, never role_uses_mcp_tools.
      assert.equal(typeof fallbackInvoked, 'boolean');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates identical read-only workspace calls and caps exploratory loops while leaving deliverable tools unblocked', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p33-ws-guards-'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    try {
      const runDir = path.join(tmpDir, 'runs', 'run_p33_ws');
      const artifactsDir = path.join(runDir, 'artifacts');
      fs.mkdirSync(artifactsDir, { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'hello p33', 'utf8');
      store.createTask({
        runId: 'run_p33_ws',
        batchId: null,
        role: 'copywriting/drafter',
        task: 'Test workspace guards',
        requestJson: JSON.stringify({ role: 'copywriting/drafter', task: 'Test workspace guards' }),
        affinityKey: 'p33_ws',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 60,
        sourceWorkspace: tmpDir,
      });

      const events: Array<Record<string, unknown>> = [];
      let turnIndex = 0;
      const backend: InferenceBackend = {
        name: 'mock_backend',
        driver: 'omlx_openai',
        baseUrl: 'http://127.0.0.1:8800/v1',
        apiKey: 'mock',
        isLocal: true,
        capabilities: {
          continuous_batching: true,
          prefix_cache: 'none',
          dynamic_lora: false,
          native_grammar: false,
        },
        healthCheck: async () => ({
          ok: true,
          backend: 'mock_backend',
          driver: 'omlx_openai',
          baseUrl: 'http://127.0.0.1:8800/v1',
          latencyMs: 1,
          models: ['mock-model'],
        }),
        chatCompletion: async () => {
          turnIndex += 1;
          if (turnIndex === 1) {
            // 2 identical ls calls (2nd deduped) + 4 distinct ls calls -> hits cap=4 on non-coding role (max_turns=3 -> max(4, 3)=4)
            return {
              content: '',
              finishReason: 'tool_calls',
              model: 'mock-model',
              usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
              toolCalls: [
                { id: 'w1', type: 'function' as const, function: { name: 'ls', arguments: '{"path":"."}' } },
                { id: 'w2', type: 'function' as const, function: { name: 'ls', arguments: '{"path":"."}' } },
                { id: 'w3', type: 'function' as const, function: { name: 'read', arguments: '{"path":"notes.txt","offset":1,"limit":1}' } },
                { id: 'w4', type: 'function' as const, function: { name: 'read', arguments: '{"path":"notes.txt","offset":1,"limit":2}' } },
                { id: 'w5', type: 'function' as const, function: { name: 'read', arguments: '{"path":"notes.txt","offset":1,"limit":3}' } },
                { id: 'w6', type: 'function' as const, function: { name: 'read', arguments: '{"path":"notes.txt","offset":1,"limit":4}' } },
              ],
            };
          }
          if (turnIndex === 2) {
            // Deliverable tool (office_create_docx) must remain allowed even after read-only cap!
            return {
              content: '',
              finishReason: 'tool_calls',
              model: 'mock-model',
              usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
              toolCalls: [
                {
                  id: 'w_doc',
                  type: 'function' as const,
                  function: {
                    name: 'office_create_docx',
                    arguments: JSON.stringify({
                      filename: 'guard-ok.docx',
                      title: 'Guard Test',
                      sections: [{ heading: 'Summary', paragraphs: ['Deliverable still runs after read cap.'] }],
                    }),
                  },
                },
              ],
            };
          }
          return {
            content: 'Delivered guard-ok.docx cleanly.',
            finishReason: 'stop',
            model: 'mock-model',
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
          };
        },
      };

      const adapter = new GenericAgentAdapter(store);
      const role = makeRole({
        tools: ['read', 'ls', 'find', 'grep', 'office_create_docx'],
        mcp_tools: [],
        max_turns: 3,
      });
      const out = await adapter.execute({
        runId: 'run_p33_ws',
        role,
        request: { role: role.id, task: 'Verify ws guards', inputs: { workspace: tmpDir } },
        workspace: { workdir: tmpDir, sourcePath: tmpDir, baseRevision: 'HEAD', isDirty: false, isIsolatedWorktree: false, cleanup: async () => {} },
        runDir,
        artifactsDir,
        prePipelineArtifacts: [],
        prePipelineSummaryText: '',
        backend,
        capability: makeCapability(),
        extractorBackend: backend,
        extractorCapability: makeCapability(),
        platform: createGenericPlatformProvider(),
        structuredOutputMode: 'extract_markdown',
        resultSchema: {},
        toolCommandProfiles: {},
        timeoutMs: 15000,
        signal: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
        onPid: () => {},
      });
      assert.equal(out.rawText, 'Delivered guard-ok.docx cleanly.');
      assert.equal(events.filter((e) => e['type'] === 'workspace_tool_deduped').length, 1);
      assert.equal(events.filter((e) => e['type'] === 'workspace_tool_limit_reached').length, 1);
      assert.ok(out.artifacts.some((a) => a.name === 'guard-ok.docx'));
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
