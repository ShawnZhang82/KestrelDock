import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { TaskAuditContext } from '../../dispatcher/core/types.js';

async function makeStore(t: test.TestContext) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p43-link-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return { store, dir };
}

function seedChatMsg(store: StateStore, threadId: string, content = 'hi') {
  return store.appendChatMessage({ threadId, title: content.slice(0, 20), targetKind: 'agent', targetId: 'general-assistant', senderRole: 'user', senderLabel: 'You', content });
}

function makeAudit(runId: string, chatThreadId?: string): TaskAuditContext {
  return {
    traceId: 'tr_' + runId, correlationId: 'corr_' + runId, initiator: 'system', initiatorId: 'test',
    originNodeId: 'mac-m5', parentRunId: null, tenantId: null,
    ...(chatThreadId ? { chatThreadId } : {}),
  };
}

test('Task 1: thread meta session_id and tombstone prevent late background messages from resurrecting deleted thread', async (t) => {
  const { store } = await makeStore(t);
  seedChatMsg(store, 'chat_tomb1', 'hello');
  store.touchChatThreadLastWorkspace('chat_tomb1', '/tmp/ws1');

  assert.equal(store.isChatThreadDeleted('chat_tomb1'), false);
  store.setChatThreadSessionId('chat_tomb1', 'cht_session_1');
  assert.equal(store.getChatThreadMeta('chat_tomb1')?.sessionId, 'cht_session_1');
  assert.equal(store.getChatThreadMetaBySessionId('cht_session_1')?.threadId, 'chat_tomb1');

  // Deleting via repository leaves tombstone, not meta deletion
  store.deleteChatThread('chat_tomb1');
  assert.equal(store.getChatThread('chat_tomb1'), null);
  assert.equal(store.isChatThreadDeleted('chat_tomb1'), true);

  // Late background writes attempt to write to deleted thread
  const late = store.appendChatMessage({ threadId: 'chat_tomb1', targetKind: 'agent', targetId: 'general-assistant', senderRole: 'assistant', content: 'late synthesis' });
  assert.equal(late.id, 0, 'late message on tombstoned thread must return non-persisted record');
  assert.equal(store.getChatThread('chat_tomb1'), null, 'thread must NOT resurrect after late message');
  assert.equal(store.listChatMessages('chat_tomb1').length, 0);

  // Meta updates must not clear deleted_at
  store.touchChatThreadLastWorkspace('chat_tomb1', '/tmp/ws2');
  store.upsertChatThreadMeta({ threadId: 'chat_tomb1', title: 'late rename' });
  assert.equal(store.isChatThreadDeleted('chat_tomb1'), true, 'meta updates must not clear deleted_at tombstone');

  // Never had meta before deletion -> also tombstoned
  seedChatMsg(store, 'chat_tomb2', 'second');
  store.deleteChatThread('chat_tomb2');
  assert.equal(store.isChatThreadDeleted('chat_tomb2'), true);

  // markChatThreadDeleted with clearSessionId
  seedChatMsg(store, 'chat_tomb3', 'third');
  store.setChatThreadSessionId('chat_tomb3', 'cht_s3');
  store.markChatThreadDeleted('chat_tomb3', true);
  assert.equal(store.isChatThreadDeleted('chat_tomb3'), true);
  assert.equal(store.getChatThreadMeta('chat_tomb3')?.sessionId, null);
  assert.equal(store.getChatThreadMetaBySessionId('cht_s3'), null);
});

