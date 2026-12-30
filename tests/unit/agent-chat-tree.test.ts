import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function transpileCjs(relPath: string): string {
  const filename = path.join(ROOT, relPath);
  return ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
}

function loadFrontendModule(relPath: string): Record<string, any> {
  const cache = new Map<string, Record<string, any>>();
  const load = (p: string): Record<string, any> => {
    const norm = p.replace(/\\/g, '/');
    if (cache.has(norm)) return cache.get(norm)!;
    const mod = { exports: {} as Record<string, any> };
    cache.set(norm, mod.exports);
    const code = transpileCjs(norm);
    const dir = path.posix.dirname(norm);
    const ctx = vm.createContext({
      module: mod,
      exports: mod.exports,
      require: (id: string) => {
        if (id.startsWith('.')) {
          const base = path.posix.normalize(path.posix.join(dir, id));
          const candidate = fs.existsSync(path.join(ROOT, `${base}.ts`)) ? `${base}.ts` : base;
          return load(candidate);
        }
        throw new Error(`Unexpected external import: ${id}`);
      },
    });
    new vm.Script(code, { filename: norm }).runInContext(ctx);
    return mod.exports;
  };
  return load(relPath);
}

test('Phase 1 backend: team defaultGroupPolicy persists, group init inherits it, syncToTeam updates backing team, and thread filters work', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-chat-tree-'));
  const dbPath = path.join(tmp, 'state.sqlite');
  const store = new StateStore(dbPath, path.join(tmp, 'runs'));
  try {
    const team = store.createTeam({
      name: '架构评审群',
      coordinationMode: 'supervisor',
      defaultGroupPolicy: 'all_discuss',
      leadAgentId: 'general-assistant',
      members: [
        { memberId: 'm1', agentId: 'general-assistant', roleId: 'general/researcher', label: '通用助手' },
        { memberId: 'm2', agentId: 'ops-assistant', roleId: 'ops/operator', label: '运维管家' },
      ],
    });
    assert.equal(team.defaultGroupPolicy, 'all_discuss');

    const svc = new AgentTeamService({
      stateStore: store,
      resolveAgentTarget: (id: string) => ({
        agentId: id,
        roleId: id === 'ops-assistant' ? 'ops/operator' : 'general/researcher',
        chatExposure: 'assistant',
      }),
      dispatchTask: async () => { throw new Error('unused'); },
      getTask: () => null,
      cancelTask: () => false,
      getAgentCatalogSummary: () => ({ agents: [] }),
    } as any);

    const threadId = 'chat_group_sync_1';
    store.appendChatMessage({
      threadId,
      title: '首条群消息',
      targetKind: 'team',
      targetId: team.teamId,
      senderRole: 'user',
      senderLabel: 'You',
      content: '大家讨论一下方案',
    });

    const cfg = svc.getGroupConfig(threadId);
    assert.equal(cfg.policy, 'all_discuss', 'new group thread should inherit team.defaultGroupPolicy');
    assert.equal(cfg.members.length, 2);

    svc.saveGroupConfig(threadId, {
      policy: 'coordinator_only',
      syncToTeam: true,
      members: [
        { memberKey: 'm1', agentId: 'general-assistant', roleId: 'general/researcher', label: '总控', isCoordinator: false },
        { memberKey: 'm2', agentId: 'ops-assistant', roleId: 'ops/operator', label: '运维长', isCoordinator: true },
      ],
    });

    const updatedTeam = store.getTeam(team.teamId)!;
    assert.equal(updatedTeam.defaultGroupPolicy, 'coordinator_only');
    assert.equal(updatedTeam.leadAgentId, 'ops-assistant');
    assert.equal(updatedTeam.members.find((m) => m.agentId === 'ops-assistant')?.label, '运维长');

    store.appendChatMessage({
      threadId: 'chat_agent_ga_1',
      title: '单聊话题',
      targetKind: 'agent',
      targetId: 'general-assistant',
      senderRole: 'user',
      senderLabel: 'You',
      content: 'hello',
    });

    const onlyTeamThreads = store.listChatThreads(undefined, 500, { targetKind: 'team', targetId: team.teamId });
    assert.equal(onlyTeamThreads.length, 1);
    assert.equal(onlyTeamThreads[0]?.threadId, threadId);

    const onlyGaThreads = store.listChatThreads(undefined, 500, { targetKind: 'agent', targetId: 'general-assistant' });
    assert.equal(onlyGaThreads.length, 1);
    assert.equal(onlyGaThreads[0]?.threadId, 'chat_agent_ga_1');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 2 chat-tree-model: builds agent/group tree, preserves system ordering, isolates subagents, and handles search & orphans', () => {
  const m = loadFrontendModule('web/src/lib/chat-tree-model.ts');
  const agents = [
    { id: 'custom-dev', name: '前端专家', role: 'coding/writer', chat_exposure: 'assistant', effective_enabled: true },
    { id: 'ops-assistant', name: '运维管家', role: 'ops/operator', chat_exposure: 'assistant', effective_enabled: true },
    { id: 'general-assistant', name: '通用助手', role: 'general/researcher', chat_exposure: 'assistant', effective_enabled: true },
    { id: 'builtin:coding/reviewer', name: 'Reviewer', role: 'coding/reviewer', chat_exposure: 'subagent', effective_enabled: true },
  ];
  const teams = [
    { id: 'team_review', name: '架构评审群', mode: 'supervisor', members: [{ agentId: 'general-assistant' }, { agentId: 'builtin:coding/reviewer' }] },
  ];
  const threads = [
    { threadId: 't_ga_1', title: '首页设计', targetKind: 'agent', targetId: 'general-assistant', lastActivityAt: '2026-12-29T10:00:00Z' },
    { threadId: 't_grp_1', title: '安全审计', targetKind: 'team', targetId: 'team_review', lastActivityAt: '2026-12-29T11:00:00Z' },
    { threadId: 't_arena_1', title: '方案PK', targetKind: 'arena', targetId: 'team_review,team_b', lastActivityAt: '2026-12-29T09:00:00Z' },
    { threadId: 't_orphan_1', title: '已删助手记录', targetKind: 'agent', targetId: 'deleted-agent', lastActivityAt: '2026-12-29T08:00:00Z' },
  ];

  const tree = m.buildChatTree({ agents, teams, threads, showArchived: false, query: '' });
  assert.deepEqual(
    Array.from(tree.agentNodes.map((n: any) => n.id)),
    ['general-assistant', 'ops-assistant', 'custom-dev'],
    'system assistants pinned first and subagents excluded from 1:1 tree',
  );
  assert.equal(tree.agentNodes[0].threads.length, 1);
  assert.equal(tree.groupNodes.length, 1);
  assert.equal(tree.groupNodes[0].threads.length, 1);
  assert.equal(tree.arenaThreads.length, 1);
  assert.equal(tree.orphanThreads.length, 1);

  const expanded = m.defaultExpandedTreeKeys(agents);
  assert.equal(expanded.has('agent:general-assistant'), true);
  assert.equal(expanded.has('agent:ops-assistant'), false);

  const searched = m.buildChatTree({ agents, teams, threads, showArchived: false, query: '安全审计' });
  assert.equal(searched.agentNodes.length, 0);
  assert.equal(searched.groupNodes.length, 1);
  assert.equal(searched.groupNodes[0].forceExpand, true);
  assert.equal(searched.groupNodes[0].threads[0].threadId, 't_grp_1');
});

