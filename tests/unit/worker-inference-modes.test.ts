import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  resolveExternalWorkerInference,
} from '../../dispatcher/core/worker-inference.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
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
