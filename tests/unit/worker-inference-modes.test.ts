import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  resolveExternalWorkerInference,
} from '../../dispatcher/core/worker-inference.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import type { ExternalWorkerConfig } from '../../dispatcher/core/types.js';

function worker(overrides: Partial<ExternalWorkerConfig> = {}): ExternalWorkerConfig {
  return {
    id: 'test_cli',
    title: 'Test CLI',
    enabled: true,
    command: 'test-cli',
    args: ['{prompt}'],
    prompt_mode: 'arg',
    output_mode: 'text',
    network_policy: 'allow_egress',
    use_os_sandbox: false,
    fallback_to_builtin: true,
    fallback_on_error: false,
    timeout_seconds: 300,
    ...overrides,
  };
}

describe('Explicit Worker inference configuration', () => {
  it('resolves KDK-managed, direct local-Backend, and self-managed cloud profiles', () => {
    assert.deepEqual(
      resolveExternalWorkerInference(worker({
        inference_mode: 'kdk_backend',
        use_node_backend_proxy: true,
      }), { backend: 'role_backend', model_id: 'role-model' }),
      {
        mode: 'kdk_backend',
        backend: 'role_backend',
        model_id: 'role-model',
        requires_backend: true,
      },
    );
    assert.deepEqual(
      resolveExternalWorkerInference(worker({
        inference_mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
        network_policy: 'local_only',
      })),
      {
        mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
        requires_backend: true,
      },
    );
    assert.deepEqual(
      resolveExternalWorkerInference(worker({ inference_mode: 'self_managed_cloud' })),
      {
        mode: 'self_managed_cloud',
        backend: null,
        model_id: null,
        requires_backend: false,
      },
    );
  });

  it('derives safe legacy profiles without inventing local model ownership', () => {
    assert.equal(
      resolveExternalWorkerInference(worker({ use_node_backend_proxy: true }), { backend: 'role_backend' }).mode,
      'kdk_backend',
    );
    assert.equal(resolveExternalWorkerInference(worker()).mode, 'self_managed_cloud');
    assert.deepEqual(
      resolveExternalWorkerInference(worker({ network_policy: 'local_only' })),
      {
        mode: 'unclassified_legacy',
        backend: null,
        model_id: null,
        requires_backend: false,
      },
    );
  });

  it('persists explicit fields and leaves legacy YAML unclassified', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-worker-inference-'));
    try {
      const configPath = path.join(tmp, 'workers.yaml');
      const registry = new WorkerRegistry(configPath);
      await registry.saveWorker({
        id: 'legacy_local',
        command: 'legacy-local',
        network_policy: 'local_only',
      });
      await registry.saveWorker({
        id: 'direct_local',
        command: 'direct-local',
        inference_mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
        network_policy: 'local_only',
      });

      const legacy = registry.getWorker('legacy_local')!;
      assert.equal(legacy.inference_mode, undefined);
      assert.equal(legacy.backend, undefined);
      assert.equal(legacy.model_id, undefined);
      assert.equal(resolveExternalWorkerInference(legacy).mode, 'unclassified_legacy');

      const direct = registry.getWorker('direct_local')!;
      assert.equal(direct.inference_mode, 'local_backend');
      assert.equal(direct.backend, 'local_primary');
      assert.equal(direct.model_id, 'qwen-local');
      const raw = fs.readFileSync(configPath, 'utf8');
      assert.ok(raw.includes('inference_mode: local_backend'));
      assert.ok(raw.includes('backend: local_primary'));
      assert.ok(raw.includes('model_id: qwen-local'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects incomplete or contradictory explicit mode configuration', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-worker-inference-invalid-'));
    try {
      const registry = new WorkerRegistry(path.join(tmp, 'workers.yaml'));
      await assert.rejects(
        registry.saveWorker({
          id: 'local_missing',
          command: 'local',
          inference_mode: 'local_backend',
          network_policy: 'local_only',
        }),
        /backend.*model_id|model_id.*backend/i,
      );
      await assert.rejects(
        registry.saveWorker({
          id: 'local_egress',
          command: 'local',
          inference_mode: 'local_backend',
          backend: 'local_primary',
          model_id: 'qwen-local',
          network_policy: 'allow_egress',
        }),
        /local_only/i,
      );
      await assert.rejects(
        registry.saveWorker({
          id: 'cloud_local',
          command: 'cloud',
          inference_mode: 'self_managed_cloud',
          network_policy: 'local_only',
        }),
        /allow_egress/i,
      );
      await assert.rejects(
        registry.saveWorker({
          id: 'kdk_no_proxy',
          command: 'kdk',
          inference_mode: 'kdk_backend',
          use_node_backend_proxy: false,
        }),
        /use_node_backend_proxy/i,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe('Worker inference readiness and execution evidence', () => {
  it('gates direct local CLI on its associated Backend without gating self-managed cloud', () => {
    const profile = buildNodeWorkerHealthProfile({
      backends: [{
        ok: false,
        backend: 'local_primary',
        driver: 'openai_compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        latencyMs: 0,
        models: ['qwen-local'],
      }],
      roles: [{
        id: 'cloud/flex',
        enabled: true,
        adapter: 'generic_agent',
        capability: 'coding',
        data_policy: 'cloud_allowed',
        allowed_workers: ['direct_local', 'cloud_cli'],
        default_worker: 'direct_local',
      }],
      capabilityBindings: { coding: { backend: 'role_backend', model_id: 'role-model' } },
      externalWorkers: [
        {
          id: 'direct_local',
          enabled: true,
          available: true,
          state: 'ready',
          network_policy: 'local_only',
          inference_mode: 'local_backend',
          backend: 'local_primary',
          model_id: 'qwen-local',
          use_node_backend_proxy: false,
        },
        {
          id: 'cloud_cli',
          enabled: true,
          available: true,
          state: 'ready',
          network_policy: 'allow_egress',
          inference_mode: 'self_managed_cloud',
          use_node_backend_proxy: false,
        },
      ],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
    });

    const role = profile.role_readiness[0]!;
    const direct = role.workers?.find((w) => w.worker_ref === 'direct_local');
    const cloud = role.workers?.find((w) => w.worker_ref === 'cloud_cli');
    assert.equal(direct?.requires_backend, true);
    assert.equal(direct?.backend, 'local_primary');
    assert.equal(direct?.model_id, 'qwen-local');
    assert.equal(direct?.state, 'unavailable');
    assert.equal(direct?.reason_code, 'bound_backend_unavailable');
    assert.equal(cloud?.requires_backend, false);
    assert.equal(cloud?.state, 'ready');
    assert.equal(cloud?.verification_state, 'reachable_unverified');
    assert.equal(role.state, 'ready');
    assert.equal(profile.state, 'degraded');
    assert.equal(profile.readiness_layers?.worker.state, 'reachable_unverified');
  });

  it('keeps an external-only node reachable_unverified until real execution succeeds', () => {
    const profile = buildNodeWorkerHealthProfile({
      backends: [],
      roles: [{
        id: 'cloud/flex',
        enabled: true,
        adapter: 'generic_agent',
        capability: 'coding',
        data_policy: 'cloud_allowed',
        allowed_workers: ['cloud_cli'],
        default_worker: 'cloud_cli',
      }],
      capabilityBindings: {},
      externalWorkers: [{
        id: 'cloud_cli',
        enabled: true,
        available: true,
        state: 'ready',
        network_policy: 'allow_egress',
        inference_mode: 'self_managed_cloud',
      }],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
    });
    assert.equal(profile.role_readiness[0]?.workers?.[0]?.state, 'ready');
    assert.equal(profile.readiness_layers?.worker.state, 'reachable_unverified');
    assert.equal(profile.state, 'ready');

    const verified = buildNodeWorkerHealthProfile({
      backends: [],
      roles: [{
        id: 'cloud/flex',
        enabled: true,
        adapter: 'generic_agent',
        capability: 'coding',
        data_policy: 'cloud_allowed',
        allowed_workers: ['cloud_cli'],
        default_worker: 'cloud_cli',
      }],
      capabilityBindings: {},
      externalWorkers: [{
        id: 'cloud_cli',
        enabled: true,
        available: true,
        state: 'ready',
        network_policy: 'allow_egress',
        inference_mode: 'self_managed_cloud',
        execution_verified_at: new Date().toISOString(),
        execution_verification_source: 'passive_traffic',
        execution_verification_state: 'verified',
      }],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
    });
    assert.equal(verified.role_readiness[0]?.workers?.[0]?.verification_state, 'verified');
    assert.equal(verified.readiness_layers?.worker.state, 'verified');
    assert.equal(verified.state, 'ready');
  });

  it('expires and revokes external execution evidence explicitly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-worker-evidence-'));
    try {
      const registry = new WorkerRegistry(path.join(tmp, 'workers.yaml'));
      const nowMs = Date.parse('2026-12-24T00:00:00.000Z');
      registry.recordExecutionVerification('cloud_cli', 'active_probe', { nowMs });
      assert.equal(registry.getExecutionVerification('cloud_cli', nowMs + 60_000)?.source, 'active_probe');
      assert.equal(registry.getExecutionVerification('cloud_cli', nowMs + 300_001), null);

      registry.recordRuntimeSuccess('cloud_cli', { nowMs });
      assert.equal(registry.getExecutionVerification('cloud_cli', nowMs)?.source, 'passive_traffic');
      registry.recordRuntimeFailure('cloud_cli', 'auth_failed', 'test auth failure', { nowMs });
      assert.equal(registry.getExecutionVerification('cloud_cli', nowMs), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe('Worker inference capability projection', () => {
  it('emits bounded mode, model, and execution verification facts', () => {
    const nowIso = new Date().toISOString();
    const health = buildNodeWorkerHealthProfile({
      backends: [{
        ok: true,
        backend: 'local_primary',
        driver: 'openai_compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        latencyMs: 3,
        models: ['qwen-local'],
      }],
      roles: [{
        id: 'coding/local_cli',
        enabled: true,
        adapter: 'cli_worker',
        capability: null,
        data_policy: 'local_only',
        allowed_workers: ['direct_local'],
        default_worker: 'direct_local',
      }],
      capabilityBindings: {},
      externalWorkers: [{
        id: 'direct_local',
        enabled: true,
        available: true,
        state: 'ready',
        network_policy: 'local_only',
        inference_mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
        execution_verified_at: nowIso,
        execution_verification_source: 'active_probe',
        execution_verification_state: 'verified',
      }],
      modelSnapshots: [{
        backend: 'local_primary',
        model_id: 'qwen-local',
        enabled: true,
        status: 'healthy',
        latency_ms: 3,
        supports_tools: true,
        last_checked_at: nowIso,
        last_success_at: nowIso,
        verified_at: nowIso,
        verification_source: 'active_probe',
        verification_state: 'verified',
        consecutive_failures: 0,
        cooldown_until: null,
        circuit_state: 'closed',
        error: null,
      }],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
      sampledAt: nowIso,
    });
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      nodeId: 'mac-m5',
      trustZone: 'private_lan',
      producerVersion: '0.9.4',
      probeVersion: '1.0.0',
      sourceMode: 'local',
      workerHealth: health,
      backendHealth: [{
        backend: 'local_primary',
        ok: true,
        models: ['qwen-local'],
        latencyMs: 3,
      }],
      collectedAt: nowIso,
    });
    const facts = new Map(snapshot.capabilities.map((fact) => [fact.key, fact.value]));
    assert.equal(facts.get('worker.external.direct_local.inference_mode'), 'local_backend');
    assert.equal(facts.get('worker.external.direct_local.execution_verification'), 'verified');
    assert.equal(facts.get('model.qwen-local.available'), true);
    assert.equal(JSON.stringify(snapshot).includes('127.0.0.1:11434'), false);
  });
});


describe('Worker inference review regressions', () => {
  it('rejects a known ACP default-model mismatch for local_backend', () => {
    const profile = buildNodeWorkerHealthProfile({
      backends: [{
        ok: true,
        backend: 'local_primary',
        driver: 'openai_compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        latencyMs: 3,
        models: ['qwen-local'],
      }],
      roles: [{
        id: 'coding/local_cli',
        enabled: true,
        adapter: 'cli_worker',
        capability: null,
        data_policy: 'local_only',
        allowed_workers: ['direct_local'],
        default_worker: 'direct_local',
      }],
      capabilityBindings: {},
      externalWorkers: [{
        id: 'direct_local',
        enabled: true,
        available: true,
        state: 'ready',
        protocol: 'acp',
        acp_default_model: 'different-model',
        network_policy: 'local_only',
        inference_mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
      }],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
    });
    const worker = profile.role_readiness[0]?.workers?.[0];
    assert.equal(worker?.state, 'unavailable');
    assert.equal(worker?.reason_code, 'worker_model_mismatch');
    assert.equal(worker?.verification_state, 'unavailable');
  });

  it('clears local Backend/model fields when switching to self-managed cloud', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-worker-mode-switch-'));
    try {
      const registry = new WorkerRegistry(path.join(tmp, 'workers.yaml'));
      await registry.saveWorker({
        id: 'switchable',
        command: process.execPath,
        inference_mode: 'local_backend',
        backend: 'local_primary',
        model_id: 'qwen-local',
        network_policy: 'local_only',
      });
      await registry.saveWorker({
        id: 'switchable',
        command: process.execPath,
        inference_mode: 'self_managed_cloud',
        backend: null,
        model_id: null,
        network_policy: 'allow_egress',
      });
      const saved = registry.getWorker('switchable')!;
      assert.equal(saved.inference_mode, 'self_managed_cloud');
      assert.equal(saved.backend, undefined);
      assert.equal(saved.model_id, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