test('Phase 2 hash-route: supports #/chat/agent/<id> and #/chat/group/<id> while keeping existing routes intact', () => {
  const hr = loadFrontendModule('web/src/lib/hash-route.ts');
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));

  assert.deepEqual(clone(hr.parseHashRoute('#/chat/agent/general-assistant')), {
    workbench: 'chat',
    subTab: null,
    threadId: null,
    chatTarget: { kind: 'agent', id: 'general-assistant' },
  });
  assert.deepEqual(clone(hr.parseHashRoute('#/chat/group/team_1')), {
    workbench: 'chat',
    subTab: null,
    threadId: null,
    chatTarget: { kind: 'group', id: 'team_1' },
  });
  assert.equal(
    hr.formatHashRoute({ workbench: 'chat', threadId: null, chatTarget: { kind: 'group', id: 'team_1' } }),
    '#/chat/group/team_1',
  );
  assert.equal(
    hr.formatHashRoute({ workbench: 'chat', threadId: 't_1', chatTarget: { kind: 'group', id: 'team_1' } }),
    '#/chat/t_1',
  );
});

test('Phase 2/3 UI wiring: AgentChatTree, AgentChatHeader, CreateGroupModal, QuickAgentModal, and streamlined OmniComposer', () => {
  const app = read('web/src/App.tsx');
  assert.ok(app.includes('<AgentChatTree'), 'App renders AgentChatTree in sidebar');
  assert.ok(app.includes('<AgentChatHeader'), 'App renders AgentChatHeader in 1:1 chat stage');
  assert.ok(app.includes('<CreateGroupModal'), 'App mounts CreateGroupModal');
  assert.ok(app.includes('<QuickAgentModal'), 'App mounts QuickAgentModal');

  const composer = read('web/src/features/chat/OmniComposer.tsx');
  assert.ok(!composer.includes('class="mode-tabs"'), 'OmniComposer removes legacy 4-mode Tab bar');
  assert.ok(composer.includes('data-toggle-workflow-launcher'), 'OmniComposer retains quick workflow launcher');
  assert.ok(composer.includes('data-cancel-sending'), 'OmniComposer keeps Stop button');

  const groupModal = read('web/src/features/chat/GroupMembersModal.tsx');
  assert.ok(groupModal.includes('syncToTeam'), 'GroupMembersModal allows syncing edits back to group defaults');
});


