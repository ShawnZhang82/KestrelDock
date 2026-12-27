import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      if (id === './dashboard-data') return loadPureTsModule('web/src/lib/dashboard-data.ts');
      throw new Error(`Unexpected runtime import: ${id}`);
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('Dashboard v3 normalizes the observed local node, scheduler, and readiness payloads', () => {
  const { normalizeNodesResponse, normalizeStatusSnapshot } = loadPureTsModule('web/src/lib/dashboard-data.ts');
  const nodes = normalizeNodesResponse({
    local: {
      node_id: 'mac-m5',
      profile: 'mac-m5max-128g-omlx',
      active_model_workers: 0,
      effective_model_limit: 4,
      device: { cpu_cores: 18, memory_total_gb: 128, gpu_hint: 'Apple Silicon' },
    },
    nodes: [{ id: 'remote-1', online: true, version: '0.11.0' }],
  }, {
    version: '0.11.0',
    readiness_layers: { tool: { status: 'verified' } },
  }) as Array<Record<string, any>>;
  assert.equal(nodes[0]?.['id'], 'mac-m5');
  assert.equal(nodes[0]?.['local'], true);
  assert.equal(nodes[0]?.['effective_model_limit'], 4);
  assert.equal(nodes[0]?.['version'], '0.11.0');
  assert.equal(nodes[0]?.['readiness_layers'].tool.status, 'verified');
  assert.equal(nodes[1]?.['id'], 'remote-1');
  assert.equal(nodes[1]?.['version'], '0.11.0');

  const status = normalizeStatusSnapshot({
    version: '0.11.0',
    scheduler: {
      activeModel: 1,
      activeTool: 2,
      activeToolLimit: 6,
      effectiveModelLimit: 4,
      queuedTotal: 3,
    },
    worker_health: {
      readiness_layers: {
        node: { state: 'ready' },
        tool: { state: 'verified' },
        worker: { state: 'reachable_unverified' },
      },
    },
  }) as Record<string, any>;
  assert.deepEqual(JSON.parse(JSON.stringify(status['scheduler'])), {
    activeModelWorkers: 1,
    activeToolWorkers: 2,
    maxToolWorkers: 6,
    effectiveModelLimit: 4,
    queuedTotal: 3,
  });
  assert.equal(status['readiness_layers'].node.status, 'ready');
  assert.equal(status['readiness_layers'].tool.status, 'verified');
  assert.equal(status['readiness_layers'].worker.status, 'reachable_unverified');
});

test('Dashboard v3 normalizes the observed storage payload and preserves honest empty fallbacks', () => {
  const { normalizeStorageStatus, normalizeNodesResponse, normalizeStatusSnapshot } = loadPureTsModule('web/src/lib/dashboard-data.ts');
  const storage = normalizeStorageStatus({
    filesystem: { usedPercent: 47.2, freeBytes: 1_052_974_886_912, level: 'normal' },
    roots: {
      runs: { bytes: 241_645_971 },
      outputs: { bytes: 67_165_995 },
      conversations: { bytes: 10_598_971 },
    },
  }) as Record<string, any>;
  assert.equal(storage['pressure'], 'normal');
  assert.equal(storage['disk'].used_percent, 47.2);
  assert.equal(storage['disk'].available_bytes, 1_052_974_886_912);
  assert.equal(storage['totals'].total_bytes, 319_410_937);

  assert.deepEqual(JSON.parse(JSON.stringify(normalizeNodesResponse({}))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeStatusSnapshot({}))), {});
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeStorageStatus({}))), {});
});


test('Dashboard v3 subscribes to named snapshot events and normalizes their status', () => {
  const { subscribeStatusSnapshots } = loadPureTsModule('web/src/lib/status-stream.ts');
  const listeners = new Map<string, (event: { data: string }) => void>();
  const removed: string[] = [];
  const source = {
    addEventListener: (name: string, listener: (event: { data: string }) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => removed.push(name),
  };
  const snapshots: Array<Record<string, any>> = [];
  const unsubscribe = subscribeStatusSnapshots(source, (snapshot: Record<string, any>) => snapshots.push(snapshot));
  assert.deepEqual([...listeners.keys()], ['snapshot']);
  listeners.get('snapshot')?.({ data: JSON.stringify({
    status: {
      scheduler: { activeModel: 2, activeTool: 1, activeToolLimit: 6 },
      worker_health: { readiness_layers: { tool: { state: 'verified' } } },
    },
  }) });
  assert.equal(snapshots[0]?.['status'].scheduler.activeModelWorkers, 2);
  assert.equal(snapshots[0]?.['status'].scheduler.activeToolWorkers, 1);
  assert.equal(snapshots[0]?.['status'].scheduler.maxToolWorkers, 6);
  assert.equal(snapshots[0]?.['status'].readiness_layers.tool.status, 'verified');
  unsubscribe();
  assert.deepEqual(removed, ['snapshot']);
});


test('Dashboard v3 merges partial SSE status without losing the current version', () => {
  const { mergeStatusSnapshot } = loadPureTsModule('web/src/lib/dashboard-data.ts');
  const merged = mergeStatusSnapshot(
    { version: '0.11.0', profile: 'mac-m5max-128g-omlx' },
    { scheduler: { activeToolWorkers: 2, maxToolWorkers: 6 } },
  ) as Record<string, any>;
  assert.equal(merged['version'], '0.11.0');
  assert.equal(merged['profile'], 'mac-m5max-128g-omlx');
  assert.equal(merged['scheduler'].activeToolWorkers, 2);
  assert.equal(merged['scheduler'].maxToolWorkers, 6);
});


test('Dashboard v3 probes the local node through status and remote nodes through their IDs', async () => {
  const { probeNode } = loadPureTsModule('web/src/features/fleet/fleet-actions.ts');
  const statusCalls: number[] = [];
  const testCalls: string[] = [];
  const refreshCalls: number[] = [];
  const api = {
    getStatus: async () => { statusCalls.push(1); return {}; },
    testNode: async (id: string) => { testCalls.push(id); return {}; },
  };
  const localResult = await probeNode({ id: 'mac-m5', local: true }, api, () => refreshCalls.push(1));
  assert.equal(localResult, 'local_status');
  const remoteResult = await probeNode({ id: 'remote-1' }, api, () => refreshCalls.push(1));
  assert.equal(remoteResult, 'remote_test');
  assert.equal(statusCalls.length, 1);
  assert.deepEqual(testCalls, ['remote-1']);
  assert.equal(refreshCalls.length, 2);
});
