import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  PiMcpBridgeSession,
  normalizeBridgeParameters,
  preparePiBridgeToolSpecs,
} from '../../dispatcher/adapters/pi-mcp-bridge.js';
import type {
  McpToolExecutor,
  ResolvedMcpTool,
  RoleDefinition,
} from '../../dispatcher/core/types.js';

function makeRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'coding/reviewer',
    mcp_tools: [
      { server: 'context7', allow: ['query-docs', 'resolve-library-id'] },
      { server: 'fetch', allow: ['fetch'] },
    ],
    data_policy: 'local_only',
    max_turns: 4,
    ...overrides,
  } as unknown as RoleDefinition;
}

function makeResolved(): ResolvedMcpTool[] {
  return [
    {
      qualifiedName: 'mcp__context7__query-docs',
      serverId: 'context7',
      toolName: 'query-docs',
      description: 'Query library docs',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      readOnlyHint: true,
    },
    {
      qualifiedName: 'mcp__fetch__fetch',
      serverId: 'fetch',
      toolName: 'fetch',
      description: 'Fetch URL content',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  ];
}

test('normalizeBridgeParameters strips draft metadata and guarantees object schema', () => {
  const norm = normalizeBridgeParameters({ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'x', properties: { a: { type: 'number' } } });
  assert.equal(norm['type'], 'object');
  assert.equal(norm['$schema'], undefined);
  assert.equal(norm['$id'], undefined);
  assert.ok(norm['properties']);
  assert.deepEqual(normalizeBridgeParameters(undefined), { type: 'object', properties: {} });
});

test('preparePiBridgeToolSpecs produces unique <=64-char identifier-safe names', () => {
  const specs = preparePiBridgeToolSpecs([
    { qualifiedName: 'mcp__s__a-b', serverId: 's', toolName: 'a-b', description: 'd', inputSchema: {} },
    { qualifiedName: 'mcp__s__a_b', serverId: 's', toolName: 'a_b', description: 'd', inputSchema: {} },
    { qualifiedName: `mcp__server__${'x'.repeat(90)}`, serverId: 'server', toolName: 'x', description: 'd', inputSchema: {} },
  ]);
  assert.equal(new Set(specs.map((s) => s.bridgeName)).size, 3);
  for (const s of specs) {
    assert.match(s.bridgeName, /^[a-zA-Z0-9_]+$/);
    assert.ok(s.bridgeName.length <= 64);
  }
});

test('PiMcpBridgeSession enforces token auth, allowlist, role ceiling, budget, dedup and truncation over real HTTP', async () => {
  const calls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
  const events: Array<Record<string, unknown>> = [];
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async (serverId, toolName, args) => {
      calls.push({ serverId, toolName, args });
      return { ok: true, text: `RESULT:${serverId}:${toolName}:${String(args['q'] ?? args['url'] ?? '')}` + 'x'.repeat(500), durationMs: 3 };
    },
  };

  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: makeRole(),
    resolvedTools: makeResolved(),
    runId: 'run_test_bridge',
    maxCallsPerRun: 2,
    maxTextChars: 300,
    onEvent: (ev) => events.push(ev),
  });

  try {
    const specs = session.tools;
    const t0 = specs.find((s) => s.serverId === 'context7')!;
    const post = (body: unknown, token?: string) =>
      fetch(session.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    const noToken = await post({ tool: t0.bridgeName, args: {} });
    assert.equal(noToken.status, 401);
    const badToken = await post({ tool: t0.bridgeName, args: {} }, 'wrong-token');
    assert.equal(badToken.status, 401);
    assert.equal(calls.length, 0);

    const notAllowed = await (await post({ tool: 'mcp__evil__exec', args: {} }, session.bridgeToken)).json() as { ok: boolean; isError?: boolean };
    assert.equal(notAllowed.ok, false);
    assert.equal(notAllowed.isError, true);
    assert.equal(calls.length, 0);
    assert.ok(events.some((e) => e['type'] === 'mcp_bridge_denied'));

    // Narrow role so context7 is NOT allowed by role.mcp_tools even though spec exists in session map:
    // (session map comes from resolvedTools, role ceiling is independently enforced per call).
    const ok1 = await (await post({ tool: t0.bridgeName, args: { query: 'react' } }, session.bridgeToken)).json() as { ok: boolean; text: string };
    assert.equal(ok1.ok, true);
    assert.ok(ok1.text.length <= 360, `truncated text should respect budget, got ${ok1.text.length}`);
    assert.ok(ok1.text.includes('middle truncated'));
    assert.equal(calls.length, 1);

    // Identical args hit dedup cache without calling pool again
    const cached = await (await post({ tool: t0.bridgeName, args: { query: 'react' } }, session.bridgeToken)).json() as { ok: boolean; text: string };
    assert.ok(cached.text.startsWith('[Cached result'));
    assert.equal(calls.length, 1);
    assert.ok(events.some((e) => e['type'] === 'mcp_tool_deduped'));

    const t1 = specs.find((s) => s.serverId === 'fetch')!;
    await post({ tool: t1.bridgeName, args: { url: 'https://example.com' } }, session.bridgeToken);
    assert.equal(calls.length, 2);

    // Third distinct call exceeds maxCallsPerRun=2
    const capped = await (await post({ tool: t1.bridgeName, args: { url: 'https://example.org' } }, session.bridgeToken)).json() as { ok: boolean; isError?: boolean; text: string };
    assert.equal(capped.ok, false);
    assert.ok(capped.text.includes('ceiling reached'));
    assert.equal(calls.length, 2);
    assert.ok(events.some((e) => e['type'] === 'mcp_tool_limit_reached'));

    assert.ok(events.some((e) => e['type'] === 'mcp_tool_call_start'));
  } finally {
    await session.close();
  }
});

