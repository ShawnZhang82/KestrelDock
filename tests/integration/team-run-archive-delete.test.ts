import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  for (const d of tmpDirs.splice(0)) {
    await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-team-run-arch-'));
  tmpDirs.push(dir);
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const service = new AgentTeamService({ stateStore: store } as any);
  const callRoute = async (method: string, urlStr: string, body?: Record<string, unknown>) => {
    const u = new URL(urlStr, 'http://127.0.0.1');
    const req: any = body ? (async function* () { yield Buffer.from(JSON.stringify(body)); })() : {};
    let statusCode = 0;
    let text = '';
    const res: any = {
      writeHead(code: number) { statusCode = code; },
      setHeader() {},
      end(b?: string) { text = b ?? ''; },
    };
    const ok = await handleTeamsRoutes({ req, res, method, url: u, pathname: u.pathname, dispatcher: { agentTeams: service } } as any);
    assert.equal(ok, true);
    return { statusCode, body: JSON.parse(text || '{}') };
  };
  return { store, service, callRoute };
}

describe('Team run archive and delete', () => {
  it('archives/restores team runs with archived filtering and deletes terminal runs only', async () => {
    const { store, service } = await setup();
    const r1 = store.createTeamRun({ mode: 'single_team', prompt: 'task 1', teamIds: ['t1'], threadId: 'chat_thread_1' });
    const r2 = store.createTeamRun({ mode: 'arena', prompt: 'arena 1', teamIds: ['t1', 't2'] });
    store.updateTeamRun(r1.teamRunId, { status: 'succeeded' });

    assert.equal(r1.archived, false);
    const activeList = service.listTeamRuns({ archived: false });
    assert.ok(activeList.every((r) => !r.archived));

    const archived = service.archiveTeamRun(r2.teamRunId, true);
    assert.equal(archived?.archived, true);
    assert.equal(service.listTeamRuns({ archived: false }).some((r) => r.teamRunId === r2.teamRunId), false);
    assert.equal(service.listTeamRuns({ archived: true }).some((r) => r.teamRunId === r2.teamRunId), true);
    service.archiveTeamRun(r2.teamRunId, false);
    assert.equal(service.listTeamRuns({ archived: false }).some((r) => r.teamRunId === r2.teamRunId), true);

    assert.throws(() => service.deleteTeamRun(r2.teamRunId), /running/i, 'running run must not be deleted');
    assert.ok(store.getTeamRun(r2.teamRunId));

    const deleted = service.deleteTeamRun(r1.teamRunId);
    assert.equal(deleted, true);
    assert.equal(store.getTeamRun(r1.teamRunId), null);
    assert.equal(service.deleteTeamRun(r1.teamRunId), false);
  });

  it('exposes GET/PATCH/DELETE /api/team-runs routes with archive query filter and running guard', async () => {
    const { store, callRoute } = await setup();
    const done = store.createTeamRun({ mode: 'single_team', prompt: 'done task', teamIds: ['t1'] });
    const running = store.createTeamRun({ mode: 'single_team', prompt: 'running task', teamIds: ['t1'] });
    store.updateTeamRun(done.teamRunId, { status: 'succeeded' });

    const p1 = await callRoute('PATCH', `/api/team-runs/${done.teamRunId}`, { archived: true });
    assert.equal(p1.statusCode, 200);
    assert.equal(p1.body.teamRun.archived, true);

    const badPatch = await callRoute('PATCH', `/api/team-runs/${running.teamRunId}`, { archived: 'yes' });
    assert.equal(badPatch.statusCode, 400);

    const defaultList = await callRoute('GET', '/api/team-runs');
    assert.equal(defaultList.statusCode, 200);
    assert.ok(defaultList.body.runs.every((r: any) => r.archived === false));

    const archList = await callRoute('GET', '/api/team-runs?archived=1');
    assert.equal(archList.body.runs.some((r: any) => r.teamRunId === done.teamRunId), true);

    const delRunning = await callRoute('DELETE', `/api/team-runs/${running.teamRunId}`);
    assert.equal(delRunning.statusCode, 409);
    assert.equal(delRunning.body.error.code, 'team_run_still_running');

    const delDone = await callRoute('DELETE', `/api/team-runs/${done.teamRunId}`);
    assert.equal(delDone.statusCode, 200);
    assert.equal(delDone.body.deleted, true);

    const getDeleted = await callRoute('GET', `/api/team-runs/${done.teamRunId}`);
    assert.equal(getDeleted.statusCode, 404);
  });
});
