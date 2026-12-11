import type { StateStore } from '../core/state-store.js';
import type { WorkerAdapter, WorkerAdapterName } from '../core/types.js';
import { GenericAgentAdapter } from './generic-agent.js';
import { HybridTwoStageAdapter } from './hybrid-two-stage.js';
import { PiWorkerAdapter } from './pi-worker.js';
import { ToolWorkerAdapter } from './tool-worker.js';

export function createDefaultAdapters(
  stateStore: StateStore,
  options: { piBinary?: string; gracefulKillMs?: number } = {},
): Map<WorkerAdapterName, WorkerAdapter> {
  const piAdapter = new PiWorkerAdapter(stateStore, options);
  const map = new Map<WorkerAdapterName, WorkerAdapter>();
  map.set('tool_worker', new ToolWorkerAdapter(stateStore));
  map.set('pi_worker', piAdapter);
  map.set('generic_agent', new GenericAgentAdapter(stateStore));
  map.set('hybrid_two_stage', new HybridTwoStageAdapter(stateStore, piAdapter, options));
  return map;
}
