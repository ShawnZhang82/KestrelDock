import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpsQueryToolDefinitions,
  executeOpsQueryToolCall,
  isOpsQueryToolName,
  shouldEnableOpsQueryForRole,
} from '../../dispatcher/core/ops-query-tools.js';
import type { OpsQueryRuntimeHook } from '../../dispatcher/core/ops-types.js';

const PINNED_TOOL_NAMES = [
  'ops_autonomy_status',
  'ops_fleet_overview',
  'ops_list_incidents',
  'ops_local_diagnostic_runbook',
  'ops_node_status',
  'ops_storage_overview',
].sort();

function makeMockHook() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const hook: OpsQueryRuntimeHook = {
    fleetOverview: async (args) => {
      calls.push({ method: 'fleetOverview', args });
      return { scope: 'hub_fleet', hub_node_id: 'kdk-hub', counts: { online: 5 } };
    },
    nodeDiagnostics: async (args) => {
      calls.push({ method: 'nodeDiagnostics', args });
      return { node_id: args.node_id, online: true };
    },
    localDiagnosticRunbook: async (args) => {
      calls.push({ method: 'localDiagnosticRunbook', args });
      return { runbookId: args.runbook_id, status: 'completed', max_bytes: args.max_bytes ?? null };
    },
    storageOverview: async () => {
      calls.push({ method: 'storageOverview', args: {} });
      return { scope: 'local_node', node_id: 'kdk-node-1' };
    },
    incidentList: async (args) => {
      calls.push({ method: 'incidentList', args });
      return { items: [], status: args.status ?? null, limit: args.limit ?? null };
    },
    autonomyStatus: async () => {
      calls.push({ method: 'autonomyStatus', args: {} });
      return { source: 'defaults' };
    },
  };
  return { hook, calls };
}

test('buildOpsQueryToolDefinitions returns exactly the 6 pinned names with strict object schemas', () => {
  const defs = buildOpsQueryToolDefinitions();
  const names = defs.map((d) => d.function.name).sort();
  assert.deepEqual(names, PINNED_TOOL_NAMES);
  for (const def of defs) {
    assert.equal(def.type, 'function');
    const schema = def.function.parameters as Record<string, unknown>;
    assert.equal(schema['type'], 'object', def.function.name);
    assert.equal(schema['additionalProperties'], false, def.function.name);
  }
  const byName = new Map(defs.map((d) => [d.function.name, d]));
  const storageSchema = byName.get('ops_storage_overview')!.function.parameters as Record<string, unknown>;
  assert.deepEqual(storageSchema['properties'], {});
  const autonomySchema = byName.get('ops_autonomy_status')!.function.parameters as Record<string, unknown>;
  assert.deepEqual(autonomySchema['properties'], {});
  const runbookSchema = byName.get('ops_local_diagnostic_runbook')!.function.parameters as Record<string, unknown>;
  const runbookProps = runbookSchema['properties'] as Record<string, Record<string, unknown>>;
  assert.deepEqual((runbookProps['runbook_id']!['enum'] as string[]).sort(), [
    'collect_local_diagnostics',
    'inspect_metrics_window',
    'inspect_recent_operations',
    'inspect_scheduler_pressure',
  ]);
  assert.equal(runbookProps['max_bytes']!['default'], 16384);
  const incidentSchema = byName.get('ops_list_incidents')!.function.parameters as Record<string, unknown>;
  const incidentProps = incidentSchema['properties'] as Record<string, Record<string, unknown>>;
  assert.equal(incidentProps['limit']!['default'], 20);
});

test('isOpsQueryToolName recognizes only the 6 pinned names', () => {
  for (const name of PINNED_TOOL_NAMES) assert.equal(isOpsQueryToolName(name), true, name);
  assert.equal(isOpsQueryToolName('ops_node_diagnostics'), false);
  assert.equal(isOpsQueryToolName('invoke_workflow'), false);
  assert.equal(isOpsQueryToolName('ops_fleet_overview '), false);
});

