import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { DEFAULT_FEDERATION_PROTOCOL_RANGE, negotiateProtocolVersion } from '../../dispatcher/core/edition-profile.js';
import { evaluateNodeCapabilityHardRequirements } from '../../dispatcher/core/node-capability-requirements.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import type { NodeFederationInfo, NodeWorkerHealthProfile } from '../../dispatcher/core/types.js';

const healthyProfile = (state: NodeWorkerHealthProfile['state'], sampledAt = new Date().toISOString()): NodeWorkerHealthProfile => ({
  schema_version: 1,
  sampled_at: sampledAt,
  state,
  reason_code: state === 'ready' ? 'healthy' : state === 'degraded' ? 'partial_backend_outage' : 'all_backends_unavailable',
  process: { state: 'running', pid: 123, uptime_seconds: 100 },
  backend_summary: { state: state === 'ready' ? 'ready' : state, configured: 1, ready: state === 'ready' ? 1 : 0, unavailable: state === 'ready' ? 0 : 1 },
  backends: [{ name: 'local_llm', state: state === 'ready' ? 'ready' : 'unavailable', latency_ms: 10 }],
  worker_slots: {
    model: { active: 0, limit: 2, available: 2, state: 'ready' },
    tool: { active: 0, limit: 2, available: 2, state: 'ready' },
    queue: { queued: 0, limit: 20, available: 20, state: 'ready' },
  },
  role_readiness: [{ role_id: 'coding/worker', capability: 'coding', backend: 'local_llm', state: state === 'ready' ? 'ready' : 'unavailable', reason_code: state === 'ready' ? 'bound_backend_ready' : 'bound_backend_unavailable' }],
});

function info(profile?: NodeWorkerHealthProfile, capabilitySnapshot?: NodeCapabilitySnapshotV1): NodeFederationInfo {
  return {
    node_id: 'remote-health', profile: 'test', version: '0.0.0',
    pressure_level: 'normal', active_model_workers: 0, effective_model_limit: 2,
    active_tool_workers: 0, max_tool_workers: 2, queued_jobs: 0, max_queue_size: 20,
    backends_ok: true, capabilities: ['coding'], enabled_roles: ['coding/worker'], readonly_roles: [],
    timestamp: new Date().toISOString(),
    ...(profile ? { worker_health: profile } : {}),
    ...(capabilitySnapshot ? { capability_snapshot: capabilitySnapshot } : {}),
  };
}

async function withFixture(
  handler: (res: import('node:http').ServerResponse) => void,
  run: (manager: NodeFederationManager) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-node-health-'));
  let manager: NodeFederationManager | undefined;
  const server: Server = createServer((_req, res) => handler(res));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    manager = new NodeFederationManager(path.join(root, 'nodes.yaml'), { localNodeId: 'hub-node', probeTtlMs: 100 });
    await manager.saveNode({ id: 'remote-health', url: `http://127.0.0.1:${address.port}` });
    await run(manager);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('NodeFederationManager emits health transitions independently from HTTP online state', async () => {
  let state: 'ready' | 'degraded' | 'offline' = 'ready';
  await withFixture((res) => {
    if (state === 'offline') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'temporarily unavailable' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info(healthyProfile(state))));
  }, async (manager) => {
    const operationsEvents: Array<{ sourceEventType: string; resource: { id: string }; details?: Record<string, unknown> }> = [];
    manager.setOperationsEventSink((event) => operationsEvents.push(event));
    const ready = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(ready.online, true);
    assert.equal(ready.health?.state, 'ready');
    assert.equal(ready.health?.heartbeat_state, 'fresh');

    state = 'degraded';
    const degraded = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(degraded.online, true);
    assert.equal(degraded.health?.state, 'degraded');
    assert.deepEqual(degraded.health?.transition && {
      from: degraded.health.transition.from,
      to: degraded.health.transition.to,
    }, { from: 'ready', to: 'degraded' });
    const lastSeenAt = degraded.health?.last_seen_at;

    state = 'offline';
    const offline = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(offline.online, false);
    assert.equal(offline.health?.state, 'offline');
    assert.equal(offline.health?.heartbeat_state, 'missed');
    assert.equal(offline.health?.last_seen_at, lastSeenAt);
    assert.deepEqual(offline.health?.transition && {
      from: offline.health.transition.from,
      to: offline.health.transition.to,
    }, { from: 'degraded', to: 'offline' });
    state = 'ready';
    const recovered = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(recovered.health?.state, 'ready');
    assert.deepEqual(operationsEvents.map((event) => event.sourceEventType), [
      'node_degraded', 'node_unreachable', 'node_recovered',
    ]);
    assert.ok(operationsEvents.every((event) => event.resource.id === 'remote-health'));
    assert.deepEqual(operationsEvents.map((event) => event.details?.reasonCode), ['worker_degraded', 'probe_offline', 'health_ready']);
    await manager.setNodeEnabled('remote-health', false);
    await manager.setNodeEnabled('remote-health', true);
    assert.deepEqual(operationsEvents.slice(-2).map((event) => event.sourceEventType), ['node_disabled', 'node_enabled']);
  });
});

