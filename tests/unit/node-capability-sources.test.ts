import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { isNodeCapabilityFactFresh } from '../../dispatcher/core/node-capabilities.js';
import type { NodeResourceProfile, NodeWorkerHealthProfile } from '../../dispatcher/core/types.js';

const observedAt = '2026-12-19T04:00:00.000Z';
const collectedAt = '2026-12-19T04:00:10.000Z';

function localResourceProfile(): NodeResourceProfile {
  return {
    sampled_at: observedAt,
    freshness_ttl_ms: 30_000,
    platform: { os: 'linux', release: '6.8.0', architecture: 'x64', hostname: 'private-host-name' },
    cpu: { model: 'AMD EPYC', logical_cores: 16, load_average_1m: 1.2, load_average_5m: 0.8, load_average_15m: 0.5 },
    memory: { total_bytes: 64_000_000_000, free_bytes: 16_000_000_000, available_bytes: 18_000_000_000, used_bytes: 46_000_000_000, used_percent: 72 },
    gpu: { state: 'detected', hint: 'private arbitrary GPU hint', backend_ready: true },
    workers: { active_model_workers: 2, max_model_workers: 4, active_tool_workers: 1, max_tool_workers: 2, queued_total: 3, max_queue_size: 100 },
    confidence: { platform: 'measured', cpu: 'measured', memory: 'measured', gpu: 'measured', workers: 'measured' },
  } as unknown as NodeResourceProfile;
}

function localWorkerHealth(): NodeWorkerHealthProfile {
  return {
    sampled_at: observedAt,
    backend_summary: { state: 'ready' },
    backends: [{ name: 'vllm-main', state: 'ready', latency_ms: 25 }],
    worker_slots: {
      model: { active: 2, limit: 4 }, tool: { active: 1, limit: 2 }, queue: { depth: 3, limit: 100 },
    },
    role_readiness: [{ role_id: 'general/tool_runner', state: 'ready', reason_code: 'ready' }],
  } as unknown as NodeWorkerHealthProfile;
}

function find(snapshot: ReturnType<typeof buildNodeCapabilitySnapshotFromSources>, key: string) {
  return snapshot.capabilities.find((item) => item.key === key);
}

