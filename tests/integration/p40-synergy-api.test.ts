import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('P40.4/P40.5 REST API: allowed_workflows persistence and Command Center chat -> invoke_workflow_request -> inline approval metadata', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p40-api-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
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
  await dispatcher.init();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    const { url } = await server.start();

    // 1. Publish a gated workflow
    const wfDef: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'p40-api-gated',
      name: 'P40 API Gated Workflow',
      owner: 'qa',
      description: 'Approval-gated workflow for chat handoff test',
      tags: ['p40'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: { topic: { type: 'string', required: false } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'operator_gate',
          kind: 'approval',
          dependsOn: [],
          approverPolicy: 'operator',
          taskPrompt: 'Approve chat-launched run for {{inputs.topic}}',
        },
      ],
    };
    dispatcher.createWorkflowDraft(wfDef, '1.0.0');
    dispatcher.validateWorkflowVersion('p40-api-gated', '1.0.0');
    dispatcher.publishWorkflowVersion('p40-api-gated', '1.0.0');

    // 2. Save Agent with allowed_workflows via PUT /api/agents/:id
    const putRes = await fetch(`${url}/api/agents/p40_chief`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'coding/reviewer',
        allowed_workflows: ['p40-api-gated'],
        memory_namespace: 'agent:p40_chief',
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { agent: { allowed_workflows?: string[] } };
    assert.deepEqual(putJson.agent.allowed_workflows, ['p40-api-gated']);

    // Verify /api/agents/catalog surfaces allowed_workflows
    const catJson = (await (await fetch(`${url}/api/agents/catalog`)).json()) as {
      agents: Array<{ id: string; allowed_workflows?: string[] }>;
    };
    assert.deepEqual(
      catJson.agents.find((a) => a.id === 'p40_chief')?.allowed_workflows,
      ['p40-api-gated'],
    );

    // 3. Stub dispatcher.dispatchTask so chat simulates a remote coordinator returning invoke_workflow_request
    dispatcher.dispatchTask = (async () => ({
      run_id: 'run_chat_coord_1',
      role: 'coding/reviewer',
      status: 'succeeded' as const,
      summary: 'Launching p40-api-gated for you.',
      result: {
        summary: 'Launching p40-api-gated for you.',
        invoke_workflow_request: {
          workflow_id: 'p40-api-gated',
          inputs: { topic: 'Release Q1' },
          wait_seconds: 5,
        },
      },
      artifacts: [],
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: 20,
      cost_usd: 0,
    })) as unknown as typeof dispatcher.dispatchTask;

    const chatRes = await fetch(`${url}/api/agent-chat/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_kind: 'agent',
        target_id: 'p40_chief',
        message: 'Launch p40-api-gated for Release Q1',
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = (await chatRes.json()) as {
      threadId: string;
      assistantMessage: {
        content: string;
        metadata?: {
          linkedWorkflows?: Array<{ runId: string; workflowId: string; status: string; awaitingApprovalStage?: string }>;
        };
      };
    };
    const linked = chatJson.assistantMessage.metadata?.linkedWorkflows ?? [];
    assert.equal(linked.length, 1);
    assert.equal(linked[0]?.workflowId, 'p40-api-gated');
    assert.equal(linked[0]?.status, 'awaiting_approval');
    assert.equal(linked[0]?.awaitingApprovalStage, 'operator_gate');
    const linkedRun = dispatcher.getWorkflowRun(linked[0]!.runId);
    assert.equal(linkedRun?.chatThreadId, chatJson.threadId);
    assert.ok(linkedRun?.sessionId?.startsWith('cht_'));

    // 4. Approve inline via the exact endpoint Command Center button calls, and verify run finishes succeeded
    const apprRes = await fetch(
      `${url}/api/workflow-runs/${encodeURIComponent(linked[0]!.runId)}/stages/operator_gate/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'approved', approver_id: 'operator', note: 'Approved from chat' }),
      },
    );
    assert.equal(apprRes.status, 200);
    const doneRun = await dispatcher.waitForWorkflowRun(linked[0]!.runId, 10);
    assert.equal(doneRun?.status, 'succeeded');

    // 5. Clearing allowed_workflows via null works cleanly
    const clearRes = await fetch(`${url}/api/agents/p40_chief`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'coding/reviewer', allowed_workflows: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearJson = (await clearRes.json()) as { agent: { allowed_workflows?: string[] } };
    assert.equal(clearJson.agent.allowed_workflows, undefined);
  } finally {
    await server.close();
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
