import { PolicyViolationError } from './policy.js';
import type {
  EffectiveExternalWorkerInferenceMode,
  ExternalWorkerConfig,
  ExternalWorkerInferenceProfile,
} from './types.js';

export function validateExternalWorkerInferenceConfig(
  worker: Pick<
    ExternalWorkerConfig,
    'inference_mode' | 'backend' | 'model_id' | 'use_node_backend_proxy' | 'network_policy'
  >,
): void {
  const mode = worker.inference_mode;
  if (!mode) return;

  if (mode === 'kdk_backend') {
    if (worker.use_node_backend_proxy !== true) {
      throw new PolicyViolationError(
        'invalid_worker_inference',
        "Worker inference_mode='kdk_backend' requires use_node_backend_proxy=true for external CLI execution.",
      );
    }
    if (worker.backend !== undefined || worker.model_id !== undefined) {
      throw new PolicyViolationError(
        'invalid_worker_inference',
        "Worker inference_mode='kdk_backend' uses the resolved Role binding; remove Worker-level backend/model_id.",
      );
    }
    return;
  }

  if (mode === 'local_backend') {
    if (!worker.backend || !worker.model_id) {
      throw new PolicyViolationError(
        'invalid_worker_inference',
        "Worker inference_mode='local_backend' requires both backend and model_id.",
      );
    }
    if (worker.network_policy !== 'local_only') {
      throw new PolicyViolationError(
        'invalid_worker_inference',
        "Worker inference_mode='local_backend' requires network_policy='local_only'.",
      );
    }
    return;
  }

  if (worker.network_policy !== 'allow_egress') {
    throw new PolicyViolationError(
      'invalid_worker_inference',
      "Worker inference_mode='self_managed_cloud' requires network_policy='allow_egress'.",
    );
  }
  if (worker.backend !== undefined || worker.model_id !== undefined) {
    throw new PolicyViolationError(
      'invalid_worker_inference',
      "Worker inference_mode='self_managed_cloud' cannot declare backend/model_id.",
    );
  }
}

export function resolveExternalWorkerInference(
  worker: Pick<
    ExternalWorkerConfig,
    'inference_mode' | 'backend' | 'model_id' | 'use_node_backend_proxy' | 'network_policy'
  >,
  roleBinding?: { backend?: string | null; model_id?: string | null },
): ExternalWorkerInferenceProfile {
  let mode: EffectiveExternalWorkerInferenceMode;
  if (worker.inference_mode) {
    mode = worker.inference_mode;
  } else if (worker.use_node_backend_proxy === true) {
    mode = 'kdk_backend';
  } else {
    mode = worker.network_policy === 'local_only' ? 'unclassified_legacy' : 'self_managed_cloud';
  }

  if (mode === 'kdk_backend') {
    return {
      mode,
      backend: roleBinding?.backend ?? null,
      model_id: roleBinding?.model_id ?? null,
      requires_backend: true,
    };
  }
  if (mode === 'local_backend') {
    return {
      mode,
      backend: worker.backend ?? null,
      model_id: worker.model_id ?? null,
      requires_backend: true,
    };
  }
  return {
    mode,
    backend: null,
    model_id: null,
    requires_backend: false,
  };
}