describe('NodeCapabilitySnapshot existing-source adapters', () => {
  it('normalizes local ResourceProfile and WorkerHealth without copying private/free-form fields', () => {
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local', nodeId: 'kdk-hub', trustZone: 'private_lan', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      resourceProfile: localResourceProfile(), workerHealth: localWorkerHealth(),
    });
    assert.equal(find(snapshot, 'platform.os')?.value, 'linux');
    assert.equal(find(snapshot, 'cpu.logical_cores')?.value, 16);
    assert.equal(find(snapshot, 'memory.total_bytes')?.value, 64_000_000_000);
    assert.equal(find(snapshot, 'gpu.present')?.value, true);
    assert.equal(find(snapshot, 'worker.queue.depth')?.value, 3);
    assert.equal(find(snapshot, 'backend.vllm-main.health')?.value, 'ready');
    assert.equal(find(snapshot, 'worker.role.general_tool_runner.readiness')?.value, 'ready');
    const json = JSON.stringify(snapshot);
    assert.equal(json.includes('private-host-name'), false);
    assert.equal(json.includes('private arbitrary GPU hint'), false);
  });

  it('normalizes storage, backend model checks and cached MCP tool names only', () => {
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local', nodeId: 'kdk-hub', trustZone: 'private_lan', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      storageSnapshot: {
        captured_at: observedAt,
        filesystem: { state: 'ok', total_bytes: 2_000_000_000_000, available_bytes: 1_000_000_000_000, used_percent: 50, pressure_level: 'normal' },
        roots: [{ path: '/private/storage/root', files: 3, bytes: 4 }],
      },
      backendHealth: [{ backend: 'vllm-main', ok: true, latency_ms: 12, models: ['qwen2_5'], base_url: 'https://backend.private.invalid', error: 'raw backend error' }],
      mcpServers: [{
        id: 'docs', enabled: true, last_tested_at: observedAt,
        cached_tools: [{ name: 'search_docs', description: 'private tool description', inputSchema: { property: 'private_schema' } }],
        url: 'https://mcp.private.invalid', env: { TOKEN: 'never-copy' },
      }],
    });
    assert.equal(find(snapshot, 'storage.total_bytes')?.value, 2_000_000_000_000);
    assert.equal(find(snapshot, 'storage.available_bytes')?.value, 1_000_000_000_000);
    assert.equal(find(snapshot, 'backend.vllm-main.health')?.value, 'ready');
    assert.equal(find(snapshot, 'backend.vllm-main.latency_ms')?.value, 12);
    assert.equal(find(snapshot, 'model.qwen2_5.available')?.value, true);
    assert.equal(find(snapshot, 'tool.docs_search_docs.available')?.value, true);
    const json = JSON.stringify(snapshot);
    for (const forbidden of ['/private/storage/root', 'private tool description', 'private_schema', 'backend.private.invalid', 'mcp.private.invalid', 'never-copy', 'raw backend error']) {
      assert.equal(json.includes(forbidden), false, forbidden);
    }
  });

  it('retains source timestamps and class-specific evidence expiry', () => {
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local', nodeId: 'kdk-hub', trustZone: 'private_lan', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      resourceProfile: localResourceProfile(),
    });
    const cpu = find(snapshot, 'cpu.logical_cores')!;
    const load = find(snapshot, 'cpu.load_average_1m')!;
    assert.equal(cpu.evidence.observedAt, observedAt);
    assert.equal(load.evidence.observedAt, observedAt);
    assert.equal(Date.parse(cpu.evidence.expiresAt) - Date.parse(observedAt), 24 * 60 * 60 * 1000);
    assert.equal(Date.parse(load.evidence.expiresAt) - Date.parse(observedAt), 30_000);
    assert.equal(isNodeCapabilityFactFresh(snapshot, 'cpu.logical_cores', Date.parse(observedAt) + 60_000), true);
    assert.equal(isNodeCapabilityFactFresh(snapshot, 'cpu.load_average_1m', Date.parse(observedAt) + 60_000), false);
  });

  it('marks missing and malformed resource observations unknown instead of filling zero', () => {
    const resource = { ...localResourceProfile(), sampled_at: 'not-a-timestamp', memory: { total_bytes: null } } as unknown as NodeResourceProfile;
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local', nodeId: 'kdk-hub', trustZone: 'private_lan', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      resourceProfile: resource,
    });
    const cpu = find(snapshot, 'cpu.logical_cores')!;
    const memory = find(snapshot, 'memory.total_bytes')!;
    assert.equal(cpu.evidence.state, 'unknown');
    assert.equal(cpu.evidence.reasonCode, 'source_timestamp_invalid');
    assert.equal(memory.evidence.state, 'unknown');
    assert.equal(memory.value, undefined);
  });

  it('downgrades federated device/resource/role claims to declared evidence', () => {
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'federated', nodeId: 'node-remote', trustZone: 'public_cloud', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      federationInfo: {
        node_id: 'node-remote', timestamp: observedAt, version: '0.3.1',
        device: { platform: 'linux', os_release: '6.5', arch: 'arm64', cpu_model: 'Remote CPU', cpu_cores: 8, memory_total_gb: 32, hostname: 'remote-private-host', gpu_hint: 'private GPU hint' },
        capabilities: ['accelerator.api.cuda.available', 'not.a.registered.key'],
        enabled_roles: ['general/tool_runner'], pressure_level: 'normal', backends_ok: true,
      },
    });
    const cpu = find(snapshot, 'cpu.logical_cores')!;
    assert.equal(cpu.value, 8);
    assert.equal(cpu.evidence.state, 'declared');
    assert.equal(cpu.evidence.source, 'federation_claim');
    assert.equal(find(snapshot, 'worker.role.general_tool_runner.enabled')?.value, true);
    assert.equal(find(snapshot, 'accelerator.api.cuda.available')?.evidence.state, 'declared');
    const json = JSON.stringify(snapshot);
    assert.equal(json.includes('remote-private-host'), false);
    assert.equal(json.includes('private GPU hint'), false);
    assert.equal(json.includes('not.a.registered.key'), false);
  });

  it('rejects federation identity mismatch and never upgrades peer telemetry to probed', () => {
    assert.throws(() => buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'federated', nodeId: 'node-a', trustZone: 'public_cloud', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      federationInfo: { node_id: 'node-b', timestamp: observedAt },
    }), /node ID mismatch/);
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'federated', nodeId: 'node-remote', trustZone: 'public_cloud', producerVersion: '0.4.7', probeVersion: '1.0.0', collectedAt,
      federationInfo: { node_id: 'node-remote', timestamp: observedAt, resource_profile: localResourceProfile() },
    });
    for (const fact of snapshot.capabilities) assert.notEqual(fact.evidence.state, 'probed');
  });
});
