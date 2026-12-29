import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { SessionDeletionService } from '../../dispatcher/core/session-deletion-service.js';
import { runOpsAssistantConsult } from '../../dispatcher/core/ops-consult.js';
import type { ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function dbOf(store: StateStore): DatabaseSync {
  return (store as unknown as { db: DatabaseSync }).db;
}

function insertWorkflowRunRows(
  store: StateStore,
  rows: Array<{ runId: string; workflowId: string; sessionId?: string; chatThreadId?: string; tenantId?: string; status: string; pinnedVersion?: string }>,
) {
  const db = dbOf(store);
  const stmt = db.prepare(
    `INSERT INTO workflow_runs (run_id, workflow_id, pinned_version, tenant_id, trace_id, session_id, chat_thread_id, status, inputs_json, snapshot_json, stages_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', '{}', ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    const now = new Date().toISOString();
    rows.forEach((r, i) => {
      stmt.run(r.runId, r.workflowId, r.pinnedVersion ?? '1.0.0', r.tenantId ?? null, `tr_${r.runId}`, r.sessionId ?? null, r.chatThreadId ?? null, r.status, new Date(Date.now() - (rows.length - i) * 1000).toISOString(), now);
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

test('BUG-056: listChatMessages and HTTP thread route return latest messages with before_id pagination', async () => {
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-b056-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const stateStore = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmp,
          runsDir: path.join(tmp, 'runs'),
          outputsDir: path.join(tmp, 'outputs'),
          conversationsDir: path.join(tmp, 'conversations'),
          workspacesDir: path.join(tmp, 'workspaces'),
          gatewayFile: path.join(tmp, 'gateway.yaml'),
          nodesFile: path.join(tmp, 'nodes.yaml'),
          sqliteDb: path.join(tmp, 'state.sqlite'),
        },
      },
      stateStore,
    },
  );
  await dispatcher.init();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    for (let i = 1; i <= 250; i++) {
      stateStore.appendChatMessage({
        threadId: 'chat_long',
        targetKind: 'agent',
        targetId: 'general-assistant',
        senderRole: i % 2 === 1 ? 'user' : 'assistant',
        content: `msg ${i}`,
      });
    }

    const latest = stateStore.listChatMessages('chat_long', { limit: 200 });
    assert.equal(latest.length, 200);
    assert.equal(latest[0]?.content, 'msg 51');
    assert.equal(latest.at(-1)?.content, 'msg 250');

    const { url } = await server.start();
    const page1 = (await (await fetch(`${url}/api/agent-chat/threads/chat_long?limit=200`)).json()) as {
      messages: Array<{ id: number; content: string }>;
      hasMore: boolean;
      nextBeforeId: number;
    };
    assert.equal(page1.messages.length, 200);
    assert.equal(page1.messages[0]?.content, 'msg 51');
    assert.equal(page1.messages.at(-1)?.content, 'msg 250');
    assert.equal(page1.hasMore, true);

    const page2 = (await (await fetch(`${url}/api/agent-chat/threads/chat_long?limit=200&before_id=${page1.nextBeforeId}`)).json()) as {
      messages: Array<{ content: string }>;
      hasMore: boolean;
    };
    assert.equal(page2.messages.length, 50);
    assert.equal(page2.messages[0]?.content, 'msg 1');
    assert.equal(page2.messages.at(-1)?.content, 'msg 50');
    assert.equal(page2.hasMore, false);
  } finally {
    await server.close().catch(() => {});
    dispatcher.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-057: chat send accepts >64KB message bodies and invokes pending completion reconcile on read', async () => {
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-b057-api-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const stateStore = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmp,
          runsDir: path.join(tmp, 'runs'),
          outputsDir: path.join(tmp, 'outputs'),
          conversationsDir: path.join(tmp, 'conversations'),
          workspacesDir: path.join(tmp, 'workspaces'),
          gatewayFile: path.join(tmp, 'gateway.yaml'),
          nodesFile: path.join(tmp, 'nodes.yaml'),
          sqliteDb: path.join(tmp, 'state.sqlite'),
        },
      },
      stateStore,
    },
  );
  await dispatcher.init();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    let capturedMessage = '';
    let reconciledThread: string | undefined;
    (dispatcher.agentTeams as unknown as Record<string, unknown>)['sendChatMessage'] = async (input: { message: string; threadId?: string }) => {
      capturedMessage = input.message;
      return {
        threadId: input.threadId ?? 'chat_new',
        userMessage: { id: 1, content: input.message },
        assistantMessage: { id: 2, content: 'ok' },
      };
    };
    const origReconcile = dispatcher.agentTeams.reconcilePendingChatMessages.bind(dispatcher.agentTeams);
    (dispatcher.agentTeams as unknown as Record<string, unknown>)['reconcilePendingChatMessages'] = async (tid?: string) => {
      reconciledThread = tid;
      return origReconcile(tid);
    };

    const { url } = await server.start();
    const longText = 'A'.repeat(90_000);
    const sendRes = await fetch(`${url}/api/agent-chat/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: 'chat_large_body', target_kind: 'agent', target_id: 'general-assistant', message: longText }),
    });
    assert.equal(sendRes.status, 200, await sendRes.clone().text());
    assert.equal(capturedMessage.length, 90_000);

    const getRes = await fetch(`${url}/api/agent-chat/threads/chat_large_body`);
    assert.equal(getRes.status, 200);
    assert.equal(reconciledThread, 'chat_large_body');
  } finally {
    await server.close().catch(() => {});
    dispatcher.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-057: over-10-minute running chat task stores a reconcilable placeholder and later receives final result', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-b057-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    let taskStatus = 'running';
    let linkedParentRunId: string | null = null;
    const svc = new AgentTeamService({
      stateStore: store,
      memberPollTimeoutMs: 30,
      resolveAgentTarget: (id) => ({ roleId: 'general/researcher', agentId: id, chatExposure: 'assistant' }),
      dispatchTask: async () => ({ run_id: 'run_slow_chat', role: 'general/researcher', status: 'running' } as ScheduledTaskView),
      getTaskAsync: async () => ({
        run_id: 'run_slow_chat',
        role: 'general/researcher',
        status: taskStatus,
        summary: taskStatus === 'succeeded' ? '最终完整分析报告已完成' : null,
        result: null,
      } as unknown as ScheduledTaskView),
      defaultWorkspace: () => tmp,
      subagentProposalCallbacks: {
        onParentTurnCompleted: (runId) => { linkedParentRunId = runId; },
      },
    });

    const sent = await svc.sendChatMessage({ threadId: 'chat_slow', targetKind: 'agent', targetId: 'general-assistant', message: '做一份超长研究' });
    assert.equal(sent.assistantMessage.metadata?.['pendingTaskCompletion'], true);
    assert.doesNotMatch(sent.assistantMessage.content, /finished with status 'running'/);

    taskStatus = 'succeeded';
    const updatedCount = await svc.reconcilePendingChatMessages('chat_slow');
    assert.equal(updatedCount, 1);
    assert.equal(linkedParentRunId, 'run_slow_chat');

    const msgs = store.listChatMessages('chat_slow', { limit: 50 });
    const assistantMsgs = msgs.filter((m) => m.senderRole === 'assistant');
    assert.equal(assistantMsgs.length, 1);
    assert.equal(assistantMsgs[0]?.content, '最终完整分析报告已完成');
    assert.equal(assistantMsgs[0]?.metadata['pendingTaskCompletion'], false);

    // Idempotent second pass updates nothing more.
    assert.equal(await svc.reconcilePendingChatMessages('chat_slow'), 0);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-058: session deletion blockers and counts find active workflows beyond 500 historical runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-b058-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    store.createSession({ sessionId: 'sess_many_wf', title: 'many wf', workMode: 'session', tenantId: null });
    const rows: Array<{ runId: string; workflowId: string; sessionId?: string; tenantId?: string; status: string }> = [];
    for (let i = 0; i < 505; i++) {
      rows.push({ runId: `wfr_hist_${i}`, workflowId: 'wf_batch', sessionId: 'sess_many_wf', status: 'succeeded' });
    }
    rows.push({ runId: 'wfr_active_old', workflowId: 'wf_batch', sessionId: 'sess_many_wf', status: 'running' });
    for (let i = 0; i < 510; i++) {
      rows.push({ runId: `wfr_other_tenant_${i}`, workflowId: 'wf_tenanted', tenantId: 'tenant:other', status: 'succeeded' });
    }
    rows.push({ runId: 'wfr_tenanted_active', workflowId: 'wf_tenanted', tenantId: 'tenant:mine', status: 'queued' });
    insertWorkflowRunRows(store, rows);

    const svc = new SessionDeletionService({
      config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmp } },
      stateStore: store,
      localNodeId: 'local',
    });
    const preview = svc.preview('sess_many_wf', 'cleanup');
    assert.ok(preview);
    assert.equal(preview.deletable, false);
    assert.ok(preview.blockers.some((b) => b.code === 'active_workflow' && b.runId === 'wfr_active_old'));
    assert.equal(preview.workflowRunCount, 506);

    const crossTenantIds = store.listWorkflowRunIdsByStatus(
      { workflowId: 'wf_tenanted', tenantId: 'tenant:mine' },
      ['queued', 'running'],
    );
    assert.deepEqual(crossTenantIds, ['wfr_tenanted_active']);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-071: listChatThreads supports non-overlapping offset pages with exact first-user target and preview', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-b071-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    for (let i = 1; i <= 6; i++) {
      const tid = `chat_t${i}`;
      store.appendChatMessage({ threadId: tid, title: `Title ${i}`, targetKind: 'agent', targetId: 'general-assistant', senderRole: 'user', content: `question ${i}` });
      store.appendChatMessage({ threadId: tid, targetKind: 'agent', targetId: 'ops-assistant', senderRole: 'assistant', senderLabel: 'ops-assistant', content: `reply ${i}` });
    }
    const all = store.listChatThreads(undefined, 10);
    assert.equal(all.length, 6);
    assert.equal(all[0]?.threadId, 'chat_t6');
    assert.equal(all[0]?.targetId, 'general-assistant');
    assert.equal(all[0]?.lastMessagePreview, 'reply 6');

    const p1 = store.listChatThreads(undefined, 2, { offset: 0 });
    const p2 = store.listChatThreads(undefined, 2, { offset: 2 });
    const p3 = store.listChatThreads(undefined, 2, { offset: 4 });
    assert.deepEqual(p1.map((t) => t.threadId), ['chat_t6', 'chat_t5']);
    assert.deepEqual(p2.map((t) => t.threadId), ['chat_t4', 'chat_t3']);
    assert.deepEqual(p3.map((t) => t.threadId), ['chat_t2', 'chat_t1']);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-065: ops consult handoff adapts to English, preserves general summary and reads events past 300', async () => {
  const writes: Array<Record<string, unknown>> = [];
  const allEvents = [
    ...Array.from({ length: 320 }, (_, i) => ({ id: i + 1, eventType: 'heartbeat', payload: {} })),
    { id: 321, eventType: 'ops_assistant_consulted', payload: { childRunId: 'run_ops_late', status: 'succeeded', summary: 'Late ops finding', question: 'check' } },
  ];
  const stateStore = {
    listRecentChatMessages: () => [],
    appendChatMessage: (input: Record<string, unknown>) => {
      writes.push(input);
      return { id: writes.length, ...input };
    },
    getEvents: (_runId: string, limit = 500, afterId = 0) => allEvents.filter((e) => e.id > afterId).slice(0, limit),
    listChildTasks: () => [],
    isChatThreadDeleted: () => false,
  } as unknown as StateStore;

  const svc = new AgentTeamService({
    stateStore,
    resolveAgentTarget: (id) => ({ roleId: 'general/researcher', agentId: id, chatExposure: 'assistant' }),
    dispatchTask: async () => ({
      run_id: 'run_parent_en',
      role: 'general/researcher',
      status: 'succeeded',
      summary: 'General synthesis of node health',
    } as unknown as ScheduledTaskView),
    getTaskAsync: async () => null,
    defaultWorkspace: () => process.cwd(),
  });
  await svc.sendChatMessage({ targetKind: 'agent', targetId: 'general-assistant', message: 'check cluster nodes please' });
  const assistants = writes.filter((w) => w['senderRole'] === 'assistant');
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0]?.['content'], 'I consulted the Ops Specialist. Here is their response:');
  assert.equal((assistants[0]?.['metadata'] as Record<string, unknown>)['generalSummary'], 'General synthesis of node health');
  assert.equal(assistants[1]?.['content'], 'Late ops finding');
});