test('shouldEnableOpsQueryForRole enables only ops/operator', () => {
  assert.equal(shouldEnableOpsQueryForRole('ops/operator'), true);
  assert.equal(shouldEnableOpsQueryForRole('general/researcher'), false);
  assert.equal(shouldEnableOpsQueryForRole('ops/operator-extra'), false);
  assert.equal(shouldEnableOpsQueryForRole(''), false);
});

test('executeOpsQueryToolCall routes each tool to the matching hook method with parsed args', async () => {
  const { hook, calls } = makeMockHook();

  const fleet = await executeOpsQueryToolCall('ops_fleet_overview', { refresh: true }, hook);
  assert.deepEqual(calls.at(-1), { method: 'fleetOverview', args: { refresh: true } });
  assert.deepEqual(fleet, { scope: 'hub_fleet', hub_node_id: 'kdk-hub', counts: { online: 5 } });

  const node = await executeOpsQueryToolCall('ops_node_status', { node_id: 'kdk-node-2' }, hook);
  assert.deepEqual(calls.at(-1), { method: 'nodeDiagnostics', args: { node_id: 'kdk-node-2' } });
  assert.deepEqual(node, { node_id: 'kdk-node-2', online: true });

  const runbook = await executeOpsQueryToolCall(
    'ops_local_diagnostic_runbook',
    { runbook_id: 'inspect_scheduler_pressure' },
    hook,
  );
  assert.deepEqual(calls.at(-1), {
    method: 'localDiagnosticRunbook',
    args: { runbook_id: 'inspect_scheduler_pressure', max_bytes: 16384 },
  });
  assert.equal(runbook['max_bytes'], 16384);

  const storage = await executeOpsQueryToolCall('ops_storage_overview', {}, hook);
  assert.deepEqual(calls.at(-1), { method: 'storageOverview', args: {} });
  assert.deepEqual(storage, { scope: 'local_node', node_id: 'kdk-node-1' });

  const incidents = await executeOpsQueryToolCall('ops_list_incidents', { status: 'open' }, hook);
  assert.deepEqual(calls.at(-1), { method: 'incidentList', args: { status: 'open', limit: 20 } });
  assert.equal(incidents['status'], 'open');
  assert.equal(incidents['limit'], 20);

  const autonomy = await executeOpsQueryToolCall('ops_autonomy_status', {}, hook);
  assert.deepEqual(calls.at(-1), { method: 'autonomyStatus', args: {} });
  assert.deepEqual(autonomy, { source: 'defaults' });

  assert.equal(calls.length, 6);
});

test('executeOpsQueryToolCall rejects invalid args with a thrown error and never calls the hook', async () => {
  const { hook, calls } = makeMockHook();

  await assert.rejects(
    executeOpsQueryToolCall('ops_fleet_overview', { refresh: true, extra: 1 }, hook),
    /unrecognized|invalid/i,
  );
  await assert.rejects(
    executeOpsQueryToolCall('ops_local_diagnostic_runbook', { runbook_id: 'delete_everything' }, hook),
  );
  await assert.rejects(
    executeOpsQueryToolCall('ops_list_incidents', { limit: 0 }, hook),
  );
  await assert.rejects(
    executeOpsQueryToolCall('ops_list_incidents', { limit: 100 }, hook),
  );
  await assert.rejects(
    executeOpsQueryToolCall('ops_node_status', { node_id: '' }, hook),
  );
  await assert.rejects(
    executeOpsQueryToolCall('ops_does_not_exist', {}, hook),
    /Unknown ops query tool: ops_does_not_exist/,
  );
  assert.equal(calls.length, 0);
});

test('executeOpsQueryToolCall caps oversized payloads to ~24 KiB while preserving small scalar fields', async () => {
  const { hook, calls } = makeMockHook();
  hook.fleetOverview = async (args) => {
    calls.push({ method: 'fleetOverview', args });
    return {
      hub_node_id: 'kdk-hub',
      counts: { online: 5, offline: 2 },
      blob: 'x'.repeat(50 * 1024),
    };
  };

  const result = await executeOpsQueryToolCall('ops_fleet_overview', {}, hook);
  assert.equal(calls.length, 1);
  assert.equal(result['truncated'], true);
  const serialized = JSON.stringify(result);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 24.5 * 1024, `capped size ${Buffer.byteLength(serialized, 'utf8')}`);
  const scalars = result['scalars'] as Record<string, unknown>;
  assert.equal(scalars['hub_node_id'], 'kdk-hub');
  assert.deepEqual(scalars['counts'], { online: 5, offline: 2 });
  assert.equal(typeof result['preview'], 'string');
  assert.ok((result['preview'] as string).includes('hub_node_id'));
  // The oversized blob itself must not survive intact inside the capped payload.
  assert.equal(serialized.includes('x'.repeat(50 * 1024)), false);
});

