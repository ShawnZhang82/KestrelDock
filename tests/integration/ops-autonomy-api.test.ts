import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { loadOpsHubConfig, resolveOpsHubToken } from '../../dispatcher/core/ops-hub-config.js';
import { OPS_ACTION_KINDS } from '../../dispatcher/core/ops-types.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleOpsAutonomyRoutes } from '../../dispatcher/web/routes/ops-autonomy.js';

const HUB_TOKEN = 'super-secret-hub-token-999';

interface RawResponse {
  status: number;
  text: string;
}

async function request(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<RawResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

describe('ops autonomy / ledger / hub-connection REST API', () => {
  let tmpDir: string;
  let store: StateStore;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ops-autonomy-api-'));
    store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const dispatcher = {
      stateStore: store,
      config: { paths: { userDataDir: tmpDir } },
      nodeFederation: { localNodeId: 'test-local' },
    } as unknown as WebRouteContext['dispatcher'];
    server = http.createServer((req, res) => {
      void (async () => {
        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const matched = await handleOpsAutonomyRoutes({
          req,
          res,
          method,
          url,
          pathname: url.pathname,
          apiPrincipal: null,
          dispatcher,
        } as WebRouteContext);
        if (!matched) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found' } }));
        }
      })().catch((err: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'internal_error', message: String(err) } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves GET defaults with circuits for every action kind', async () => {
    const res = await request(baseUrl, 'GET', '/api/ops/autonomy');
    assert.equal(res.status, 200);
    const payload = JSON.parse(res.text) as {
      config: { actions: Record<string, { auto: boolean }> };
      source: string;
      circuits: Record<string, { open_until: string | null; consecutive_failures: number }>;
      hub_configured: boolean;
      hub_node_id: string | null;
    };
    assert.equal(payload.source, 'defaults');
    assert.equal(payload.config.actions.release_rollout?.auto, false);
    assert.equal(payload.hub_configured, false);
    assert.equal(payload.hub_node_id, null);
    for (const kind of OPS_ACTION_KINDS) {
      assert.deepEqual(payload.circuits[kind], { open_until: null, consecutive_failures: 0 });
    }
  });

  it('PUT valid config persists; invalid PUT is rejected without touching the file', async () => {
    const putRes = await request(baseUrl, 'PUT', '/api/ops/autonomy', {
      actions: { hygiene_temp_cleanup: { max_items_per_run: 10 } },
    });
    assert.equal(putRes.status, 200);
    const putPayload = JSON.parse(putRes.text) as { saved: boolean; config: { actions: { hygiene_temp_cleanup: { max_items_per_run: number } } } };
    assert.equal(putPayload.saved, true);
    assert.equal(putPayload.config.actions.hygiene_temp_cleanup.max_items_per_run, 10);

    const getRes = await request(baseUrl, 'GET', '/api/ops/autonomy');
    assert.equal(getRes.status, 200);
    const getPayload = JSON.parse(getRes.text) as { source: string; config: { actions: { hygiene_temp_cleanup: { max_items_per_run: number } } } };
    assert.equal(getPayload.source, 'file');
    assert.equal(getPayload.config.actions.hygiene_temp_cleanup.max_items_per_run, 10);

    const badRes = await request(baseUrl, 'PUT', '/api/ops/autonomy', {
      actions: { release_rollout: { auto: true } },
    });
    assert.equal(badRes.status, 400);
    const badPayload = JSON.parse(badRes.text) as { error: { code: string } };
    assert.equal(badPayload.error.code, 'invalid_ops_autonomy');

    const afterRes = await request(baseUrl, 'GET', '/api/ops/autonomy');
    const afterPayload = JSON.parse(afterRes.text) as { config: { actions: { hygiene_temp_cleanup: { max_items_per_run: number } } } };
    assert.equal(afterPayload.config.actions.hygiene_temp_cleanup.max_items_per_run, 10);
  });

  it('lists recent ledger rows compactly and validates action_kind', async () => {
    store.opsInsertLedger({
      ledgerId: 'led_api_1',
      idempotencyKey: 'idem_api_1',
      actionKind: 'hygiene_temp_cleanup',
      targetNodeId: 'test-local',
      decision: 'auto',
      status: 'succeeded',
      reasons: ['policy'],
      params: { secret_param: 'hidden-blob' },
      result: null,
      verification: null,
      workflowRunId: null,
      approvalNodeId: null,
      initiator: 'ops/operator',
      actor: 'ops-engine',
      startedAt: null,
      finishedAt: null,
    });
    store.opsFinishLedger('led_api_1', 'succeeded', { items: 3 }, { verified: true });
    store.opsInsertLedger({
      ledgerId: 'led_api_2',
      idempotencyKey: 'idem_api_2',
      actionKind: 'restart_managed_node_service',
      targetNodeId: 'test-local',
      decision: 'require_approval',
      status: 'awaiting_approval',
      reasons: ['circuit warm'],
      params: {},
      result: null,
      verification: null,
      workflowRunId: null,
      approvalNodeId: null,
      initiator: 'ops/operator',
      actor: 'ops-engine',
      startedAt: null,
      finishedAt: null,
    });

    const res = await request(baseUrl, 'GET', '/api/ops/autonomy/ledger?limit=1');
    assert.equal(res.status, 200);
    const payload = JSON.parse(res.text) as {
      items: Array<Record<string, unknown>>;
    };
    assert.equal(payload.items.length, 1);
    const item = payload.items[0]!;
    assert.equal(item['ledger_id'], 'led_api_2');
    assert.equal(item['action_kind'], 'restart_managed_node_service');
    assert.equal(item['verification_verified'], null);
    assert.ok(!('params' in item), 'compact list must omit params blob');
    assert.ok(!('result' in item), 'compact list must omit result blob');

    const filtered = await request(baseUrl, 'GET', '/api/ops/autonomy/ledger?action_kind=hygiene_temp_cleanup');
    assert.equal(filtered.status, 200);
    const filteredPayload = JSON.parse(filtered.text) as { items: Array<{ ledger_id: string; verification_verified: boolean | null }> };
    assert.equal(filteredPayload.items.length, 1);
    assert.equal(filteredPayload.items[0]!.ledger_id, 'led_api_1');
    assert.equal(filteredPayload.items[0]!.verification_verified, true);

    const bogus = await request(baseUrl, 'GET', '/api/ops/autonomy/ledger?action_kind=bogus');
    assert.equal(bogus.status, 400);
    assert.equal((JSON.parse(bogus.text) as { error: { code: string } }).error.code, 'invalid_action_kind');

    const badLimit = await request(baseUrl, 'GET', '/api/ops/autonomy/ledger?limit=0');
    assert.equal(badLimit.status, 400);
  });

  it('PUT hub-connection stores token in a 0600 secrets file and never echoes it; blank-token update preserves it', async () => {
    const putRes = await request(baseUrl, 'PUT', '/api/ops/hub-connection', {
      hub_url: 'http://100.104.252.87:8790',
      hub_node_id: 'kdk-hub',
      token: HUB_TOKEN,
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.text.includes(HUB_TOKEN), false, 'response must never contain the token');
    const putPayload = JSON.parse(putRes.text) as {
      saved: boolean;
      configured: boolean;
      hub_url: string;
      hub_node_id: string;
      has_token: boolean;
      token_env: string | null;
    };
    assert.equal(putPayload.saved, true);
    assert.equal(putPayload.configured, true);
    assert.equal(putPayload.hub_url, 'http://100.104.252.87:8790');
    assert.equal(putPayload.has_token, true);
    assert.equal(putPayload.token_env, null);

    const hubYaml = fs.readFileSync(path.join(tmpDir, 'ops-hub.yaml'), 'utf8');
    assert.equal(hubYaml.includes(HUB_TOKEN), false, 'ops-hub.yaml must never contain the token');

    const tokenPath = path.join(tmpDir, 'secrets', 'hub-token');
    const stat = fs.statSync(tokenPath);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), HUB_TOKEN);

    const getRes = await request(baseUrl, 'GET', '/api/ops/hub-connection');
    assert.equal(getRes.status, 200);
    const getPayload = JSON.parse(getRes.text) as { configured: boolean; hub_url: string; has_token: boolean; token_env: string | null };
    assert.equal(getPayload.configured, true);
    assert.equal(getPayload.has_token, true);
    assert.equal(getPayload.token_env, null);
    assert.equal(getRes.text.includes(HUB_TOKEN), false);

    const partialRes = await request(baseUrl, 'PUT', '/api/ops/hub-connection', {
      hub_url: 'http://100.104.252.87:8790',
      hub_node_id: 'kdk-hub-renamed',
    });
    assert.equal(partialRes.status, 200);
    const savedCfg = loadOpsHubConfig(tmpDir);
    assert.ok(savedCfg);
    assert.equal(savedCfg.hub_node_id, 'kdk-hub-renamed');
    assert.equal(resolveOpsHubToken(savedCfg), HUB_TOKEN, 'blank-token update must preserve the stored token');

    const missingUrl = await request(baseUrl, 'PUT', '/api/ops/hub-connection', { token: 'x' });
    assert.equal(missingUrl.status, 400);
    assert.equal((JSON.parse(missingUrl.text) as { error: { code: string } }).error.code, 'invalid_hub_connection');
  });

  it('POST hub-connection/test reports unreachable Hub quickly without leaking the token; rejects malformed URL with 400', async () => {
    await request(baseUrl, 'PUT', '/api/ops/hub-connection', {
      hub_url: 'http://127.0.0.1:1',
      hub_node_id: 'kdk-hub',
    });

    const started = Date.now();
    const res = await request(baseUrl, 'POST', '/api/ops/hub-connection/test', {});
    const elapsedMs = Date.now() - started;
    assert.equal(res.status, 200);
    assert.ok(elapsedMs < 5000, `test call took ${elapsedMs}ms`);
    const payload = JSON.parse(res.text) as { ok: boolean; code: string; message?: string };
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'hub_unreachable');
    assert.equal(res.text.includes(HUB_TOKEN), false, 'test result must never contain the token');

    const badUrl = await request(baseUrl, 'POST', '/api/ops/hub-connection/test', {
      hub_url: 'not-a-url',
      token: 'draft-token-123',
    });
    assert.equal(badUrl.status, 400);
    assert.equal((JSON.parse(badUrl.text) as { error: { code: string } }).error.code, 'invalid_hub_url');
    assert.equal(badUrl.text.includes('draft-token-123'), false);
  });

  it('registers handleOpsAutonomyRoutes in the web server route pipeline', () => {
    const serverSource = fs.readFileSync(
      path.resolve(process.cwd(), 'dispatcher', 'web', 'server.ts'),
      'utf8',
    );
    assert.ok(serverSource.includes('handleOpsAutonomyRoutes'));
    assert.ok(serverSource.includes("from './routes/ops-autonomy.js'"));
  });
});
