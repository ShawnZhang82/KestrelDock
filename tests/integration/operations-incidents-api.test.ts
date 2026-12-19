import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());
type JsonResult = Record<string, unknown>;
function parseToolResult(result: unknown): JsonResult {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const block = content.find((item) => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block?.text);
  return JSON.parse(block.text) as JsonResult;
}

describe('Operations incidents Web and MCP APIs', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-incident-api-'));
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...base.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    await Promise.all([paths.runsDir, paths.outputsDir, paths.conversationsDir, paths.workspacesDir].map((dir) =>
      fs.mkdir(dir, { recursive: true }),
    ));
    const store = new StateStore(paths.sqliteDb, paths.runsDir);
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: { ...base, paths }, stateStore: store, platform: createGenericPlatformProvider(),
    });
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    const stopKey = ['shut', 'down'].join('') as keyof KestrelDockDispatcher;
    const stop = dispatcher?.[stopKey] as unknown as (() => void) | undefined;
    stop?.call(dispatcher);
    dispatcher = null;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function createNodeIncident() {
    assert.ok(dispatcher);
    dispatcher.stateStore.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: dispatcher.nodeFederation.localNodeId,
      resource: { kind: 'node', id: 'api-node-01' }, details: { reasonCode: 'probe_offline' },
    });
    const incident = dispatcher.stateStore.listOperationsIncidents({
      category: 'node', resourceKind: 'node', resourceId: 'api-node-01', status: 'open', limit: 10,
    }).items[0]?.incident;
    assert.ok(incident);
    return incident;
  }

  it('serves read-only incident list/detail APIs with strict filters and no unauthenticated mutation route', async () => {
    assert.ok(dispatcher);
    const incident = await createNodeIncident();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();
    const listResponse = await fetch(`${url}/api/incidents?status=open&category=node&resource_kind=node&resource_id=api-node-01&limit=10`);
    assert.equal(listResponse.status, 200);
    const listPayload = await listResponse.json() as { items: Array<{ id: number; incident: { incidentKey: string; evidence: unknown[] } }>; hasMore: boolean };
    assert.equal(listPayload.items.length, 1);
    assert.equal(listPayload.items[0]?.id, incident.id);
    assert.equal(listPayload.items[0]?.incident.incidentKey, incident.incidentKey);
    assert.equal(listPayload.items[0]?.incident.evidence.length, 1);
    assert.equal(listPayload.hasMore, false);
    const detailResponse = await fetch(`${url}/api/incidents/${incident.id}`);
    assert.equal(detailResponse.status, 200);
    const detail = await detailResponse.json() as { id: number; status: string };
    assert.equal(detail.id, incident.id);
    assert.equal(detail.status, 'open');
    assert.equal((await fetch(`${url}/api/incidents?limit=501`)).status, 400);
    assert.equal((await fetch(`${url}/api/incidents/999999`)).status, 404);
    assert.equal((await fetch(`${url}/api/incidents/${incident.id}/acknowledge`, { method: 'POST' })).status, 404);
  });

  it('supports authenticated MCP incident actions and blocks mutations on read-only endpoints', async () => {
    assert.ok(dispatcher);
    const incident = await createNodeIncident();
    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair();
    const roServer = createKestrelDockMcpServer(dispatcher, {
      readOnly: true, auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_readonly_01' },
    });
    const roClient = new Client({ name: 'incident-readonly-test', version: '1.0.0' }, { capabilities: {} });
    await roServer.connect(roServerTransport);
    await roClient.connect(roClientTransport);
    try {
      const readOnlyTools = await roClient.listTools();
      assert.ok(readOnlyTools.tools.some((tool) => tool.name === 'list_operations_incidents'));
      assert.ok(!readOnlyTools.tools.some((tool) => tool.name === 'acknowledge_operations_incident'));
      assert.ok(!readOnlyTools.tools.some((tool) => tool.name === 'resolve_operations_incident'));
      const denied = await roClient.callTool({ name: 'acknowledge_operations_incident', arguments: { incident_id: incident.id } });
      assert.equal(denied.isError, true);
      assert.equal((parseToolResult(denied).error as { code?: string }).code, 'readonly_endpoint_violation');
    } finally {
      await roClient.close();
      await roServer.close();
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(dispatcher, {
      auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_operator_01' },
    });
    const client = new Client({ name: 'incident-operator-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'acknowledge_operations_incident'));
      const list = parseToolResult(await client.callTool({ name: 'list_operations_incidents', arguments: { category: 'node', resource_id: 'api-node-01' } }));
      assert.equal((list.items as unknown[]).length, 1);
      const detail = parseToolResult(await client.callTool({ name: 'get_operations_incident', arguments: { incident_id: incident.id } }));
      assert.equal(detail.id, incident.id);
      const acknowledged = parseToolResult(await client.callTool({
        name: 'acknowledge_operations_incident',
        arguments: { incident_id: incident.id, actor_id: 'kdk_client_spoofed_actor' },
      }));
      assert.equal(acknowledged.status, 'acknowledged');
      assert.equal(acknowledged.acknowledgedBy, 'kdk_client_operator_01');
      const resolved = parseToolResult(await client.callTool({
        name: 'resolve_operations_incident',
        arguments: { incident_id: incident.id, resolution_code: 'fixed', actor_id: 'kdk_client_spoofed_actor' },
      }));
      assert.equal(resolved.status, 'resolved');
      assert.equal(resolved.resolvedBy, 'kdk_client_operator_01');
      assert.equal(resolved.resolutionCode, 'fixed');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