test('chat_pinned split: unpinned assistants go to unpinnedAgentNodes while keeping their threads out of orphanThreads', () => {
  const m = loadFrontendModule('web/src/lib/chat-tree-model.ts');
  const agents = [
    { id: 'general-assistant', name: '旺财', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: true },
    { id: 'kimi_code_assistant', name: 'Kimi', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: false },
    { id: 'ops-assistant', name: 'KDK运维', chat_exposure: 'assistant', effective_enabled: true },
  ];
  const threads = [
    { threadId: 't_kimi_1', title: '三消游戏', targetKind: 'agent', targetId: 'kimi_code_assistant', lastActivityAt: '2026-12-30T10:00:00Z' },
    { threadId: 't_ga_1', title: '日常问答', targetKind: 'agent', targetId: 'general-assistant', lastActivityAt: '2026-12-30T09:00:00Z' },
  ];
  const tree = m.buildChatTree({ agents, teams: [], threads, showArchived: false, query: '' });
  assert.deepEqual(Array.from(tree.agentNodes.map((n: any) => n.id)), ['general-assistant', 'ops-assistant']);
  assert.deepEqual(Array.from(tree.unpinnedAgentNodes.map((n: any) => n.id)), ['kimi_code_assistant']);
  assert.equal(tree.agentNodes[0].chatPinned, true);
  assert.equal(tree.unpinnedAgentNodes[0].chatPinned, false);
  assert.equal(tree.unpinnedAgentNodes[0].threads.length, 1);
  assert.equal(tree.unpinnedAgentNodes[0].threads[0].threadId, 't_kimi_1');
  assert.equal(tree.orphanThreads.length, 0, 'unpinned assistant threads must not become orphan threads');

  const searchedUnpinned = m.buildChatTree({ agents, teams: [], threads, showArchived: false, query: '三消' });
  assert.equal(searchedUnpinned.agentNodes.length, 0);
  assert.equal(searchedUnpinned.unpinnedAgentNodes.length, 1);
  assert.equal(searchedUnpinned.unpinnedAgentNodes[0].forceExpand, true);
});
