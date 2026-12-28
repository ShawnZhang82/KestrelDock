import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { buildMcpToolDefinitions, createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { MCP_TOOL_GROUPS } from '../../dispatcher/core/mcp-tool-groups.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const OPS_HUB_TOOLS = ['ops_fleet_snapshot', 'ops_node_diagnostics', 'ops_hub_cache_audit', 'ops_execute_action'];

const VPS1_PROFILE_YAML = `schema_version: 1
profiles:
  vps1:
    schema_version: 1
    node_id: vps1
    owner:
      scope: platform
    deploy_enabled: true
    purpose: production
    platform:
      os: linux
      architecture: x86_64
      runtime: node-v26.15.0
    adapter: linux_systemd
    channel: stable
    install:
      service_name: kestreldock-vps1.service
      service_manager: systemd
      install_root: /opt/kestreldock
    secret_refs: []
`;

type JsonResult = Record<string, unknown>;

function parseToolResult(result: unknown): JsonResult {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const block = content.find((item) => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block?.text);
  return JSON.parse(block.text) as JsonResult;
}

interface Harness {
  tmp: string;
  store: StateStore;
  dispatcher: KestrelDockDispatcher;
  restartCalls: Array<{ id: string; options: Record<string, unknown> }>;
  previewCalls: Array<Record<string, unknown>>;
}

function makeHarness(): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-hub-mcp-'));
  const userDataDir = path.join(tmp, 'data');
  const workspacesDir = path.join(tmp, 'workspaces');
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspacesDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'deployment-profiles.yaml'), VPS1_PROFILE_YAML, { mode: 0o600 });

  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  const restartCalls: Harness['restartCalls'] = [];
  const previewCalls: Array<Record<string, unknown>> = [];

  const probes = new Map<string, Record<string, unknown>>([
    ['vps1', {
      node: { id: 'vps1' },
      online: false,
      latencyMs: 25,
      error: 'probe timeout',
      checkedAt: new Date().toISOString(),
      circuit: { nodeId: 'vps1', state: 'open', consecutiveFailures: 3, openUntil: null, lastError: 'probe timeout' },
    }],
    ['mac-m5', {
      node: { id: 'mac-m5' },
      online: true,
      latencyMs: 12,
      info: {
        node_id: 'mac-m5',
        version: '0.13.0',
        git_commit: 'a'.repeat(40),
        pressure_level: 'normal',
      },
      checkedAt: new Date().toISOString(),
      circuit: { nodeId: 'mac-m5', state: 'closed', consecutiveFailures: 0, openUntil: null, lastError: null },
    }],
  ]);

  const nodes = [
    { id: 'vps1', url: 'http://127.0.0.1:9', enabled: true, title: 'VPS' },
    { id: 'mac-m5', url: 'http://127.0.0.1:9', enabled: true, title: 'Mac' },
  ];

  const host = {
    nodeFederation: {
      localNodeId: 'kdk-hub',
      listNodes: () => nodes.map((n) => ({ ...n })),
      probeAllNodes: async () => [],
      probeNode: async (id: string) => {
        const probe = probes.get(id);
        if (!probe) throw new Error(`unknown node ${id}`);
        return probe;
      },
      restartNode: async (id: string, options: Record<string, unknown>) => {
        restartCalls.push({ id, options });
        return { ok: true, online_after_restart: true, latency_ms: 5 };
      },
    },
    stateStore: store,
    config: {
      paths: {
        nodesFile: path.join(userDataDir, 'nodes.yaml'),
        userDataDir,
        runsDir: path.join(tmp, 'runs'),
        workspacesDir,
      },
    },
    listActiveRunIds: () => new Set<string>(),
    getWorkspacesDir: () => workspacesDir,
    getTmpDir: () => os.tmpdir(),
    runLifecyclePlan: async () => ({ candidateCount: 0, candidateBytes: 0 }),
    runLifecycleApplyBounded: async () => ({ movedCount: 0, movedBytes: 0, failures: [] }),
    auditReleaseCache: async () => ({
      hub_node_id: 'kdk-hub',
      latest_tag: 'v9.9.9',
      cached_tags: ['v9.9.9'],
      archive_count: 1,
      invalid_archives: [],
      missing_for_latest: false,
      cache_healthy: true,
      all_cached_valid: true,
      cache_repairable: false,
      summary_detail: 'test cache healthy',
    }),
    warmReleaseCache: async (tag: string) => ({ tag, cached: true, sha256Valid: true, cachedPath: path.join(tmp, 'release-cache', tag) }),
    executeReleaseRollout: async () => ({ result: { ok: true }, verification: {}, verified: true }),
    executeHubServiceRestart: async () => ({ result: {}, verification: {}, verified: true }),
    setRoleConcurrencyLimit: async () => ({ result: {}, verification: {}, verified: true }),
  };

  const dispatcher = {
    registry: { listGroups: () => [], listAll: () => [] },
    config: { security: { mcpToolGroups: 'all' } },
    nodeFederation: host.nodeFederation,
    stateStore: store,
    getOpsServiceHost: () => host,
    previewReleaseUpgrade: async (options: Record<string, unknown>) => {
      previewCalls.push(options);
      return {
        generated_at: new Date().toISOString(),
        scope: 'all',
        target_tag: 'v0.9.9',
        target_version: '0.9.9',
        current_hub_version: '0.9.8',
        hub_update_needed: true,
        release: { latest_tag: 'v0.9.9', error: null },
        nodes: [
          { node_id: 'gcp-us', title: 'GCP US', online: true, current_version: '0.9.8', action: 'upgrade', reason_code: 'version_mismatch', reason: 'upgrade' },
          { node_id: 'vps-eu', title: 'VPS EU', online: true, current_version: '0.9.8', action: 'upgrade', reason_code: 'version_mismatch', reason: 'upgrade' },
          { node_id: 'mac-m5', title: 'Mac', online: true, current_version: '0.9.8', action: 'skip', reason_code: 'dev_node_excluded', reason: 'development node excluded' },
        ],
        eligible_node_count: 2,
        skipped_node_count: 1,
      };
    },
  } as unknown as KestrelDockDispatcher;

  return { tmp, store, dispatcher, restartCalls, previewCalls };
}