test('legacy peers remain online while worker readiness is explicitly unknown', async () => {
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info()));
  }, async (manager) => {
    const operationsEvents: Array<{ sourceEventType: string }> = [];
    manager.setOperationsEventSink((event) => operationsEvents.push(event));
    const probe = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.health?.state, 'unknown');
    assert.deepEqual(operationsEvents, [], 'initial legacy unknown telemetry is not a failure transition');
    assert.equal(probe.health?.heartbeat_state, 'unknown');
    assert.equal(probe.health?.reason_code, 'health_telemetry_unavailable');
    assert.equal(probe.info?.protocol, undefined, 'legacy peers may omit the protocol range');
    assert.equal(
      negotiateProtocolVersion(DEFAULT_FEDERATION_PROTOCOL_RANGE, probe.info?.protocol ?? DEFAULT_FEDERATION_PROTOCOL_RANGE),
      1,
      'a peer without a protocol range must negotiate the documented legacy v1 fallback',
    );
    assert.equal(probe.info?.edition_profile, undefined, 'legacy peers may omit EditionProfile');
    assert.equal(probe.info?.capability_snapshot, undefined, 'legacy peers do not provide canonical capability evidence');

    const hardRequirements = evaluateNodeCapabilityHardRequirements(probe.info?.capability_snapshot, {
      schemaVersion: 1,
      hardRequirements: [{
        key: 'cpu.logical_cores',
        operator: 'greater_than_or_equal',
        value: 8,
        unit: 'cores',
        minimumEvidenceState: 'probed',
      }],
      softPreferences: [],
    });
    assert.equal(hardRequirements.eligible, false, 'an online legacy peer must not be eligible without capability evidence');
    assert.equal(hardRequirements.unknownCount, 1);
    assert.equal(hardRequirements.requirements[0]?.state, 'unknown');
    assert.equal(hardRequirements.requirements[0]?.reasonCode, 'snapshot_invalid');
  });
});

test('accepts a valid partial capability snapshot but treats absent hard facts as unknown', async () => {
  const partial = { ...capabilitySnapshot(), capabilities: [] };
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info(undefined, partial)));
  }, async (manager) => {
    const probe = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.capabilitySnapshotInvalid, undefined);
    assert.ok(probe.info?.capability_snapshot, 'a schema-valid partial snapshot remains usable for known facts');
    const evaluation = evaluateNodeCapabilityHardRequirements(probe.info.capability_snapshot, {
      schemaVersion: 1,
      hardRequirements: [{
        key: 'cpu.logical_cores',
        operator: 'greater_than_or_equal',
        value: 8,
        unit: 'cores',
        minimumEvidenceState: 'probed',
      }],
      softPreferences: [],
    });
    assert.equal(evaluation.eligible, false);
    assert.equal(evaluation.unknownCount, 1);
    assert.equal(evaluation.requirements[0]?.reasonCode, 'capability_absent');
  });
});

