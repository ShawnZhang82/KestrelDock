import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { buildOperationProposals } from '../../dispatcher/core/operation-proposals.js';
import type { ScalingRecommendation, ScalingRecommendationsResponse } from '../../dispatcher/core/scaling-recommendations.js';

const PROJECT_ROOT = path.resolve(process.cwd());
type JsonResult = Record<string, unknown>;
function createTestOperationProposal() {
  const generatedAt = new Date(Date.now() - 30_000).toISOString();
  const recommendation: ScalingRecommendation = {
    id: 'worker_capacity:node-approval-test', category: 'worker_capacity', severity: 'medium',
    title: 'private title', summary: 'private summary', node_id: 'node-approval-test',
    evidence: { samples: 4, congested_samples: 2 }, expected_impact: 'private impact',
    recommended_action: 'private action', manual_only: true,
  };
  const response: ScalingRecommendationsResponse = {
    schema_version: 1, generated_at: generatedAt,
    policy: { advisory_only: true, manual_provisioning_required: true, minimum_samples: 3, minimum_window_ms: 120_000, sample_interval_ms: 30_000, history_ttl_ms: 1_800_000, max_samples_per_node: 24 },
    coverage: { nodes: [{ node_id: 'node-approval-test', sample_count: 4, window_ms: 120_000, fresh_samples: 4, quality: 'sufficient' }] },
    recommendations: [recommendation],
  };
  return buildOperationProposals(response)[0]!;
}

function parseToolResult(result: unknown): JsonResult {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const block = content.find((item) => item.type === 'text' && typeof item.text === 'string');
  assert.ok(block?.text);
  return JSON.parse(block.text) as JsonResult;
}