test('Task 1: listTasksByChatThreadId, rebindChatThreadTasks and pruneEmptyAutoSessions only affect exact thread tasks', async (t) => {
  const { store } = await makeStore(t);
  store.createSession({ sessionId: 'auto_day_x_a', title: 'Auto A' });
  store.createSession({ sessionId: 'auto_day_x_empty', title: 'Auto empty' });
  const mk = (runId: string, ctid: string) => store.createTask({
    runId, batchId: null, role: 'general/researcher', task: 't', requestJson: JSON.stringify({ task: 't' }),
    affinityKey: runId, priority: 0, maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: '/tmp',
    auditContext: makeAudit(runId, ctid),
  });
  mk('run_a1', 'chat_owner_A');
  mk('run_a2', 'chat_owner_A');
  mk('run_b1', 'chat_owner_B');

  store.attachTaskToSession('run_a1', 'auto_day_x_a');
  store.attachTaskToSession('run_a2', 'auto_day_x_a');
  store.attachTaskToSession('run_b1', 'auto_day_x_a');

  assert.deepEqual(store.listTasksByChatThreadId('chat_owner_A').map((r) => r.runId).sort(), ['run_a1', 'run_a2']);
  const moved = store.rebindChatThreadTasks('chat_owner_A', 'cht_dedicated_A');
  assert.equal(moved, 2);
  assert.equal(store.listTasksByChatThreadId('chat_owner_A').every((r) => r.sessionId === 'cht_dedicated_A'), true);
  assert.equal(store.listTasksByChatThreadId('chat_owner_B')[0]?.sessionId, 'auto_day_x_a', 'other chat tasks must stay in auto_day session');
  assert.equal(store.pruneEmptyAutoSessions(), 1, 'auto_day_x_empty is empty (pruned=1) while auto_day_x_a still holds run_b1');

  store.attachTaskToSession('run_b1', 'cht_other_B');
  assert.equal(store.pruneEmptyAutoSessions(), 1, 'now empty auto_day_x_a is pruned');
  assert.equal(store.getSession('auto_day_x_a'), null);
  assert.equal(store.getSession('cht_dedicated_A'), null);
});

import {
  ChatSessionSyncService,
  deriveChatBoundSessionId,
} from '../../dispatcher/core/chat-session-sync.js';
import { SessionDeletionService } from '../../dispatcher/core/session-deletion-service.js';
import { loadConfig } from '../../dispatcher/core/config.js';

test('Task 2: ensureBoundSession binds 1:1 session, migrates exact tasks and syncs title/archive/project both ways without recursion', async (t) => {
  const { store, dir } = await makeStore(t);
  const baseCfg = loadConfig({ projectRoot: process.cwd() });
  const cfg = { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: dir, runsDir: path.join(dir, 'runs'), outputsDir: path.join(dir, 'outputs'), conversationsDir: path.join(dir, 'conversations') } };
  const svc = new ChatSessionSyncService({
    stateStore: store,
    localNodeId: 'local',
    createDeletionService: () => new SessionDeletionService({ config: cfg, stateStore: store, localNodeId: 'local' }),
  });

  seedChatMsg(store, 'chat_sync1', '初始会话标题');
  store.upsertChatThreadMeta({ threadId: 'chat_sync1', title: '初始会话标题' });
  store.createSession({ sessionId: 'auto_day_sync_a', title: 'Auto day shared' });
  store.createTask({
    runId: 'run_s1', batchId: null, role: 'general/researcher', task: 't1', requestJson: '{}', affinityKey: 'a', priority: 0,
    maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: dir, auditContext: makeAudit('run_s1', 'chat_sync1'),
  });
  store.attachTaskToSession('run_s1', 'auto_day_sync_a');

  const sid = svc.ensureBoundSession('chat_sync1');
  assert.ok(sid && sid === deriveChatBoundSessionId('chat_sync1'));
  assert.equal(store.getSession(sid!)?.clientId, 'web_chat');
  assert.equal(store.getSession(sid!)?.title, '初始会话标题');
  assert.equal(store.listTasksByChatThreadId('chat_sync1')[0]?.sessionId, sid, 'existing chat task migrated into dedicated session');
  assert.equal(store.getSession('auto_day_sync_a'), null, 'empty auto_day shell pruned after all its tasks migrated');

  // Thread -> session sync via updateThread
  const projId = 'proj_test_x';
  const upd = svc.updateThread({ threadId: 'chat_sync1', title: '同步后的标题', archived: true, projectId: projId });
  assert.equal(upd.title, '同步后的标题');
  const sessAfter = store.getSession(sid!);
  assert.equal(sessAfter?.title, '同步后的标题');
  assert.equal(sessAfter?.archived, true);
  assert.equal(sessAfter?.projectId, projId);
  assert.equal(sessAfter?.workMode, 'project');
  assert.equal(store.getChatThread('chat_sync1')?.archived, true, 'archived state consistent');

  // Session -> thread reverse sync via onSessionUpdated (simulates PATCH /api/sessions/:id)
  store.updateSession(sid!, { title: '会话管理里改的名', archived: false, projectId: null });
  svc.onSessionUpdated(sid!);
  const threadBack = store.getChatThread('chat_sync1');
  assert.equal(threadBack?.title, '会话管理里改的名');
  assert.equal(threadBack?.archived, false);
  assert.equal(threadBack?.projectId, null);
  // Re-check session was not altered back recursively to old values
  assert.equal(store.getSession(sid!)?.title, '会话管理里改的名');
  assert.equal(store.getSession(sid!)?.projectId, null);

  // Project tag preserved (tags) and archived/projectId synced
  assert.ok(sid!.startsWith('cht_'));
});