test('whitelists worker health fields and strips peer-supplied secrets', async () => {
  await withFixture((res) => {
    const unsafe = {
      ...healthyProfile('ready'),
      api_key: 'top-secret-key',
      baseUrl: 'https://internal-backend.example',
      models: ['private-model-name'],
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info(unsafe)));
  }, async (manager) => {
    const probe = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.healthTelemetryInvalid, undefined);
    assert.ok(probe.info?.worker_health);
    const serialized = JSON.stringify(probe.info?.worker_health);
    assert.equal(serialized.includes('top-secret-key'), false);
    assert.equal(serialized.includes('internal-backend.example'), false);
    assert.equal(serialized.includes('private-model-name'), false);
    assert.equal(serialized.includes('api_key'), false);
    assert.equal(serialized.includes('baseUrl'), false);
    assert.equal(serialized.includes('models'), false);
  });
});

test('keeps an HTTP responder online but rejects malformed worker-health telemetry', async () => {
  await withFixture((res) => {
    const invalid = { ...healthyProfile('ready'), role_readiness: 'not-an-array' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...info(), worker_health: invalid }));
  }, async (manager) => {
    const probe = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.healthTelemetryInvalid, true);
    assert.equal(probe.health?.state, 'unknown');
    assert.equal(probe.health?.reason_code, 'health_telemetry_invalid');
    assert.equal(probe.info?.worker_health, undefined);
  });
});

test('keeps malformed HTTP 200 JSON online but marks health telemetry invalid', async () => {
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{ malformed json');
  }, async (manager) => {
    const probe = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.info, undefined);
    assert.equal(probe.healthTelemetryInvalid, true);
    assert.equal(probe.health?.state, 'unknown');
    assert.equal(probe.health?.reason_code, 'health_telemetry_invalid');
  });
});

const capabilitySnapshot = (nodeId = 'remote-health'): NodeCapabilitySnapshotV1 => {
  const observedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  return {
    schemaVersion: 1,
    node: { id: nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt: observedAt, expiresAt, freshnessTtlMs: 60_000,
    capabilities: [{ key: 'cpu.logical_cores', temporalClass: 'static', unit: 'cores', value: 8,
      evidence: { state: 'verified', source: 'verification_probe', observedAt, expiresAt } }],
  };
};

test('NodeFederationManager validates and downgrades native peer capability snapshots', async () => {
  const peerSnapshot = capabilitySnapshot();
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info(undefined, peerSnapshot)));
  }, async (manager) => {
    const result = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(result.online, true);
    assert.equal(result.capabilitySnapshotInvalid, undefined);
    const received = result.info?.capability_snapshot;
    assert.ok(received);
    assert.equal(received.node.id, 'remote-health');
    assert.equal(received.capabilities[0]?.evidence.state, 'declared');
    assert.equal(received.capabilities[0]?.evidence.source, 'federation_claim');
  });
});

test('NodeFederationManager flags misbound optional capability snapshots without taking an older peer offline', async () => {
  const mismatched = capabilitySnapshot('different-peer');
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(info(undefined, mismatched)));
  }, async (manager) => {
    const result = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(result.online, true);
    assert.equal(result.capabilitySnapshotInvalid, true);
    assert.equal(result.info?.capability_snapshot, undefined);
  });
});

test('NodeFederationManager rejects oversized federation-info responses', async () => {
  await withFixture((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(' '.repeat(600 * 1024));
  }, async (manager) => {
    const result = await manager.probeNode('remote-health', { forceRefresh: true });
    assert.equal(result.online, true);
    assert.equal(result.info, undefined);
    assert.equal(result.healthTelemetryInvalid, true);
  });
});
