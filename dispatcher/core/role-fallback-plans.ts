import type { TaskFulfillment } from './types.js';

export interface RoleFallbackPlan {
  id: string;
  fulfillment: TaskFulfillment;
}

export function resolveRoleFallbackPlan(input: {
  roleId: string;
  officeKind: 'pptx' | 'docx' | 'xlsx' | null;
  hasStructuredInput: boolean;
}): RoleFallbackPlan {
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
