import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPiSynthesisTraceSummary,
  extractPiToolResultText,
  PiToolLoopDetector,
  PiToolResultCollector,
  PiWorkerAdapter,
} from '../../dispatcher/adapters/pi-worker.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  InferenceBackend,
  RoleDefinition,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

test('extractPiToolResultText extracts from tool_execution_end and toolResult message_end and redacts secrets', () => {
  const fromEnd = extractPiToolResultText({
    type: 'tool_execution_end',
    toolCallId: 'call_1',
    toolName: 'read',
    result: {
      content: [{ type: 'text', text: '{"name":"kestreldock","version":"0.9.2"}\nAPI_KEY=sk-1234567890abcdef1234567890' }],
    },
  });
  assert.ok(fromEnd.includes('"name":"kestreldock"'));
  assert.ok(fromEnd.includes('"version":"0.9.2"'));
  assert.equal(fromEnd.includes('sk-1234567890abcdef1234567890'), false);

  const fromMsg = extractPiToolResultText({
    type: 'message_end',
    message: {
      role: 'toolResult',
      toolCallId: 'call_2',
      toolName: 'grep',
      content: [{ type: 'text', text: 'package.json:3: "version": "0.9.2"' }],
    },
  });
  assert.equal(fromMsg, 'package.json:3: "version": "0.9.2"');
});

test('PiToolResultCollector deduplicates by toolCallId and enforces per-entry and total char bounds', () => {
  const collector = new PiToolResultCollector({
    maxEntries: 3,
    maxSingleChars: 40,
    maxTotalChars: 140,
  });

  const first = collector.record({
    turn: 1,
    toolCallId: 'call_dup',
    toolName: 'read',
    args: { path: 'package.json' },
    text: 'A'.repeat(100),
  });
  assert.equal(first, true);

  // Duplicate toolCallId is ignored
  const dup = collector.record({
    turn: 1,
    toolCallId: 'call_dup',
    toolName: 'read',
    args: { path: 'package.json' },
    text: 'should be ignored',
  });
  assert.equal(dup, false);
  assert.equal(collector.getEntries().length, 1);
  assert.ok(collector.getEntries()[0]!.includes('… [truncated]'));

  // Second entry fits within total budget, third should hit totalChars cap
  collector.record({ turn: 2, toolCallId: 'call_2', toolName: 'grep', text: 'B'.repeat(40) });
  const third = collector.record({ turn: 3, toolCallId: 'call_3', toolName: 'read', text: 'C'.repeat(40) });
  assert.equal(third, false);
  assert.ok(collector.getEntries().length <= 2);
});

test('PiToolLoopDetector catches exact consecutive duplicate tool calls and same-target inspection thrashing', () => {
  // 1. Exact duplicate streak (default 3)
  const exactDetector = new PiToolLoopDetector();
  assert.equal(exactDetector.recordToolCall('read', { path: 'package.json', limit: 20 }).tripped, false);
  assert.equal(exactDetector.recordToolCall('read', { limit: 20, path: 'package.json' }).tripped, false);
  const exactHit = exactDetector.recordToolCall('read', { path: 'package.json', limit: 20 });
  assert.equal(exactHit.tripped, true);
  assert.equal(exactHit.reason, 'exact_duplicate_tool_loop');
  assert.equal(exactHit.count, 3);

  // 2. Same-target inspection thrashing (e.g. read/grep alternating on package.json)
  const targetDetector = new PiToolLoopDetector();
  assert.equal(targetDetector.recordToolCall('read', { path: 'package.json', limit: 20 }).tripped, false);
  assert.equal(targetDetector.recordToolCall('read', { path: 'package.json', offset: 21 }).tripped, false);
  assert.equal(targetDetector.recordToolCall('grep', { path: 'package.json', pattern: 'version' }).tripped, false);
  const targetHit = targetDetector.recordToolCall('grep', { path: 'package.json', pattern: 'name' });
  assert.equal(targetHit.tripped, true);
  assert.equal(targetHit.reason, 'same_target_inspection_loop');
  assert.equal(targetHit.signature, 'inspect:package.json');
  assert.equal(targetHit.count, 4);

  // 3. Assistant text or switching files resets streak
  const resetDetector = new PiToolLoopDetector();
  resetDetector.recordToolCall('read', { path: 'a.ts' });
  resetDetector.recordToolCall('read', { path: 'a.ts' });
  resetDetector.recordAssistantText();
  assert.equal(resetDetector.recordToolCall('read', { path: 'a.ts' }).tripped, false);
});