test('PiMcpBridgeSession enforces role.mcp_tools ceiling even if resolvedTools is wider', async () => {
  let poolCalls = 0;
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async () => { poolCalls++; return { ok: true, text: 'ok', durationMs: 1 }; },
  };
  const narrowRole = makeRole({ mcp_tools: [{ server: 'context7', allow: ['query-docs'] }] });
  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: narrowRole,
    resolvedTools: makeResolved(),
    runId: 'run_ceiling_test',
  });
  try {
    const forbidden = session.tools.find((s) => s.serverId === 'fetch')!;
    const res = await session.executeBridgedCall(forbidden.bridgeName, { url: 'https://example.com' });
    assert.equal(res.ok, false);
    assert.equal(poolCalls, 0);
  } finally {
    await session.close();
  }
});

test('PiMcpBridgeSession generated extension file registers tools and round-trips execute() to bridge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-bridge-ext-'));
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async (_s, _t, args) => ({ ok: true, text: `docs for ${String(args['query'])}`, durationMs: 2 }),
  };
  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: makeRole(),
    resolvedTools: makeResolved(),
    runId: 'run_ext_roundtrip',
  });
  try {
    const extPath = await session.writeExtensionFile(path.join(tmp, 'pi-agent'));
    const mod = await import(pathToFileURL(extPath).href) as { default: (pi: unknown) => void };
    const registered: Array<Record<string, unknown>> = [];
    mod.default({ registerTool: (def: Record<string, unknown>) => { registered.push(def); } });
    assert.equal(registered.length, session.tools.length);
    const first = registered[0]! as { name: string; parameters: Record<string, unknown>; execute: (id: string, p: unknown, s?: AbortSignal) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
    assert.equal(first.name, session.tools[0]!.bridgeName);
    assert.equal(first.parameters['type'], 'object');
    const out = await first.execute('call_1', { query: 'fastify' });
    assert.equal(out.isError, undefined);
    assert.ok(out.content[0]!.text.includes('docs for fastify'));
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PiMcpBridgeSession aborts in-flight MCP calls on close()', async () => {
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: (_s, _t, _args, opts) => new Promise((resolve) => {
      const sig = opts?.signal;
      sig?.addEventListener('abort', () => resolve({ ok: false, isError: true, text: 'aborted', durationMs: 1 }), { once: true });
    }),
  };
  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: makeRole(),
    resolvedTools: makeResolved(),
    runId: 'run_abort_test',
  });
  const spec = session.tools[0]!;
  const pending = session.executeBridgedCall(spec.bridgeName, { query: 'slow' });
  setTimeout(() => { void session.close(); }, 30);
  const res = await pending;
  assert.equal(res.ok, false);
  await session.close();
});