test('BUG-065: runOpsAssistantConsult cancels its child task on timeout and abort', async () => {
  const cancelledOnTimeout: string[] = [];
  const tRes = await runOpsAssistantConsult(
    {
      dispatchTask: async () => ({ run_id: 'child_hang_timeout' }),
      getTask: () => ({ status: 'running', summary: null, resultJson: null, errorMessage: null }),
      getParentTask: () => ({ runId: 'p' }),
      listThreadMessages: () => [],
      appendParentEvent: () => {},
      cancelTask: (id) => { cancelledOnTimeout.push(id); },
      sleep: async () => new Promise((r) => setTimeout(r, 10)),
      maxWaitMs: 25,
    },
    { question: 'slow query' },
  );
  assert.equal(tRes.status, 'timeout');
  assert.deepEqual(cancelledOnTimeout, ['child_hang_timeout']);

  const cancelledOnAbort: string[] = [];
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 15);
  const aRes = await runOpsAssistantConsult(
    {
      dispatchTask: async () => ({ run_id: 'child_hang_abort' }),
      getTask: () => ({ status: 'running', summary: null, resultJson: null, errorMessage: null }),
      getParentTask: () => ({ runId: 'p' }),
      listThreadMessages: () => [],
      appendParentEvent: () => {},
      cancelTask: (id) => { cancelledOnAbort.push(id); },
      sleep: async () => new Promise((r) => setTimeout(r, 10)),
      maxWaitMs: 5000,
    },
    { question: 'abort me', signal: ac.signal },
  );
  assert.equal(aRes.status, 'cancelled');
  assert.deepEqual(cancelledOnAbort, ['child_hang_abort']);
});
