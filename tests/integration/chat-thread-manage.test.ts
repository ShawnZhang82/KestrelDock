import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';
import { ChatSessionSyncService } from '../../dispatcher/core/chat-session-sync.js';
import { SessionDeletionService } from '../../dispatcher/core/session-deletion-service.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';

async function callRoute(dispatcher: unknown, method: string, pathname: string, body?: unknown, apiPrincipal: Record<string, unknown> | null = null) {
  const payload = { status: 0, text: '' };
  const chunks = body !== undefined ? [JSON.stringify(body)] : [];
  const req = Readable.from(chunks) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() { /* noop */ },
    end(chunk?: string) { if (chunk) payload.text += String(chunk); },
  } as unknown as ServerResponse;
  const url = new URL(`http://localhost${pathname}`);
  const ctx = { req, res, method, url, pathname: url.pathname, apiPrincipal, dispatcher } as unknown as WebRouteContext;
  assert.equal(await handleTeamsRoutes(ctx), true);
  return { status: payload.status, json: JSON.parse(payload.text || '{}') as Record<string, any> };
}

test('chat thread management APIs support rename, archive/unarchive, project link, tenant isolation and cascade delete', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-thread-manage-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const fakeDispatcher = {
    agentTeams: new AgentTeamService({
      stateStore: store,
      resolveAgentTarget: () => ({ roleId: 'general/researcher' } as never),
      dispatchTask: async () => ({ run_id: 'unused', status: 'succeeded' } as never),
      getTaskAsync: async () => null,
      defaultWorkspace: () => dir,
    }),
    stateStore: store,
    chatSessionSync: new ChatSessionSyncService({
      stateStore: store,
      localNodeId: 'local',
      createDeletionService: () => new SessionDeletionService({ config: { ...loadConfig({ projectRoot: process.cwd() }), paths: { ...loadConfig({ projectRoot: process.cwd() }).paths, userDataDir: dir, runsDir: path.join(dir, 'runs') } }, stateStore: store, localNodeId: 'local' }),
    }),
    projectManager: {
      getProject: (id: string) => (id === 'proj_alpha' ? { id, root_path: '/tmp/proj_alpha', title: 'Alpha Project' } : null),
    },
    subagentProposals: { getForThread: () => [] },
  };

  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  store.appendChatMessage({ threadId: 'thread_1', title: '原始标题1', targetKind: 'agent', targetId: 'general-assistant', senderRole: 'user', senderLabel: 'You', content: 'hello 1' });
  store.appendChatMessage({ threadId: 'thread_1', targetKind: 'agent', targetId: 'general-assistant', senderRole: 'assistant', senderLabel: 'agent', content: 'reply 1' });
  store.appendChatMessage({ threadId: 'thread_2', title: '第二个会话', targetKind: 'agent', targetId: 'general-assistant', senderRole: 'user', senderLabel: 'You', content: 'hello 2' });
  store.appendChatMessage({ threadId: 'thread_other_tenant', title: '租户B会话', targetKind: 'agent', targetId: 'general-assistant', senderRole: 'user', senderLabel: 'You', content: 'secret' , tenantId: 'tenant_b' });

  // Initial list hides nothing (none archived yet) and excludes nothing for operator
  const initList = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads');
  assert.equal(initList.status, 200);
  const ids0 = initList.json.threads.map((x: any) => x.threadId);
  assert.ok(ids0.includes('thread_1') && ids0.includes('thread_2'));
  assert.equal(initList.json.threads.find((x: any) => x.threadId === 'thread_1').archived, false);

  // Rename
  const ren = await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { title: '重命名后的会话' });
  assert.equal(ren.status, 200, JSON.stringify(ren.json));
  assert.equal(ren.json.thread.title, '重命名后的会话');
  const afterRenList = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads');
  assert.equal(afterRenList.json.threads.find((x: any) => x.threadId === 'thread_1').title, '重命名后的会话');

  // Validation errors
  assert.equal((await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { title: '   ' })).status, 400);
  assert.equal((await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', {})).status, 400);
  assert.equal((await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_missing', { title: 'x' })).status, 404);

  // Project link / invalid project / unlink
  assert.equal((await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { project_id: 'missing_proj' })).status, 404);
  const linked = await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { project_id: 'proj_alpha' });
  assert.equal(linked.status, 200);
  assert.equal(linked.json.thread.projectId, 'proj_alpha');
  const unlinked = await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { project_id: null });
  assert.equal(unlinked.json.thread.projectId, null);

  // Archive & archivedOnly listing
  const arch = await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { archived: true });
  assert.equal(arch.status, 200);
  assert.equal(arch.json.thread.archived, true);
  const activeList = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads');
  assert.ok(!activeList.json.threads.some((x: any) => x.threadId === 'thread_1'), 'archived thread hidden from active list');
  assert.ok(activeList.json.threads.some((x: any) => x.threadId === 'thread_2'), 'non-archived thread still visible');
  const archList = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads?archived=only');
  assert.deepEqual(archList.json.threads.map((x: any) => x.threadId), ['thread_1']);

  // Unarchive restores to active list
  await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_1', { archived: false });
  assert.ok((await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads')).json.threads.some((x: any) => x.threadId === 'thread_1'));
  assert.equal((await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads?archived=only')).json.threads.length, 0);

  // Cross-tenant PATCH denied (404) and cannot read other tenant's threads
  const crossPatch = await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_other_tenant', { title: 'hacked' }, { tenantId: 'tenant_a', platformWide: false });
  assert.equal(crossPatch.status, 404);
  const tenantAGet = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads', undefined, { tenantId: 'tenant_a', platformWide: false });
  assert.ok(!tenantAGet.json.threads.some((x: any) => x.threadId === 'thread_other_tenant'));
  const tenantBGet = await callRoute(fakeDispatcher, 'GET', '/api/agent-chat/threads', undefined, { tenantId: 'tenant_b', platformWide: false });
  assert.ok(tenantBGet.json.threads.some((x: any) => x.threadId === 'thread_other_tenant'));

  // Delete cascades meta rows
  await callRoute(fakeDispatcher, 'PATCH', '/api/agent-chat/threads/thread_2', { title: '临时', archived: true });
  const del = await callRoute(fakeDispatcher, 'DELETE', '/api/agent-chat/threads/thread_2');
  assert.equal(del.status, 200);
  assert.equal(store.getChatThread('thread_2'), null, 'thread summary must be gone after delete');
  assert.equal(store.listSubagentProposals({ threadId: 'thread_2' }).length, 0);
});

test('sendChatMessage records last_workspace for thread conversion defaults', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-thread-ws-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const svc = new AgentTeamService({
    stateStore: store,
    resolveAgentTarget: () => ({ roleId: 'general/researcher', agentId: 'general-assistant', chatExposure: 'assistant', delegationEnabled: false } as never),
    dispatchTask: async () => ({ run_id: 'run_ws_1', status: 'succeeded', summary: 'ok' } as never),
    getTaskAsync: async () => null,
    defaultWorkspace: () => '/tmp',
  });
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const res = await svc.sendChatMessage({ targetKind: 'agent', targetId: 'general-assistant', message: 'test workspace', workspace: dir });
  const summary = store.getChatThread(res.threadId);
  assert.ok(summary);
  assert.equal(summary.lastWorkspace, dir);
});