describe('Hub MCP ops tools (P44 Task 8)', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness();
  });

  after(async () => {
    harness.store.close();
    await fs.promises.rm(harness.tmp, { recursive: true, force: true });
  });

  it('registers all 4 ops tools in MCP_TOOL_GROUPS.ops and tool definitions', () => {
    for (const name of OPS_HUB_TOOLS) {
      assert.ok(MCP_TOOL_GROUPS.ops.includes(name), `${name} in MCP_TOOL_GROUPS.ops`);
    }
    const toolNames = buildMcpToolDefinitions(harness.dispatcher).map((tool) => tool.name);
    for (const name of OPS_HUB_TOOLS) {
      assert.ok(toolNames.includes(name), `${name} in buildMcpToolDefinitions`);
    }
    const readOnlyNames = ['ops_fleet_snapshot', 'ops_node_diagnostics', 'ops_hub_cache_audit'];
    const defs = buildMcpToolDefinitions(harness.dispatcher);
    for (const name of readOnlyNames) {
      const def = defs.find((tool) => tool.name === name);
      assert.equal(def?.annotations?.readOnlyHint, true, `${name} readOnlyHint`);
    }
    const execDef = defs.find((tool) => tool.name === 'ops_execute_action');
    assert.equal(execDef?.annotations?.readOnlyHint, false, 'ops_execute_action not read-only');
  });

  it('ops_fleet_snapshot returns hub-authoritative snapshot with managed/deploy_enabled booleans', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = parseToolResult(await client.callTool({ name: 'ops_fleet_snapshot', arguments: {} }));
      assert.equal(res['scope'], 'hub_fleet');
      assert.equal(res['hub_node_id'], 'kdk-hub');
      const nodes = res['nodes'] as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(nodes) && nodes.length === 3, 'hub + 2 registered nodes');
      const byId = new Map(nodes.map((n) => [String(n['id']), n]));
      const vps1 = byId.get('vps1')!;
      assert.equal(vps1['managed'], true);
      assert.equal(vps1['deploy_enabled'], true);
      assert.equal(vps1['online'], false);
      const mac = byId.get('mac-m5')!;
      assert.equal(mac['managed'], false);
      assert.equal(typeof mac['deploy_enabled'], 'boolean');
      const hub = byId.get('kdk-hub')!;
      assert.equal(hub['is_hub'], true);
      assert.equal(hub['online'], true);
      const counts = res['counts'] as Record<string, unknown>;
      assert.equal(counts['total'], 3);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_node_diagnostics returns per-node diagnostics and unknown nodes error', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const diag = parseToolResult(await client.callTool({ name: 'ops_node_diagnostics', arguments: { node_id: 'vps1' } }));
      assert.equal(diag['node_id'], 'vps1');
      assert.equal(diag['online'], false);
      assert.equal(diag['managed'], true);
      assert.equal(diag['source_scope'], 'hub_federation_probe');

      const unknown = await client.callTool({ name: 'ops_node_diagnostics', arguments: { node_id: 'nope-1' } });
      assert.equal(unknown.isError, true);
      assert.equal((parseToolResult(unknown).error as { code?: string }).code, 'unknown_node');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_hub_cache_audit returns cache health envelope', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const audit = parseToolResult(await client.callTool({ name: 'ops_hub_cache_audit', arguments: {} }));
      assert.equal(audit['hub_node_id'], 'kdk-hub');
      assert.equal(audit['cache_healthy'], true);
      assert.equal(audit['all_cached_valid'], true);
      assert.equal(audit['cache_repairable'], false);
      assert.equal(typeof audit['summary_detail'], 'string');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_execute_action dry_run returns decision with zero restarts and zero ledger rows', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = parseToolResult(await client.callTool({
        name: 'ops_execute_action',
        arguments: { action_kind: 'restart_managed_node_service', target_node_id: 'vps1', dry_run: true },
      }));
      assert.ok(['auto', 'require_approval', 'blocked'].includes(String(res['decision'])));
      assert.equal(harness.restartCalls.length, 0);
      assert.equal(harness.store.opsListRecentLedger(10).length, 0, 'no ledger rows from preview');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_execute_action non-dry-run on protected mac-m5 is blocked with zero restarts', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({
        name: 'ops_execute_action',
        arguments: { action_kind: 'restart_managed_node_service', step_key: 't-mac-block', target_node_id: 'mac-m5' },
      });
      assert.equal(res.isError, true);
      const parsed = parseToolResult(res);
      assert.equal((parsed.error as { code?: string }).code, 'ops_action_blocked');
      assert.equal(harness.restartCalls.length, 0);
      const rows = harness.store.opsListRecentLedger(10, 'restart_managed_node_service');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.status, 'blocked');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_execute_action rejects unknown action_kind on the execute path', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({
        name: 'ops_execute_action',
        arguments: { action_kind: 'rm_rf_everything', step_key: 't-bad-kind' },
      });
      assert.equal(res.isError, true);
      assert.equal((parseToolResult(res).error as { code?: string }).code, 'invalid_action_kind');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ops_execute_action dry_run release_rollout returns canary plan from previewReleaseUpgrade', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(harness.dispatcher);
    const client = new Client({ name: 'ops-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = parseToolResult(await client.callTool({
        name: 'ops_execute_action',
        arguments: { action_kind: 'release_rollout', dry_run: true, params: { target_tag: 'v0.9.9' } },
      }));
      assert.equal(res['plan_ok'], true);
      assert.equal(res['target_tag_resolved'], 'v0.9.9');
      assert.deepEqual(res['canary_list'], ['gcp-us']);
      assert.deepEqual(res['remaining_node_ids'], ['vps-eu']);
      assert.equal(res['eligible_count'], 2);
      assert.deepEqual(res['phase1_release_params'], { scope: 'all', target_tag: 'v0.9.9', target_nodes: ['gcp-us'] });
      assert.deepEqual(res['remaining_release_params'], { scope: 'nodes', target_tag: 'v0.9.9', target_nodes: ['vps-eu'] });
      assert.equal(harness.previewCalls.length, 1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
