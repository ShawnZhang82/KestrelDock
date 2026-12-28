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
