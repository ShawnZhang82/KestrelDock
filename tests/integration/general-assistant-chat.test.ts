import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, WorkerAdapterName } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('general-assistant independent chat skips researcher result_schema and returns natural Markdown without extractor calls', async (t) => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ga-chat-schema-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    agentsFile: path.join(tmpDir, 'agents.yaml'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };
  const store = new StateStore(paths.sqliteDb, paths.runsDir);

  const markdownReply = '当然可以！这是自然的通用回答，涵盖要点分析与来源链接：https://pypi.org/project/duckduckgo-mcp-server/ 。';
  let modelCalls = 0;
  const mockBackend: InferenceBackend = {
    name: 'mock_ga_bk',
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({ ok: true, backend: 'mock_ga_bk', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:9/v1', latencyMs: 1, models: ['mock-model'] }),
    chatCompletion: async () => {
      modelCalls += 1;
      // Any extractor/second call returns non-JSON garbage so pre-fix code fails schema extraction deterministically.
      return {
        content: modelCalls === 1 ? markdownReply : 'NOT_JSON_AT_ALL_EXTRACTOR_FAIL_SENTINEL',
        toolCalls: [],
        finishReason: 'stop',
        model: 'mock-model',
        usage: { promptTokens: 20, completionTokens: 30, cachedTokens: 0, reasoningTokens: 0, totalTokens: 50 },
      };
    },
  };

  const baseResearchCap = baseCfg.capabilityBindings['general_research']!;
  const capabilityBindings = {
    ...baseCfg.capabilityBindings,
    general_research: {
      ...baseResearchCap,
      backend: 'mock_ga_bk',
      model_id: 'mock-model',
      reasoning_mode: 'off' as const,
    },
  };

  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths, capabilityBindings, baseProfileCapabilityBindings: capabilityBindings },
      stateStore: store,
      workflowPlatform: new ProWorkflowPlatformEngine(),
      platform: {
        ...createGenericPlatformProvider(),
        resources: { name: 'mock_normal', sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }) },
      },
      backends: new Map([['mock_ga_bk', mockBackend]]),
    },
  );
  await dispatcher.init();

  try {
    const view = await dispatcher.dispatchTask({
      role: 'general/researcher',
      agent_id: 'general-assistant',
      task: '请直接给我一个自然的中文回答（不用 JSON）',
      wait_seconds: 30,
    } as never);

    assert.equal(view.status, 'succeeded', `Expected GA chat task to succeed without researcher schema validation, got ${view.status}: ${view.error?.message ?? ''}`);
    assert.equal(modelCalls, 1, `Expected only the agent's own model call (no extractor call), got ${modelCalls}`);
    const finalTask = dispatcher.getTask(view.run_id);
    assert.equal(finalTask?.summary, markdownReply, 'GA chat summary must be the raw natural assistant text');
    const events = store.getEvents(view.run_id, 200);
    assert.ok(!events.some((e) => JSON.stringify(e.payload ?? {}).includes('schema_validation_failed') || e.eventType === 'schema_validation_failed'), 'Must not emit schema_validation_failed for GA chat');
  } finally {
    dispatcher.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
