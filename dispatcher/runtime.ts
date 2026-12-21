/**
 * Application composition root.
 *
 * Shared Core receives ready-to-use Backend instances through DispatcherOverrides
 * and never imports an optional Backend driver or factory. Production CLI/runtime
 * entrypoints use this factory to assemble only the providers permitted by the
 * selected EditionProfile.
 */
import {
  createBackendMap,
  LoopbackModelProxy,
  ModelProber,
  ResilientBackendRouter,
} from './backends/index.js';
import { loadConfig, type LoadConfigOptions, type LoadedConfig } from './core/config.js';
import {
  KestrelDockDispatcher,
  type DispatcherOverrides,
} from './core/dispatcher.js';
import { resolveRuntimeModules, type KdkEditionId } from './core/edition-profile.js';
import type { BackendConfig, InferenceBackend } from './core/types.js';
import { ProAgentExecutionFabric, ProWorkflowPlatformEngine } from './pro/index.js';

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
  const modules = resolveRuntimeModules(config.modules);
  const modelsEnabled = modules.localModels && modules.edition !== 'lite';
  const backendFactory = (backendConfig: Record<string, BackendConfig>) =>
    !modelsEnabled
      ? new Map<string, InferenceBackend>()
      : createEditionBackendMap(backendConfig, modules.edition);

  const backends = !modelsEnabled
    ? new Map<string, InferenceBackend>()
    : overrides.backends ?? createEditionBackendMap(config.backends, modules.edition);

  const backendRouter = modelsEnabled
    ? (overrides.backendRouter ?? new ResilientBackendRouter())
    : overrides.backendRouter;
  const modelProber = modelsEnabled && backendRouter
    ? (overrides.modelProber ?? (backendRouter instanceof ResilientBackendRouter ? new ModelProber(backendRouter) : undefined))
    : overrides.modelProber;
  const loopbackProxy = modelsEnabled
    ? (overrides.loopbackProxy ?? new LoopbackModelProxy())
    : overrides.loopbackProxy;

  const executionFabric =
    modules.autonomousAgents
      ? overrides.executionFabric ?? new ProAgentExecutionFabric()
      : overrides.executionFabric;

  const workflowPlatform =
    modules.workflowEngine
      ? overrides.workflowPlatform ?? new ProWorkflowPlatformEngine()
      : overrides.workflowPlatform;

  return new KestrelDockDispatcher(options, {
    ...overrides,
    config,
    backends,
    backendFactory: overrides.backendFactory ?? backendFactory,
    ...(backendRouter ? { backendRouter } : {}),
    ...(modelProber ? { modelProber } : {}),
    ...(loopbackProxy ? { loopbackProxy } : {}),
    ...(executionFabric ? { executionFabric } : {}),
    ...(workflowPlatform ? { workflowPlatform } : {}),
  });
}
