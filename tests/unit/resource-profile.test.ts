import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNodeResourceProfile,
  NODE_RESOURCE_PROFILE_FRESHNESS_TTL_MS,
  type SchedulerResourceCounters,
} from '../../dispatcher/core/resource-profile.js';
import type {
  NodeDeviceInfo,
  NodeStorageCapacity,
} from '../../dispatcher/core/types.js';

const DEVICE = {
  profile: 'apple-silicon',
  hostname: 'mac-m5',
  platform: 'darwin',
  os_release: '26.0',
  arch: 'arm64',
  cpu_model: 'Apple M5',
  cpu_cores: 10,
  memory_total_gb: 32,
  gpu_hint: 'Apple Silicon integrated GPU',
} as unknown as NodeDeviceInfo;

const SCHEDULER: SchedulerResourceCounters = {
  activeModel: 2,
  activeTool: 1,
  queuedTotal: 4,
  queuedModel: 3,
  queuedTool: 1,
  effectiveModelLimit: 6,
  activeToolLimit: 4,
  maxQueueSize: 20,
};

const DISK: NodeStorageCapacity = {
  state: 'ok',
  total_bytes: 1_000_000,
  available_bytes: 400_000,
  used_percent: 60,
  pressure_level: 'normal',
  sampled_at: '2026-12-17T12:00:00.000Z',
};

test('builds a normalized measured profile with derived memory and per-core load', () => {
  const profile = buildNodeResourceProfile({
    device: DEVICE,
    scheduler: SCHEDULER,
    storageCapacity: DISK,
    backendReady: true,
    sampledAt: Date.parse('2026-12-17T12:00:00.000Z'),
    system: {
      platform: 'darwin',
      arch: 'arm64',
      release: '26.0',
      hostname: 'mac-m5',
      totalMemoryBytes: 16 * 1024 ** 3,
      freeMemoryBytes: 4 * 1024 ** 3,
      loadAverage: [2, 4, 6],
    },
  });

  assert.equal(profile.schema_version, 1);
  assert.equal(profile.state, 'partial', 'GPU runtime metrics are explicitly unavailable');
  assert.equal(profile.sampled_at, '2026-12-17T12:00:00.000Z');
  assert.equal(profile.freshness_ttl_ms, NODE_RESOURCE_PROFILE_FRESHNESS_TTL_MS);
  assert.equal(profile.platform.os, 'darwin');
  assert.equal(profile.platform.architecture, 'arm64');
  assert.equal(profile.cpu.model, 'Apple M5');
  assert.equal(profile.cpu.logical_cores, 10);
  assert.equal(profile.cpu.load_average_1m, 2);
  assert.equal(profile.cpu.load_average_1m_per_core, 0.2);
  assert.equal(profile.memory.used_bytes, 12 * 1024 ** 3);
  assert.equal(profile.memory.used_percent, 75);
  assert.equal(profile.disk?.available_bytes, 400_000);
  assert.equal(profile.gpu.state, 'detected');
  assert.equal(profile.gpu.backend_ready, true);
  assert.equal(profile.gpu.vram_total_bytes, null);
  assert.equal(profile.gpu.utilization_percent, null);
  assert.equal(profile.workers.active_model, 2);
  assert.equal(profile.workers.active_tool, 1);
  assert.equal(profile.workers.queued_total, 4);
  assert.equal(profile.confidence.memory, 'measured');
  assert.equal(profile.confidence.gpu, 'partial');
});

test('marks Windows load averages unavailable rather than reporting fake zero utilization', () => {
  const profile = buildNodeResourceProfile({
    device: DEVICE,
    scheduler: SCHEDULER,
    storageCapacity: DISK,
    backendReady: false,
    sampledAt: Date.parse('2026-12-17T12:00:00.000Z'),
    system: {
      platform: 'win32',
      arch: 'x64',
      release: 'Windows 11',
      hostname: 'win-worker',
      totalMemoryBytes: 32 * 1024 ** 3,
      freeMemoryBytes: 8 * 1024 ** 3,
      loadAverage: [0, 0, 0],
    },
  });

  assert.equal(profile.cpu.load_average_1m, null);
  assert.equal(profile.cpu.load_average_5m, null);
  assert.equal(profile.cpu.load_average_15m, null);
  assert.equal(profile.cpu.load_average_1m_per_core, null);
  assert.equal(profile.gpu.backend_ready, false);
  assert.equal(profile.state, 'partial');
});

test('keeps invalid or unavailable memory and disk values unknown, not zero', () => {
  const profile = buildNodeResourceProfile({
    device: DEVICE,
    scheduler: SCHEDULER,
    storageCapacity: null,
    backendReady: true,
    sampledAt: Date.now(),
    system: {
      platform: 'linux',
      arch: 'x64',
      release: '6.x',
      hostname: 'linux-worker',
      totalMemoryBytes: Number.NaN,
      freeMemoryBytes: Number.NaN,
      loadAverage: [1, 1, 1],
    },
  });

  assert.equal(profile.memory.total_bytes, null);
  assert.equal(profile.memory.free_bytes, null);
  assert.equal(profile.memory.used_bytes, null);
  assert.equal(profile.memory.used_percent, null);
  assert.equal(profile.disk, null);
  assert.equal(profile.confidence.memory, 'unavailable');
  assert.equal(profile.confidence.disk, 'unavailable');
  assert.equal(profile.state, 'partial');
});

test('sanitizes impossible worker counters without changing capacity semantics', () => {
  const profile = buildNodeResourceProfile({
    device: DEVICE,
    scheduler: {
      ...SCHEDULER,
      activeModel: -1,
      queuedTotal: Number.POSITIVE_INFINITY,
    },
    storageCapacity: DISK,
    backendReady: true,
    sampledAt: Date.now(),
    system: {
      platform: 'linux',
      arch: 'x64',
      release: '6.x',
      hostname: 'linux-worker',
      totalMemoryBytes: 1024,
      freeMemoryBytes: 512,
      loadAverage: [0.5, 0.4, 0.3],
    },
  });

  assert.equal(profile.workers.active_model, 0);
  assert.equal(profile.workers.queued_total, 0);
  assert.equal(profile.workers.model_limit, SCHEDULER.effectiveModelLimit);
});