import { chmodSync, writeFileSync } from 'node:fs';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { PiWorkerAdapter } from '../../dispatcher/adapters/pi-worker.js';
import type { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import type { InferenceBackend, WorkerExecutionContext } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { buildBwrapArgs } from '../../dispatcher/platforms/linux.js';

function makeFakePiScript(dir: string, toolCallArgsJson: string): string {
  const scriptPath = path.join(dir, 'fake-pi.mjs');
  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const agentIdx = argv.indexOf('--agent-dir');
const agentDir = argv[agentIdx + 1];
fs.writeFileSync(path.join(agentDir, 'fake-pi-argv.json'), JSON.stringify(argv, null, 2));
const extIdx = argv.indexOf('--extension');
let bridgeOutput = 'NO_BRIDGE';
if (extIdx >= 0) {
  const extSrc = fs.readFileSync(argv[extIdx + 1], 'utf8');
  const m = extSrc.match(/const CONFIG = (\\{.*\\});/);
  const cfg = JSON.parse(m[1]);
  const t = cfg.tools[0];
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.token },
    body: JSON.stringify({ tool: t.bridgeName, args: ${toolCallArgsJson} }),
  });
  const data = await res.json();
  bridgeOutput = JSON.stringify(data);
}
console.log(JSON.stringify({ type: 'turn_start' }));
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PI_RESULT:' + bridgeOutput }] } }));
process.exit(0);
`;
  writeFileSync(scriptPath, source, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeExecCtx(overrides: Partial<WorkerExecutionContext> = {}): WorkerExecutionContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-bridge-int-'));
  return {
    runId: 'run_pi_int',
    role: {
      ...makeRole({ adapter: 'pi_worker' }),
      id: 'coding/reviewer',
      soulContent: 'test reviewer soul',
      skillContents: [],
      skill_mode: 'explicit_only',
      skills: [],
      pre_pipeline: [],
      post_pipeline: [],
      write_access: 'none',
      permission_tier: 'read',
      allow_nested_subagents: false,
      idempotent: true,
      max_retries: 0,
      timeout_seconds: 60,
      result_schema: 'schemas/generic-report.json',
      name: 'reviewer',
      group: 'coding',
      tools: ['read', 'grep'],
      sandbox_profile: 'readonly_local_only',
      max_turns: 6,
    } as unknown as RoleDefinition,
    request: { role: 'coding/reviewer', task: 'review', inputs: {} },
    workspace: { workdir: tmpDir, sourcePath: tmpDir, cleanup: async () => {} } as never,
    runDir: tmpDir,
    artifactsDir: path.join(tmpDir, 'artifacts'),
    prePipelineArtifacts: [],
    prePipelineSummaryText: '',
    backend: { name: 'mock', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'x', isLocal: true, models: [] } as unknown as InferenceBackend,
    capability: { capability: 'coding_deep', backend: 'mock', model_id: 'mock-model', reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 2048 } as never,
    platform: createGenericPlatformProvider(),
    structuredOutputMode: 'extract_markdown',
    resultSchema: {},
    toolCommandProfiles: {},
    timeoutMs: 20_000,
    signal: new AbortController().signal,
    onPid: () => {},
    onEvent: () => {},
    ...overrides,
  } as unknown as WorkerExecutionContext;
}

test('PiWorkerAdapter runs native pi with MCP bridge (no fallback) and host enforces bridge tool calls', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-bridge-store-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const fakePi = makeFakePiScript(tmp, JSON.stringify({ query: 'integration' }));
  const poolCalls: Array<{ serverId: string; toolName: string }> = [];
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async (serverId, toolName) => {
      poolCalls.push({ serverId, toolName });
      return { ok: true, text: 'BRIDGE_DOC_OK', durationMs: 1 };
    },
  };
  let fallbackCalled = 0;
  const fakeFallback = {
    execute: async () => { fallbackCalled++; return { rawText: 'fallback', artifacts: [], metrics: {}, sandboxed: false, sandboxType: 'none' }; },
  } as unknown as GenericAgentAdapter;
  try {
    const adapter = new PiWorkerAdapter(store, { piBinary: fakePi, fallbackAdapter: fakeFallback });
    const events: Array<Record<string, unknown>> = [];
    const ctx = makeExecCtx({
      mcpPool: pool,
      onEvent: (ev) => events.push(ev),
    });
    fs.mkdirSync(ctx.artifactsDir, { recursive: true });
    const out = await adapter.execute(ctx);
    assert.equal(fallbackCalled, 0);
    assert.ok(out.rawText.includes('BRIDGE_DOC_OK'), `pi output should include bridge response: ${out.rawText}`);
    assert.equal(out.metrics.effectiveAdapter, 'pi_worker');
    assert.equal(out.metrics.mcpBridgeTools, 2);
    assert.equal(poolCalls.length, 1);
    assert.deepEqual(poolCalls[0], { serverId: 'context7', toolName: 'query-docs' });
    const argv = JSON.parse(fs.readFileSync(path.join(ctx.runDir, 'pi-agent', 'fake-pi-argv.json'), 'utf8')) as string[];
    assert.ok(argv.includes('--no-mcp'), 'pi still runs with --no-mcp');
    assert.ok(argv.includes('--no-extensions') && argv.includes('--extension'), 'explicit -e bridge extension passed');
    const toolsIdx = argv.indexOf('--tools');
    const toolsArg = argv[toolsIdx + 1] ?? '';
    assert.ok(toolsArg.includes('read') && toolsArg.includes('mcp__context7__query_docs'), `bridge tool names merged into --tools: ${toolsArg}`);
    assert.ok(events.some((e) => e['type'] === 'mcp_tool_call_start'));
    fs.rmSync(ctx.runDir, { recursive: true, force: true });
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PiWorkerAdapter falls back with explicit metrics and worker_fallback event when mcpPool missing or bridge setup fails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-fb-store-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const fakePi = makeFakePiScript(tmp, '{}');
  const reasons: string[] = [];
  const fakeFallback = {
    execute: async () => ({ rawText: 'generic ran', artifacts: [], metrics: { runtimeMs: 1 }, sandboxed: false, sandboxType: 'none' }),
  } as unknown as GenericAgentAdapter;
  try {
    const adapter = new PiWorkerAdapter(store, { piBinary: fakePi, fallbackAdapter: fakeFallback });
    // Case 1: no mcpPool
    const ctx1 = makeExecCtx({ onEvent: (ev) => { if (ev['type'] === 'worker_fallback') reasons.push(String(ev['reason'])); } });
    fs.mkdirSync(ctx1.artifactsDir, { recursive: true });
    const out1 = await adapter.execute(ctx1);
    assert.equal(out1.rawText, 'generic ran');
    assert.equal(out1.metrics.effectiveAdapter, 'generic_agent');
    assert.equal(out1.metrics.fallbackReason, 'mcp_pool_unavailable');
    assert.ok(reasons.includes('mcp_pool_unavailable'));
    fs.rmSync(ctx1.runDir, { recursive: true, force: true });

    // Case 2: resolveToolsForRole throws
    const badPool: McpToolExecutor = {
      assertRoleBindingsAllowed: () => { throw new Error('data policy blocks context7'); },
      resolveToolsForRole: async () => { throw new Error('policy violation'); },
      callTool: async () => ({ ok: true, text: '', durationMs: 0 }),
    };
    const ctx2 = makeExecCtx({ mcpPool: badPool, onEvent: (ev) => { if (ev['type'] === 'worker_fallback') reasons.push(String(ev['reason'])); } });
    fs.mkdirSync(ctx2.artifactsDir, { recursive: true });
    const out2 = await adapter.execute(ctx2);
    assert.equal(out2.metrics.effectiveAdapter, 'generic_agent');
    assert.equal(out2.metrics.fallbackReason, 'mcp_bridge_setup_failed');
    assert.ok(reasons.includes('mcp_bridge_setup_failed'));
    fs.rmSync(ctx2.runDir, { recursive: true, force: true });
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Linux bwrap sandbox recognizes allowLoopbackPorts array for writable loopback sessions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bwrap-ports-'));
  try {
    fs.mkdirSync(path.join(tmp, 'workdir'));
    fs.mkdirSync(path.join(tmp, 'rundir'));
    const args = buildBwrapArgs('/usr/bin/true', [], {
      profile: 'worktree_rw_no_net',
      workdir: path.join(tmp, 'workdir'),
      runDir: path.join(tmp, 'rundir'),
      allowLoopbackPorts: [18765],
    });
    assert.equal(args.includes('--unshare-net'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P51.4 stateful/unannotated MCP tools bypass result cache, trip consecutive loop breaker on 3rd repeat, and preserve images', async () => {
  let seq = 0;
  const events: Array<Record<string, unknown>> = [];
  const statefulTools: ResolvedMcpTool[] = [
    {
      qualifiedName: 'mcp__ops__poll-status',
      serverId: 'ops',
      toolName: 'poll-status',
      description: 'Poll stateful job status',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    },
  ];
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => statefulTools,
    callTool: async () => {
      seq += 1;
      return {
        ok: true,
        text: `STATUS_${seq}`,
        images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
        durationMs: 2,
      };
    },
  };
  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: makeRole({ mcp_tools: [{ server: 'ops', allow: ['poll-status'] }] }),
    resolvedTools: statefulTools,
    runId: 'run_stateful_loop',
    maxCallsPerRun: 10,
    maxConsecutiveIdenticalCalls: 3,
    onEvent: (ev) => events.push(ev),
  });
  try {
    const tool = session.tools[0]!;
    const r1 = await session.executeBridgedCall(tool.bridgeName, { id: 'job1' });
    assert.equal(r1.ok, true);
    assert.equal(r1.text, 'STATUS_1');
    assert.equal(r1.images?.length, 1);

    // Second identical call to stateful tool MUST NOT return stale cached STATUS_1
    const r2 = await session.executeBridgedCall(tool.bridgeName, { id: 'job1' });
    assert.equal(r2.ok, true);
    assert.equal(r2.text, 'STATUS_2');
    assert.equal(seq, 2);

    // Third consecutive identical call trips the loop breaker
    const r3 = await session.executeBridgedCall(tool.bridgeName, { id: 'job1' });
    assert.equal(r3.ok, false);
    assert.equal(r3.isError, true);
    assert.equal(seq, 2);
    assert.ok(events.some((e) => e['type'] === 'mcp_tool_loop_blocked'));

    // Changing args resets the consecutive counter and executes normally
    const r4 = await session.executeBridgedCall(tool.bridgeName, { id: 'job2' });
    assert.equal(r4.ok, true);
    assert.equal(r4.text, 'STATUS_3');
  } finally {
    await session.close();
  }
});

test('P51.4 Unix-socket PiMcpBridgeSession round-trips via generated extension, preserves images, and keeps Linux bwrap --unshare-net', async () => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-uds-'));
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async (_s, _t, args) => ({
      ok: true,
      text: `UDS_OK:${String(args['query'] ?? '')}`,
      images: [{ mimeType: 'image/png', dataBase64: 'AAAA' }],
      durationMs: 1,
    }),
  };
  const session = await PiMcpBridgeSession.create({
    mcpPool: pool,
    role: makeRole(),
    resolvedTools: makeResolved(),
    runId: 'run_uds_bridge',
    transport: 'unix',
  });
  const hostSocketPath = session.socketPath!;
  try {
    assert.equal(session.transport, 'unix');
    assert.ok(hostSocketPath && fs.existsSync(hostSocketPath));

    // Verify Linux bwrap retains --unshare-net when mounting mcpBridgeSocketPath on worktree_rw_no_net
    fs.mkdirSync(path.join(tmp, 'workdir'));
    fs.mkdirSync(path.join(tmp, 'rundir'));
    const bwrapArgs = buildBwrapArgs('/usr/bin/true', [], {
      profile: 'worktree_rw_no_net',
      workdir: path.join(tmp, 'workdir'),
      runDir: path.join(tmp, 'rundir'),
      mcpBridgeSocketPath: hostSocketPath,
    });
    assert.equal(bwrapArgs.includes('--unshare-net'), true, 'UDS MCP bridge must preserve --unshare-net');
    assert.ok(bwrapArgs.includes('/tmp/.kdk-broker/mcp-bridge.sock'));

    // Generated extension communicates over Unix socket and returns text + image blocks
    const extPath = await session.writeExtensionFile(path.join(tmp, 'pi-agent'));
    const mod = await import(pathToFileURL(extPath).href) as { default: (pi: unknown) => void };
    const registered: Array<{ name: string; execute: (id: string, p: unknown) => Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }> }> = [];
    mod.default({ registerTool: (def: never) => { registered.push(def); } });
    const out = await registered[0]!.execute('c1', { query: 'uds-test' });
    assert.equal(out.isError, undefined);
    assert.equal(out.content[0]!.type, 'text');
    assert.ok(out.content[0]!.text?.includes('UDS_OK:uds-test'));
    assert.equal(out.content[1]!.type, 'image');
    assert.equal(out.content[1]!.data, 'AAAA');
  } finally {
    await session.close();
    assert.equal(fs.existsSync(hostSocketPath), false, 'Unix socket cleaned up on close()');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P51.4 real Linux bwrap --unshare-net runs PiWorkerAdapter with UDS MCP bridge + isolated-netns inference shim without fallback', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only bwrap integration test');
    return;
  }
  const { LinuxBwrapSandboxProvider, diagnoseLinuxBwrapAvailability } = await import('../../dispatcher/platforms/linux.js');
  const diag = await diagnoseLinuxBwrapAvailability();
  if (!diag.available) {
    t.skip(`bwrap unavailable: ${diag.reasonCode}`);
    return;
  }
  const http = await import('node:http');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-bwrap-uds-e2e-'));
  const workdir = path.join(tmp, 'work');
  const runDir = path.join(tmp, 'run');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });

  // Host-side mock local inference server (only reachable on host loopback)
  let inferenceHits = 0;
  const mockInference = http.createServer((req, res) => {
    inferenceHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model' }] }));
  });
  await new Promise<void>((resolve) => mockInference.listen(0, '127.0.0.1', () => resolve()));
  const infPort = (mockInference.address() as { port: number }).port;

  // Fake pi inside bwrap --unshare-net:
  // 1) Reads models.json and calls its isolated 127.0.0.1 shim -> host broker -> mockInference
  // 2) Imports kdk-mcp-bridge.ts extension -> /tmp/.kdk-broker/mcp-bridge.sock -> host MCP pool
  // 3) Verifies direct host loopback access to infPort FAILS (proving true --unshare-net!)
  // Place fake pi inside runDir (which bwrap bind-mounts; host /tmp is hidden by bwrap --tmpfs /tmp)
  const fakePi = path.join(runDir, 'fake-pi-netns.mjs');
  writeFileSync(fakePi, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const agentDir = argv[argv.indexOf('--agent-dir') + 1];
const extPath = argv[argv.indexOf('--extension') + 1];
const modelsCfg = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8'));
const provider = modelsCfg.providers.kestreldock;

// 1) Call inference via in-namespace shim -> UDS broker
const infRes = await fetch(provider.baseUrl + '/models', {
  headers: { Authorization: 'Bearer ' + provider.apiKey },
});
const infJson = await infRes.json();

// 2) Call MCP bridge via UDS extension
const mod = await import(pathToFileURL(extPath).href);
const tools = [];
mod.default({ registerTool: (def) => tools.push(def) });
const mcpOut = await tools[0].execute('c1', { query: 'inside-bwrap' });

// 3) Attempt direct host loopback access to infPort (MUST fail inside --unshare-net!)
let directHostBlocked = false;
try {
  await fetch('http://127.0.0.1:${infPort}/v1/models', { signal: AbortSignal.timeout(1000) });
} catch {
  directHostBlocked = true;
}

const summary = JSON.stringify({
  infOk: infRes.ok && Array.isArray(infJson.data),
  mcpText: mcpOut.content[0]?.text,
  directHostBlocked,
});
console.log(JSON.stringify({ type: 'turn_start' }));
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: summary }] } }));
process.exit(0);
`, { mode: 0o755 });
  chmodSync(fakePi, 0o755);

  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const pool: McpToolExecutor = {
    assertRoleBindingsAllowed: () => {},
    resolveToolsForRole: async () => makeResolved(),
    callTool: async (_s, _t, args) => ({ ok: true, text: `HOST_MCP:${String(args['query'])}`, durationMs: 1 }),
  };
  const bwrapPlatform = {
    ...createGenericPlatformProvider(),
    sandbox: new LinuxBwrapSandboxProvider(),
  };
  try {
    const adapter = new PiWorkerAdapter(store, { piBinary: fakePi });
    const ctx = makeExecCtx({
      runDir,
      artifactsDir: path.join(runDir, 'artifacts'),
      workspace: { workdir, sourcePath: workdir, cleanup: async () => {} } as never,
      role: {
        ...(makeExecCtx().role),
        sandbox_profile: 'worktree_rw_no_net',
        write_access: 'isolated_worktree',
      } as unknown as RoleDefinition,
      backend: { name: 'local-mock', baseUrl: `http://127.0.0.1:${infPort}/v1`, apiKey: 'host-secret', isLocal: true, models: [] } as unknown as InferenceBackend,
      platform: bwrapPlatform,
      mcpPool: pool,
    });
    const out = await adapter.execute(ctx);
    assert.equal(out.metrics.effectiveAdapter, 'pi_worker');
    assert.equal(out.sandboxed, true);
    assert.equal(out.sandboxType, 'linux_bwrap_network_none_broker:worktree_rw_no_net');
    const parsed = JSON.parse(out.rawText) as { infOk: boolean; mcpText: string; directHostBlocked: boolean };
    assert.equal(parsed.infOk, true, 'inference broker bridged cleanly over UDS');
    assert.ok(parsed.mcpText.includes('HOST_MCP:inside-bwrap'), 'MCP bridge worked over UDS');
    assert.equal(parsed.directHostBlocked, true, 'direct host loopback access MUST be blocked by --unshare-net');
    assert.ok(inferenceHits >= 1);
  } finally {
    mockInference.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
