import type { CapabilityBinding, ReasoningMode } from './types.js';

export function applyReasoningModeOverride(
  capability: CapabilityBinding | undefined,
  reasoningMode: ReasoningMode | undefined,
): CapabilityBinding | undefined {
  if (!capability || reasoningMode === undefined) return capability;
  if (reasoningMode === 'off') return { ...capability, reasoning_mode: 'off' };
  const targetBudget = Math.min(32768, Math.floor(capability.max_context_tokens * 0.75));
  return {
    ...capability,
    reasoning_mode: reasoningMode,
    max_output_tokens: Math.max(capability.max_output_tokens, targetBudget),
  };
}
