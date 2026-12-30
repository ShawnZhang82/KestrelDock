import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function parseToolResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const block = content.find((item) => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block?.text);
  return JSON.parse(block.text) as Record<string, unknown>;
}

function legacyFederationInfo() {
  return {
    node_id: 'legacy-peer',
    profile: 'legacy-linux',
    version: '0.4.6',
    device: {
      hostname: 'private-remote-hostname',
      platform: 'linux',
      arch: 'x64',
      os_release: '6.8.0',
      cpu_model: 'Remote CPU',
      cpu_cores: 16,
      memory_total_gb: 64,
      gpu_hint: 'private GPU hint must not escape',
      device_fingerprint: 'private-fingerprint',
      detected_profile: 'legacy-linux',
    },
    pressure_level: 'normal',
    active_model_workers: 1,
    effective_model_limit: 4,
    active_tool_workers: 1,
    max_tool_workers: 2,
    queued_jobs: 0,
    max_queue_size: 50,
    backends_ok: true,
    capabilities: ['accelerator.api.cuda.available'],
    enabled_roles: ['coding/worker'],
    readonly_roles: [],
    timestamp: new Date().toISOString(),
  };
}

describe('Node capability snapshot REST and MCP queries', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  let remote: Server | null = null;
  let remoteUrl = '';
  let info: Record<string, unknown> = legacyFederationInfo();

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-capability-query-'));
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

    remote = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(info));
    });
    await new Promise<void>((resolve, reject) => {
      remote!.once('error', reject);
      remote!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = remote.address();
    assert.ok(address && typeof address === 'object');
    remoteUrl = `http://127.0.0.1:${address.port}`;

    const store = new StateStore(paths.sqliteDb, paths.runsDir);
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: { ...base, paths }, stateStore: store, platform: createGenericPlatformProvider(),
    });
    await dispatcher.nodeFederation.saveNode({ id: 'legacy-peer', url: remoteUrl, trust_zone: 'public_cloud' });
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  });

  after(async () => {
    await web?.close();
    await new Promise<void>((resolve) => remote?.close(() => resolve()) ?? resolve());
    const stopKey = ['shut', 'down'].join('') as keyof KestrelDockDispatcher;
    const stop = dispatcher?.[stopKey] as unknown as (() => void) | undefined;
    stop?.call(dispatcher);
    dispatcher = null;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves bounded local and federated REST snapshots with legacy peer fallback', async () => {
    assert.ok(dispatcher && web);
    const { url } = await web.start();

    const localResponse = await fetch(`${url}/api/capabilities/snapshot`);
    assert.equal(localResponse.status, 200);
    const local = await localResponse.json() as Record<string, unknown>;
    assert.equal(local.status, 'available');
    assert.equal(local.sourceMode, 'local');
    assert.equal((local.snapshot as { node: { id: string } }).node.id, dispatcher.nodeFederation.localNodeId);

    const matchResponse = await fetch(`${url}/api/capabilities/match`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requirement_set: { schemaVersion: 1, hardRequirements: [], softPreferences: [] }, limit: 5 }),
    });
    assert.equal(matchResponse.status, 200);
    const match = await matchResponse.json() as Record<string, unknown>;
    assert.equal(match.validationStatus, 'valid');
    assert.ok(Array.isArray(match.candidates));
    assert.equal((match.sourceCoverage as { returnedFederationPeers: number }).returnedFederationPeers, 1);
    assert.ok((match.selection as { nodeId?: string } | null)?.nodeId);
    const badMatch = await fetch(`${url}/api/capabilities/match`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requirement_set: { schemaVersion: 2, hardRequirements: [], softPreferences: [] } }),
    });
    assert.equal(badMatch.status, 400);

    const peerResponse = await fetch(`${url}/api/capabilities/snapshot?node_id=legacy-peer`);
    assert.equal(peerResponse.status, 200);
    const peer = await peerResponse.json() as Record<string, unknown>;
    assert.equal(peer.status, 'available');
    assert.equal(peer.compatibility, 'legacy_federation_info');
    assert.equal(peer.sourceNodeId, 'legacy-peer');
    const peerSnapshot = peer.snapshot as { capabilities: Array<{ key: string; value?: unknown; evidence: { state: string; source: string } }> };
    const cpu = peerSnapshot.capabilities.find((fact) => fact.key === 'cpu.logical_cores');
    assert.equal(cpu?.value, 16);
    assert.equal(cpu?.evidence.state, 'declared');
    assert.equal(cpu?.evidence.source, 'federation_claim');
    const serializedPeer = JSON.stringify(peer);
    for (const forbidden of ['private-remote-hostname', 'private GPU hint', 'private-fingerprint', remoteUrl]) {
      assert.equal(serializedPeer.includes(forbidden), false, forbidden);
    }

    const listResponse = await fetch(`${url}/api/capabilities/federated`);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json() as { totalEnabledNodes: number; returnedNodes: number; truncated: boolean; items: Array<{ sourceNodeId: string }> };
    assert.equal(list.totalEnabledNodes, 1);
    assert.equal(list.returnedNodes, 1);
    assert.equal(list.truncated, false);
    assert.equal(list.items[0]?.sourceNodeId, 'legacy-peer');

    const badLimit = await fetch(`${url}/api/capabilities/federated?limit=26`);
    assert.equal(badLimit.status, 400);
    const badNodeId = await fetch(`${url}/api/capabilities/snapshot?node_id=%0A`);
    assert.equal(badNodeId.status, 400);
  });


  it('accepts native V1 peer snapshots but downgrades their evidence at the receiving node', async () => {
    assert.ok(dispatcher);
    const nowMs = Date.now();
    const observedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 60_000).toISOString();
    const nativeSnapshot: NodeCapabilitySnapshotV1 = {
      schemaVersion: 1,
      node: { id: 'legacy-peer', trustZone: 'private_lan' },
      producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
      collectedAt: observedAt,
      expiresAt,
      freshnessTtlMs: 60_000,
      capabilities: [{
        key: 'cpu.logical_cores', temporalClass: 'static', unit: 'cores', value: 32,
        evidence: { state: 'verified', source: 'verification_probe', observedAt, expiresAt },
      }],
    };
    info = { ...legacyFederationInfo(), capability_snapshot: nativeSnapshot };
    await dispatcher.nodeFederation.probeNode('legacy-peer', { forceRefresh: true });
    const result = await dispatcher.queryNodeCapabilitySnapshot('legacy-peer');
    assert.equal(result.compatibility, 'native_v1');
    assert.equal(result.status, 'available');
    assert.equal(result.snapshot?.node.trustZone, 'public_cloud');
    const trust = result.snapshot?.capabilities.find((fact) => fact.key === 'node.trust_zone');
    assert.equal(trust?.value, 'public_cloud');
    assert.equal(trust?.evidence.source, 'configuration');
    const cpu = result.snapshot?.capabilities.find((fact) => fact.key === 'cpu.logical_cores');
    assert.equal(cpu?.value, 32);
    assert.equal(cpu?.evidence.state, 'declared');
    assert.equal(cpu?.evidence.source, 'federation_claim');
  });


  it('falls back to legacy federation data when a native peer snapshot has the wrong node identity', async () => {
    assert.ok(dispatcher);
    const nowMs = Date.now();
    const observedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 60_000).toISOString();
    const invalidNative: NodeCapabilitySnapshotV1 = {
      schemaVersion: 1,
      node: { id: 'different-peer', trustZone: 'private_lan' },
      producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
      collectedAt: observedAt, expiresAt, freshnessTtlMs: 60_000,
      capabilities: [{ key: 'cpu.logical_cores', temporalClass: 'static', unit: 'cores', value: 32,
        evidence: { state: 'verified', source: 'verification_probe', observedAt, expiresAt } }],
    };
    info = { ...legacyFederationInfo(), capability_snapshot: invalidNative };
    await dispatcher.nodeFederation.probeNode('legacy-peer', { forceRefresh: true });
    const result = await dispatcher.queryNodeCapabilitySnapshot('legacy-peer');
    assert.equal(result.status, 'available');
    assert.equal(result.compatibility, 'invalid_snapshot_legacy_fallback');
    assert.equal(result.reasonCode, 'peer_snapshot_invalid_legacy_fallback');
    assert.equal(result.snapshot?.node.trustZone, 'public_cloud');
    const trust = result.snapshot?.capabilities.find((fact) => fact.key === 'node.trust_zone');
    assert.equal(trust?.value, 'public_cloud');
    assert.equal(trust?.evidence.source, 'configuration');
  });

  it('exposes local and federated capability queries to read-only MCP clients', async () => {
    assert.ok(dispatcher);
    info = legacyFederationInfo();
    await dispatcher.nodeFederation.probeNode('legacy-peer', { forceRefresh: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createKestrelDockMcpServer(dispatcher, {
      readOnly: true,
      auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_capability_readonly_01' },
    });
    const client = new Client({ name: 'capability-readonly-test', version: '1.0.0' }, { capabilities: {} });
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'get_node_capability_snapshot'));
      assert.ok(tools.tools.some((tool) => tool.name === 'list_federated_node_capability_snapshots'));
      assert.ok(tools.tools.some((tool) => tool.name === 'match_node_capability_candidates'));
      const preview = parseToolResult(await client.callTool({ name: 'match_node_capability_candidates', arguments: {
        requirement_set: { schemaVersion: 1, hardRequirements: [], softPreferences: [] }, limit: 5,
      } }));
      assert.equal(preview.validationStatus, 'valid');
      assert.ok((preview.selection as { nodeId?: string } | null)?.nodeId);
      const local = parseToolResult(await client.callTool({ name: 'get_node_capability_snapshot', arguments: {} }));
      assert.equal(local.sourceMode, 'local');
      assert.equal(local.status, 'available');
      const peer = parseToolResult(await client.callTool({ name: 'get_node_capability_snapshot', arguments: { node_id: 'legacy-peer' } }));
      assert.equal(peer.compatibility, 'legacy_federation_info');
      const invalidNode = parseToolResult(await client.callTool({ name: 'get_node_capability_snapshot', arguments: { node_id: '../private/path' } }));
      assert.equal(invalidNode.reasonCode, 'node_id_invalid');
      assert.equal(invalidNode.sourceNodeId, 'unknown');
      assert.equal(JSON.stringify(invalidNode).includes('../private/path'), false);
      const federated = parseToolResult(await client.callTool({ name: 'list_federated_node_capability_snapshots', arguments: { limit: 5 } }));
      assert.equal(federated.returnedNodes, 1);
      assert.equal((federated.items as unknown[]).length, 1);
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });
});
