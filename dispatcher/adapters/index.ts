import type { ShellPolicyOptions } from '../core/policy.js';
import type { StateStore } from '../core/state-store.js';
import type { WorkerAdapter, WorkerAdapterName } from '../core/types.js';
import type { WorkerRegistry } from '../core/worker-registry.js';
import { CliWorkerAdapter } from './cli-worker.js';
import { GenericAgentAdapter } from './generic-agent.js';
import { HybridTwoStageAdapter } from './hybrid-two-stage.js';
import { PiWorkerAdapter } from './pi-worker.js';
import { ToolWorkerAdapter } from './tool-worker.js';

export function createDefaultAdapters(
  stateStore: StateStore,
  options: {
    piBinary?: string;
    gracefulKillMs?: number;
    workerRegistry?: WorkerRegistry;
    customToolsDir?: string;
    shellPolicy?: ShellPolicyOptions;
  } = {},
): Map<WorkerAdapterName, WorkerAdapter> {
  const genericAdapter = new GenericAgentAdapter(stateStore);
  const piAdapter = new PiWorkerAdapter(stateStore, {
    ...options,
    fallbackAdapter: genericAdapter,
  });
  const map = new Map<WorkerAdapterName, WorkerAdapter>();
  map.set('tool_worker', new ToolWorkerAdapter(stateStore, { customToolsDir: options.customToolsDir, shellPolicy: options.shellPolicy }));
  map.set('pi_worker', piAdapter);
  map.set('generic_agent', genericAdapter);
  map.set('hybrid_two_stage', new HybridTwoStageAdapter(stateStore, piAdapter, options));
  if (options.workerRegistry) {
    map.set(
      'cli_worker',
      new CliWorkerAdapter(stateStore, options.workerRegistry, {
        fallbackAdapter: genericAdapter,
        gracefulKillMs: options.gracefulKillMs,
      }),
    );
  }
  return map;
}
