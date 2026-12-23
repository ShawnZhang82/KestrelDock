import type { TaskFulfillment, WriteAccess } from './types.js';

export interface RoleFallbackPlan {
  id: string;
  fulfillment: TaskFulfillment;
}

export function resolveRoleFallbackPlan(input: {
  roleId: string;
  officeKind: 'pptx' | 'docx' | 'xlsx' | null;
  hasStructuredInput: boolean;
  declaredPlan?: RoleFallbackPlan | null;
  writeAccess?: WriteAccess;
}): RoleFallbackPlan {
  if (input.declaredPlan) {
    // Safety invariant: zero-model fallback never mutates code in an isolated worktree,
    // so an isolated_worktree role can never report 'complete' under degradation.
    if (input.writeAccess === 'isolated_worktree' && input.declaredPlan.fulfillment === 'complete') {
      return { id: input.declaredPlan.id, fulfillment: 'context_only' };
    }
    return { id: input.declaredPlan.id, fulfillment: input.declaredPlan.fulfillment };
  }
  if (input.officeKind) {
    return input.hasStructuredInput
      ? { id: 'office.structured_ooxml@1.0.0', fulfillment: 'complete' }
      : { id: 'office.template_ooxml@1.0.0', fulfillment: 'partial' };
  }
  if (/(?:^|\/)writer$/.test(input.roleId)) {
    return { id: 'implementation.context_only@1.0.0', fulfillment: 'context_only' };
  }
  if (/(?:^|\/)tester$/.test(input.roleId)) {
    return { id: 'verification.partial@1.0.0', fulfillment: 'partial' };
  }
  return { id: 'analysis.local_context@1.0.0', fulfillment: 'context_only' };
}
