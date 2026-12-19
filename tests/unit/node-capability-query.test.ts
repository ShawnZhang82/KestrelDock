import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildNodeCapabilitySnapshotQueryResult,
  summarizeNodeCapabilitySnapshotFreshness,
} from '../../dispatcher/core/node-capability-query.js';
import { sanitizeFederatedNodeCapabilitySnapshot, type NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

const collectedAt = '2026-12-19T04:00:00.000Z';
const expiresAt = '2026-12-19T04:05:00.000Z';
function validSnapshot(): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: 'node-remote', trustZone: 'public_cloud' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt, expiresAt, freshnessTtlMs: 5 * 60_000,
    capabilities: [
      { key: 'cpu.logical_cores', temporalClass: 'static', value: 8, unit: 'cores', evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'gpu.present', temporalClass: 'static', value: true, unit: 'none', evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt } },
      { key: 'gpu.vendor.amd.supported', temporalClass: 'static', unit: 'none', evidence: { state: 'unsupported', source: 'node_probe', observedAt: collectedAt, expiresAt, reasonCode: 'not_detected' } },
      { key: 'memory.available_bytes', temporalClass: 'dynamic', unit: 'bytes', evidence: { state: 'unknown', source: 'node_probe', observedAt: collectedAt, expiresAt, reasonCode: 'probe_unavailable' } },
    ],
  };
}

describe('federated NodeCapabilitySnapshot query contract', () => {
  it('downgrades peer probed/verified facts to declared federation claims', () => {
    const safe = sanitizeFederatedNodeCapabilitySnapshot(validSnapshot(), 'node-remote');
    assert.ok(safe);
    assert.equal(safe.capabilities[0]?.evidence.state, 'declared');
    assert.equal(safe.capabilities[0]?.evidence.source, 'federation_claim');
    assert.equal(safe.capabilities[1]?.evidence.state, 'declared');
    assert.equal(safe.capabilities[1]?.evidence.source, 'federation_claim');
    assert.equal(safe.capabilities[0]?.value, 8);
  });

  it('keeps peer unknown evidence unknown and converts peer unsupported to unknown', () => {
    const safe = sanitizeFederatedNodeCapabilitySnapshot(validSnapshot(), 'node-remote');
    assert.ok(safe);
    assert.equal(safe.capabilities[2]?.evidence.state, 'unknown');
    assert.equal(safe.capabilities[2]?.evidence.source, 'federation_peer');
    assert.equal(safe.capabilities[2]?.evidence.reasonCode, 'peer_reports_unsupported');
    assert.equal(safe.capabilities[3]?.evidence.state, 'unknown');
    assert.equal(safe.capabilities[3]?.evidence.source, 'federation_peer');
    assert.equal(safe.capabilities[3]?.evidence.reasonCode, 'probe_unavailable');
  });


  it('uses the receiver configured trust zone instead of a peer self-claim', () => {
    const peer = validSnapshot();
    peer.node.trustZone = 'private_lan';
    peer.capabilities.push({ key: 'node.trust_zone', temporalClass: 'static', unit: 'none', value: 'private_lan', evidence: { state: 'declared', source: 'configuration', observedAt: collectedAt, expiresAt } });
    const safe = sanitizeFederatedNodeCapabilitySnapshot(peer, 'node-remote', 'public_cloud');
    assert.ok(safe);
    assert.equal(safe.node.trustZone, 'public_cloud');
    const trustFact = safe.capabilities.find((fact) => fact.key === 'node.trust_zone');
    assert.equal(trustFact?.value, 'public_cloud');
    assert.equal(trustFact?.evidence.source, 'configuration');
  });

  it('rejects malformed peer snapshots and node identity mismatch', () => {
    assert.equal(sanitizeFederatedNodeCapabilitySnapshot(validSnapshot(), 'another-node'), null);
    assert.equal(sanitizeFederatedNodeCapabilitySnapshot({ ...validSnapshot(), unexpected: true }, 'node-remote'), null);
  });

  it('reports full freshness separately from partial/unknown fact evidence', () => {
    const snapshot = validSnapshot();
    const summary = summarizeNodeCapabilitySnapshotFreshness(snapshot, Date.parse(collectedAt) + 1_000);
    assert.equal(summary.state, 'partial');
    assert.equal(summary.freshFacts, 2);
    assert.equal(summary.unknownFacts, 2);
    assert.equal(summary.staleFacts, 0);
  });

  it('marks fully expired snapshots stale and empty snapshots unknown', () => {
    const snapshot = validSnapshot();
    assert.equal(summarizeNodeCapabilitySnapshotFreshness(snapshot, Date.parse(expiresAt)).state, 'stale');
    assert.equal(summarizeNodeCapabilitySnapshotFreshness({ ...snapshot, capabilities: [] }, Date.parse(collectedAt) + 1_000).state, 'unknown');
  });

  it('returns a bounded availability wrapper without fabricating absent snapshots', () => {
    const unavailable = buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: 'node-offline', sourceMode: 'federated', compatibility: 'unavailable', reasonCode: 'node_unreachable',
    });
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.reasonCode, 'node_unreachable');
    assert.equal(unavailable.snapshot, undefined);
    const available = buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: 'node-remote', sourceMode: 'federated', compatibility: 'legacy_federation_info', snapshot: validSnapshot(), now: Date.parse(collectedAt) + 1_000,
    });
    assert.equal(available.status, 'available');
    assert.equal(available.compatibility, 'legacy_federation_info');
    assert.equal(available.freshness.state, 'partial');
  });
});
