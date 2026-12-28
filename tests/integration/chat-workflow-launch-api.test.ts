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

test('POST /api/agent-chat/workflow-runs binds workflow to new or existing chat thread and cascades on delete', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-chat-wf-api-'));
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
  const stateStore = new StateStore(paths.sqliteDb, paths.runsDir);
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore,
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  await dispatcher.init();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    const { url } = await server.start();
    const wfDef: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'chat-wf-launch-probe',
      name: 'Chat Workflow Launch Probe',
      owner: 'qa',
      description: 'Requires node_id and pauses on approval gate',
      tags: ['test'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: { node_id: { type: 'string', required: true } } },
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
          taskPrompt: 'Approve probe run for {{inputs.node_id}}',
        },
      ],
    };
    dispatcher.createWorkflowDraft(wfDef, '1.0.0');
    dispatcher.validateWorkflowVersion('chat-wf-launch-probe', '1.0.0');
    dispatcher.publishWorkflowVersion('chat-wf-launch-probe', '1.0.0');

    const postRun = (body: Record<string, unknown>) =>
      fetch(`${url}/api/agent-chat/workflow-runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 1. Missing required input -> 400, no run row, no thread created
    const badRes = await postRun({ workflow_id: 'chat-wf-launch-probe', inputs: {} });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { error: { chatThreadId?: string } };
    const badTid = badJson.error.chatThreadId;
    assert.ok(badTid, 'expected failed launch to return its chat thread id');
    const badMsgs = dispatcher.agentTeams.listChatMessages(badTid!);
    assert.equal(badMsgs.length, 2);
    assert.match(badMsgs[1]?.content ?? '', /node_id/);
    assert.equal(stateStore.listWorkflowRuns({ limit: 50 }).length, 0);

    // 2. Fresh launch without thread_id -> creates chat thread, binds cht_ session, linkedWorkflows metadata
    const first = await postRun({
      workflow_id: 'chat-wf-launch-probe',
      workflow_name: 'Chat Workflow Launch Probe',
      inputs: { node_id: 'vps-a' },
      message: '对 vps-a 做一次受控检查',
    });
    assert.equal(first.status, 202);
    const firstJson = (await first.json()) as {
      threadId: string;
      run: { runId: string; workflowId: string; status: string };
      messages: Array<{ senderRole: string; metadata?: { linkedWorkflows?: Array<{ runId: string }> } }>;
    };
    assert.ok(firstJson.threadId.startsWith('chat_'));
    assert.equal(firstJson.messages.length, 2);
    assert.equal(firstJson.messages[0]?.senderRole, 'user');
    const linkedMeta = firstJson.messages[1]?.metadata?.linkedWorkflows ?? [];
    assert.equal(linkedMeta.length, 1);
    assert.equal(linkedMeta[0]?.runId, firstJson.run.runId);

    const firstRun = dispatcher.getWorkflowRun(firstJson.run.runId);
    assert.equal(firstRun?.chatThreadId, firstJson.threadId);
    assert.ok(firstRun?.sessionId?.startsWith('cht_'), `expected cht_ session, got ${firstRun?.sessionId}`);
    assert.equal(firstRun?.status, 'awaiting_approval');
    const boundMeta = stateStore.getChatThreadMeta(firstJson.threadId);
    assert.equal(boundMeta?.sessionId, firstRun?.sessionId);

    // 3. Launch again with existing thread_id -> reuses thread, both runs on same session
    const second = await postRun({
      thread_id: firstJson.threadId,
      workflow_id: 'chat-wf-launch-probe',
      workflow_name: 'Chat Workflow Launch Probe',
      inputs: { node_id: 'vps-b' },
    });
    assert.equal(second.status, 202);
    const secondJson = (await second.json()) as { threadId: string; run: { runId: string } };
    assert.equal(secondJson.threadId, firstJson.threadId);
    const secondRun = dispatcher.getWorkflowRun(secondJson.run.runId);
    assert.equal(secondRun?.chatThreadId, firstJson.threadId);
    assert.equal(secondRun?.sessionId, firstRun?.sessionId);
    assert.equal(dispatcher.agentTeams.listChatThreads().filter((t) => t.threadId === firstJson.threadId).length, 1);

    // Unknown thread rejected
    const missingRes = await postRun({
      thread_id: 'chat_nonexistent_123',
      workflow_id: 'chat-wf-launch-probe',
      inputs: { node_id: 'vps-c' },
    });
    assert.equal(missingRes.status, 404);

    // 4. Complete first workflow; second still awaiting_approval -> delete blocked with 409 until cancelled
    const appr = await fetch(
      `${url}/api/workflow-runs/${encodeURIComponent(firstJson.run.runId)}/stages/operator_gate/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'approved', approver_id: 'operator' }),
      },
    );
    assert.equal(appr.status, 200);
    const doneFirst = await dispatcher.waitForWorkflowRun(firstJson.run.runId, 10);
    assert.equal(doneFirst?.status, 'succeeded');

    const blockedDel = await fetch(
      `${url}/api/agent-chat/threads/${encodeURIComponent(firstJson.threadId)}?mode=all`,
      { method: 'DELETE' },
    );
    assert.equal(blockedDel.status, 409);

    const cancelRes = await fetch(
      `${url}/api/agent-chat/threads/${encodeURIComponent(firstJson.threadId)}/cancel-tasks`,
      { method: 'POST' },
    );
    assert.equal(cancelRes.status, 200);

    // 5. Delete chat thread with mode=all -> session, both workflow_runs rows (succeeded + cancelled) removed
    const boundSessionId = firstRun!.sessionId!;
    const del = await fetch(
      `${url}/api/agent-chat/threads/${encodeURIComponent(firstJson.threadId)}?mode=all`,
      { method: 'DELETE' },
    );
    assert.equal(del.status, 200);
    assert.equal(dispatcher.getWorkflowRun(firstJson.run.runId), null);
    assert.equal(dispatcher.getWorkflowRun(secondJson.run.runId), null);
    assert.equal(stateStore.getSession(boundSessionId), null);
    assert.equal(stateStore.listWorkflowRuns({ chatThreadId: firstJson.threadId }).length, 0);
  } finally {
    await server.close();
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
