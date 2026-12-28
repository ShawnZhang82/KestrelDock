import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveNodeInputMappings,
  evaluateWorkflowConditionExpression,
} from '../../dispatcher/pro/workflow-runtime-policy.js';

test('resolvePathValue walks nested segments after checking exact flat key', () => {
  const outputs = {
    policy_gate: { 'stats.decision': 'legacy_flat', stats: { decision: 'auto' } },
  };
  const r = resolveNodeInputMappings(
    {
      id: 'x',
      kind: 'worker_tool',
      dependsOn: [],
      toolName: 't',
      inputMappings: { d: '$node.policy_gate.stats.decision', deep: '$input.a.b' },
    } as never,
    { a: { b: 42 } },
    outputs,
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.resolved, { d: 'legacy_flat', deep: 42 }); // flat exact key wins backward-compat
  const outputs2 = { policy_gate: { stats: { decision: 'auto' } } };
  assert.equal(
    evaluateWorkflowConditionExpression(
      '$node.policy_gate.stats.decision == "auto"',
      {},
      outputs2,
    ).matched,
    true,
  );
  assert.equal(
    evaluateWorkflowConditionExpression(
      '$node.policy_gate.stats.missing == "auto"',
      {},
      outputs2,
    ).matched,
    false,
  );
  assert.equal(
    resolveNodeInputMappings(
      {
        id: 'y',
        kind: 'worker_tool',
        dependsOn: [],
        toolName: 't',
        inputMappings: { v: '$node.policy_gate.stats.arr.0' },
      } as never,
      {},
      { policy_gate: { stats: { arr: ['x'] } } } as never,
    ).ok,
    false,
  ); // arrays not indexed
});
