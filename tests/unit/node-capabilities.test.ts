import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isNodeCapabilityFactFresh,
  isNodeCapabilitySnapshotFresh,
  getNodeCapabilityKeyDefinition,
  MAX_DYNAMIC_CAPABILITY_TTL_MS,
  MAX_NODE_CAPABILITY_FACTS,
  MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
  validateNodeCapabilitySnapshotV1,
  type NodeCapabilitySnapshotV1,
} from '../../dispatcher/core/node-capabilities.js';

const collectedAt = '2026-12-19T04:00:00.000Z';
const expiresAt = '2026-12-19T04:05:00.000Z';
function validSnapshot(): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: 'kdk-hub', trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt, expiresAt, freshnessTtlMs: 5 * 60_000,
    capabilities: [
      { key: 'cpu.logical_cores', temporalClass: 'static', value: 16, unit: 'cores', evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'runtime.node.version', temporalClass: 'static', value: '22.23.0', unit: 'none', evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt } },
      { key: 'gpu.present', temporalClass: 'static', value: true, unit: 'none', evidence: { state: 'declared', source: 'configuration', observedAt: collectedAt, expiresAt } },
      { key: 'gpu.device.nvidia0.memory_available_bytes', temporalClass: 'dynamic', unit: 'bytes', evidence: { state: 'unknown', source: 'node_probe', observedAt: collectedAt, expiresAt, reasonCode: 'telemetry_unavailable' } },
      { key: 'gpu.vendor.amd.supported', temporalClass: 'static', unit: 'none', evidence: { state: 'unsupported', source: 'node_probe', observedAt: collectedAt, expiresAt, reasonCode: 'device_not_detected' } },
    ],
  };
}

