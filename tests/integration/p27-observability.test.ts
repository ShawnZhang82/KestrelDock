import assert from 'node:assert/strict';
import test from 'node:test';
import { compactTaskView } from '../../dispatcher/core/mcp-server.js';

test('P27.6 compact MCP retains fulfillment and selected worker without full diagnostics', () => {
  const compact = compactTaskView({
    run_id: 'run_test', role: 'office/slide_designer', status: 'succeeded',
    fulfillment: 'partial', execution_mode: 'degraded', degradation_reason: 'backend offline',
    fallback_plan_id: 'office.template_ooxml@1.0.0', summary: 'Template ready', result: {},
    audit: {
      resolvedWorkerRef: 'builtin:generic_agent', resolvedWorkerId: null,
      workerSelectionReason: 'role_default', baseModelId: 'secret-model-catalog-entry',
    },
    candidates: [{ nodeId: 'large-diagnostic-payload' }],
  });
  assert.equal(compact['fulfillment'], 'partial');
  assert.equal(compact['execution_mode'], 'degraded');
  assert.equal(compact['fallback_plan_id'], 'office.template_ooxml@1.0.0');
  assert.deepEqual(compact['worker'], {
    workerRef: 'builtin:generic_agent', workerId: null, selectionReason: 'role_default',
  });
  assert.equal(compact['audit'], undefined);
  assert.equal(compact['candidates'], undefined);
});

test('P27.6 compact MCP keeps legacy worker metadata absent', () => {
  const compact = compactTaskView({
    run_id: 'run_legacy', role: 'general/tool_runner', status: 'succeeded',
    fulfillment: 'complete', execution_mode: 'primary', degradation_reason: null,
    fallback_plan_id: null, summary: 'done', result: {}, audit: null,
  });
  assert.equal(compact['fulfillment'], 'complete');
  assert.equal(compact['worker'], undefined);
  assert.equal(compact['fallback_plan_id'], null);
});
