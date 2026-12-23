import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveRoleFallbackPlan } from '../../dispatcher/core/role-fallback-plans.js';

test('P27.5 distinguishes structured Office output from generated templates', () => {
  assert.deepEqual(resolveRoleFallbackPlan({ roleId: 'office/slide_designer', officeKind: 'pptx', hasStructuredInput: true }), {
    id: 'office.structured_ooxml@1.0.0', fulfillment: 'complete',
  });
  assert.deepEqual(resolveRoleFallbackPlan({ roleId: 'office/doc_assistant', officeKind: 'docx', hasStructuredInput: false }), {
    id: 'office.template_ooxml@1.0.0', fulfillment: 'partial',
  });
});

test('P27.5 classifies Writer context and Tester partial verification', () => {
  assert.deepEqual(resolveRoleFallbackPlan({ roleId: 'coding/writer', officeKind: null, hasStructuredInput: false }), {
    id: 'implementation.context_only@1.0.0', fulfillment: 'context_only',
  });
  assert.deepEqual(resolveRoleFallbackPlan({ roleId: 'coding/tester', officeKind: null, hasStructuredInput: false }), {
    id: 'verification.partial@1.0.0', fulfillment: 'partial',
  });
});

test('P27.5 defaults analysis and unknown Roles to bounded local context', () => {
  for (const roleId of ['coding/scout', 'general/researcher', 'general/ui_inspector', 'custom/unknown']) {
    assert.deepEqual(resolveRoleFallbackPlan({ roleId, officeKind: null, hasStructuredInput: false }), {
      id: 'analysis.local_context@1.0.0', fulfillment: 'context_only',
    });
  }
});
