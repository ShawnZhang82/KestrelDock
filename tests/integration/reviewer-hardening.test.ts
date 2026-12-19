import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { createDefaultAdapters } from '../../dispatcher/adapters/index.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER,
  extractMentionedDiffPaths,
  ResultSchemaValidator,
  validateWorkspaceGroundedPaths,
} from '../../dispatcher/core/schema-validator.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  CapabilityBinding,
  ChatCompletionRequest,
  InferenceBackend,
  PreparedWorkspace,
  RoleDefinition,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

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

function makeDeepCapability(): CapabilityBinding {
  return {
    capability: 'coding_deep',
    backend: 'local_primary',
    model_id: 'mock-qwen',
    adapter: null,
    reasoning_mode: 'medium',
    thinking_budget: 4096,
    max_context_tokens: 65536,
    max_output_tokens: 8192,
  };
}

function makeReviewerRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'coding/reviewer',
    group: 'coding',
    name: 'reviewer',
    description: 'test reviewer',
    enabled: true,
    groupEnabled: true,
    source: 'builtin',
    adapter: 'generic_agent',
    capability: 'coding_deep',
    data_policy: 'local_only',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'SOUL.md',
    soulContent: 'You are a reviewer.',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['read', 'grep', 'find', 'ls'],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    write_access: 'none',
    allow_nested_subagents: false,
    idempotent: true,
    max_retries: 0,
    timeout_seconds: 60,
    max_turns: 3,
    result_schema: 'schemas/reviewer-result.json',
    configHash: 'hash',
    ...overrides,
  };
}

function makeMockBackend(
  handler: (req: ChatCompletionRequest, callIndex: number) => Promise<{
    content: string;
    reasoningContent?: string;
    finishReason?: string | null;
    toolCalls?: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }>;
  }>,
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
      const out = await handler(req, calls);
      return {
        content: out.content,
        reasoningContent: out.reasoningContent,
        finishReason: out.finishReason ?? 'stop',
        toolCalls: out.toolCalls,
        model: req.model,
        usage: {
          promptTokens: 200,
          completionTokens: 50,
          cachedTokens: 100,
          reasoningTokens: out.reasoningContent ? 40 : 0,
          totalTokens: 250,
        },
      };
    },
  };
  return { backend, requests };
}

