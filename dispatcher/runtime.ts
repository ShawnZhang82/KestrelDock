/**
 * Application composition root.
 *
 * Shared Core receives ready-to-use Backend instances through DispatcherOverrides
 * and never imports an optional Backend driver or factory. Production CLI/runtime
 * entrypoints use this factory to assemble only the providers permitted by the
 * selected EditionProfile.
 */
import { createBackendMap } from './backends/index.js';
import { loadConfig, type LoadConfigOptions, type LoadedConfig } from './core/config.js';
import {
  KestrelDockDispatcher,
  type DispatcherOverrides,
} from './core/dispatcher.js';
import { getRuntimeEditionProfile, type KdkEditionId } from './core/edition-profile.js';
import type { BackendConfig, InferenceBackend } from './core/types.js';
import { ProAgentExecutionFabric } from './pro/index.js';

/**
 * Lite is a deterministic tool-execution edition and must not instantiate any
 * local/API model provider, even when the shared config file contains backend
 * declarations for a Standard/Pro runtime.
 */
export function createEditionBackendMap(
  backendConfig: Record<string, BackendConfig>,
  edition: KdkEditionId,
): Map<string, InferenceBackend> {
  if (edition === 'lite') return new Map<string, InferenceBackend>();
  return createBackendMap(backendConfig);
}

export function createRuntimeDispatcher(
  options: LoadConfigOptions = {},
  overrides: DispatcherOverrides = {},
): KestrelDockDispatcher {
  const config: LoadedConfig = overrides.config ?? loadConfig(options);
  const edition = getRuntimeEditionProfile().edition;
  const backends = edition === 'lite'
    ? createEditionBackendMap(config.backends, edition)
    : overrides.backends ?? createEditionBackendMap(config.backends, edition);

  const executionFabric =
    edition === 'pro'
      ? overrides.executionFabric ?? new ProAgentExecutionFabric()
      : overrides.executionFabric;

  return new KestrelDockDispatcher(options, {
    ...overrides,
    config,
    backends,
    ...(executionFabric ? { executionFabric } : {}),
  });
}
