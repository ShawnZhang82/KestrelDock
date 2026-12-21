import type { BackendConfig, InferenceBackend } from '../core/types.js';
import { OmlxBackend } from './omlx.js';
import { OpenAICompatBackend } from './openai-compat.js';

export { BackendHttpError, classifyHttpFailure, parseRetryAfterMs, OpenAICompatBackend } from './openai-compat.js';
export { ResilientBackendRouter, type ResilientRouterCallResult, type RoutedModelCandidate } from './resilient-router.js';
export { ModelProber, type BatchProbeSummary, type ModelProbeOptions } from './model-prober.js';
export { LoopbackModelProxy, type LoopbackProxySessionHandle, type LoopbackProxySessionRegistration } from './loopback-proxy.js';

export function createInferenceBackend(
  name: string,
  config: BackendConfig,
): InferenceBackend {
  switch (config.driver) {
    case 'omlx_openai':
      return new OmlxBackend(name, config);
    case 'vllm_openai':
    case 'sglang_openai':
    case 'llamacpp_openai':
    case 'openai_compat':
      return new OpenAICompatBackend(name, config);
    default: {
      const exhaustive: never = config.driver;
      throw new Error(`Unsupported backend driver: ${String(exhaustive)}`);
    }
  }
}

export function createBackendMap(
  configs: Record<string, BackendConfig>,
): Map<string, InferenceBackend> {
  const map = new Map<string, InferenceBackend>();
  for (const [name, cfg] of Object.entries(configs)) {
    map.set(name, createInferenceBackend(name, cfg));
  }
  return map;
}
