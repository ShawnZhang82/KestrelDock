import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { buildFrozenPrefixPrompt } from '../../dispatcher/core/prefix.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { handleAgentsRoutes } from '../../dispatcher/web/routes/agents.js';
import { inferPermissionProfileFromLegacy } from '../../dispatcher/core/permission-profile.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function createIsolatedDispatcher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p39-'));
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

test('P39.1 Agent-scoped skills validate required_tools fail-closed and merge into frozen prefix', () => {
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    const allSkills = dispatcher.registry.listSkills();
    assert.ok(allSkills.length > 0, 'Built-in shared skills catalog must be non-empty');

    // Find a role that has office_create_docx / office_create_xlsx (e.g. office/gworkspace_assistant or office/doc_assistant)
    const docRole = dispatcher.registry.get('office/doc_assistant');
    assert.ok(docRole);
    const wordSkill = allSkills.find((s) => s.id === 'office/word-docs');
    assert.ok(wordSkill);

    // Binding a skill whose required_tools are satisfied by the Role succeeds
    const validAgent = dispatcher.upsertAgent({
      id: 'p39_doc_specialist',
      role: 'office/doc_assistant',
      skills: ['office/word-docs'],
      persona_overlay: 'Write crisp executive summaries with tables.',
      memory_namespace: 'agent:p39_doc_specialist',
    });
    assert.deepEqual(validAgent.skills, ['office/word-docs']);

    // Verify resolveSkillsForRole merges cleanly into buildFrozenPrefixPrompt
    const mergedSkills = dispatcher.registry.resolveSkillsForRole(docRole, ['office/word-docs']);
    const prefix = buildFrozenPrefixPrompt({
      role: { ...docRole, skillContents: mergedSkills },
      request: { role: 'office/doc_assistant', task: 'Draft brief' },
      workspace: {
        workdir: process.cwd(),
        sourceWorkspace: process.cwd(),
        strategy: 'read_only',
        baseRevision: 'HEAD',
        isDirty: false,
        cleanup: async () => {},
      } as unknown as Parameters<typeof buildFrozenPrefixPrompt>[0]['workspace'],
    });
    assert.match(prefix.systemPrompt, /### Skill:/);

    // Implicit Role-bound skill resolution still fails closed when required_tools exceed Role tools
    const reviewerRole = dispatcher.registry.get('coding/reviewer');
    assert.ok(reviewerRole);
    assert.throws(
      () => dispatcher.registry.resolveSkillsForRole(reviewerRole, ['office/word-docs']),
      /requires tool\(s\) not granted/,
    );
    // Strict save rejects skills whose required_tools are missing from final tools (no auto-grant widening)
    assert.throws(
      () => dispatcher.upsertAgent({
        id: 'p39_missing_tool_agent',
        role: 'coding/reviewer',
        skills: ['office/word-docs'],
      }),
      /office_create_docx|requires tool/i,
    );
    const compatibleSkillAgent = dispatcher.upsertAgent({
      id: 'p39_independent_skill_agent',
      role: 'office/doc_assistant',
      skills: ['office/word-docs'],
    });
    assert.deepEqual(compatibleSkillAgent.skills, ['office/word-docs']);

    // Path traversal or non-canonical skill ref fails closed
    assert.throws(
      () =>
        dispatcher.upsertAgent({
          id: 'p39_traversal_agent',
          role: 'office/doc_assistant',
          skills: ['../etc/passwd'],
        }),
    );
  } finally {
    cleanup();
  }
});

