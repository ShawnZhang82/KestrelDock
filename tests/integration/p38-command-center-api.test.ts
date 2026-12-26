import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('P38 integration: Agent Studio full profile PUT, Teams CRUD, and Chat threads REST API', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p38-api-'));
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
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    const { url } = await server.start();

    // 1. Agent Studio PUT with P33/P36 differentiated profile fields
    const putAgentRes = await fetch(`${url}/api/agents/sec_auditor`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'coding/reviewer',
        version: '1.0.0',
        owner: 'local',
        description: 'Adversarial security reviewer',
        reasoning_style: 'adversarial',
        model_tier: 'deep_reasoning',
        focus_bias: ['security', 'auth'],
        persona_overlay: 'Flag every injection and privilege escalation risk.',
        memory_namespace: 'agent:sec_auditor',
        mcp_tools: [],
      }),
    });
    assert.equal(putAgentRes.status, 200);
    const putAgentJson = (await putAgentRes.json()) as {
      agent: { reasoning_style: string; model_tier: string; focus_bias: string[]; mcp_tools: unknown[] };
    };
    assert.equal(putAgentJson.agent.reasoning_style, 'adversarial');
    assert.equal(putAgentJson.agent.model_tier, 'deep_reasoning');
    assert.deepEqual(putAgentJson.agent.focus_bias, ['security', 'auth']);
    assert.deepEqual(putAgentJson.agent.mcp_tools, []);

    // 2. Teams CRUD via REST
    const createTeamRes = await fetch(`${url}/api/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Red-Blue Security Squad',
        coordination_mode: 'debate',
        lead_role_id: 'coding/reviewer',
        members: [
          { memberId: 'm1', agentId: 'sec_auditor', roleId: 'coding/reviewer', label: 'Red Team' },
          { memberId: 'm2', roleId: 'coding/implementer', label: 'Blue Team' },
        ],
      }),
    });
    assert.equal(createTeamRes.status, 201);
    const createdTeam = (await createTeamRes.json()) as { team: { teamId: string; members: unknown[] } };
    assert.equal(createdTeam.team.members.length, 2);

    const listTeamsRes = await fetch(`${url}/api/teams`);
    assert.equal(listTeamsRes.status, 200);
    const listTeamsJson = (await listTeamsRes.json()) as { teams: Array<{ teamId: string }> };
    assert.equal(listTeamsJson.teams.some((t) => t.teamId === createdTeam.team.teamId), true);

    // 3. Malformed URI check returns 400 cleanly
    const badUri = await fetch(`${url}/api/teams/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // 4. Threads list endpoint
    const threadsRes = await fetch(`${url}/api/agent-chat/threads`);
    assert.equal(threadsRes.status, 200);
    const threadsJson = (await threadsRes.json()) as { threads: unknown[] };
    assert.ok(Array.isArray(threadsJson.threads));

    // 5. Delete team
    const delRes = await fetch(`${url}/api/teams/${encodeURIComponent(createdTeam.team.teamId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
  } finally {
    await server.close();
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
