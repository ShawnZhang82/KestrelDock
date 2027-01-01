import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CustomToolRegistry } from '../../dispatcher/core/custom-tools.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown>;
}

test('BUG-131: Read-only MCP gateway (/mcp/ro) blocks all 13 previously unguarded mutating tools', async () => {
  const fakeDispatcher = {
    config: { security: { mcpToolGroups: 'all', mcpVerboseDefault: false } },
    upsertAgent: () => { throw new Error('must not be called'); },
    registerAgentVersion: () => { throw new Error('must not be called'); },
    activateAgentVersion: () => { throw new Error('must not be called'); },
    rollbackAgentVersion: () => { throw new Error('must not be called'); },
    setAgentRolloutPolicy: () => { throw new Error('must not be called'); },
    deprecateAgentVersion: () => { throw new Error('must not be called'); },
    createAgentWorkflow: () => { throw new Error('must not be called'); },
    resumeAgentWorkflow: () => { throw new Error('must not be called'); },
    cancelAgentWorkflow: async () => { throw new Error('must not be called'); },
    createSchedule: () => { throw new Error('must not be called'); },
    updateSchedule: () => { throw new Error('must not be called'); },
    deleteSchedule: () => { throw new Error('must not be called'); },
    resetScheduleCircuit: () => { throw new Error('must not be called'); },
    triggerScheduleNow: async () => { throw new Error('must not be called'); },
    putAgentMemoryEntry: () => { throw new Error('must not be called'); },
    deleteAgentMemoryEntry: () => { throw new Error('must not be called'); },
    cancelTask: async () => { throw new Error('must not be called'); },
    listScheduleRuns: () => [],
  } as unknown as import('../../dispatcher/core/dispatcher.js').KestrelDockDispatcher;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createKestrelDockMcpServer(fakeDispatcher, {
    readOnly: true,
    auditContext: { initiator: 'remote_mcp', initiatorId: 'ro-master', tenantId: null, platformOperator: true },
  });
  const client = new Client({ name: 'bug131-ro-test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const blockedCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'upsert_agent', args: { id: 'a1', role: 'general/researcher' } },
      { name: 'register_agent_version', args: { agent_id: 'a1', version: '1.0.0' } },
      { name: 'activate_agent_version', args: { agent_id: 'a1', version: '1.0.0', reason: 'r' } },
      { name: 'rollback_agent_version', args: { agent_id: 'a1', version: '1.0.0', reason: 'r' } },
      { name: 'set_agent_rollout_policy', args: { agent_id: 'a1', policy: null } },
      { name: 'deprecate_agent_version', args: { agent_id: 'a1', version: '1.0.0', note: 'n' } },
      { name: 'create_agent_workflow', args: { spec: { name: 'w' } } },
      { name: 'resume_agent_workflow', args: { workflow_id: 'w1' } },
      { name: 'cancel_agent_workflow', args: { workflow_id: 'w1' } },
      { name: 'manage_schedule', args: { action: 'create', name: 's1', target_id: 'general-assistant' } },
      { name: 'manage_schedule', args: { action: 'delete', schedule_id: 's1' } },
      { name: 'trigger_schedule', args: { schedule_id: 's1' } },
      { name: 'put_agent_memory', args: { namespace: 'agent:a1', key: 'k1', value: 'v1' } },
      { name: 'cancel_task', args: { run_id: 'run_1' } },
    ];
    for (const c of blockedCalls) {
      const res = await client.callTool({ name: c.name, arguments: c.args });
      assert.equal(res.isError, true, `${c.name} must be rejected on read-only endpoint`);
      const parsed = parseToolJson(res);
      assert.equal(
        (parsed['error'] as { code?: string })?.code,
        'readonly_endpoint_violation',
        `${c.name} must return readonly_endpoint_violation`,
      );
    }

    // Read-only manage_schedule action='runs' remains permitted
    const runsRes = await client.callTool({ name: 'manage_schedule', arguments: { action: 'runs', schedule_id: 's1' } });
    assert.notEqual(runsRes.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test('BUG-132 & BUG-134: MCP list_tasks pushes tenantId filter down, manage_workflow_version hides foreign catalog events, validate_workflow forwards tenantId, and get_agent_memory supports rule kind', async () => {
  let receivedListTasksFilter: Record<string, unknown> | null = null;
  let receivedValidateTenant: string | undefined;
  let receivedMemoryKind: string | undefined;
  let catalogEventsCalled = false;

  const fakeDispatcher = {
    config: { security: { mcpToolGroups: 'all', mcpVerboseDefault: false } },
    listTasks: (filter: Record<string, unknown>) => {
      receivedListTasksFilter = filter;
      return [
        { run_id: 'run_ta', audit_context: { tenantId: 'tenant_a' }, status: 'succeeded' },
      ];
    },
    listWorkflowVersions: () => [],
    getWorkflowCatalogEvents: () => {
      catalogEventsCalled = true;
      return [{ id: 1, actor: 'tenant_b_secret_actor' }];
    },
    validateWorkflowDefinition: async (_def: unknown, opts?: { tenantId?: string }) => {
      receivedValidateTenant = opts?.tenantId;
      return { ok: true, issues: [] };
    },
    listAgentMemoryEntries: (_ns: string, opts?: { kind?: string }) => {
      receivedMemoryKind = opts?.kind;
      return [];
    },
  } as unknown as import('../../dispatcher/core/dispatcher.js').KestrelDockDispatcher;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createKestrelDockMcpServer(fakeDispatcher, {
    auditContext: { initiator: 'remote_mcp', initiatorId: 'client-a', tenantId: 'tenant_a', platformOperator: false },
  });
  const client = new Client({ name: 'bug132-tenant-test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    // BUG-132a: list_tasks passes tenantId into dispatcher.listTasks before SQLite LIMIT
    const ltRes = await client.callTool({ name: 'list_tasks', arguments: { limit: 10 } });
    assert.notEqual(ltRes.isError, true);
    assert.equal(receivedListTasksFilter?.['tenantId'], 'tenant_a');

    // BUG-132b: manage_workflow_version list_versions returns not_found and never queries catalog events when tenant owns 0 versions
    const wfRes = await client.callTool({
      name: 'manage_workflow_version',
      arguments: { action: 'list_versions', workflow_id: 'tenant_b.secret_wf' },
    });
    assert.equal(wfRes.isError, true);
    assert.equal((parseToolJson(wfRes)['error'] as { code?: string })?.code, 'not_found');
    assert.equal(catalogEventsCalled, false);

    // BUG-134a: validate_workflow forwards tenantId
    await client.callTool({ name: 'validate_workflow', arguments: { definition: {} } });
    assert.equal(receivedValidateTenant, 'tenant_a');

    // BUG-134b: get_agent_memory supports kind='rule'
    await client.callTool({ name: 'get_agent_memory', arguments: { namespace: 'agent:a1', kind: 'rule' } });
    assert.equal(receivedMemoryKind, 'rule');
  } finally {
    await client.close();
    await server.close();
  }
});

test('BUG-133: CustomToolRegistry blocks manifest.entry traversal & symlinks and preserves existing tool on syntax error', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug133-'));
  const toolsDir = path.join(tmp, 'tools');
  const outsideFile = path.join(tmp, 'outside.txt');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE_TOOLS_DIR', 'utf8');

  try {
    const reg = new CustomToolRegistry(toolsDir);

    // 1. Atomic update: valid tool is NOT corrupted when an overwrite has invalid syntax
    await reg.createTool({
      name: 'good_tool',
      description: 'v1 working',
      runtime: 'node',
      code: 'console.log("v1_ok");\n',
    });
    await assert.rejects(
      () => reg.createTool({
        name: 'good_tool',
        description: 'v2 broken',
        runtime: 'node',
        code: 'function broken( {{{',
        overwrite: true,
      }),
      /Syntax check failed/i,
    );
    const preserved = reg.getTool('good_tool');
    assert.ok(preserved);
    assert.equal(preserved.code, 'console.log("v1_ok");\n', 'Working tool script must remain intact after failed syntax update');

    // 2. Crafted manifest.entry traversal is rejected in getTool and skipped in listTools
    const evilDir = path.join(toolsDir, 'evil_traverse');
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(
      path.join(evilDir, 'tool.yaml'),
      'name: evil_traverse\ndescription: bad\nruntime: node\nentry: ../../outside.txt\ntimeout_seconds: 30\n',
      'utf8',
    );
    assert.throws(() => reg.getTool('evil_traverse'), /escapes tool directory/i);
    assert.ok(!reg.listTools().some((t) => t.name === 'evil_traverse'));

    // 3. Symlinked script entry is rejected
    const symDir = path.join(toolsDir, 'evil_symlink');
    fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symDir, 'index.mjs'));
    fs.writeFileSync(
      path.join(symDir, 'tool.yaml'),
      'name: evil_symlink\ndescription: sym\nruntime: node\nentry: index.mjs\ntimeout_seconds: 30\n',
      'utf8',
    );
    assert.throws(() => reg.getTool('evil_symlink'), /must be a regular file/i);
    assert.ok(!reg.listTools().some((t) => t.name === 'evil_symlink'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P58.0: MCP set_role_concurrency enforces trusted operator guard and delegates to dispatcher.setRoleConcurrency', async () => {
  const calls: Array<{ roleKey: string; limit: number | null }> = [];
  const auditEvents: Array<Record<string, unknown>> = [];
  const fakeDispatcher = {
    config: { security: { mcpToolGroups: 'all', mcpVerboseDefault: false } },
    nodeFederation: { localNodeId: 'hub-local' },
    stateStore: {
      recordOperationsEvent: (ev: Record<string, unknown>) => { auditEvents.push(ev); },
    },
    setRoleConcurrency: (roleKey: string, limit: number | null) => {
      calls.push({ roleKey, limit });
      return {
        role_key: roleKey,
        previous_override: null,
        current_override: limit,
        default_limit: 4,
        effective_limit: limit ?? 4,
      };
    },
  } as unknown as import('../../dispatcher/core/dispatcher.js').KestrelDockDispatcher;

  // Read-only operator must be rejected
  const [roClientT, roServerT] = InMemoryTransport.createLinkedPair();
  const roServer = createKestrelDockMcpServer(fakeDispatcher, {
    readOnly: true,
    auditContext: { initiator: 'remote_mcp', initiatorId: 'op-1', tenantId: null, platformOperator: true },
  });
  const roClient = new Client({ name: 'p58-ro-test', version: '1.0.0' }, { capabilities: {} });
  await roServer.connect(roServerT);
  await roClient.connect(roClientT);
  try {
    const roRes = await roClient.callTool({ name: 'set_role_concurrency', arguments: { role_key: 'general/researcher', limit: 2 } });
    assert.equal(roRes.isError, true);
    assert.equal((parseToolJson(roRes)['error'] as { code?: string })?.code, 'authenticated_operator_required');
  } finally {
    await roClient.close();
    await roServer.close();
  }

  // Trusted read-write remote operator succeeds and records audit event
  const [rwClientT, rwServerT] = InMemoryTransport.createLinkedPair();
  const rwServer = createKestrelDockMcpServer(fakeDispatcher, {
    readOnly: false,
    auditContext: { initiator: 'remote_mcp', initiatorId: 'op-1', tenantId: null, platformOperator: true },
  });
  const rwClient = new Client({ name: 'p58-rw-test', version: '1.0.0' }, { capabilities: {} });
  await rwServer.connect(rwServerT);
  await rwClient.connect(rwClientT);
  try {
    const okRes = await rwClient.callTool({ name: 'set_role_concurrency', arguments: { role_key: 'general/researcher', limit: 3 } });
    assert.notEqual(okRes.isError, true);
    const parsed = parseToolJson(okRes);
    assert.equal(parsed['ok'], true);
    assert.equal(parsed['effective_limit'], 3);
    assert.deepEqual(calls, [{ roleKey: 'general/researcher', limit: 3 }]);
    assert.equal(auditEvents.length, 1);

    const badLimitRes = await rwClient.callTool({ name: 'set_role_concurrency', arguments: { role_key: 'general/researcher', limit: 99 } });
    assert.equal(badLimitRes.isError, true);
    assert.equal((parseToolJson(badLimitRes)['error'] as { code?: string })?.code, 'invalid_request');
  } finally {
    await rwClient.close();
    await rwServer.close();
  }
});