test('multibyte 3-byte and 4-byte payloads stay within the hard byte cap', async () => {
  const { hook } = makeMockHook();

  hook.fleetOverview = async () => ({
    notes: '网络状态诊断中文内容'.repeat(8000),
    counts: { online: 3 },
  });
  const out = await executeOpsQueryToolCall('ops_fleet_overview', {}, hook);
  assert.equal(out['truncated'], true);
  const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
  assert.ok(bytes <= 24 * 1024, `3-byte payload capped to ${bytes} bytes`);
  const parsed = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
  assert.equal(parsed['truncated'], true);

  hook.fleetOverview = async () => ({ notes: '🚀'.repeat(15000) });
  const out2 = await executeOpsQueryToolCall('ops_fleet_overview', {}, hook);
  assert.equal(out2['truncated'], true);
  const bytes2 = Buffer.byteLength(JSON.stringify(out2), 'utf8');
  assert.ok(bytes2 <= 24 * 1024, `4-byte payload capped to ${bytes2} bytes`);
  const parsed2 = JSON.parse(JSON.stringify(out2)) as Record<string, unknown>;
  assert.equal(typeof parsed2['preview'], 'string');
  // Surrogate-safe slicing: the preview must not contain a lone surrogate half.
  const preview = parsed2['preview'] as string;
  for (let i = 0; i < preview.length; i += 1) {
    const code = preview.charCodeAt(i);
    const isHigh = code >= 0xd800 && code <= 0xdbff;
    const isLow = code >= 0xdc00 && code <= 0xdfff;
    assert.ok(!isLow, 'preview must not start with a low surrogate');
    if (isHigh) {
      assert.ok(i + 1 < preview.length && preview.charCodeAt(i + 1) >= 0xdc00 && preview.charCodeAt(i + 1) <= 0xdfff,
        'high surrogate must be followed by its low half');
      i += 1;
    }
  }
});

test('oversized scalars and nested fields shrink until the total fits the byte cap', async () => {
  const { hook } = makeMockHook();
  hook.fleetOverview = async () => ({
    counts: { online: 5, offline: 1 },
    hub_node_id: 'kdk-hub',
    ...Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`node_${i}`, { online: true, name: '节点'.repeat(40) }]),
    ),
    extra: 'y'.repeat(60 * 1024),
  });
  const out = await executeOpsQueryToolCall('ops_fleet_overview', {}, hook);
  assert.equal(out['truncated'], true);
  const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
  assert.ok(bytes <= 24 * 1024, `oversized scalars capped to ${bytes} bytes`);
  const scalars = out['scalars'] as Record<string, unknown>;
  assert.deepEqual(scalars['counts'], { online: 5, offline: 1 });
  assert.equal(scalars['hub_node_id'], 'kdk-hub');
  assert.ok(
    Object.keys(scalars).length >= 3 && Object.keys(scalars).length <= 12,
    'scalar info preserved within the key/byte budget',
  );
});

test('executeOpsQueryToolCall returns runbook results uncapped when within budget', async () => {
  const { hook } = makeMockHook();
  hook.localDiagnosticRunbook = async () => ({
    schemaVersion: 1,
    runbookId: 'inspect_metrics_window',
    status: 'completed',
    result: { sections: { metrics: { samples: 3 } } },
  });
  const result = await executeOpsQueryToolCall(
    'ops_local_diagnostic_runbook',
    { runbook_id: 'inspect_metrics_window', max_bytes: 32768 },
    hook,
  );
  assert.equal(result['truncated'], undefined);
  assert.equal((result['result'] as { sections: { metrics: { samples: number } } }).sections.metrics.samples, 3);
});
