import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function makeTempConfigDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p35-api-'));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('P35 integration: Web REST API + MCP tools for schedules and persistent agent memory', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dir, cleanup } = makeTempConfigDir();
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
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

    // 1. Validate cron endpoint
    const goodCron = await fetch(`${url}/api/schedules/validate-cron`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron_expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' }),
    });
    assert.equal(goodCron.status, 200);
    const goodCronJson = (await goodCron.json()) as { valid: boolean; nextRunAt: string };
    assert.equal(goodCronJson.valid, true);
    assert.ok(goodCronJson.nextRunAt);

    const badCron = await fetch(`${url}/api/schedules/validate-cron`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron_expr: 'bad-cron' }),
    });
    assert.equal(badCron.status, 400);

    // 2. Create schedule via REST
    const createRes = await fetch(`${url}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Daily Digest Watch',
        target_kind: 'agent',
        target_id: 'general/tool_runner',
        trigger_kind: 'cron',
        cron_expr: '30 8 * * *',
        timezone: 'UTC',
        memory_namespace: 'agent:daily-digest',
        max_daily_runs: 10,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { schedule: { scheduleId: string; enabled: boolean } };
    const scheduleId = created.schedule.scheduleId;
    assert.equal(created.schedule.enabled, true);

    // 3. List & patch schedule
    const listRes = await fetch(`${url}/api/schedules`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { schedules: Array<{ scheduleId: string }> };
    assert.equal(listData.schedules.some((s) => s.scheduleId === scheduleId), true);

    const patchRes = await fetch(`${url}/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { schedule: { enabled: boolean } };
    assert.equal(patched.schedule.enabled, false);

    // 4. Malformed URI returns 400 cleanly
    const badUri = await fetch(`${url}/api/schedules/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // 5. Agent memory REST CRUD
    const putMem = await fetch(`${url}/api/agent-memory/agent%3Adaily-digest/last_brief_date`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'cursor', value: '2026-12-26', summary: 'Last brief sent' }),
    });
    assert.equal(putMem.status, 200);

    const getMem = await fetch(`${url}/api/agent-memory/agent%3Adaily-digest`);
    assert.equal(getMem.status, 200);
    const getMemData = (await getMem.json()) as { entries: Array<{ entryKey: string; value: unknown }> };
    assert.equal(getMemData.entries.length, 1);
    assert.equal(getMemData.entries[0]?.entryKey, 'last_brief_date');
    assert.equal(getMemData.entries[0]?.value, '2026-12-26');

    // 6. Verify MCP server registers and serves all 5 P35 tools
    const mcp = createKestrelDockMcpServer(dispatcher);
    const listToolsHandler = (
      mcp as unknown as {
        _requestHandlers: Map<string, (req: unknown) => Promise<{ tools?: Array<{ name: string }>; content?: Array<{ text: string }> }>>;
      }
    )._requestHandlers.get('tools/list');
    const callToolHandler = (
      mcp as unknown as {
        _requestHandlers: Map<string, (req: unknown) => Promise<{ content?: Array<{ text: string }>; isError?: boolean }>>;
      }
    )._requestHandlers.get('tools/call');
    assert.ok(listToolsHandler && callToolHandler);

    const toolsRes = await listToolsHandler({ method: 'tools/list', params: {} });
    const toolNames = new Set((toolsRes.tools ?? []).map((t) => t.name));
    for (const name of [
      'list_schedules',
      'manage_schedule',
      'trigger_schedule',
      'get_agent_memory',
      'put_agent_memory',
    ]) {
      assert.equal(toolNames.has(name), true, `Missing MCP tool: ${name}`);
    }

    const mcpList = await callToolHandler({
      method: 'tools/call',
      params: { name: 'list_schedules', arguments: {} },
    });
    assert.equal(mcpList.isError, undefined);
    const mcpListBody = JSON.parse(mcpList.content?.[0]?.text ?? '{}') as { count: number };
    assert.equal(mcpListBody.count, 1);

    const mcpMemPut = await callToolHandler({
      method: 'tools/call',
      params: {
        name: 'put_agent_memory',
        arguments: {
          namespace: 'agent:daily-digest',
          key: 'whitelist',
          kind: 'semantic',
          value: ['skip-drafts'],
        },
      },
    });
    assert.equal(mcpMemPut.isError, undefined);

    const mcpMemGet = await callToolHandler({
      method: 'tools/call',
      params: {
        name: 'get_agent_memory',
        arguments: { namespace: 'agent:daily-digest', key: 'whitelist' },
      },
    });
    const mcpMemGetBody = JSON.parse(mcpMemGet.content?.[0]?.text ?? '{}') as { entry: { value: string[] } };
    assert.deepEqual(mcpMemGetBody.entry.value, ['skip-drafts']);

    // 7. Delete schedule
    const delRes = await fetch(`${url}/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
  } finally {
    await server.close();
    dispatcher.shutdown();
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