test('buildPiSynthesisTraceSummary includes bounded Observed tool results even when assistant snippets are empty', () => {
  const summary = buildPiSynthesisTraceSummary({
    task: 'Read package.json',
    workdir: '/repo',
    toolCalls: 4,
    observedTools: ['turn 1: read {"path":"package.json"}'],
    toolResults: ['[turn 1] read({"path":"package.json"}):\n{"name":"kestreldock","version":"0.9.2"}'],
    collectedSnippets: [],
  });
  assert.ok(summary.includes('Observed tool results (bounded):'));
  assert.ok(summary.includes('"name":"kestreldock"'));
  assert.ok(summary.includes('"version":"0.9.2"'));
});

test('PiWorkerAdapter aborts repetitive tool loop early and injects bounded tool results into graceful synthesis', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-loop-'));
  const runsDir = path.join(tmpDir, 'runs');
  const runDir = path.join(runsDir, 'run_pi_loop_test');
  const workdir = path.join(tmpDir, 'work');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(workdir, { recursive: true });

  // Fake pi binary that loops read/grep on package.json without emitting assistant text
  const fakePiPath = path.join(tmpDir, 'fake-pi.mjs');
  const argvCapturePath = path.join(tmpDir, 'argv.json');
  fs.writeFileSync(
    fakePiPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argvCapturePath)}, JSON.stringify(process.argv));