describe('Reviewer & Validator Hardening (anti-empty, anti-hallucination, forced synthesis)', () => {
  let tmpDir: string;
  let repoDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let store: StateStore | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-reviewer-harden-'));
    repoDir = path.join(tmpDir, 'sample-repo');
    await fsp.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fsp.writeFile(
      path.join(repoDir, 'src', 'real.ts'),
      'export function add(a: number, b: number) { return a + b; }\n',
      'utf8',
    );
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    store?.close();
    store = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('refuses schema extraction on empty or placeholder worker output without invoking extractor backend', async () => {
    const validator = new ResultSchemaValidator();
    const reviewerSchema = JSON.parse(
      await fsp.readFile(path.join(PROJECT_ROOT, 'schemas', 'reviewer-result.json'), 'utf8'),
    ) as Record<string, unknown>;

    let extractorCalls = 0;
    const { backend } = makeMockBackend(async () => {
      extractorCalls += 1;
      return {
        content: JSON.stringify({
          verdict: 'approve',
          summary: 'Fabricated template output',
          findings: [],
        }),
      };
    });
    const cap: CapabilityBinding = {
      capability: 'coding_fast',
      backend: 'local_primary',
      model_id: 'mock-qwen',
      adapter: null,
      reasoning_mode: 'off',
      max_context_tokens: 32768,
      max_output_tokens: 2048,
    };

    for (const emptyInput of ['', '   \n  ', EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER, '(empty worker output)']) {
      const outcome = await validator.validateOrExtract({
        roleName: 'reviewer',
        schema: reviewerSchema,
        rawText: emptyInput,
        extractorBackend: backend,
        extractorCapability: cap,
      });
      assert.equal(outcome.valid, false);
      assert.equal(outcome.usedExtractor, false);
      assert.ok(outcome.errors?.[0]?.includes('empty report'));
    }
    assert.equal(extractorCalls, 0, 'Extractor backend must never be called on empty worker output');
  });

  it('rejects hallucinated file paths in checked_files/findings while allowing real files and deleted diff paths', () => {
    const diffBundle = [
      'diff --git a/src/deleted-old.ts b/src/deleted-old.ts',
      'deleted file mode 100644',
      '--- a/src/deleted-old.ts',
      '+++ /dev/null',
    ].join('\n');
    const diffPaths = extractMentionedDiffPaths(diffBundle);
    assert.ok(diffPaths.has('src/deleted-old.ts'));

    // Valid: real file + deleted diff file
    const okErrors = validateWorkspaceGroundedPaths({
      workspacePath: repoDir,
      allowedExtraPaths: diffPaths,
      data: {
        verdict: 'approve',
        summary: 'All checked files exist or were deleted in diff.',
        findings: [
          { severity: 'low', path: 'src/deleted-old.ts', title: 'Removed', detail: 'd', recommendation: 'r' },
        ],
        checked_files: ['src/real.ts', 'src/deleted-old.ts'],
      },
    });
    assert.deepEqual(okErrors, []);

    // Invalid: hallucinated paths in findings, checked_files, and tester root_causes
    const badErrors = validateWorkspaceGroundedPaths({
      workspacePath: repoDir,
      allowedExtraPaths: diffPaths,
      data: {
        verdict: 'approve',
        summary: 'Hallucinated template',
        findings: [
          { severity: 'low', path: 'src/utils/helpers.ts', title: 'Fake', detail: 'd', recommendation: 'r' },
        ],
        checked_files: ['src/real.ts', 'src/components/Dashboard.tsx'],
        root_causes: [
          { path: 'src/nonexistent-root-cause.ts', explanation: 'Hallucinated tester cause' },
        ],
      },
    });
    assert.equal(badErrors.length, 3);
    assert.ok(badErrors.some((e) => e.includes('src/utils/helpers.ts')));
    assert.ok(badErrors.some((e) => e.includes('src/components/Dashboard.tsx')));
    assert.ok(badErrors.some((e) => e.includes('src/nonexistent-root-cause.ts')));
  });

  it('ignores descriptive prose in path fields while grounding concrete paths across coding roles', () => {
    const proseErrors = validateWorkspaceGroundedPaths({
      workspacePath: repoDir,
      data: {
        findings: [
          { path: 'validation/output-path checking module' },
          { path: 'path allowlist/schema' },
          { path: 'coding role handlers (scout, reviewer, tester)' },
          { path: 'src/ (fixture source directory)' },
        ],
      },
    });
    assert.deepEqual(proseErrors, []);

    // Scout/reviewer findings, reviewer checked_files, and tester root_causes
    // all share this grounding function and must still reject concrete fakes.
    const concretePathErrors = validateWorkspaceGroundedPaths({
      workspacePath: repoDir,
      data: {
        findings: [{ path: 'dispatcher/core/nonexistent-scout.ts' }],
        checked_files: ['dispatcher/core/nonexistent-reviewer.ts'],
        root_causes: [{ path: 'dispatcher/core/nonexistent-tester.ts' }],
        failed_tests: [{ file: 'dispatcher/core/nonexistent-test-file.ts' }],
      },
    });
    assert.equal(concretePathErrors.length, 4);
    assert.ok(concretePathErrors.some((e) => e.includes('nonexistent-scout.ts')));
    assert.ok(concretePathErrors.some((e) => e.includes('nonexistent-reviewer.ts')));
    assert.ok(concretePathErrors.some((e) => e.includes('nonexistent-tester.ts')));
    assert.ok(concretePathErrors.some((e) => e.includes('nonexistent-test-file.ts')));

    const escapeErrors = validateWorkspaceGroundedPaths({
      workspacePath: repoDir,
      data: { findings: [{ path: '../outside-workspace.ts' }] },
    });
    assert.equal(escapeErrors.length, 1);
    assert.ok(escapeErrors[0]?.includes('../outside-workspace.ts'));
  });

  it('disables tools and thinking on the final turn of GenericAgentAdapter to force synthesis', async () => {
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const adapter = new GenericAgentAdapter(store);
    const runId = 'run_forced_synth_test';
    const { runDir, artifactsDir } = store.ensureRunDirs(runId);

    const { backend, requests } = makeMockBackend(async (_req, callIdx) => {
      if (callIdx <= 2) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: `tc_${callIdx}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'src/real.ts' }) },
            },
          ],
        };
      }
      return {
        content: '## Final Review\nChecked `src/real.ts`; no defects found.',
        finishReason: 'stop',
      };
    });

    const out = await adapter.execute(
      {
        runId,
        role: makeReviewerRole({ max_turns: 3 }),
        request: { role: 'reviewer', task: 'Review src/real.ts' },
        workspace: makeWorkspace(repoDir),
        runDir,
        artifactsDir,
        prePipelineArtifacts: [],
        prePipelineSummaryText: '',
        backend,
        capability: makeDeepCapability(),
        platform: mockNormalPlatform(),
        structuredOutputMode: 'extract_markdown',
        resultSchema: {},
        toolCommandProfiles: {},
        timeoutMs: 60_000,
        signal: new AbortController().signal,
        onPid: () => {},
        onEvent: () => {},
      },
      { enableWorkspaceTools: true },
    );

    assert.equal(requests.length, 3);
    assert.ok(requests[0]?.tools && requests[0].tools.length > 0, 'Turn 1 should allow tools');
    assert.ok(requests[1]?.tools && requests[1].tools.length > 0, 'Turn 2 should allow tools');
    assert.equal(requests[2]?.tools, undefined, 'Final turn must disable tools');
    assert.equal(requests[2]?.reasoningMode, 'off', 'Final forced synthesis turn must disable thinking');
    assert.ok(out.rawText.includes('src/real.ts'));

    const workerLog = await fsp.readFile(path.join(runDir, 'worker.log'), 'utf8');
    assert.ok(workerLog.includes('forced_synthesis=true'));
  });

  it('recovers from empty reasoning-exhausted response with off-thinking synthesis and throws if still empty', async () => {
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const adapter = new GenericAgentAdapter(store);

    // Case A: reasoning exhausted -> automatic off-thinking retry succeeds
    const runA = 'run_reasoning_recover';
    const dirsA = store.ensureRunDirs(runA);
    const { backend: backendA, requests: reqsA } = makeMockBackend(async (_req, callIdx) => {
      if (callIdx === 1) {
        return { content: '', reasoningContent: 'long chain of thought...', finishReason: 'length' };
      }
      return { content: 'Recovered final report for src/real.ts.', finishReason: 'stop' };
    });

    const resA = await adapter.execute({
      runId: runA,
      role: makeReviewerRole({ tools: [], max_turns: 2 }),
      request: { role: 'reviewer', task: 'Review src/real.ts' },
      workspace: makeWorkspace(repoDir),
      runDir: dirsA.runDir,
      artifactsDir: dirsA.artifactsDir,
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: backendA,
      capability: makeDeepCapability(),
      platform: mockNormalPlatform(),
      structuredOutputMode: 'extract_markdown',
      resultSchema: {},
      toolCommandProfiles: {},
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: () => {},
    });

    assert.equal(reqsA.length, 2);
    assert.equal(reqsA[1]?.reasoningMode, 'off');
    assert.ok(resA.rawText.includes('Recovered final report'));
    const logA = await fsp.readFile(path.join(dirsA.runDir, 'worker.log'), 'utf8');
    assert.ok(logA.includes('[generic_agent] synth reason=empty_after_reasoning'));

    // Case B: still empty even after recovery -> throws explicit error instead of succeeding
    const runB = 'run_still_empty';
    const dirsB = store.ensureRunDirs(runB);
    const { backend: backendB } = makeMockBackend(async () => ({
      content: '   ',
      reasoningContent: 'exhausted again',
      finishReason: 'length',
    }));

    await assert.rejects(
      () =>
        adapter.execute({
          runId: runB,
          role: makeReviewerRole({ tools: [], max_turns: 2 }),
          request: { role: 'reviewer', task: 'Review src/real.ts' },
          workspace: makeWorkspace(repoDir),
          runDir: dirsB.runDir,
          artifactsDir: dirsB.artifactsDir,
          prePipelineArtifacts: [],
          prePipelineSummaryText: '',
          backend: backendB,
          capability: makeDeepCapability(),
          platform: mockNormalPlatform(),
          structuredOutputMode: 'extract_markdown',
          resultSchema: {},
          toolCommandProfiles: {},
          timeoutMs: 60_000,
          signal: new AbortController().signal,
          onPid: () => {},
          onEvent: () => {},
        }),
      /empty assistant response/i,
    );
  });

  it('fails coding/reviewer task end-to-end when model hallucinates nonexistent files, and ships hardened role/profile defaults', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'mac-m5max-128g-omlx' });
    assert.ok((baseCfg.capabilityBindings['coding_deep']?.max_output_tokens ?? 0) >= 8192);

    const localStore = new StateStore(path.join(tmpDir, 'disp.sqlite'), path.join(tmpDir, 'disp-runs'));
    const { backend } = makeMockBackend(async () => ({
      content: JSON.stringify({
        verdict: 'approve',
        summary: 'Looks solid overall.',
        findings: [
          {
            severity: 'low',
            path: 'src/utils/helpers.ts',
            line_start: 42,
            line_end: 48,
            title: 'Missing null check',
            detail: 'Hallucinated formatDate bug.',
            recommendation: 'Add default value.',
          },
        ],
        checked_files: ['src/utils/helpers.ts', 'src/components/Dashboard.tsx'],
      }),
    }));

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT, profileName: 'mac-m5max-128g-omlx' },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'disp-runs'),
            workspacesDir: path.join(tmpDir, 'disp-ws'),
            sqliteDb: path.join(tmpDir, 'disp.sqlite'),
          },
        },
        stateStore: localStore,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', backend]]),
        adapters: createDefaultAdapters(localStore, { piBinary: 'definitely-missing-pi-binary-xyz' }),
      },
    );
    await dispatcher.init();

    const reviewerRole = dispatcher.registry.requireEnabled('coding/reviewer');
    const scoutRole = dispatcher.registry.requireEnabled('coding/scout');
    assert.ok(reviewerRole.max_turns >= 12, `Expected reviewer max_turns >= 12, got ${reviewerRole.max_turns}`);
    assert.ok(scoutRole.max_turns >= 12, `Expected scout max_turns >= 12, got ${scoutRole.max_turns}`);
    assert.ok(dispatcher.registry.requireEnabled('coding/writer').max_turns >= 16);
    assert.ok(dispatcher.registry.requireEnabled('coding/tester').max_turns >= 10);
    assert.ok(dispatcher.registry.requireEnabled('office/doc_assistant').max_turns >= 8);
    assert.ok(dispatcher.registry.requireEnabled('office/sheet_analyst').max_turns >= 8);
    assert.ok(dispatcher.registry.requireEnabled('office/slide_designer').max_turns >= 8);
    assert.ok(dispatcher.registry.requireEnabled('office/gworkspace_assistant').max_turns >= 10);
    assert.ok(dispatcher.registry.requireEnabled('general/researcher').max_turns >= 4);
    assert.ok(dispatcher.registry.requireEnabled('data-analysis/analyst').max_turns >= 4);

    const task = await dispatcher.dispatchTask({
      role: 'coding/reviewer',
      task: 'Review recent changes in sample-repo',
      inputs: { workspace: repoDir },
      wait_seconds: 15,
    });

    // Wait briefly if idempotent retry_wait kicked in
    let finalTask = task;
    if (finalTask.status === 'retry_wait' || finalTask.status === 'queued' || finalTask.status === 'running') {
      const waited = await dispatcher.waitForTasks([finalTask.run_id], 'all', 15);
      finalTask = waited.tasks[0] ?? finalTask;
    }

    assert.equal(finalTask.status, 'failed');
    assert.equal(finalTask.error?.code, 'schema_validation_failed');
    assert.ok(finalTask.error?.message.includes('src/utils/helpers.ts'));
  });
});


it('validates the ops/deployer normalized tool-worker result contract', async () => {
  const schema = JSON.parse(
    await fsp.readFile(path.join(PROJECT_ROOT, 'schemas', 'ops-deployer-result.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(schema['$schema'], 'http://json-schema.org/draft-07/schema#');
  const validator = new ResultSchemaValidator();
  const result = validator.validateObject('ops/deployer', schema, {
    tool: 'ops_node_inventory',
    ok: true,
    summary: 'Collected status for four registered Linux nodes.',
    stats: { all_reachable: true, nodes: [] },
    artifacts: ['ops-node-inventory.md'],
  });
  assert.equal(result.valid, true, result.errors?.join('; '));
  const deniedTool = validator.validateObject('ops/deployer', schema, {
    tool: 'shell_exec',
    ok: true,
    summary: 'unexpected',
    stats: {},
    artifacts: [],
  });
  assert.equal(deniedTool.valid, false);
});
