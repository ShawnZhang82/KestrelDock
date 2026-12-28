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

import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';
import { handleGatewayProjectsSessionsRoutes } from '../../dispatcher/web/routes/gateway-projects-sessions.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';

async function callHandler(handler: (ctx: WebRouteContext) => Promise<boolean>, dispatcher: unknown, method: string, pathname: string, body?: unknown) {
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
  const ctx = { req, res, method, url, pathname: url.pathname, apiPrincipal: null, dispatcher } as unknown as WebRouteContext;
  assert.equal(await handler(ctx), true, `${method} ${pathname} must be handled`);
  return { status: payload.status, json: JSON.parse(payload.text || '{}') as Record<string, any> };
}

test('Task 3: thread & session routes sync bidirectionally and graded delete endpoints enforce blockers/cancel/all/include_chat', async (t) => {
  const { store, dir } = await makeStore(t);
  const baseCfg = loadConfig({ projectRoot: process.cwd() });
  const cfg = { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: dir, runsDir: path.join(dir, 'runs'), outputsDir: path.join(dir, 'outputs'), conversationsDir: path.join(dir, 'conversations') } };
  const deletionFactory = () => new SessionDeletionService({ config: cfg, stateStore: store, localNodeId: 'local' });
  const chatSync = new ChatSessionSyncService({
    stateStore: store,
    localNodeId: 'local',
    createDeletionService: deletionFactory,
    cancelTask: async (runId: string) => {
      store.transitionStatus(runId, 'cancelled', {} as never);
    },
  });
  const agentTeams = new AgentTeamService({
    stateStore: store,
    resolveAgentTarget: () => ({ roleId: 'general/researcher' } as never),
    dispatchTask: async () => ({ run_id: 'unused', status: 'succeeded' } as never),
    getTaskAsync: async () => null,
    defaultWorkspace: () => dir,
  });
  const fakeDispatcher: Record<string, any> = {
    stateStore: store, agentTeams, chatSessionSync: chatSync,
    projectManager: { getProject: (id: string) => (id === 'p_alpha' ? { id, root_path: dir } : null) },
    nodeFederation: { localNodeId: 'local' },
    getSession: (id: string, ten?: string) => store.getSession(id, ten),
    updateSession: (id: string, p: any, ten?: string) => {
      const r = store.updateSession(id, p, ten);
      if (r) chatSync.onSessionUpdated(id, ten);
      return r;
    },
    deleteSession: (id: string, ten?: string) => store.deleteSession(id, ten),
    previewSessionDeletion: (id: string, m: 'cleanup' | 'all', ten?: string) => deletionFactory().preview(id, m, ten),
    deleteSessionData: (id: string, m: 'cleanup' | 'all', ten?: string) => deletionFactory().delete(id, m, ten),
  };

  seedChatMsg(store, 'chat_rtA', '路由测试A');
  seedChatMsg(store, 'chat_rtB', '路由测试B');
  const sidA = chatSync.ensureBoundSession('chat_rtA')!;

  // 1. Thread PATCH syncs to session
  const p1 = await callHandler(handleTeamsRoutes, fakeDispatcher, 'PATCH', '/api/agent-chat/threads/chat_rtA', { title: '线程A改名', archived: true, project_id: 'p_alpha' });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.thread.sessionId, sidA);
  assert.equal(store.getSession(sidA)?.title, '线程A改名');
  assert.equal(store.getSession(sidA)?.archived, true);
  assert.equal(store.getSession(sidA)?.projectId, 'p_alpha');

  // 2. Session PATCH via gateway route syncs back to thread
  const p2 = await callHandler(handleGatewayProjectsSessionsRoutes, fakeDispatcher, 'PATCH', `/api/sessions/${sidA}`, { title: '会话管理改回', archived: false });
  assert.equal(p2.status, 200);
  assert.equal(store.getChatThread('chat_rtA')?.title, '会话管理改回');
  assert.equal(store.getChatThread('chat_rtA')?.archived, false);

  // 3. Deletion preview + active blocker -> 409 -> cancel-tasks -> cleanup succeeds
  store.createTask({
    runId: 'run_rt_blocker', batchId: null, role: 'general/tool_runner', task: 't', requestJson: '{}', affinityKey: 'rb', priority: 0,
    maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: dir, auditContext: makeAudit('run_rt_blocker', 'chat_rtA'),
  });
  // createTask defaults queued (non-terminal)
  const prev1 = await callHandler(handleTeamsRoutes, fakeDispatcher, 'GET', '/api/agent-chat/threads/chat_rtA/deletion-preview?mode=cleanup');
  assert.equal(prev1.status, 200);
  assert.equal(prev1.json.blockers.length > 0, true);
  const delBlocked = await callHandler(handleTeamsRoutes, fakeDispatcher, 'DELETE', '/api/agent-chat/threads/chat_rtA?mode=cleanup');
  assert.equal(delBlocked.status, 409);
  assert.ok(store.getTask('run_rt_blocker'), 'blocked cleanup must not delete task rows');

  const cancelRes = await callHandler(handleTeamsRoutes, fakeDispatcher, 'POST', '/api/agent-chat/threads/chat_rtA/cancel-tasks');
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.cancelled, 1);
  const delOk = await callHandler(handleTeamsRoutes, fakeDispatcher, 'DELETE', '/api/agent-chat/threads/chat_rtA?mode=cleanup');
  assert.equal(delOk.status, 200, JSON.stringify(delOk.json));
  assert.equal(delOk.json.deleted, true);
  assert.equal(store.getChatThread('chat_rtA'), null);
  assert.ok(store.getTask('run_rt_blocker'), 'cleanup still retains task audit row after cancel');

  // 4. Session deletion-preview exposes linked_chat_thread_id and include_chat deletes linked thread
  const sidB = chatSync.ensureBoundSession('chat_rtB')!;
  const sprev = await callHandler(handleGatewayProjectsSessionsRoutes, fakeDispatcher, 'GET', `/api/sessions/${sidB}/deletion-preview?mode=cleanup`);
  assert.equal(sprev.status, 200);
  assert.equal(sprev.json.linked_chat_thread_id, 'chat_rtB');

  // Set chat_rtB's task to succeeded so no blockers
  for (const row of store.listTasksByChatThreadId('chat_rtB')) {
    if (row.status !== 'succeeded') store.transitionStatus(row.runId, 'succeeded', {} as never);
  }
  const delSess = await callHandler(handleGatewayProjectsSessionsRoutes, fakeDispatcher, 'DELETE', `/api/sessions/${sidB}?mode=cleanup&include_chat=1`);
  assert.equal(delSess.status, 200, JSON.stringify(delSess.json));
  assert.equal(store.getSession(sidB), null);
  assert.equal(store.getChatThread('chat_rtB'), null, 'include_chat=1 deletes linked thread chat records too');
  assert.equal(store.isChatThreadDeleted('chat_rtB'), true);

  // 5. sendChatMessage rejects tombstoned thread
  await assert.rejects(
    () => agentTeams.sendChatMessage({ threadId: 'chat_rtB', targetKind: 'agent', targetId: 'general-assistant', message: 'hello again' }),
    (e: unknown) => (e as { code?: string })?.code === 'chat_thread_deleted',
  );
});

