import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import type {
  CapabilityBinding,
  ChatCompletionRequest,
  InferenceBackend,
  RoleDefinition,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeAssistantRole(): RoleDefinition {
  return {
    id: 'general/researcher',
    group: 'general',
    name: 'researcher',
    description: 'Test assistant role',
    source: 'builtin',
    groupEnabled: true,
    enabled: true,
    adapter: 'generic_agent',
    capability: 'general_research',
    data_policy: 'cloud_allowed',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'SOUL.md',
    soulContent: 'You are a test assistant.',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['read'],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    write_access: 'artifacts_only',
    permission_tier: 'read',
    allow_nested_subagents: true,
    idempotent: true,
    max_retries: 0,
    timeout_seconds: 60,
    max_turns: 4,
    result_schema: 'schemas/generic-report.json',
    configHash: 'p64-test-hash',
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

test('P64.1 + P64.2: daily assistants bind registered MCP servers directly without editing backing Roles, while enforcing local_only egress guardrails', async () => {
  const tmpDir = makeTempDir('kdk-p64-mcp-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
    KESTRELDOCK_MCP_SERVERS_FILE: process.env['KESTRELDOCK_MCP_SERVERS_FILE'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');
  process.env['KESTRELDOCK_MCP_SERVERS_FILE'] = path.join(tmpDir, 'mcp_servers.yaml');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    await dispatcher.mcpPool.saveServer({
      id: 'local-kb',
      transport: 'stdio',
      command: 'echo',
      args: ['ok'],
      enabled: true,
      network_policy: 'local_only',
    });
    await dispatcher.mcpPool.saveServer({
      id: 'web-egress',
      transport: 'stdio',
      command: 'echo',
      args: ['ok'],
      enabled: true,
      network_policy: 'allow_egress',
    });

    // Backing role coding/scout ships with mcp_tools: [] and data_policy: local_only
    const codingRole = dispatcher.registry.get('coding/scout')!;
    assert.deepEqual(codingRole.mcp_tools, []);

    // Direct binding of local_only MCP succeeds on coding-assistant without modifying coding/scout
    dispatcher.agentRegistry.upsertAgentOverlay('coding-assistant', {
      mcp_tools: [{ server: 'local-kb', allow: ['*'] }],
    });
    assert.deepEqual(dispatcher.agentRegistry.getAgent('coding-assistant')?.mcp_tools, [
      { server: 'local-kb', allow: ['*'] },
    ]);
    assert.deepEqual(dispatcher.registry.get('coding/scout')?.mcp_tools, []);

    // Binding allow_egress MCP while coding-assistant is local_only is strictly blocked
    assert.throws(
      () =>
        dispatcher.agentRegistry.updateAgentPersona('coding-assistant', {
          mcp_tools: [{ server: 'web-egress', allow: ['*'] }],
        }),
      /local_only|egress|network_policy/i,
    );

    // Atomic persona upgrade to cloud_allowed + egress MCP succeeds
    dispatcher.agentRegistry.updateAgentPersona('coding-assistant', {
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'web-egress', allow: ['*'] }],
    });
    assert.equal(dispatcher.agentRegistry.getAgent('coding-assistant')?.data_policy, 'cloud_allowed');
    assert.deepEqual(dispatcher.agentRegistry.getAgent('coding-assistant')?.mcp_tools, [
      { server: 'web-egress', allow: ['*'] },
    ]);

    // Downgrading data_policy back to local_only without removing egress MCP is strictly blocked
    assert.throws(
      () =>
        dispatcher.agentRegistry.upsertAgentOverlay('coding-assistant', {
          data_policy: 'local_only',
        }),
      /local_only|egress|network_policy/i,
    );

    // UI contract: PersonaConfigSection renders server checklist and 1-click cloud_allowed action
    const personaSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'web/src/features/agents/PersonaConfigSection.tsx'),
      'utf8',
    );
    assert.ok(personaSrc.includes('data-mcp-server-checklist'));
    assert.ok(personaSrc.includes('data-mcp-server-toggle'));
    assert.ok(personaSrc.includes('data-switch-cloud-allowed'));
  } finally {
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P64.3: GenericAgentAdapter executes same-turn delegate_subtask batches concurrently (bounded <= 4), preserves tool-message order, and enforces per-run cap', async () => {
  const tmpDir = makeTempDir('kdk-p64-parallel-');
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    const runDir = path.join(tmpDir, 'runs', 'run_p64_par');
    const artifactsDir = path.join(runDir, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    store.createTask({
      runId: 'run_p64_par',
      batchId: null,
      role: 'general/researcher',
      task: 'Run parallel subagents',
      requestJson: JSON.stringify({ role: 'general/researcher', task: 'Run parallel subagents' }),
      affinityKey: 'p64-par',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: tmpDir,
    });

    let activeCount = 0;
    let peakActive = 0;
    const finishOrder: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    let turn = 0;
    let turn2ToolMessages: Array<{ tool_call_id?: string; content: string }> = [];
    let delegateToolDesc = '';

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
        turn += 1;
        if (turn === 1) {
          const def = req.tools?.find((t) => t.function.name === 'delegate_subtask');
          delegateToolDesc = def?.function.description ?? '';
          // Emit 8 consecutive delegate_subtask calls in one turn:
          // - c1..c6: valid candidates (6 = MAX_DELEGATIONS_PER_RUN); c1 is slowest so c2 finishes first
          // - c_bad: invalid target (denied immediately, does NOT consume delegation slot)
          // - c7: 7th valid call (denied by MAX_DELEGATIONS_PER_RUN=6)
          return {
            content: '',
            finishReason: 'tool_calls',
            model: 'mock-model',
            usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 20 },
            toolCalls: [
              { id: 'c1', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/scout', task: 'slow-1' }) } },
              { id: 'c2', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/reviewer', task: 'fast-2' }) } },
              { id: 'c_bad', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:not/allowed', task: 'bad' }) } },
              { id: 'c3', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/scout', task: 'throw-3' }) } },
              { id: 'c4', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/reviewer', task: 'mid-4' }) } },
              { id: 'c5', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/scout', task: 'mid-5' }) } },
              { id: 'c6', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/reviewer', task: 'mid-6' }) } },
              { id: 'c7', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/scout', task: 'over-cap-7' }) } },
            ],
          };
        }
        turn2ToolMessages = req.messages
          .filter((m) => m.role === 'tool')
          .map((m) => ({
            tool_call_id: m.tool_call_id,
            content: typeof m.content === 'string' ? m.content : '',
          }));
        return {
          content: 'Parallel synthesis complete.',
          finishReason: 'stop',
          model: 'mock-model',
          usage: { promptTokens: 20, completionTokens: 10, cachedTokens: 0, reasoningTokens: 0, totalTokens: 30 },
        };
      },
    };

    const adapter = new GenericAgentAdapter(store);
    const ctx: WorkerExecutionContext = {
      runId: 'run_p64_par',
      role: makeAssistantRole(),
      request: { role: 'general/researcher', task: 'Fan out subagents', inputs: { workspace: tmpDir } },
      workspace: {
        workdir: tmpDir,
        sourcePath: tmpDir,
        baseRevision: 'HEAD',
        isDirty: false,
        isIsolatedWorktree: false,
        cleanup: async () => {},
      },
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
      delegationSubagentsOnly: true,
      delegationCandidates: [
        { id: 'builtin:coding/scout', role: 'coding/scout', description: 'Scout' },
        { id: 'builtin:coding/reviewer', role: 'coding/reviewer', description: 'Reviewer' },
      ],
      delegation: {
        delegateSubtask: async (input) => {
          activeCount += 1;
          peakActive = Math.max(peakActive, activeCount);
          const delayMs = input.task === 'slow-1' ? 90 : input.task === 'fast-2' ? 15 : 40;
          await new Promise((r) => setTimeout(r, delayMs));
          activeCount -= 1;
          finishOrder.push(input.task);
          if (input.task === 'throw-3') {
            throw new Error('simulated_child_crash');
          }
          return {
            ok: true,
            decision: 'approved',
            runId: `child_${input.task}`,
            status: 'succeeded',
            summary: `done:${input.task}`,
          };
        },
      },
    };

    const out = await adapter.execute(ctx);
    assert.equal(out.rawText, 'Parallel synthesis complete.');
    assert.match(delegateToolDesc, /concurrently|parallel/i, 'delegate_subtask schema advertises parallel fan-out');

    // True bounded parallelism: 4 concurrent workers for 6 runnable calls
    assert.equal(peakActive, 4, `expected peak concurrency of 4, got ${peakActive}`);
    assert.ok(finishOrder.indexOf('fast-2') < finishOrder.indexOf('slow-1'), 'fast-2 must finish before slow-1');

    // Tool messages returned in exact original tool_call_id order
    assert.deepEqual(
      turn2ToolMessages.map((m) => m.tool_call_id),
      ['c1', 'c2', 'c_bad', 'c3', 'c4', 'c5', 'c6', 'c7'],
    );
    const parsedById = Object.fromEntries(
      turn2ToolMessages.map((m) => [m.tool_call_id!, JSON.parse(m.content) as Record<string, unknown>]),
    );
    assert.equal(parsedById['c1']?.['summary'], 'done:slow-1');
    assert.equal(parsedById['c2']?.['summary'], 'done:fast-2');
    assert.equal(parsedById['c_bad']?.['error_code'], 'delegation_not_allowed');
    assert.equal(parsedById['c3']?.['error_code'], 'delegation_error');
    assert.equal(parsedById['c6']?.['summary'], 'done:mid-6');
    assert.equal(parsedById['c7']?.['error_code'], 'delegation_limit_reached');

    // Parallel batch observability events emitted
    const startEv = events.find((e) => e['type'] === 'delegation_parallel_batch_start');
    const endEv = events.find((e) => e['type'] === 'delegation_parallel_batch_end');
    assert.ok(startEv);
    assert.equal(startEv['count'], 6);
    assert.equal(startEv['maxConcurrency'], 4);
    assert.ok(endEv);
    assert.equal(endEv['succeeded'], 5);
    assert.equal(endEv['failedOrDenied'], 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