describe('NodeCapabilitySnapshotV1 contract', () => {
  it('accepts versioned node identity, producer metadata and mixed evidence states', () => {
    const snapshot = validSnapshot();
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true);
    assert.equal(isNodeCapabilitySnapshotFresh(snapshot, Date.parse(collectedAt) + 1_000), true);
  });
  it('rejects unknown fields, malformed identity/version and unsupported schema versions', () => {
    assert.equal(validateNodeCapabilitySnapshotV1({ ...validSnapshot(), token: 'secret' }), false);
    const badNode = validSnapshot(); badNode.node.id = '../escape';
    assert.equal(validateNodeCapabilitySnapshotV1(badNode), false);
    const badVersion = validSnapshot(); badVersion.producer.probeVersion = 'latest';
    assert.equal(validateNodeCapabilitySnapshotV1(badVersion), false);
    assert.equal(validateNodeCapabilitySnapshotV1({ ...validSnapshot(), schemaVersion: 2 }), false);
  });
  it('requires namespaced unique keys and well-formed evidence freshness windows', () => {
    const badKey = validSnapshot(); badKey.capabilities[0]!.key = 'cpu';
    assert.equal(validateNodeCapabilitySnapshotV1(badKey), false);
    const duplicate = validSnapshot(); duplicate.capabilities[1]!.key = duplicate.capabilities[0]!.key;
    assert.equal(validateNodeCapabilitySnapshotV1(duplicate), false);
    const futureEvidence = validSnapshot(); futureEvidence.capabilities[0]!.evidence.observedAt = '2026-12-19T04:10:00.000Z';
    assert.equal(validateNodeCapabilitySnapshotV1(futureEvidence), false);
    const longEvidence = validSnapshot(); longEvidence.capabilities[0]!.evidence.expiresAt = '2026-12-19T04:06:00.000Z';
    assert.equal(validateNodeCapabilitySnapshotV1(longEvidence), false);
  });
  it('fails closed when unknown or unsupported evidence carries a value', () => {
    const snapshot = validSnapshot(); snapshot.capabilities[3] = { ...snapshot.capabilities[3]!, value: 0 };
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), false);
  });
  it('bounds fact counts, TTL, strings and list values', () => {
    const tooMany = validSnapshot();
    tooMany.capabilities = Array.from({ length: MAX_NODE_CAPABILITY_FACTS + 1 }, (_, index) => ({
      key: `worker.adapter.adapter_${index}.available`, temporalClass: 'static' as const, value: true, unit: 'none' as const,
      evidence: { state: 'declared' as const, source: 'configuration' as const, observedAt: collectedAt, expiresAt },
    }));
    assert.equal(validateNodeCapabilitySnapshotV1(tooMany), false);
    const longTtl = validSnapshot(); longTtl.freshnessTtlMs = MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS + 1;
    assert.equal(validateNodeCapabilitySnapshotV1(longTtl), false);
    const longList = validSnapshot();
    longList.capabilities[0] = { key: 'accelerator.apis.available', temporalClass: 'static', value: Array.from({ length: 33 }, () => 'adapter'), unit: 'none', evidence: { state: 'declared', source: 'configuration', observedAt: collectedAt, expiresAt } };
    assert.equal(validateNodeCapabilitySnapshotV1(longList), false);
  });
  it('rejects URL, credential-like strings and private absolute paths', () => {
    for (const unsafe of ['https://private.internal', 'Bearer token=abc', '/var/tmp/private-data', 'C:\\Users\\name\\private']) {
      const snapshot = validSnapshot();
      snapshot.capabilities[0] = { key: 'runtime.node.version', temporalClass: 'static', value: unsafe, unit: 'none', evidence: { state: 'declared', source: 'configuration', observedAt: collectedAt, expiresAt } };
      assert.equal(validateNodeCapabilitySnapshotV1(snapshot), false, unsafe);
    }
  });
  it('distinguishes shape validity from runtime freshness', () => {
    const snapshot = validSnapshot();
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true);
    assert.equal(isNodeCapabilitySnapshotFresh(snapshot, Date.parse(expiresAt)), false);
    assert.equal(isNodeCapabilitySnapshotFresh(snapshot, Date.parse(collectedAt) - 1), false);
    assert.equal(isNodeCapabilitySnapshotFresh({ ...snapshot, capabilities: 'invalid' }, Date.parse(collectedAt)), false);
  });
  it('separates static inventory freshness from expiring dynamic observations', () => {
    const snapshot = validSnapshot();
    snapshot.capabilities[3]!.evidence.expiresAt = '2026-12-19T04:01:00.000Z';
    const now = Date.parse('2026-12-19T04:02:00.000Z');
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true);
    assert.equal(isNodeCapabilitySnapshotFresh(snapshot, now), true);
    assert.equal(isNodeCapabilityFactFresh(snapshot, 'cpu.logical_cores', now), true);
    assert.equal(isNodeCapabilityFactFresh(snapshot, 'gpu.device.nvidia0.memory_available_bytes', now), false);
  });

  it('caps dynamic observation TTL independently of the longer snapshot envelope', () => {
    const snapshot = validSnapshot();
    snapshot.expiresAt = '2026-12-19T04:20:00.000Z';
    snapshot.freshnessTtlMs = 20 * 60_000;
    for (const fact of snapshot.capabilities) fact.evidence.expiresAt = snapshot.expiresAt;
    const dynamic = snapshot.capabilities.find((fact) => fact.temporalClass === 'dynamic')!;
    dynamic.evidence.expiresAt = new Date(Date.parse(collectedAt) + MAX_DYNAMIC_CAPABILITY_TTL_MS + 1).toISOString();
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), false);
  });

  it('covers all required capability namespaces with stable canonical types and units', () => {
    const examples = [
      ['platform.os', 'string', 'none', 'static'],
      ['platform.architecture', 'string', 'none', 'static'],
      ['cpu.logical_cores', 'number', 'cores', 'static'],
      ['memory.available_bytes', 'number', 'bytes', 'dynamic'],
      ['gpu.device.nvidia0.utilization_percent', 'number', 'percent', 'dynamic'],
      ['accelerator.api.cuda.available', 'boolean', 'none', 'static'],
      ['runtime.node.version', 'string', 'none', 'static'],
      ['backend.llamacpp.health', 'string', 'none', 'dynamic'],
      ['model.qwen.declared', 'boolean', 'none', 'static'],
      ['worker.adapter.pi_worker.available', 'boolean', 'none', 'static'],
      ['worker.role.general_tool_runner.readiness', 'string', 'none', 'dynamic'],
      ['tool.git.version', 'string', 'none', 'static'],
      ['storage.available_bytes', 'number', 'bytes', 'dynamic'],
      ['network.policy', 'string', 'none', 'static'],
      ['node.locality', 'string', 'none', 'static'],
      ['node.trust_zone', 'string', 'none', 'static'],
    ] as const;
    for (const [key, valueType, unit, temporalClass] of examples) {
      const definition = getNodeCapabilityKeyDefinition(key);
      assert.deepEqual(definition, { valueType, unit, temporalClass }, key);
    }
  });

  it('rejects unregistered keys, wrong value types, units and temporal classes', () => {
    const base = validSnapshot();
    base.capabilities[0]!.unit = 'bytes';
    assert.equal(validateNodeCapabilitySnapshotV1(base), false);
    const wrongType = validSnapshot();
    wrongType.capabilities[0]!.value = 'sixteen';
    assert.equal(validateNodeCapabilitySnapshotV1(wrongType), false);
    const wrongClass = validSnapshot();
    wrongClass.capabilities[0]!.temporalClass = 'dynamic';
    assert.equal(validateNodeCapabilitySnapshotV1(wrongClass), false);
    const unknownKey = validSnapshot();
    unknownKey.capabilities[0]!.key = 'custom.unregistered';
    assert.equal(validateNodeCapabilitySnapshotV1(unknownKey), false);
  });

  it('keeps declarations, probes and verification evidence distinct', () => {
    const declaredAsVerified = validSnapshot();
    declaredAsVerified.capabilities[2]!.evidence.source = 'verification_probe';
    assert.equal(validateNodeCapabilitySnapshotV1(declaredAsVerified), false);

    const configAsProbe = validSnapshot();
    configAsProbe.capabilities[0]!.evidence.source = 'configuration';
    assert.equal(validateNodeCapabilitySnapshotV1(configAsProbe), false);

    const configAsVerified = validSnapshot();
    configAsVerified.capabilities[1]!.evidence.source = 'configuration';
    assert.equal(validateNodeCapabilitySnapshotV1(configAsVerified), false);

    const missingUnknownReason = validSnapshot();
    delete missingUnknownReason.capabilities[3]!.evidence.reasonCode;
    assert.equal(validateNodeCapabilitySnapshotV1(missingUnknownReason), false);

    const missingUnsupportedReason = validSnapshot();
    delete missingUnsupportedReason.capabilities[4]!.evidence.reasonCode;
    assert.equal(validateNodeCapabilitySnapshotV1(missingUnsupportedReason), false);

    const remoteUnknown = validSnapshot();
    remoteUnknown.capabilities[3]!.evidence.source = 'federation_peer';
    assert.equal(validateNodeCapabilitySnapshotV1(remoteUnknown), true);
  });

});
