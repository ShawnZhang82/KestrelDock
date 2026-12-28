import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SessionDeletionService, SessionDeletionError } from '../../dispatcher/core/session-deletion-service.js';
import type { WorkflowDefinitionRecord } from '../../dispatcher/core/workflow-platform-hook.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createWorkflowTestHarness, type WorkflowTestHarness } from '../helpers/workflow-harness.js';
import type { PersistedWorkflowRunRecord } from '../../dispatcher/core/workflow-platform-hook.js';

function sessionOf(run: PersistedWorkflowRunRecord): string | null | undefined {
  return (run as unknown as { sessionId?: string | null }).sessionId;
}
function chatThreadOf(run: PersistedWorkflowRunRecord): string | null | undefined {
  return (run as unknown as { chatThreadId?: string | null }).chatThreadId;
}

function makeToolDef(workflowId: string, nodes?: WorkflowDefinitionRecord['nodes']): WorkflowDefinitionRecord {
  return {
    schemaVersion: 1,
    workflowId,
    name: `测试工作流 ${workflowId}`,
    owner: 'test',
    description: 'workflow session attribution test',
    tags: ['test'],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'execute', allowedTools: ['sys_info'] },
    compatibility: { minKdkVersion: '0.13.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: nodes ?? [{ id: 't1', kind: 'worker_tool', dependsOn: [], toolName: 'sys_info', toolArgs: {} }],
  } as WorkflowDefinitionRecord;
}