test('Task 2: cleanup deletion isolates ONLY this chat tasks/files from shared auto_day while chat B stays intact', async (t) => {
  const { store, dir } = await makeStore(t);
  const baseCfg = loadConfig({ projectRoot: process.cwd() });
  const cfg = { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: dir, runsDir: path.join(dir, 'runs'), outputsDir: path.join(dir, 'outputs'), conversationsDir: path.join(dir, 'conversations') } };
  const svc = new ChatSessionSyncService({
    stateStore: store,
    localNodeId: 'local',
    createDeletionService: () => new SessionDeletionService({ config: cfg, stateStore: store, localNodeId: 'local' }),
  });

  const wsA = path.join(dir, 'wsA'); const wsB = path.join(dir, 'wsB');
  await fsp.mkdir(wsA, { recursive: true }); await fsp.mkdir(wsB, { recursive: true });
  seedChatMsg(store, 'chat_clean_A', '会话A标题');
  store.upsertChatThreadMeta({ threadId: 'chat_clean_A', title: '会话A标题' });
  seedChatMsg(store, 'chat_clean_B', '会话B标题');

  // Both tasks start in the SAME shared auto_day session
  store.createSession({ sessionId: 'auto_day_shared_test', title: 'Shared auto day' });
  for (const [runId, ctid, ws] of [['run_CA', 'chat_clean_A', wsA], ['run_CB', 'chat_clean_B', wsB]] as const) {
    store.createTask({
      runId, batchId: null, role: 'general/researcher', task: 't', requestJson: '{}', affinityKey: runId, priority: 0,
      maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: ws, auditContext: makeAudit(runId, ctid),
    });
    store.attachTaskToSession(runId, 'auto_day_shared_test');
    // Put a fake run file into run dir so quarantine moves it
    const runDir = store.getRunDir(runId);
    await fsp.mkdir(runDir, { recursive: true });
    await fsp.writeFile(path.join(runDir, 'dummy-artifact.txt'), `content for ${runId}`);
  }

  // A has a non-terminal task? Set both succeeded by simulating terminal transitions — createTask status is 'queued', update status via transitionStatus
  store.transitionStatus('run_CA', 'succeeded', {} as never);
  store.transitionStatus('run_CB', 'succeeded', {} as never);

  // First test chat_only: should cancel nothing (both terminal), keep tasks & session & files
  const only = await svc.deleteThread({ threadId: 'chat_clean_B', mode: 'chat_only' });
  assert.equal(only.deleted, true);
  assert.equal(store.getChatThread('chat_clean_B'), null);
  assert.ok(store.getTask('run_CB'), 'chat_only keeps task row for B');
  assert.ok(store.getSession('auto_day_shared_test'), 'chat_only keeps auto_day session');

  // Seed a fresh chat C and D sharing an auto_day session for cleanup vs all verification
  seedChatMsg(store, 'chat_clean_C', '清理会话C');
  store.upsertChatThreadMeta({ threadId: 'chat_clean_C', title: '清理会话C' });
  seedChatMsg(store, 'chat_clean_D', '共享会话D');
  store.createTask({
    runId: 'run_CC', batchId: null, role: 'general/researcher', task: 't', requestJson: '{}', affinityKey: 'CC', priority: 0,
    maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: wsA, auditContext: makeAudit('run_CC', 'chat_clean_C'),
  });
  store.createTask({
    runId: 'run_CD', batchId: null, role: 'general/researcher', task: 't', requestJson: '{}', affinityKey: 'CD', priority: 0,
    maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: wsB, auditContext: makeAudit('run_CD', 'chat_clean_D'),
  });
  store.attachTaskToSession('run_CC', 'auto_day_shared_test');
  store.attachTaskToSession('run_CD', 'auto_day_shared_test');
  store.transitionStatus('run_CC', 'succeeded', {} as never);
  store.transitionStatus('run_CD', 'succeeded', {} as never);
  const runDirC = store.getRunDir('run_CC');
  const runDirD = store.getRunDir('run_CD');
  await fsp.mkdir(runDirC, { recursive: true }); await fsp.mkdir(runDirD, { recursive: true });
  await fsp.writeFile(path.join(runDirC, 'c-only.txt'), 'file C');
  await fsp.writeFile(path.join(runDirD, 'd-only.txt'), 'file D');

  const clRes = await svc.deleteThread({ threadId: 'chat_clean_C', mode: 'cleanup' });
  assert.equal(clRes.deleted, true);
  assert.equal(store.getChatThread('chat_clean_C'), null);
  // cleanup keeps task audit rows (check run_CC still exists)
  assert.ok(store.getTask('run_CC'), 'cleanup keeps task audit row');
  assert.equal(store.listTasksByChatThreadId('chat_clean_C')[0]?.sessionId, null, 'cleanup detaches session_id from kept task rows');
  // sibling task and its run dir untouched
  assert.ok(store.getTask('run_CD'), 'sibling chat D task row untouched');
  assert.ok(await fileExists(path.join(runDirD, 'd-only.txt')), 'sibling chat D run file untouched');
  assert.ok(!(await fileExists(path.join(runDirC, 'c-only.txt'))), 'cleaned chat C run file moved to quarantine');
  assert.ok(store.getSession('auto_day_shared_test'), 'shared auto_day session itself not deleted because D still there');

  // all mode requires exact confirm title, then deletes task rows and thread
  seedChatMsg(store, 'chat_clean_D', '共享会话D');
  store.upsertChatThreadMeta({ threadId: 'chat_clean_D', title: '共享会话D' });
  await assert.rejects(
    () => svc.deleteThread({ threadId: 'chat_clean_D', mode: 'all', confirmTitle: '错标题' }),
    (e: unknown) => (e as { code?: string })?.code === 'confirm_title_mismatch',
  );
  assert.ok(store.getTask('run_CD'), 'task row still present after failed title confirmation');
  const allRes = await svc.deleteThread({ threadId: 'chat_clean_D', mode: 'all', confirmTitle: '共享会话D' });
  assert.equal(allRes.deleted, true);
  assert.equal(store.getTask('run_CD'), null, 'all mode deletes task rows');
  assert.ok(!(await fileExists(path.join(runDirD, 'd-only.txt'))), 'all mode moves run file to quarantine');
  assert.equal(store.getChatThread('chat_clean_D'), null);
});

async function fileExists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}
