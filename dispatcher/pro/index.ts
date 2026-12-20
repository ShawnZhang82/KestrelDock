/**
 * Pro-only module boundary.
 *
 * New P14 Agent Execution and P15 Workflow code belongs under dispatcher/pro
 * and may depend on shared Core and optional Backends. Core and Backends must
 * never import this entry point.
 *
 * Existing Agent/Workflow implementations are retained in core as a
 * compatibility layer during P13.9; these re-exports provide a stable Pro
 * ownership boundary without a broad source-tree migration.
 */
export const PRO_MODULE_CONTRACT = Object.freeze({
  schemaVersion: 1,
  packageId: 'kestreldock/pro',
  owns: Object.freeze([
    'agent_execution',
    'workflow_orchestration',
    'multi_backend_routing',
    'approval_and_quality_gates',
  ] as const),
  allowedDependencies: Object.freeze([
    'dispatcher/core',
    'dispatcher/backends',
  ] as const),
  compatibilityAdapters: Object.freeze([
    'dispatcher/core/agent-capability-profile.ts',
    'dispatcher/core/agent-quality-metrics.ts',
    'dispatcher/core/agent-registry.ts',
    'dispatcher/core/agent-routing.ts',
    'dispatcher/core/agent-workflow.ts',
  ] as const),
});

export * from '../core/agent-capability-profile.js';
export * from '../core/agent-quality-metrics.js';
export * from '../core/agent-registry.js';
export * from '../core/agent-routing.js';
export * from '../core/agent-workflow.js';
export * from './task-contract.js';
export * from './agent-runtime-state.js';
export * from './context-assembler.js';
export * from './result-verifier.js';
export * from './delegation-guard.js';
export * from './workflow-definition.js';
export * from './workflow-bundle.js';
export * from './workflow-versioning.js';
export * from './workflow-runtime-policy.js';
export * from './artifact-lineage.js';
export * from './quality-gates.js';
export * from './agent-execution-fabric.js';
export * from './workflow-platform-engine.js';