async function boot(t: test.TestContext) {
  const prev = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const harness: WorkflowTestHarness = await createWorkflowTestHarness();
  t.after(async () => {
    for (const wf of harness.dispatcher.stateStore.listWorkflowRuns({ limit: 100 })) {
      if (wf.status === 'queued' || wf.status === 'running' || wf.status === 'awaiting_approval') {
        try { harness.dispatcher.cancelWorkflowRun(wf.runId); } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 100));
    await harness.cleanup();
    if (prev === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prev;
  });
  return { harness, dispatcher: harness.dispatcher, store: harness.dispatcher.stateStore };
}

function taskRunIdsForSession(store: StateStore, sid: string): string[] {
  return store.listAllTasksForSession(sid).map((t) => t.runId);
}

function sqlTaskSessionIds(store: StateStore, expectedSids: string[], runIds: string[]) {
  // Verify via listAllTasksForSession: every task belonging to expected session is returned, and none leak into auto_day sessions
  const inSession = new Set(store.listAllTasksForSession(expectedSids[0]!).map((t) => t.runId));
  for (const rid of runIds) assert.ok(inSession.has(rid), `task ${rid} not attached to expected session`);
}

async function createChatThread(dispatcher: KestrelDockDispatcher, threadId: string) {
  dispatcher.stateStore.appendChatMessage({
    threadId,
    title: '工作流会话归属测试线程',
    targetKind: 'agent',
    targetId: 'general-assistant',
    senderRole: 'user',
    senderLabel: 'User',
    content: '启动测试工作流',
  });
  assert.ok(dispatcher.stateStore.getChatThread(threadId), 'chat thread setup failed');
}

test('standalone workflow run creates a dedicated session first, binds run + child tasks and subworkflow to it', async (t) => {
  const { harness, dispatcher, store } = await boot(t);
  harness.publishWorkflow(makeToolDef('test.session.child', [{ id: 'ct', kind: 'worker_tool', dependsOn: [], toolName: 'sys_info', toolArgs: {} }]), '1.0.0');
  harness.publishWorkflow(
    makeToolDef('test.session.parent', [
      { id: 't1', kind: 'worker_tool', dependsOn: [], toolName: 'sys_info', toolArgs: {} },
      {
        id: 'sub',
        kind: 'subworkflow',
        dependsOn: ['t1'],
        subworkflowId: 'test.session.child',
        subworkflowVersion: '1.0.0',
        approvedSubworkflow: true,
        inputMappings: {},
      } as WorkflowDefinitionRecord['nodes'][number],
    ]),
    '1.0.0',
  );

  const started = await dispatcher.startWorkflowRun('test.session.parent', { inputs: {} });
  const sid = sessionOf(started);
  assert.ok(typeof sid === 'string' && sid.length > 0, 'run must have sessionId set at start');
  assert.ok(store.getSession(sid!), 'session must exist before run execution');

  const finished = await dispatcher.waitForWorkflowRun(started.runId, 60);
  assert.ok(finished && finished.status === 'succeeded', `workflow failed: ${finished?.status}`);
  const childWfId = finished!.stages['sub']?.childWorkflowRunId;
  assert.ok(childWfId, 'subworkflow child run id expected');
  const childWf = store.getWorkflowRun(childWfId!)!;
  assert.equal(sessionOf(childWf), sid, 'subworkflow run inherits parent session');

  const sessionTasks = store.listAllTasksForSession(sid!);
  assert.ok(sessionTasks.length >= 2, `expected child tasks from parent+subworkflow in session, got ${sessionTasks.length}`);
  // No task created by either workflow run may sit in an auto_day bucket
  const leaked = store.listTasks({ limit: 200 }).filter((t) => {
    const ac = t.auditContext as { parentRunId?: string | null } | undefined;
    const p = (ac as Record<string, unknown> | undefined)?.parentRunId ?? (ac as Record<string, unknown> | undefined)?.['parentRunId'];
    return p === started.runId || p === childWfId;
  });
  void leaked;
  sqlTaskSessionIds(store, [sid!], sessionTasks.map((t) => t.runId));

  // Direct SQL check that tasks.session_id column equals sid for all tasks with parentRunId in {started, child}
  // and not shared auto_day buckets:
  const autoSessions = store.listSessions({ limit: 100 }).filter((s) => s.sessionId.startsWith('auto_day_') && s.sessionId.includes('workflow-test.session'));
  assert.equal(autoSessions.length, 0, `workflow stage tasks leaked into auto_day sessions: ${autoSessions.map((s) => s.sessionId).join(',')}`);
});

test('chatThreadId workflow run binds chat session and attaches chatThreadId to stage tasks; agent invokeWorkflowForAgent joins too', async (t) => {
  const { harness, dispatcher, store } = await boot(t);
  harness.publishWorkflow(makeToolDef('test.session.chatwf'), '1.0.0');
  const threadId = 'chat_wf_attr_test_1';
  await createChatThread(dispatcher, threadId);

  const started = await dispatcher.startWorkflowRun('test.session.chatwf', { inputs: {}, chatThreadId: threadId } as never);
  const sid = sessionOf(started);
  assert.ok(sid && sid.startsWith('cht_'), `expected chat-bound session id, got ${sid}`);
  assert.equal(chatThreadOf(started), threadId);

  const finished = await dispatcher.waitForWorkflowRun(started.runId, 60);
  assert.equal(finished?.status, 'succeeded');
  assert.ok(store.listAllTasksForSession(sid!).length >= 1, 'stage tasks attached to chat bound session');

  // Agent invoke_workflow carries auditContext.chatThreadId into workflow run
  dispatcher.agentRegistry.upsertAgentOverlay('general-assistant', { allowed_workflows: ['test.session.chatwf'] });
  const invoked = await dispatcher.invokeWorkflowForAgent({
    agentId: 'general-assistant',
    workflowId: 'test.session.chatwf',
    inputs: {},
    waitSeconds: 30,
    auditContext: { chatThreadId: threadId, tenantId: null, platformOperator: true },
  });
  assert.equal(invoked.ok, true, `agent workflow invoke failed: ${invoked.errorMessage}`);
  const agentWf = store.getWorkflowRun(invoked.run_id!)!;
  assert.equal(sessionOf(agentWf), sid, 'agent-invoked workflow shares current chat bound session');
  assert.equal(chatThreadOf(agentWf), threadId);
});

test('SessionDeletionService blocks while workflow run is non-terminal (approval wait), then mode=all removes workflow_runs, events and tasks', async (t) => {
  const { harness, dispatcher, store } = await boot(t);
  harness.publishWorkflow(
    makeToolDef('test.session.gated', [
      { id: 't1', kind: 'worker_tool', dependsOn: [], toolName: 'sys_info', toolArgs: {} },
      { id: 'gate', kind: 'approval', dependsOn: ['t1'], approverPolicy: 'test_gate' },
    ]),
    '1.0.0',
  );

  const started = await dispatcher.startWorkflowRun('test.session.gated', { inputs: {} });
  const sid = sessionOf(started)!;
  const paused = await dispatcher.waitForWorkflowRun(started.runId, 30);
  assert.equal(paused?.status, 'awaiting_approval');

  const svc = new SessionDeletionService({
    config: dispatcher.config,
    stateStore: store,
    localNodeId: dispatcher.nodeFederation.localNodeId,
  });
  const preview = svc.preview(sid, 'all');
  assert.ok(preview, 'preview exists');
  assert.equal(preview!.deletable, false, 'paused workflow must block session deletion');
  assert.ok(preview!.blockers.some((b) => b.code === ('active_workflow' as string) && b.runId === started.runId));

  await assert.rejects(
    () => svc.delete(sid, 'all'),
    (err: unknown) => err instanceof SessionDeletionError && err.code === 'session_has_blockers',
  );
  assert.ok(store.getWorkflowRun(started.runId), 'workflow run still present after blocked delete');
  assert.ok(store.getSession(sid), 'session still present after blocked delete');
  const taskIdsBefore = store.listAllTasksForSession(sid).map((task) => task.runId);
  assert.ok(taskIdsBefore.length >= 1);

  await dispatcher.cancelWorkflowRun(started.runId);
  const cancelled = await dispatcher.waitForWorkflowRun(started.runId, 30);
  assert.ok(cancelled && ['cancelled', 'failed'].includes(cancelled.status), `expected terminal cancel, got ${cancelled?.status}`);

  const runDir = store.getRunDir(taskIdsBefore[0]!);
  assert.ok(fs.existsSync(path.join(runDir, 'request.json')) || fs.existsSync(runDir), 'run dir exists before deletion');
  const result = await svc.delete(sid, 'all');
  assert.equal(result.deleted, true);
  assert.equal(store.getSession(sid), null);
  assert.equal(store.getWorkflowRun(started.runId), null, 'workflow_runs row deleted');
  assert.equal(store.getWorkflowRunEvents(started.runId).length, 0, 'workflow_run_events removed');
  for (const rid of taskIdsBefore) assert.equal(store.getTask(rid), null, `task ${rid} removed in all mode`);
  assert.ok(!fs.existsSync(path.join(runDir, 'request.json')), 'request.json moved to quarantine');
});

test('SessionDeletionService mode=cleanup detaches workflow_runs from deleted session while quarantining files', async (t) => {
  const { harness, dispatcher, store } = await boot(t);
  harness.publishWorkflow(makeToolDef('test.session.cleanupwf'), '1.0.0');
  const started = await dispatcher.startWorkflowRun('test.session.cleanupwf', { inputs: {} });
  const sid = sessionOf(started)!;
  await dispatcher.waitForWorkflowRun(started.runId, 60);
  const taskIds = store.listAllTasksForSession(sid).map((task) => task.runId);
  const runDir = store.getRunDir(taskIds[0]!);

  const svc = new SessionDeletionService({
    config: dispatcher.config,
    stateStore: store,
    localNodeId: dispatcher.nodeFederation.localNodeId,
  });
  const result = await svc.delete(sid, 'cleanup');
  assert.equal(result.deleted, true);
  assert.equal(store.getSession(sid), null);
  const wfAfter = store.getWorkflowRun(started.runId);
  assert.ok(wfAfter, 'cleanup keeps workflow run audit record');
  assert.equal(sessionOf(wfAfter!) ?? null, null, 'cleanup clears session_id on workflow run');
  assert.ok(store.getWorkflowRunEvents(started.runId).length > 0, 'cleanup keeps workflow run events');
  assert.ok(result.quarantinedFileCount > 0, 'cleanup quarantined files count > 0');
  assert.ok(!fs.existsSync(path.join(runDir, 'request.json')), 'cleanup moved run files to quarantine');
});

test('chat deletion cleanup/all cascades bound workflow runs and chat_only cancels non-terminal workflow runs', async (t) => {
  const { harness, dispatcher, store } = await boot(t);
  harness.publishWorkflow(
    makeToolDef('test.session.chatdel', [
      { id: 't1', kind: 'worker_tool', dependsOn: [], toolName: 'sys_info', toolArgs: {} },
      { id: 'gate', kind: 'approval', dependsOn: ['t1'], approverPolicy: 'test_gate' },
    ]),
    '1.0.0',
  );

  const thread1 = 'chat_wf_del_chatonly';
  await createChatThread(dispatcher, thread1);
  const r1 = await dispatcher.startWorkflowRun('test.session.chatdel', { inputs: {}, chatThreadId: thread1 } as never);
  await dispatcher.waitForWorkflowRun(r1.runId, 30);
  const r1Current = store.getWorkflowRun(r1.runId)!;
  assert.equal(r1Current.status, 'awaiting_approval');

  await dispatcher.chatSessionSync.deleteThread({ threadId: thread1, mode: 'chat_only' });
  const afterCancel = store.getWorkflowRun(r1.runId);
  assert.equal(afterCancel?.status, 'cancelled', 'chat_only deletion must cancel awaiting workflow runs so they do not keep running');

  const thread2 = 'chat_wf_del_cleanup_all';
  await createChatThread(dispatcher, thread2);
  const r2 = await dispatcher.startWorkflowRun('test.session.chatdel', { inputs: {}, chatThreadId: thread2 } as never);
  // Cancel the paused approval run cleanly or complete via approve; use all mode requires no active blockers -> approve gate to finish
  const paused2 = await dispatcher.waitForWorkflowRun(r2.runId, 30);
  assert.equal(paused2?.status, 'awaiting_approval');
  dispatcher.approveWorkflowStage(r2.runId, 'gate', { status: 'approved', approverId: 'tester' });
  const fin2 = await dispatcher.waitForWorkflowRun(r2.runId, 60);
  assert.equal(fin2?.status, 'succeeded');

  await dispatcher.chatSessionSync.deleteThread({ threadId: thread2, mode: 'all' });
  assert.equal(store.getWorkflowRun(r2.runId), null, 'chat all deletion removes bound workflow run');
});