test('P39.2 Tri-state MCP update (inherit / subset / none) persists cleanly via REST API and catalog', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    const { url } = await server.start();

    // 1. Create agent with mcp_tools=[] (none) + skills + soul + memory_namespace
    const r1 = await fetch(`${url}/api/agents/p39_mcp_agent`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'office/doc_assistant',
        persona_overlay: 'Focus on crisp formatting.',
        skills: ['office/word-docs'],
        mcp_tools: [],
        memory_namespace: 'agent:p39_mcp_agent',
      }),
    });
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as { agent: { mcp_tools?: unknown[]; skills?: string[] } };
    assert.deepEqual(j1.agent.mcp_tools, []);
    assert.deepEqual(j1.agent.skills, ['office/word-docs']);

    // 2. Reset mcp_tools to null (inherit Role default)
    const r2 = await fetch(`${url}/api/agents/p39_mcp_agent`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'office/doc_assistant',
        mcp_tools: null,
      }),
    });
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as { agent: { mcp_tools?: unknown[] } };
    assert.equal(j2.agent.mcp_tools, undefined);

    // 3. Verify /api/agents/catalog surfaces skills, persona_overlay, memory_namespace
    const catRes = await fetch(`${url}/api/agents/catalog`);
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as {
      agents: Array<{ id: string; skills?: string[]; persona_overlay?: string; memory_namespace?: string }>;
    };
    const found = catJson.agents.find((a) => a.id === 'p39_mcp_agent');
    assert.ok(found);
    assert.deepEqual(found.skills, ['office/word-docs']);
    assert.equal(found.persona_overlay, 'Focus on crisp formatting.');
    assert.equal(found.memory_namespace, 'agent:p39_mcp_agent');
  } finally {
    await server.close();
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P39.2 Chat completion auto-consolidates episodic summary, cursor_updates, and memory_updates into memory_namespace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p39-mem-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  try {
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => ({
        run_id: 'run_chat_mem_1',
        status: 'succeeded',
        summary: 'Identified 2 latency bottlenecks in SQLite indexing.',
        result: {
          summary: 'Identified 2 latency bottlenecks in SQLite indexing.',
          cursor_updates: { last_audited_commit: '9988aa' },
          memory_updates: { db_rule: 'Always index tenant_id + updated_at' },
        },
      }),
      getTaskAsync: async () => null,
      resolveAgentTarget: () => ({
        roleId: 'coding/reviewer',
        agentId: 'perf_auditor',
        memoryNamespace: 'agent:perf_auditor',
      }),
      defaultWorkspace: () => process.cwd(),
    });

    await svc.sendChatMessage({
      targetKind: 'agent',
      targetId: 'perf_auditor',
      message: 'Check SQLite query latency.',
    });

    const entries = store.listAgentMemoryEntries('agent:perf_auditor');
    const byKey = new Map(entries.map((e) => [e.entryKey, e]));
    assert.equal(byKey.get('last_audited_commit')?.kind, 'cursor');
    assert.equal(byKey.get('last_audited_commit')?.value, '9988aa');
    assert.equal(byKey.get('db_rule')?.kind, 'semantic');
    assert.equal(byKey.get('db_rule')?.value, 'Always index tenant_id + updated_at');
    const episodic = byKey.get('chat_run_chat_mem_1');
    assert.equal(episodic?.kind, 'episodic');
    assert.match(String(episodic?.summary), /SQLite/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P39.4 Cross-node federated dispatch propagates Hub Agent Soul, persistent memory, and extra skills without leaking agent_id', async () => {
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  let capturedPayload: Record<string, unknown> | null = null;
  try {
    await dispatcher.nodeFederation.saveNode({
      id: 'mock_remote_node',
      title: 'Mock Remote Node',
      url: 'https://mock-remote.internal',
      enabled: true,
      trust_zone: 'private_lan',
    });
    dispatcher.nodeFederation.callRemoteMcpTool = (async (
      _nodeId: string,
      _toolName: string,
      args: Record<string, unknown>,
    ) => {
      capturedPayload = args;
      return {
        run_id: 'remote_run_p39',
        role: String(args['role'] ?? ''),
        status: 'succeeded',
        summary: 'Security first, verify everything',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 12,
        cost_usd: 0,
      };
    }) as typeof dispatcher.nodeFederation.callRemoteMcpTool;

    const docRole = dispatcher.registry.get('office/doc_assistant');
    assert.ok(docRole);
    const roleToolSet = new Set(docRole.tools);
    const extraSkill = dispatcher.registry
      .listSkills()
      .find((s) => s.required_tools.every((t) => roleToolSet.has(t)) && !docRole.skills.includes(s.id));
    assert.ok(extraSkill, 'Expected at least one compatible shared skill not inherited by office/doc_assistant');

    dispatcher.upsertAgent({
      id: 'p39_federated_agent',
      role: 'office/doc_assistant',
      persona_overlay: 'Always conclude with a verification stamp.',
      reasoning_style: 'conservative',
      skills: [extraSkill.id],
      memory_namespace: 'agent:p39_federated_agent',
    });
    dispatcher.putAgentMemoryEntry({
      namespace: 'agent:p39_federated_agent',
      entryKey: 'project_motto',
      kind: 'semantic',
      value: 'Security first, verify everything',
    });

    const summary = await dispatcher.dispatchTask(
      {
        agent_id: 'p39_federated_agent',
        target_node: 'mock_remote_node',
        task: 'State our remembered project_motto.',
      },
      {
        auditContext: {
          initiator: 'web_api',
          initiatorId: 'dashboard-command-center',
          tenantId: null,
          platformOperator: true,
        },
      },
    );
    assert.equal(summary.status, 'succeeded');
    assert.ok(capturedPayload, 'Remote worker should have received dispatch_task payload');
    const payload = capturedPayload as Record<string, unknown>;
    assert.equal(payload['agent_id'], undefined, 'Remote payload must strip agent_id');
    assert.equal(payload['role'], 'office/doc_assistant');
    const remoteTask = String(payload['task'] ?? '');
    assert.match(remoteTask, /## Agent Profile: p39_federated_agent/);
    assert.match(remoteTask, /Always conclude with a verification stamp\./);
    assert.match(remoteTask, /project_motto\*\*: Security first, verify everything/);
    assert.match(remoteTask, /### Agent-Scoped Shared Skills/);
    assert.match(remoteTask, /State our remembered project_motto\./);
  } finally {
    cleanup();
  }
});

test('P41 Permission profile persists on custom and overlay Agents via REST and validates values', async () => {
  const { dir, dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    assert.equal(inferPermissionProfileFromLegacy({ write_access: 'none', permission_tier: 'read' }), 'read_only');
    assert.equal(inferPermissionProfileFromLegacy({ write_access: 'workspace_direct', permission_tier: 'write' }), 'daily_collab');
    assert.equal(inferPermissionProfileFromLegacy({ write_access: 'none', permission_tier: 'execute' }), 'trusted_auto');

    const putAgent = async (id: string, body: Record<string, unknown>) => {
      const req = (async function* () { yield Buffer.from(JSON.stringify(body)); })() as unknown as Parameters<typeof handleAgentsRoutes>[0]['req'];
      const u = new URL(`/api/agents/${id}`, 'http://127.0.0.1');
      let statusCode = 0;
      let text = '';
      const res = {
        writeHead(code: number) { statusCode = code; },
        setHeader() {},
        end(b?: string) { text = b ?? ''; },
      } as unknown as Parameters<typeof handleAgentsRoutes>[0]['res'];
      const handled = await handleAgentsRoutes({ req, res, method: 'PUT', url: u, pathname: u.pathname, dispatcher } as Parameters<typeof handleAgentsRoutes>[0]);
      assert.equal(handled, true);
      return { statusCode, body: JSON.parse(text || '{}') as Record<string, any> };
    };

    const bad = await putAgent('pp_test_helper', { role: 'general/researcher', permission_profile: 'super_admin' });
    assert.equal(bad.statusCode, 400);
    assert.ok(String(bad.body.error?.message ?? '').includes('permission_profile'));

    const created = await putAgent('pp_test_helper', { role: 'general/researcher', chat_exposure: 'assistant', permission_profile: 'trusted_auto' });
    assert.equal(created.statusCode, 200, JSON.stringify(created.body));
    const detail1 = dispatcher.getAgentConfig('pp_test_helper')?.agent as Record<string, unknown>;
    assert.equal(detail1?.['permission_profile'], 'trusted_auto');
    assert.equal(detail1?.['effective_permission_profile'], 'trusted_auto');

    const untouched = await putAgent('pp_test_helper', { role: 'general/researcher' });
    assert.equal(untouched.statusCode, 200);
    assert.equal((dispatcher.getAgentConfig('pp_test_helper')?.agent as Record<string, unknown>)?.['permission_profile'], 'trusted_auto');

    const cleared = await putAgent('pp_test_helper', { role: 'general/researcher', permission_profile: null });
    assert.equal(cleared.statusCode, 200);
    const clearedAgent = dispatcher.getAgentConfig('pp_test_helper')?.agent as Record<string, unknown>;
    assert.equal(clearedAgent?.['permission_profile'], null);
    assert.equal(clearedAgent?.['effective_permission_profile'], null);
    assert.equal(typeof clearedAgent?.['recommended_permission_profile'], 'string');

    const unsetAgent = await putAgent('pp_unset_role_baseline', { role: 'general/researcher', chat_exposure: 'assistant' });
    assert.equal(unsetAgent.statusCode, 200);
    const unsetDetail = dispatcher.getAgentConfig('pp_unset_role_baseline')?.agent as Record<string, unknown>;
    assert.equal(unsetDetail?.['permission_profile'], null);
    const regRole = dispatcher.agentRegistry.getAgent('pp_unset_role_baseline');
    assert.ok(regRole);
    const { buildPreQueueEffectiveRole } = await import('../../dispatcher/core/agent-effective-config.js');
    const preRole = buildPreQueueEffectiveRole(dispatcher.registry.requireEnabled('general/researcher'), regRole!, dispatcher.registry);
    assert.equal(preRole.permission_tier, dispatcher.registry.requireEnabled('general/researcher').permission_tier);
    assert.equal(preRole.write_access, dispatcher.registry.requireEnabled('general/researcher').write_access);

    const overlay = await putAgent('general-assistant', { permission_profile: 'read_only' });
    assert.equal(overlay.statusCode, 200, JSON.stringify(overlay.body));
    assert.equal((dispatcher.getAgentConfig('general-assistant')?.agent as Record<string, unknown>)?.['permission_profile'], 'read_only');
  } finally {
    cleanup();
  }
  void dir;
});