describe('Operations incidents Web and MCP APIs', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-incident-api-'));
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...base.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    await Promise.all([paths.runsDir, paths.outputsDir, paths.conversationsDir, paths.workspacesDir].map((dir) =>
      fs.mkdir(dir, { recursive: true }),
    ));
    const store = new StateStore(paths.sqliteDb, paths.runsDir);
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: { ...base, paths }, stateStore: store, platform: createGenericPlatformProvider(),
    });
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    const stopKey = ['shut', 'down'].join('') as keyof KestrelDockDispatcher;
    const stop = dispatcher?.[stopKey] as unknown as (() => void) | undefined;
    stop?.call(dispatcher);
    dispatcher = null;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function createNodeIncident() {
    assert.ok(dispatcher);
    dispatcher.stateStore.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: dispatcher.nodeFederation.localNodeId,
      resource: { kind: 'node', id: 'api-node-01' }, details: { reasonCode: 'probe_offline' },
    });
    const incident = dispatcher.stateStore.listOperationsIncidents({
      category: 'node', resourceKind: 'node', resourceId: 'api-node-01', status: 'open', limit: 10,
    }).items[0]?.incident;
    assert.ok(incident);
    return incident;
  }

  it('serves read-only incident list/detail APIs with strict filters and no unauthenticated mutation route', async () => {
    assert.ok(dispatcher);
    const incident = await createNodeIncident();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();
    const listResponse = await fetch(`${url}/api/incidents?status=open&category=node&resource_kind=node&resource_id=api-node-01&limit=10`);
    assert.equal(listResponse.status, 200);
    const listPayload = await listResponse.json() as { items: Array<{ id: number; incident: { incidentKey: string; evidence: unknown[] } }>; hasMore: boolean };
    assert.equal(listPayload.items.length, 1);
    assert.equal(listPayload.items[0]?.id, incident.id);
    assert.equal(listPayload.items[0]?.incident.incidentKey, incident.incidentKey);
    assert.equal(listPayload.items[0]?.incident.evidence.length, 1);
    assert.equal(listPayload.hasMore, false);
    const detailResponse = await fetch(`${url}/api/incidents/${incident.id}`);
    assert.equal(detailResponse.status, 200);
    const detail = await detailResponse.json() as { id: number; status: string };
    assert.equal(detail.id, incident.id);
    assert.equal(detail.status, 'open');
    assert.equal((await fetch(`${url}/api/incidents?limit=501`)).status, 400);
    assert.equal((await fetch(`${url}/api/incidents/999999`)).status, 404);
    assert.equal((await fetch(`${url}/api/incidents/${incident.id}/acknowledge`, { method: 'POST' })).status, 404);
  });

  it('supports authenticated MCP incident actions and blocks mutations on read-only endpoints', async () => {
    assert.ok(dispatcher);
    const incident = await createNodeIncident();
    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair();
    const roServer = createKestrelDockMcpServer(dispatcher, {
      readOnly: true, auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_readonly_01' },
    });
    const roClient = new Client({ name: 'incident-readonly-test', version: '1.0.0' }, { capabilities: {} });
    await roServer.connect(roServerTransport);
    await roClient.connect(roClientTransport);
    try {
      const readOnlyTools = await roClient.listTools();
      assert.ok(readOnlyTools.tools.some((tool) => tool.name === 'list_operations_incidents'));
      assert.ok(!readOnlyTools.tools.some((tool) => tool.name === 'acknowledge_operations_incident'));
      assert.ok(!readOnlyTools.tools.some((tool) => tool.name === 'resolve_operations_incident'));
      const denied = await roClient.callTool({ name: 'acknowledge_operations_incident', arguments: { incident_id: incident.id } });
      assert.equal(denied.isError, true);
      assert.equal((parseToolResult(denied).error as { code?: string }).code, 'readonly_endpoint_violation');
    } finally {
      await roClient.close();
      await roServer.close();
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(dispatcher, {
      auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_operator_01' },
    });
    const client = new Client({ name: 'incident-operator-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'acknowledge_operations_incident'));
      const list = parseToolResult(await client.callTool({ name: 'list_operations_incidents', arguments: { category: 'node', resource_id: 'api-node-01' } }));
      assert.equal((list.items as unknown[]).length, 1);
      const detail = parseToolResult(await client.callTool({ name: 'get_operations_incident', arguments: { incident_id: incident.id } }));
      assert.equal(detail.id, incident.id);
      const acknowledged = parseToolResult(await client.callTool({
        name: 'acknowledge_operations_incident',
        arguments: { incident_id: incident.id, actor_id: 'kdk_client_spoofed_actor' },
      }));
      assert.equal(acknowledged.status, 'acknowledged');
      assert.equal(acknowledged.acknowledgedBy, 'kdk_client_operator_01');
      const resolved = parseToolResult(await client.callTool({
        name: 'resolve_operations_incident',
        arguments: { incident_id: incident.id, resolution_code: 'fixed', actor_id: 'kdk_client_spoofed_actor' },
      }));
      assert.equal(resolved.status, 'resolved');
      assert.equal(resolved.resolvedBy, 'kdk_client_operator_01');
      assert.equal(resolved.resolutionCode, 'fixed');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('requires trusted explicit approval for an exact proposal snapshot and never executes it', async () => {
    assert.ok(dispatcher);
    const activeDispatcher = dispatcher;
    const proposal = createTestOperationProposal();
    dispatcher.stateStore.registerOperationProposals([proposal]);
    const stored = dispatcher.stateStore.getOperationProposal(proposal.id);
    assert.ok(stored);

    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair();
    const roServer = createKestrelDockMcpServer(dispatcher, {
      readOnly: true, auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_readonly_02' },
    });
    const roClient = new Client({ name: 'proposal-readonly-test', version: '1.0.0' }, { capabilities: {} });
    await roServer.connect(roServerTransport);
    await roClient.connect(roClientTransport);
    try {
      const tools = await roClient.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'list_operation_proposals'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'approve_operation_proposal'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'prepare_role_concurrency_change'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'execute_approved_operation_runbook'));
      assert.ok(tools.tools.some((tool) => tool.name === 'list_operation_runbook_executions'));
      assert.ok(tools.tools.some((tool) => tool.name === 'list_operation_audit_events'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'rollback_approved_operation_runbook'));
      const runbookCatalog = parseToolResult(await roClient.callTool({ name: 'list_operation_runbooks', arguments: {} }));
      assert.equal((runbookCatalog.runbooks as unknown[]).length, 4);
      const runbookResult = parseToolResult(await roClient.callTool({ name: 'run_readonly_operation_runbook', arguments: {
        runbook_id: 'inspect_scheduler_pressure', max_bytes: 16_384,
      } }));
      assert.equal(runbookResult.status, 'completed');
      assert.equal(runbookResult.mode, 'read_only');
      assert.equal((runbookResult.preconditions as { localOnly: boolean }).localOnly, true);
      assert.equal((runbookResult.preconditions as { noMutationPerformed: boolean }).noMutationPerformed, true);
      const denied = await roClient.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint, confirm: true,
      } });
      assert.equal(denied.isError, true);
      assert.equal((parseToolResult(denied).error as { code?: string }).code, 'readonly_endpoint_violation');
    } finally {
      await roClient.close();
      await roServer.close();
    }

    const [masterClientTransport, masterServerTransport] = InMemoryTransport.createLinkedPair();
    const masterServer = createKestrelDockMcpServer(dispatcher, { auditContext: { initiator: 'remote_mcp', initiatorId: 'explicit' } });
    const masterClient = new Client({ name: 'proposal-master-token-test', version: '1.0.0' }, { capabilities: {} });
    await masterServer.connect(masterServerTransport);
    await masterClient.connect(masterClientTransport);
    try {
      const tools = await masterClient.listTools();
      assert.ok(!tools.tools.some((tool) => tool.name === 'approve_operation_proposal'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'prepare_role_concurrency_change'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'execute_approved_operation_runbook'));
      assert.ok(!tools.tools.some((tool) => tool.name === 'rollback_approved_operation_runbook'));
    } finally {
      await masterClient.close();
      await masterServer.close();
    }

    const [untrustedClientTransport, untrustedServerTransport] = InMemoryTransport.createLinkedPair();
    const untrustedServer = createKestrelDockMcpServer(dispatcher, { auditContext: { initiator: 'mcp_client' } });
    const untrustedClient = new Client({ name: 'proposal-untrusted-test', version: '1.0.0' }, { capabilities: {} });
    await untrustedServer.connect(untrustedServerTransport);
    await untrustedClient.connect(untrustedClientTransport);
    try {
      const tools = await untrustedClient.listTools();
      assert.ok(!tools.tools.some((tool) => tool.name === 'approve_operation_proposal'));
      const denied = await untrustedClient.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint, confirm: true,
      } });
      assert.equal(denied.isError, true);
      assert.equal((parseToolResult(denied).error as { code?: string }).code, 'authenticated_operator_required');
    } finally {
      await untrustedClient.close();
      await untrustedServer.close();
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createKestrelDockMcpServer(dispatcher, {
      auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_client_operator_approval_01' },
    });
    const client = new Client({ name: 'proposal-operator-test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'approve_operation_proposal'));
      assert.ok(tools.tools.some((tool) => tool.name === 'prepare_role_concurrency_change'));
      assert.ok(tools.tools.some((tool) => tool.name === 'execute_approved_operation_runbook'));
      assert.ok(tools.tools.some((tool) => tool.name === 'rollback_approved_operation_runbook'));
      const listed = parseToolResult(await client.callTool({ name: 'list_operation_proposals', arguments: { limit: 10 } }));
      const items = listed.items as Array<{ fingerprint: string; proposal: { id: string } }>;
      assert.equal(items.length, 1);
      assert.equal(items[0]?.proposal.id, proposal.id);
      assert.equal(items[0]?.fingerprint, stored.fingerprint);

      const evaluated = parseToolResult(await client.callTool({ name: 'evaluate_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint,
      } }));
      assert.equal((evaluated.policy as { decision: string }).decision, 'approval_required');
      assert.equal((evaluated.policy as { executionAllowed: boolean }).executionAllowed, false);

      const stale = await client.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: '0'.repeat(64), confirm: true,
      } });
      assert.equal(stale.isError, true);
      assert.equal((parseToolResult(stale).error as { code?: string }).code, 'stale_proposal');

      const unconfirmed = await client.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint, confirm: false,
      } });
      assert.equal(unconfirmed.isError, true);

      const approved = parseToolResult(await client.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint, confirm: true,
        actor_id: 'kdk_client_spoofed_actor',
      } }));
      assert.equal(approved.status, 'approved');
      assert.equal(approved.approvedBy, 'kdk_client_operator_approval_01');
      assert.equal(approved.executionAllowed, false);
      assert.equal(approved.executed, false);

      const repeated = parseToolResult(await client.callTool({ name: 'approve_operation_proposal', arguments: {
        proposal_id: proposal.id, proposal_fingerprint: stored.fingerprint, confirm: true,
      } }));
      assert.equal(repeated.approvedBy, 'kdk_client_operator_approval_01');
      assert.equal(repeated.executed, false);

      const scheduler = activeDispatcher.scheduler as unknown as {
        getStats: () => ReturnType<typeof activeDispatcher.scheduler.getStats>;
      };
      const originalGetStats = scheduler.getStats.bind(scheduler);
      scheduler.getStats = () => {
        const current = originalGetStats();
        const override = activeDispatcher.scheduler.getRoleConcurrencyOverride('general/tool_runner');
        return {
          ...current,
          pressureLevel: 'normal',
          roleQueues: [{ roleKey: 'general/tool_runner', priority: 1, active: 2, queued: 1, concurrencyLimit: override ?? 2 }],
        };
      };
      try {
        const prepared = parseToolResult(await client.callTool({ name: 'prepare_role_concurrency_change', arguments: {
          role_key: 'general/tool_runner',
        } }));
        const roleProposal = prepared.proposal as { id: string; action: { parameters: { previousLimit: number; targetLimit: number } } };
        const roleFingerprint = prepared.fingerprint as string;
        assert.equal(roleProposal.action.parameters.previousLimit, 2);
        assert.equal(roleProposal.action.parameters.targetLimit, 3);

        const premature = await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } });
        assert.equal(premature.isError, true);
        assert.equal((parseToolResult(premature).error as { code?: string }).code, 'approval_required');

        const roleApproval = parseToolResult(await client.callTool({ name: 'approve_operation_proposal', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } }));
        assert.equal(roleApproval.status, 'approved');

        const execution = parseToolResult(await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } }));
        assert.equal(execution.status, 'applied');
        assert.equal(execution.targetLimit, 3);
        assert.equal(execution.persistence, 'runtime_only');
        assert.equal((execution.rollback as { available: boolean }).available, true);
        assert.equal(activeDispatcher.scheduler.getRoleConcurrencyOverride('general/tool_runner'), 3);

        const duplicate = parseToolResult(await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } }));
        assert.equal(duplicate.idempotent, true);
        assert.equal(duplicate.status, 'applied');
        const executionList = parseToolResult(await client.callTool({ name: 'list_operation_runbook_executions', arguments: { limit: 10 } }));
        const executions = executionList.items as Array<{ status: string; proposalId: string }>;
        assert.equal(executions.length, 1);
        assert.equal(executions[0]?.status, 'applied');
        assert.equal(executions[0]?.proposalId, roleProposal.id);
        activeDispatcher.scheduler.setRoleConcurrencyOverride('general/tool_runner', null);
        const runtimeLost = await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } });
        assert.equal(runtimeLost.isError, true);
        assert.equal((parseToolResult(runtimeLost).error as { code?: string }).code, 'runtime_override_not_present');

        const rollback = parseToolResult(await client.callTool({ name: 'rollback_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } }));
        assert.equal(rollback.status, 'rolled_back');
        assert.equal(rollback.restoredOverride, null);
        assert.equal(activeDispatcher.scheduler.getRoleConcurrencyOverride('general/tool_runner'), null);
        const repeatedRollback = parseToolResult(await client.callTool({ name: 'rollback_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } }));
        assert.equal(repeatedRollback.idempotent, true);
        const afterRollback = await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: roleProposal.id, proposal_fingerprint: roleFingerprint, confirm: true,
        } });
        assert.equal(afterRollback.isError, true);
        assert.equal((parseToolResult(afterRollback).error as { code?: string }).code, 'runbook_already_rolled_back');
        const finalLedger = parseToolResult(await client.callTool({ name: 'list_operation_runbook_executions', arguments: { limit: 10 } }));
        assert.equal((finalLedger.items as Array<{ status: string }>)[0]?.status, 'rolled_back');

        const preparedRecovery = parseToolResult(await client.callTool({ name: 'prepare_role_concurrency_change', arguments: {
          role_key: 'general/tool_runner',
        } }));
        const recoveryProposal = preparedRecovery.proposal as { id: string; action: { parameters: { previousLimit: number; targetLimit: number; previousOverride: number | null } } };
        const recoveryFingerprint = preparedRecovery.fingerprint as string;
        const recoveryApproval = parseToolResult(await client.callTool({ name: 'approve_operation_proposal', arguments: {
          proposal_id: recoveryProposal.id, proposal_fingerprint: recoveryFingerprint, confirm: true,
        } }));
        assert.equal(recoveryApproval.status, 'approved');
        const recoveryStored = activeDispatcher.stateStore.getOperationProposal(recoveryProposal.id);
        assert.ok(recoveryStored?.approvedBy);
        const pending = activeDispatcher.stateStore.beginOperationRunbookExecution({
          proposalId: recoveryProposal.id,
          fingerprint: recoveryFingerprint,
          nodeId: activeDispatcher.nodeFederation.localNodeId,
          roleKey: 'general/tool_runner',
          previousLimit: recoveryProposal.action.parameters.previousLimit,
          targetLimit: recoveryProposal.action.parameters.targetLimit,
          previousOverride: recoveryProposal.action.parameters.previousOverride,
          approvedBy: recoveryStored!.approvedBy!,
          executedBy: 'kdk_client_executor_01',
        });
        assert.equal(pending.created, true);
        activeDispatcher.scheduler.setRoleConcurrencyOverride('general/tool_runner', recoveryProposal.action.parameters.targetLimit);
        const reconciled = parseToolResult(await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: recoveryProposal.id, proposal_fingerprint: recoveryFingerprint, confirm: true,
        } }));
        assert.equal(reconciled.status, 'applied');
        assert.equal(reconciled.reconciled, true);
        const recoveryRollback = parseToolResult(await client.callTool({ name: 'rollback_approved_operation_runbook', arguments: {
          proposal_id: recoveryProposal.id, proposal_fingerprint: recoveryFingerprint, confirm: true,
        } }));
        assert.equal(recoveryRollback.status, 'rolled_back');
        assert.equal(activeDispatcher.scheduler.getRoleConcurrencyOverride('general/tool_runner'), null);

        const preparedInterrupted = parseToolResult(await client.callTool({ name: 'prepare_role_concurrency_change', arguments: {
          role_key: 'general/tool_runner',
        } }));
        const interruptedProposal = preparedInterrupted.proposal as { id: string; action: { parameters: { previousLimit: number; targetLimit: number; previousOverride: number | null } } };
        const interruptedFingerprint = preparedInterrupted.fingerprint as string;
        const interruptedApproval = parseToolResult(await client.callTool({ name: 'approve_operation_proposal', arguments: {
          proposal_id: interruptedProposal.id, proposal_fingerprint: interruptedFingerprint, confirm: true,
        } }));
        assert.equal(interruptedApproval.status, 'approved');
        const interruptedStored = activeDispatcher.stateStore.getOperationProposal(interruptedProposal.id);
        assert.ok(interruptedStored?.approvedBy);
        activeDispatcher.stateStore.beginOperationRunbookExecution({
          proposalId: interruptedProposal.id,
          fingerprint: interruptedFingerprint,
          nodeId: activeDispatcher.nodeFederation.localNodeId,
          roleKey: 'general/tool_runner',
          previousLimit: interruptedProposal.action.parameters.previousLimit,
          targetLimit: interruptedProposal.action.parameters.targetLimit,
          previousOverride: interruptedProposal.action.parameters.previousOverride,
          approvedBy: interruptedStored!.approvedBy!,
          executedBy: 'kdk_client_executor_01',
        });
        const interrupted = await client.callTool({ name: 'execute_approved_operation_runbook', arguments: {
          proposal_id: interruptedProposal.id, proposal_fingerprint: interruptedFingerprint, confirm: true,
        } });
        assert.equal(interrupted.isError, true);
        assert.equal((parseToolResult(interrupted).error as { code?: string }).code, 'runbook_execution_interrupted');
        assert.equal(activeDispatcher.stateStore.getOperationRunbookExecution(interruptedProposal.id, interruptedFingerprint)?.status, 'failed');

        const audit = parseToolResult(await client.callTool({ name: 'list_operation_audit_events', arguments: {
          proposal_id: roleProposal.id, limit: 50,
        } }));
        const auditEvents = audit.items as Array<{ event: { eventType: string; details: Record<string, unknown> } }>;
        const auditTypes = auditEvents.map((item) => item.event.eventType);
        assert.ok(auditTypes.includes('operation.proposal_prepared'));
        assert.ok(auditTypes.includes('operation.proposal_evaluated'));
        assert.ok(auditTypes.includes('operation.proposal_approved'));
        assert.ok(auditTypes.includes('operation.runbook_execution_started'));
        assert.ok(auditTypes.includes('operation.runbook_execution_applied'));
        assert.ok(auditTypes.includes('operation.runbook_rolled_back'));
        const approvedEvent = auditEvents.find((item) => item.event.eventType === 'operation.proposal_approved');
        assert.equal(approvedEvent?.event.details.approverId, 'kdk_client_operator_approval_01');
        const rollbackEvent = auditEvents.find((item) => item.event.eventType === 'operation.runbook_rolled_back');
        assert.equal(rollbackEvent?.event.details.rollbackVerified, true);
        assert.equal(audit.scope, 'local_node');

      } finally {
        scheduler.getStats = originalGetStats;
        activeDispatcher.scheduler.setRoleConcurrencyOverride('general/tool_runner', null);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
