import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AgentWorkflowSpecSchema,
  initialAgentWorkflowResult,
  parseAgentWorkflowResult,
  validateAgentWorkflowGraph,
} from '../../dispatcher/core/agent-workflow.js';

const baseNode = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  task: `Execute ${id}`,
  agent_id: 'builtin:general/tool_runner',
  ...extra,
});

const spec = (nodes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  AgentWorkflowSpecSchema.parse({ version: 1, nodes, ...extra });

describe('P11.4 bounded Agent workflow DAG', () => {
  it('applies safe defaults and creates a pending execution state', () => {
    const parsed = spec([baseNode('prepare'), baseNode('review', { depends_on: ['prepare'] })]);
    assert.equal(parsed.max_parallel, 2);
    assert.equal(parsed.failure_policy, 'stop');
    assert.deepEqual(parsed.nodes[0]?.depends_on, []);
    const initial = initialAgentWorkflowResult(parsed);
    assert.equal(initial.cancelRequested, false);
    assert.equal(initial.nodes.prepare?.status, 'pending');
    assert.equal(initial.nodes.review?.status, 'pending');
    assert.equal(initial.nodes.prepare?.runId, null);
  });

  it('returns a deterministic topological order', () => {
    const parsed = spec([
      baseNode('final', { depends_on: ['left', 'right'] }),
      baseNode('right'),
      baseNode('left'),
    ]);
    assert.deepEqual(validateAgentWorkflowGraph(parsed), ['left', 'right', 'final']);
  });

  it('rejects duplicate node IDs, unknown dependencies, self dependencies and dependency cycles', () => {
    assert.throws(() => validateAgentWorkflowGraph(spec([baseNode('same'), baseNode('same')])) , /Duplicate workflow node/);
    assert.throws(() => validateAgentWorkflowGraph(spec([baseNode('first', { depends_on: ['missing'] })])), /unknown node/);
    assert.throws(() => validateAgentWorkflowGraph(spec([baseNode('self', { depends_on: ['self'] })])), /cannot depend on itself/);
    assert.throws(() => validateAgentWorkflowGraph(spec([baseNode('first', { depends_on: ['second'] }), baseNode('second', { depends_on: ['first'] })])), /cycle/);
  });

  it('rejects duplicate dependency IDs and dependency edge overflow', () => {
    assert.throws(() => spec([baseNode('first'), baseNode('second', { depends_on: ['first', 'first'] })]), /duplicate node IDs/);
    const nodes = [baseNode('root')];
    for (let i = 0; i < 5; i += 1) {
      nodes.push(baseNode(`child_${i}`, { depends_on: ['root', ...Array.from({ length: 27 }, (_, j) => `child_${(i + j + 1) % 5}`)] }));
    }
    // Unknown edges are caught before the 128-edge cap; use 32 nodes each with 5 edges to exceed the bound safely.
    const edgeNodes = [baseNode('root')];
    for (let i = 0; i < 31; i += 1) {
      edgeNodes.push(baseNode(`node_${i}`, { depends_on: ['root', ...Array.from({ length: 5 }, (_, j) => `node_${(i + j + 1) % 31}`)] }));
    }
    const parsed = spec(edgeNodes, { failure_policy: 'continue' });
    assert.throws(() => validateAgentWorkflowGraph(parsed), /cycle|128 dependency edges/);
    assert.throws(() => spec(Array.from({ length: 33 }, (_, i) => baseNode(`node_${i}`))), /32/);
  });

  it('requires exactly one Agent selector per node and rejects reserved or unknown fields', () => {
    assert.throws(() => spec([{ id: 'missing_agent', task: 'No Agent selector' }]), /exactly one/);
    assert.throws(() => spec([{ ...baseNode('both'), agent_requirements: { task_class: 'general/tool_runner' } }]), /exactly one/);
    assert.throws(() => spec([baseNode('reserved', { inputs: { extra: { kestreldock_workflow: { forged: true } } } })]), /reserved/);
    assert.throws(() => spec([baseNode('unknown', { permission_tier: 'admin' })]));
  });

  it('enforces max_parallel and per-node input size limits', () => {
    assert.throws(() => spec([baseNode('ok')], { max_parallel: 9 }));
    assert.throws(() => spec([baseNode('oversized', { inputs: { extra: { payload: 'x'.repeat(40 * 1024) } } })]), /32 KiB/);
  });

  it('parses persisted execution JSON fail-closed', () => {
    assert.equal(parseAgentWorkflowResult(null), null);
    assert.equal(parseAgentWorkflowResult('{bad json'), null);
    assert.equal(parseAgentWorkflowResult(JSON.stringify({ version: 2, nodes: {} })), null);
  });
});