test('Task 3: real KestrelDockDispatcher assigns chat parent and subagent child tasks into one dedicated session (not auto_day)', async () => {
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p43-real-disp-'));
  const { KestrelDockDispatcher } = await import('../../dispatcher/core/dispatcher.js');
  const { RoleRegistry } = await import('../../dispatcher/core/registry.js');
  const { ProWorkflowPlatformEngine } = await import('../../dispatcher/pro/workflow-platform-engine.js');
  const { createGenericPlatformProvider } = await import('../../dispatcher/platforms/generic.js');
  const fsSync = await import('node:fs');

  const PROJECT_ROOT = process.cwd();
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths, userDataDir: tmpDir, runsDir: path.join(tmpDir, 'runs'), outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'), workspacesDir: path.join(tmpDir, 'workspaces'),
    agentsFile: path.join(tmpDir, 'agents.yaml'), nodesFile: path.join(tmpDir, 'nodes.yaml'), gatewayFile: path.join(tmpDir, 'gateway.yaml'), sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };
  const baseRoles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, { userRolesDir: path.join(tmpDir, 'ur'), userSkillsDir: path.join(tmpDir, 'us') });
  const customRo = {
    ...baseRoles.requireEnabled('coding/scout'),
    id: 'test/p43_ro', name: 'p43_ro', group: 'test', adapter: 'generic_agent', allowed_workers: ['builtin:generic_agent'], default_worker: 'builtin:generic_agent',
    capability: 'general_research', pre_pipeline: [], tools: [], skills: [], skillContents: [], mcp_tools: [], max_turns: 2, timeout_seconds: 60, max_retries: 0,
  } as never;
  const rolesMap = new Map(baseRoles.listAll().map((r) => [r.id, r]));
  rolesMap.set('test/p43_ro', customRo);
  const schemasMap = new Map<string, Record<string, unknown>>();
  for (const r of baseRoles.listAll()) { const s = baseRoles.getSchema(r.id); if (s) schemasMap.set(r.id, s); }
  schemasMap.set('test/p43_ro', JSON.parse(fsSync.readFileSync(path.join(PROJECT_ROOT, 'schemas/generic-report.json'), 'utf8')) as Record<string, unknown>);
  const registry = new RoleRegistry(rolesMap, schemasMap, 'p43-test');
  fsSync.mkdirSync(path.join(tmpDir, 'clean-ws'), { recursive: true });

  let parentTurn = 0;
  const mockBackend: any = {
    name: 'mock_p43_bk', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'm', isLocal: true,
    capabilities: {}, healthCheck: async () => ({ ok: true }),
    chatCompletion: async (req: any) => {
      const userText = String(req.messages?.find((m: any) => m.role === 'user')?.content ?? '');
      const taskHead = userText.includes('## Task\n') ? userText.split('## Task\n')[1]! : userText;
      if (taskHead.startsWith('P43_CHILD_TASK')) {
        return { content: '子代理只读完成', toolCalls: [], finishReason: 'stop', model: 'm', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return {
          content: '', finishReason: 'tool_calls', model: 'm', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_spec: { role: 'test/p43_ro', label: '只读子手' }, task: 'P43_CHILD_TASK 查一下' }) } }],
        };
      }
      return { content: '主助手最终答复', toolCalls: [], finishReason: 'stop', model: 'm', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
    },
  };
  const cap = { ...baseCfg.capabilityBindings, general_research: { ...baseCfg.capabilityBindings['general_research']!, backend: 'mock_p43_bk', model_id: 'mock-model', reasoning_mode: 'off' as const } } as typeof baseCfg.capabilityBindings;
  const store = new StateStore(paths.sqliteDb, paths.runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths, capabilityBindings: cap, baseProfileCapabilityBindings: cap },
      stateStore: store, registry, workflowPlatform: new ProWorkflowPlatformEngine(),
      platform: { ...createGenericPlatformProvider(), resources: { name: 'm', sample: async () => ({ pressureLevel: 'normal', timestamp: new Date().toISOString() }) } },
      backends: new Map([['mock_p43_bk', mockBackend]]),
    },
  );
  await d.init();
  try {
    await d.upsertAgent({ id: 'general-assistant', subagent_policy: 'auto_all' });
    const r1 = await d.agentTeams.sendChatMessage({ workspace: path.join(tmpDir, 'clean-ws'), targetKind: 'agent', targetId: 'general-assistant', message: '第一条消息 P43_AUTO_CHILD' });
    const threadId = r1.threadId;
    const r2 = await d.agentTeams.sendChatMessage({ threadId, workspace: path.join(tmpDir, 'clean-ws'), targetKind: 'agent', targetId: 'general-assistant', message: '第二条消息' });

    const summary = store.getChatThread(threadId)!;
    assert.ok(summary.sessionId && summary.sessionId.startsWith('cht_'), `expected bound cht_ session on thread summary, got ${summary.sessionId}`);
    assert.equal(store.getSession(summary.sessionId)?.clientId, 'web_chat');

    const tasks = store.listTasksByChatThreadId(threadId);
    assert.ok(tasks.length >= 3, `expected at least 2 parent + 1 child tasks, got ${tasks.length}`);
    assert.equal(tasks.every((t) => t.sessionId === summary.sessionId), true, `all chat tasks must share dedicated session ${summary.sessionId}: ${JSON.stringify(tasks.map((t) => t.sessionId))}`);
    assert.ok(!summary.sessionId.startsWith('auto_day_'));

    // Unbind cleanup on second chat thread so parentTurn reset doesn't affect
    void r2;
  } finally {
    d.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env['KDK_DISABLE_SCHEDULER'];
  }
});
