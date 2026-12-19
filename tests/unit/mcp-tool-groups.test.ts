import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMcpToolDefinitions } from '../../dispatcher/core/mcp-server.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { assertMcpToolGroupCoverage, getMcpToolGroup, MCP_TOOL_GROUPS } from '../../dispatcher/core/mcp-tool-groups.js';

const dispatcher = {
  registry: { listGroups: () => [], listAll: () => [] },
} as unknown as KestrelDockDispatcher;
const toolNames = buildMcpToolDefinitions(dispatcher, {
  auditContext: { initiator: 'remote_mcp', initiatorId: 'master', tenantId: null },
}).map((tool) => tool.name);

test('every currently exposed MCP tool belongs to exactly one group', () => {
  assertMcpToolGroupCoverage(toolNames);
  assert.equal(new Set(toolNames).size, toolNames.length);
});

test('MCP group assignment is stable and exposes core/workflow/ops', () => {
  assert.deepEqual(Object.keys(MCP_TOOL_GROUPS).sort(), ['core', 'ops', 'workflow']);
  assert.equal(getMcpToolGroup('list_roles'), 'core');
  assert.equal(getMcpToolGroup('dispatch_task'), 'core');
  assert.equal(getMcpToolGroup('create_agent_workflow'), 'workflow');
  assert.equal(getMcpToolGroup('approve_operation_proposal'), 'ops');
  assert.equal(getMcpToolGroup('unknown_future_tool'), null);
});

test('catalog rejects uncategorized tools, duplicates and stale entries', () => {
  assert.throws(() => assertMcpToolGroupCoverage([...toolNames, 'new_uncategorized_tool']), /Uncategorized/);
  assert.throws(() => assertMcpToolGroupCoverage([...toolNames, toolNames[0]!]), /Duplicate/);
  assert.throws(() => assertMcpToolGroupCoverage(toolNames.filter((name) => name !== 'list_roles')), /Catalog entries/);
  assert.throws(() => assertMcpToolGroupCoverage(toolNames, {
    ...MCP_TOOL_GROUPS,
    workflow: [...MCP_TOOL_GROUPS.workflow, 'list_roles'],
  }), /multiple groups/);
});
