import { assertDataPolicyCompliance, PolicyViolationError } from './policy.js';
import type { CapabilityBinding, InferenceBackend, RoleDefinition } from './types.js';

export function applyAgentModelOverride(args: {
  baseCapability?: CapabilityBinding;
  baseBackend?: InferenceBackend;
  agent: { model_backend?: string; model_id?: string };
  role: RoleDefinition;
  resolveBackend: (name: string) => InferenceBackend | undefined;
}): { capability?: CapabilityBinding; backend?: InferenceBackend } {
  const backendName = args.agent.model_backend?.trim() ?? '';
  const modelId = args.agent.model_id?.trim() ?? '';
  if (!backendName && !modelId) {
    return { capability: args.baseCapability, backend: args.baseBackend };
  }
  if (!backendName || !modelId) {
    throw new PolicyViolationError(
      'invalid_model_override',
      'model_backend and model_id must both be set for an agent model override',
    );
  }
  const overrideBackend = args.resolveBackend(backendName);
  if (!overrideBackend) {
    throw new PolicyViolationError(
      'unknown_model_backend',
      `Agent model override references unknown backend '${backendName}'`,
    );
  }
  assertDataPolicyCompliance(args.role, overrideBackend);

  const base = args.baseCapability;
  const capability: CapabilityBinding = {
    capability: base?.capability ?? args.role.capability ?? 'general_assistant',
    backend: backendName,
    model_id: modelId,
    adapter: base?.adapter ?? null,
    reasoning_mode: base?.reasoning_mode ?? 'off',
    ...(base?.thinking_budget !== undefined ? { thinking_budget: base.thinking_budget } : {}),
    max_context_tokens: base?.max_context_tokens ?? 32768,
    max_output_tokens: base?.max_output_tokens ?? 8192,
    ...(base?.supports_vision !== undefined ? { supports_vision: base.supports_vision } : {}),
  };
  return { capability, backend: overrideBackend };
}
