import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  BlackboardRuntimeHook,
  DelegationRuntimeHook,
  InferenceBackend,
  WorkerExecutionContext,
} from '../../dispatcher/core/types.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import type { WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderWorkflowsClientScript } from '../../dispatcher/web/ui/views/workflows.js';
import { makeSyntheticCapabilityCandidate } from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function createIsolatedDispatcher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p37-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  return {
    dir,
    dispatcher,
    cleanup: () => {
      dispatcher.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P37.1 Workflow Shared Blackboard enforces CAS optimistic locking, namespace isolation, secret redaction, and 64 KiB cap', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    const { url } = await server.start();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const def: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'wf-blackboard-demo',
      name: 'Blackboard Demo',
      owner: 'test',
      description: 'Shared blackboard test',
      tags: ['p37'],
      compatibility: {},
      maxParallel: 2,
      inputSchema: { fields: { topic: { type: 'string', required: true } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'research',
          kind: 'agent',
          dependsOn: [],
          roleId: 'copywriting/drafter',
          taskPrompt: 'Research {{inputs.topic}}',
          blackboardWriteNamespaces: ['outline'],
        },
      ],
    };
    dispatcher.createWorkflowDraft(def, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-blackboard-demo', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-blackboard-demo', '1.0.0');

    const started = await dispatcher.startWorkflowRun('wf-blackboard-demo', {
      version: '1.0.0',
      inputs: { topic: 'Shared Blackboard' },
      placementCandidates: [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })],
      nodePoolsByNodeId: { [localNodeId]: ['local', 'default'] },
      stageExecutorOverride: async () => ({ status: 'succeeded', output: { ok: true } }),
    });
    const run = await dispatcher.waitForWorkflowRun(started.runId, 10);
    assert.ok(run);

    // 1. Initial version is 0
    const initial = dispatcher.getWorkflowRunBlackboard(run.runId);
    assert.equal(initial?.version, 0);

    // 2. Patch with allowed namespace succeeds (v0 -> v1) and redacts secrets
    const p1 = dispatcher.patchWorkflowRunBlackboard(run.runId, {
      expectedVersion: 0,
      entries: {
        'outline.slides': 8,
        'outline.note': 'Secret sk-1234567890abcdefghijklmnopqrstuvwxyz removed',
      },
      writerStageId: 'research',
      allowedNamespaces: ['outline'],
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.blackboard?.version, 1);
    assert.equal(p1.blackboard?.data['outline.slides'], 8);
    assert.equal(String(p1.blackboard?.data['outline.note']).includes('sk-1234567890'), false);

    // 3. Stale CAS version returns cas_conflict
    const stale = dispatcher.patchWorkflowRunBlackboard(run.runId, {
      expectedVersion: 0,
      entries: { 'outline.slides': 10 },
      writerStageId: 'research',
      allowedNamespaces: ['outline'],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'cas_conflict');
    assert.equal(stale.blackboard?.version, 1);

    // 4. Forbidden namespace rejected
    const forbidden = dispatcher.patchWorkflowRunBlackboard(run.runId, {
      expectedVersion: 1,
      entries: { 'visual.theme': 'dark' },
      writerStageId: 'research',
      allowedNamespaces: ['outline'],
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.code, 'namespace_forbidden');

    // 5. Oversized payload (> 64 KiB) rejected
    const huge = dispatcher.patchWorkflowRunBlackboard(run.runId, {
      expectedVersion: 1,
      entries: { 'outline.blob': 'x'.repeat(70_000) },
      writerStageId: 'research',
      allowedNamespaces: ['outline'],
    });
    assert.equal(huge.ok, false);
    assert.equal(huge.code, 'size_limit_exceeded');

    // 6. REST endpoints: GET/PATCH /blackboard + GET /collaboration
    const restPatch = await fetch(`${url}/api/workflow-runs/${encodeURIComponent(run.runId)}/blackboard`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: 1, entries: { 'visual.theme': 'apple-light' } }),
    });
    assert.equal(restPatch.status, 200);
    const restPatchJson = (await restPatch.json()) as { blackboard: { version: number; data: Record<string, unknown> } };
    assert.equal(restPatchJson.blackboard.version, 2);
    assert.equal(restPatchJson.blackboard.data['visual.theme'], 'apple-light');

    const restConflict = await fetch(`${url}/api/workflow-runs/${encodeURIComponent(run.runId)}/blackboard`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: 1, entries: { 'visual.theme': 'stale' } }),
    });
    assert.equal(restConflict.status, 409);

    const collabRes = await fetch(`${url}/api/workflow-runs/${encodeURIComponent(run.runId)}/collaboration`);
    assert.equal(collabRes.status, 200);
    const collabJson = (await collabRes.json()) as { blackboard: { version: number }; competitions: unknown[]; delegations: unknown[] };
    assert.equal(collabJson.blackboard.version, 2);
    assert.ok(Array.isArray(collabJson.competitions));
    assert.ok(Array.isArray(collabJson.delegations));
  } finally {
    await server.close();
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P37.2 GenericAgentAdapter exposes blackboard_read/patch and delegate_subtask tools with bounded delegation cap', async () => {
  let boardState = { version: 0, data: {} as Record<string, unknown>, updatedAt: new Date().toISOString() };
  const blackboard: BlackboardRuntimeHook = {
    read: () => boardState,
    patch: (expectedVersion, entries) => {
      if (expectedVersion !== boardState.version) {
        return { ok: false, code: 'cas_conflict', message: 'stale', blackboard: boardState };
      }
      boardState = {
        version: boardState.version + 1,
        data: { ...boardState.data, ...entries },
        updatedAt: new Date().toISOString(),
      };
      return { ok: true, blackboard: boardState };
    },
  };

  const delegatedCalls: Array<{ role?: string; task: string }> = [];
  const delegation: DelegationRuntimeHook = {
    delegateSubtask: async (input) => {
      delegatedCalls.push({ role: input.role, task: input.task });
      return {
        ok: true,
        decision: 'approved',
        runId: `child_${delegatedCalls.length}`,
        status: 'succeeded',
        summary: `Child handled: ${input.task}`,
        result: { findings: ['No regressions'] },
      };
    },
  };

  let turn = 0;
  let advertisedToolNames: string[] = [];
  const fakeBackend = {
    name: 'mock',
    isLocal: true,
    chatCompletion: async (req: { tools?: Array<{ function: { name: string } }> }) => {
      turn += 1;
      if (turn === 1) {
        advertisedToolNames = (req.tools ?? []).map((t) => t.function.name);
        return {
          content: '',
          toolCalls: [
            { id: 'tc1', type: 'function', function: { name: 'blackboard_read', arguments: '{}' } },
            {
              id: 'tc2',
              type: 'function',
              function: {
                name: 'blackboard_patch',
                arguments: JSON.stringify({ expected_version: 0, entries: { plan: 'step-1' } }),
              },
            },
            {
              id: 'tc3',
              type: 'function',
              function: {
                name: 'delegate_subtask',
                arguments: JSON.stringify({ role: 'coding/reviewer', task: 'Inspect diff safety' }),
              },
            },
          ],
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        };
      }
      return {
        content: JSON.stringify({ summary: 'Coordinated via blackboard and delegation', findings: [] }),
        toolCalls: [],
        usage: { promptTokens: 120, completionTokens: 50, totalTokens: 170 },
      };
    },
  } as unknown as InferenceBackend;

  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p37-agent-'));
  const tmpStore = new StateStore(path.join(tmpWork, 'state.sqlite'), path.join(tmpWork, 'runs'));
  try {
    const adapter = new GenericAgentAdapter(tmpStore);
    const ctx = {
      runId: 'run_lead_1',
      role: {
        id: 'coding/reviewer',
        name: 'reviewer',
        group: 'coding',
        description: 'Lead reviewer',
        permission_tier: 'read',
        data_policy: 'local_only',
        capability: 'code_review',
        max_turns: 4,
        soulContent: 'You are a lead reviewer.',
        skillContents: [],
        tools: [],
        mcp_tools: [],
        skills: [],
        enabled: true,
      },
      request: { role: 'coding/reviewer', task: 'Coordinate review' },
      workspace: {
        workdir: tmpWork,
        mode: 'read_only',
        baseRevision: 'HEAD',
        isDirty: false,
        cleanup: async () => {},
      },
      runDir: tmpWork,
      artifactsDir: tmpWork,
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: fakeBackend,
      capability: {
        capability: 'code_review',
        backend: 'mock',
        model_id: 'mock-model',
        adapter: 'generic_agent',
        reasoning_mode: 'off',
        max_context_tokens: 32768,
        max_output_tokens: 2048,
      },
      structuredOutputMode: 'json_schema',
      resultSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      blackboard,
      delegation,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: () => {},
    } as unknown as WorkerExecutionContext;

    const out = await adapter.execute(ctx);
    assert.ok(advertisedToolNames.includes('blackboard_read'));
    assert.ok(advertisedToolNames.includes('blackboard_patch'));
    assert.ok(advertisedToolNames.includes('delegate_subtask'));
    assert.equal(boardState.version, 1);
    assert.equal(boardState.data['plan'], 'step-1');
    assert.equal(delegatedCalls.length, 1);
    assert.equal(delegatedCalls[0]?.role, 'coding/reviewer');
    assert.match(String(out.rawText ?? ''), /Coordinated via blackboard/);
  } finally {
    tmpStore.close();
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
});

test('P37.3 Workflow Studio client script with Collaboration & Blackboard card compiles cleanly', () => {
  assert.doesNotThrow(() => new Function(renderWorkflowsClientScript()));
});