const lines = [
  JSON.stringify({ type: 'turn_start' }),
  JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'package.json', limit: 20 } }),
  JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: { content: [{ type: 'text', text: '{"name":"kestreldock","version":"0.9.2"}' }] } }),
  JSON.stringify({ type: 'turn_start' }),
  JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'package.json', offset: 21 } }),
  JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c2', toolName: 'read', result: { content: [{ type: 'text', text: 'more lines...' }] } }),
  JSON.stringify({ type: 'turn_start' }),
  JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c3', toolName: 'grep', args: { path: 'package.json', pattern: 'name' } }),
  JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c3', toolName: 'grep', result: { content: [{ type: 'text', text: 'package.json:2: "name": "kestreldock"' }] } }),
  JSON.stringify({ type: 'turn_start' }),
  JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c4', toolName: 'grep', args: { path: 'package.json', pattern: 'version' } }),
  JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c4', toolName: 'grep', result: { content: [{ type: 'text', text: 'package.json:3: "version": "0.9.2"' }] } }),
];
for (const l of lines) process.stdout.write(l + '\\n');
setTimeout(() => process.exit(0), 1500);
`,
    { mode: 0o755 },
  );

  let capturedSynthesisPrompt = '';
  const mockBackend: InferenceBackend = {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:18080/v1',
    apiKey: 'local',
    isLocal: true,
    capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:18080/v1',
      latencyMs: 1,
      models: ['mock-model'],
    }),
    chatCompletion: async (req) => {
      capturedSynthesisPrompt = req.messages.map((m) => m.content).join('\n');
      return {
        model: 'mock-model',
        content: '{"summary":"kestreldock version is 0.9.2","findings":[],"dependencies":[],"open_questions":[]}',
        usage: { promptTokens: 120, completionTokens: 30, totalTokens: 150, cachedTokens: 0, reasoningTokens: 0 },
        finishReason: 'stop',
      };
    },
  };

  const stateStore = new StateStore(path.join(tmpDir, 'state.sqlite'), runsDir);
  const events: Array<Record<string, unknown>> = [];
  const role: RoleDefinition = {
    id: 'coding/scout',
    group: 'coding',
    name: 'scout',
    description: 'Scout',
    source: 'builtin',
    groupEnabled: true,
    enabled: true,
    adapter: 'pi_worker',
    capability: 'coding_fast',
    data_policy: 'local_only',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'SOUL.md',
    soulContent: '# Scout',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['read', 'grep'],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    write_access: 'none',
    permission_tier: 'read',
    allow_nested_subagents: false,
    idempotent: true,
    max_retries: 0,
    timeout_seconds: 30,
    max_turns: 14,
    result_schema: 'schemas/scout-result.json',
    configHash: 'test-hash',
  };

  const ctx: WorkerExecutionContext = {
    runId: 'run_pi_loop_test',
    role,
    request: { role: 'coding/scout', task: 'Read package.json and report name and version.' },
    workspace: {
      workdir,
      sourcePath: workdir,
      baseRevision: 'HEAD',
      isDirty: false,
      isIsolatedWorktree: false,
      cleanup: async () => {},
    },
    runDir,
    artifactsDir: path.join(runDir, 'artifacts'),
    structuredOutputMode: 'extract_markdown',
    timeoutMs: 30_000,
    backend: mockBackend,
    capability: {
      capability: 'coding_fast',
      adapter: null,
      backend: 'local_primary',
      model_id: 'mock-model',
      reasoning_mode: 'off',
      max_context_tokens: 8192,
      max_output_tokens: 1024,
    },
    resultSchema: { type: 'object' },
    prePipelineArtifacts: [],
    prePipelineSummaryText: '',
    assembledContextText: 'PERSONA_MEMORY_MARKER_Lagoon42',
    platform: {
      ...createGenericPlatformProvider(),
      sandbox: {
        ...createGenericPlatformProvider().sandbox,
        wrapCommand: async (cmd, args, opts) => {
          const cleanEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (typeof v === 'string') cleanEnv[k] = v;
          }
          if (opts.env) Object.assign(cleanEnv, opts.env);
          return {
            command: cmd,
            args,
            env: cleanEnv,
            sandboxed: false,
            sandboxType: 'test_passthrough',
          };
        },
      },
    },
    signal: new AbortController().signal,
    onEvent: (ev) => events.push(ev),
    onPid: () => {},
  };

  try {
    const adapter = new PiWorkerAdapter(stateStore, { piBinary: fakePiPath, gracefulKillMs: 200 });
    const out = await adapter.execute(ctx);

    assert.ok(events.some((e) => e['type'] === 'pi_tool_loop_detected'), 'should emit pi_tool_loop_detected');
    assert.ok(events.some((e) => e['type'] === 'pi_tool_loop_synthesized'), 'should emit pi_tool_loop_synthesized');
    assert.ok(capturedSynthesisPrompt.includes('Observed tool results (bounded):'));
    assert.ok(capturedSynthesisPrompt.includes('"name":"kestreldock"'));
    assert.ok(capturedSynthesisPrompt.includes('"version":"0.9.2"'));
    const capturedArgv = JSON.parse(fs.readFileSync(argvCapturePath, 'utf8')) as string[];
    const promptIndex = capturedArgv.indexOf('-p');
    const primaryPrompt = promptIndex >= 0 ? capturedArgv[promptIndex + 1] ?? '' : '';
    const marker = 'PERSONA_MEMORY_MARKER_Lagoon42';
    assert.equal(primaryPrompt.split(marker).length - 1, 1, 'primary -p prompt must include assembled context once');
    assert.equal(capturedSynthesisPrompt.split(marker).length - 1, 1, 'synthesis prompt must include assembled context once');
    assert.ok(out.rawText.includes('0.9.2'));
    assert.ok((out.metrics.turns ?? 0) < role.max_turns, 'should abort before hitting max_turns (14)');
  } finally {
    stateStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
