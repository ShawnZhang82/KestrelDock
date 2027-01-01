import { randomUUID } from 'node:crypto';
import { LifecycleManager } from '../../lifecycle-manager.js';
import { clearLifecyclePolicy, readLifecyclePolicy, setLifecyclePolicy } from '../../lifecycle-policy.js';
import {
  evaluateOperationProposalPolicy,
  fingerprintOperationProposal,
  OPERATION_PROPOSAL_POLICY_VERSION,
} from '../../operation-proposal-policy.js';
import {
  executeApprovedRoleConcurrencyChange,
  executeReadOnlyOperationRunbook,
  listReadOnlyOperationRunbooks,
  prepareRoleConcurrencyChangeProposal,
  rollbackRoleConcurrencyRunbook,
} from '../../operation-runbooks.js';
import {
  OPERATIONS_INCIDENT_RESOLUTION_CODES,
  type OperationsIncidentQuery,
  type OperationsIncidentResolutionCode,
} from '../../operations-incidents.js';
import {
  buildHubAuthoritativeFleetSnapshot,
  buildHubCacheAudit,
  buildHubNodeDiagnostics,
  evaluateOpsActionPreview,
  executeOpsRemediateCore,
} from '../../ops-fleet-service.js';
import { buildOpsReleaseDryRun } from '../../ops-host-adapter.js';
import { OPS_ACTION_KINDS } from '../../ops-types.js';
import { PolicyViolationError } from '../../policy.js';
import { RunAssetRegistry, type RunAssetKind } from '../../run-asset-registry.js';
import { redactSensitiveText } from '../../secret-hygiene.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
  StorageSnapshotStore,
} from '../../storage-snapshot.js';
import { getAuditTenantId } from '../../tenant-scope.js';
import {
  assertMcpTraceAccess,
  errorResult,
  getMcpTenantFilter,
  getTrustedApprovalActor,
  jsonText,
  recordOperationAuditEvent,
  type McpHandlerContext,
  type McpToolCallResult,
} from '../context.js';

export async function handleOpsTelemetryTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
): Promise<McpToolCallResult | null> {
  const { dispatcher, options } = ctx;
  switch (toolName) {
    case 'storage_growth': {
      const days = typeof args['days'] === 'number' ? args['days'] : DEFAULT_GROWTH_DAYS;
      if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
        return errorResult('invalid_request', 'storage_growth days must be an integer from 1 to 365');
      }
      const store = new StorageSnapshotStore({
        userDataDir: dispatcher.config.paths.userDataDir,
        nodeId: dispatcher.nodeFederation.localNodeId,
      });
      return jsonText(await store.readGrowth(days));
    }

    case 'retention_status': {
      const manager = new LifecycleManager({
        config: dispatcher.config,
        stateStore: dispatcher.stateStore,
        projectManager: dispatcher.projectManager,
      });
      return jsonText(await manager.status());
    }

    case 'retention_plan': {
      const manager = new LifecycleManager({
        config: dispatcher.config,
        stateStore: dispatcher.stateStore,
        projectManager: dispatcher.projectManager,
      });
      return jsonText(await manager.plan());
    }

    case 'assets_duplicates': {
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
        return errorResult('invalid_request', 'assets_duplicates limit must be from 1 to 500');
      }
      const registry = new RunAssetRegistry(dispatcher.stateStore);
      return jsonText(registry.auditDuplicates({
        runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
        tenantId: getMcpTenantFilter(options.auditContext),
        limit,
      }));
    }

    case 'assets_list': {
      const kind = typeof args['kind'] === 'string' ? args['kind'] as RunAssetKind : undefined;
      const limitValue = typeof args['limit'] === 'number' ? args['limit'] : 250;
      const offsetValue = typeof args['offset'] === 'number' ? args['offset'] : 0;
      if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 1000
        || !Number.isSafeInteger(offsetValue) || offsetValue < 0) {
        return errorResult('invalid_request', 'assets_list limit/offset is outside the supported range');
      }
      const registry = new RunAssetRegistry(dispatcher.stateStore);
      return jsonText(registry.list({
        runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
        tenantId: getMcpTenantFilter(options.auditContext),
        kind,
        limit: limitValue,
        offset: offsetValue,
      }));
    }

    case 'assets_verify': {
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 250;
      const offset = typeof args['offset'] === 'number' ? args['offset'] : 0;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
        || !Number.isSafeInteger(offset) || offset < 0) {
        return errorResult('invalid_request', 'assets_verify limit/offset is outside the supported range');
      }
      const kind = typeof args['kind'] === 'string' ? args['kind'] as RunAssetKind : undefined;
      const allowedKinds = new Set<RunAssetKind>([
        'request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation',
      ]);
      if (kind && !allowedKinds.has(kind)) {
        return errorResult('invalid_request', 'assets_verify kind is not a filesystem asset type');
      }
      const registry = new RunAssetRegistry(dispatcher.stateStore);
      return jsonText(registry.verify({
        runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
        tenantId: getMcpTenantFilter(options.auditContext),
        kind,
        limit,
        offset,
      }));
    }

    case 'retention_get_policy':
      return jsonText(await readLifecyclePolicy(dispatcher.config.paths.userDataDir));

    case 'retention_set_policy':
      if (options.readOnly) {
        return errorResult('readonly_endpoint_violation', 'Retention policy changes are blocked on read-only endpoints');
      }
      if (!args['policy'] || typeof args['policy'] !== 'object' || Array.isArray(args['policy'])) {
        return errorResult('invalid_request', 'retention_set_policy requires a policy object');
      }
      return jsonText(await setLifecyclePolicy(
        dispatcher.config.paths.userDataDir,
        args['policy'],
        dispatcher.nodeFederation.localNodeId,
      ));

    case 'retention_clear_policy':
      if (options.readOnly) {
        return errorResult('readonly_endpoint_violation', 'Retention policy changes are blocked on read-only endpoints');
      }
      return jsonText(await clearLifecyclePolicy(dispatcher.config.paths.userDataDir));

    case 'list_federated_metric_samples': {
      try {
        return jsonText(await dispatcher.listFederatedMetricSamples(args, typeof args['cursor'] === 'string' ? args['cursor'] : undefined));
      } catch (error) {
        return errorResult('invalid_metric_query', error instanceof Error ? error.message : 'Invalid federated metric query');
      }
    }

    case 'get_metric_definitions': {
      return jsonText(dispatcher.getMetricDefinitions());
    }

    case 'list_metric_samples': {
      try {
        return jsonText(dispatcher.listMetricSamples(args));
      } catch (error) {
        return errorResult('invalid_metric_query', error instanceof Error ? error.message : 'Invalid metric query');
      }
    }

    case 'list_operation_runbooks': {
      return jsonText({ runbooks: listReadOnlyOperationRunbooks(), scope: 'local_node' });
    }

    case 'run_readonly_operation_runbook': {
      const runbookId = args['runbook_id'];
      const maxBytesValue = args['max_bytes'];
      if (typeof runbookId !== 'string' || (maxBytesValue !== undefined && typeof maxBytesValue !== 'number')) {
        return errorResult('invalid_request', 'runbook_id and numeric max_bytes are required');
      }
      const maxBytes = typeof maxBytesValue === 'number' ? maxBytesValue : undefined;
      try {
        return jsonText(await executeReadOnlyOperationRunbook(dispatcher, runbookId, { maxBytes }));
      } catch (error) {
        return errorResult('operation_runbook_failed', error instanceof Error ? error.message : 'Read-only runbook failed');
      }
    }

    case 'set_role_concurrency': {
      const actorId = getTrustedApprovalActor(options);
      if (!actorId) return errorResult('authenticated_operator_required', 'Setting role concurrency requires a trusted authenticated remote MCP operator');
      const roleKey = args['role_key'];
      const limit = args['limit'];
      if (typeof roleKey !== 'string' || !roleKey.trim()) {
        return errorResult('invalid_request', 'role_key is required');
      }
      if (limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 64)) {
        return errorResult('invalid_request', 'limit must be null or an integer between 1 and 64');
      }
      try {
        const result = dispatcher.setRoleConcurrency(roleKey, limit);
        recordOperationAuditEvent(dispatcher, 'role_concurrency_updated', `role_concurrency:${result.role_key}`, {
          actorId,
          roleKey: result.role_key,
          previousOverride: result.previous_override,
          currentOverride: result.current_override,
          effectiveLimit: result.effective_limit,
        });
        return jsonText({ ok: true, updatedBy: actorId, ...result });
      } catch (error) {
        return errorResult('set_role_concurrency_failed', error instanceof Error ? error.message : 'Unable to update role concurrency');
      }
    }

    case 'prepare_role_concurrency_change': {
      const actorId = getTrustedApprovalActor(options);
      if (!actorId) return errorResult('authenticated_operator_required', 'Preparing a mutating runbook proposal requires a trusted authenticated remote MCP operator');
      const roleKey = args['role_key'];
      if (typeof roleKey !== 'string') return errorResult('invalid_request', 'role_key is required');
      const generatedAt = new Date().toISOString();
      const requestId = `operator:role_concurrency:${randomUUID()}`;
      try {
        const proposal = await prepareRoleConcurrencyChangeProposal(dispatcher, { requestId, roleKey, generatedAt });
        dispatcher.stateStore.registerOperationProposals([proposal], 'operator_request');
        const fingerprint = fingerprintOperationProposal(proposal);
        if (!fingerprint) return errorResult('invalid_operation_proposal', 'Generated proposal failed fingerprint validation');
        const policy = evaluateOperationProposalPolicy(proposal);
        recordOperationAuditEvent(dispatcher, 'operation_proposal_prepared', proposal.id, {
          proposalFingerprint: fingerprint, policyDecision: policy.decision,
          policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, actorId, runbookId: 'set_role_concurrency_limit',
          roleKey, previousLimit: proposal.action.parameters.previousLimit, targetLimit: proposal.action.parameters.targetLimit,
        });
        recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposal.id, {
          proposalFingerprint: fingerprint, policyDecision: policy.decision,
          policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
          runbookId: 'set_role_concurrency_limit',
        });
        return jsonText({
          proposal,
          fingerprint,
          preparedBy: actorId,
          policy,
          executionAllowed: false,
          message: 'Proposal prepared only. Approve the exact fingerprint before executing the runbook.',
        });
      } catch (error) {
        return errorResult('role_concurrency_proposal_failed', error instanceof Error ? error.message : 'Unable to prepare role concurrency proposal');
      }
    }

    case 'execute_approved_operation_runbook': {
      const actorId = getTrustedApprovalActor(options);
      if (!actorId) return errorResult('authenticated_operator_required', 'Runbook execution requires a trusted authenticated remote MCP operator');
      const proposalId = args['proposal_id'];
      const fingerprint = args['proposal_fingerprint'];
      if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
        return errorResult('explicit_confirmation_required', 'Execution requires proposal_id, proposal_fingerprint and confirm=true');
      }
      let executionCreated = false;
      let actionApplied = false;
      try {
        const stored = dispatcher.stateStore.getOperationProposal(proposalId);
        if (!stored) return errorResult('not_found', 'Operation proposal not found');
        if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
        if (stored.status !== 'approved' || !stored.approvedBy) return errorResult('approval_required', 'The exact proposal must be approved before runbook execution');
        const policy = evaluateOperationProposalPolicy(stored.proposal);
        if (policy.decision === 'blocked') return errorResult('operation_proposal_policy_blocked', 'Policy blocked runbook execution', { policy });

        const existing = dispatcher.stateStore.getOperationRunbookExecution(proposalId, fingerprint);
        if (existing && existing.nodeId !== dispatcher.nodeFederation.localNodeId) return errorResult('runbook_node_mismatch', 'Execution ledger belongs to another node');
        if (existing?.status === 'applied') {
          const runtimeOverridePresent = dispatcher.scheduler.getRoleConcurrencyOverride(existing.roleKey) === existing.targetLimit;
          if (!runtimeOverridePresent) return errorResult('runtime_override_not_present', 'Execution was recorded but its runtime-only override is no longer present; prepare a fresh proposal');
          return jsonText({ ...existing, idempotent: true, runtimeOverridePresent, policy });
        }
        if (existing?.status === 'pending') {
          const currentOverride = dispatcher.scheduler.getRoleConcurrencyOverride(existing.roleKey);
          if (currentOverride === existing.targetLimit) {
            const reconciled = dispatcher.stateStore.completeOperationRunbookExecution(proposalId, fingerprint);
            if (!reconciled) return errorResult('runbook_ledger_reconciliation_failed', 'Unable to reconcile pending execution record');
            recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_applied', proposalId, {
              proposalFingerprint: fingerprint, executionId: reconciled.executionId, runbookId: reconciled.runbookId,
              approverId: reconciled.approvedBy, actorId, roleKey: reconciled.roleKey,
              previousLimit: reconciled.previousLimit, targetLimit: reconciled.targetLimit, status: reconciled.status,
            });
            return jsonText({ ...reconciled, idempotent: true, reconciled: true, policy });
          }
          const errorCode = currentOverride === existing.previousOverride ? 'interrupted_before_apply' : 'runtime_state_conflict';
          const failed = dispatcher.stateStore.failOperationRunbookExecution(proposalId, fingerprint, errorCode);
          recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_failed', proposalId, {
            proposalFingerprint: fingerprint, executionId: failed?.executionId, runbookId: existing.runbookId,
            approverId: existing.approvedBy, actorId, roleKey: existing.roleKey, errorCode, status: 'failed',
          });
          return errorResult('runbook_execution_interrupted', 'A pending execution could not be safely reconciled; create a fresh proposal', { errorCode });
        }
        if (existing?.status === 'rolled_back') return errorResult('runbook_already_rolled_back', 'This proposal execution was rolled back; prepare a fresh proposal before applying again');
        if (existing?.status === 'failed') return errorResult('runbook_execution_failed', 'This proposal execution previously failed; prepare a fresh proposal');

        let executionId: string | null = null;
        const result = await executeApprovedRoleConcurrencyChange(dispatcher, {
          proposal: stored.proposal,
          fingerprint,
          approvalStatus: stored.status,
          approvedBy: stored.approvedBy,
          executedBy: actorId,
          beforeApply: () => {
            const begun = dispatcher.stateStore.beginOperationRunbookExecution({
              proposalId,
              fingerprint,
              nodeId: stored.proposal.action.target.nodeId!,
              roleKey: stored.proposal.action.target.roleKey!,
              previousLimit: stored.proposal.action.parameters.previousLimit!,
              targetLimit: stored.proposal.action.parameters.targetLimit!,
              previousOverride: stored.proposal.action.parameters.previousOverride,
              approvedBy: stored.approvedBy!,
              executedBy: actorId,
            });
            if (!begun.created) throw new Error(`Runbook execution already exists with status ${begun.record.status}`);
            executionCreated = true;
            executionId = begun.record.executionId;
            recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_started', proposalId, {
              proposalFingerprint: fingerprint, executionId: begun.record.executionId, runbookId: begun.record.runbookId,
              approverId: begun.record.approvedBy, actorId, roleKey: begun.record.roleKey,
              previousLimit: begun.record.previousLimit, targetLimit: begun.record.targetLimit, status: begun.record.status,
            });
          },
        });
        actionApplied = true;
        const completed = dispatcher.stateStore.completeOperationRunbookExecution(proposalId, fingerprint);
        if (!completed) return errorResult('runbook_ledger_pending', 'Runtime override was applied but the ledger remains pending; retry to reconcile safely');
        recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_applied', proposalId, {
          proposalFingerprint: fingerprint, executionId: completed.executionId, runbookId: completed.runbookId,
          approverId: completed.approvedBy, actorId, roleKey: completed.roleKey,
          previousLimit: completed.previousLimit, targetLimit: completed.targetLimit, status: completed.status,
        });
        return jsonText({ ...result, executionId: executionId ?? completed.executionId, ledgerStatus: completed.status, idempotent: false, policy });
      } catch (error) {
        if (executionCreated && !actionApplied) {
          const failed = dispatcher.stateStore.failOperationRunbookExecution(proposalId, fingerprint, 'runbook_execution_failed');
          recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_failed', proposalId, {
            proposalFingerprint: fingerprint, executionId: failed?.executionId,
            runbookId: 'set_role_concurrency_limit', actorId, status: 'failed', errorCode: 'runbook_execution_failed',
          });
        }
        return errorResult('operation_runbook_execution_failed', error instanceof Error ? error.message : 'Approved runbook execution failed');
      }
    }

    case 'rollback_approved_operation_runbook': {
      const actorId = getTrustedApprovalActor(options);
      if (!actorId) return errorResult('authenticated_operator_required', 'Runbook rollback requires a trusted authenticated remote MCP operator');
      const proposalId = args['proposal_id'];
      const fingerprint = args['proposal_fingerprint'];
      if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
        return errorResult('explicit_confirmation_required', 'Rollback requires proposal_id, proposal_fingerprint and confirm=true');
      }
      try {
        const record = dispatcher.stateStore.getOperationRunbookExecution(proposalId, fingerprint);
        if (!record) return errorResult('runbook_execution_not_found', 'No persisted execution exists for this proposal snapshot');
        if (record.status === 'rolled_back') return jsonText({ ...record, idempotent: true });
        if (record.status !== 'applied') return errorResult('runbook_not_applied', 'Only an applied runbook execution can be rolled back');
        const rollback = rollbackRoleConcurrencyRunbook(dispatcher, {
          executionId: record.executionId,
          proposalId: record.proposalId,
          nodeId: record.nodeId,
          roleKey: record.roleKey,
          previousLimit: record.previousLimit,
          targetLimit: record.targetLimit,
          previousOverride: record.previousOverride,
          status: record.status,
          rollbackBy: actorId,
        });
        const rolledBack = dispatcher.stateStore.rollbackOperationRunbookExecution(proposalId, fingerprint, actorId, rollback.rolledBackAt);
        if (!rolledBack) return errorResult('runbook_rollback_ledger_pending', 'Runtime override was restored but rollback ledger update is pending; retry to reconcile safely');
        recordOperationAuditEvent(dispatcher, 'operation_runbook_rolled_back', proposalId, {
          proposalFingerprint: fingerprint, executionId: rolledBack.executionId, runbookId: rolledBack.runbookId,
          approverId: rolledBack.approvedBy, actorId, roleKey: rolledBack.roleKey,
          previousLimit: rolledBack.previousLimit, targetLimit: rolledBack.targetLimit,
          restoredOverride: rollback.restoredOverride, rollbackVerified: true, status: rolledBack.status,
        });
        return jsonText({ ...rollback, ledgerStatus: rolledBack.status });
      } catch (error) {
        return errorResult('operation_runbook_rollback_failed', error instanceof Error ? error.message : 'Runbook rollback failed');
      }
    }

    case 'list_operation_runbook_executions': {
      const limitValue = args['limit'];
      if (limitValue !== undefined && typeof limitValue !== 'number') return errorResult('invalid_runbook_execution_query', 'limit must be numeric');
      const limit = typeof limitValue === 'number' ? limitValue : 100;
      try {
        return jsonText({ items: dispatcher.stateStore.listOperationRunbookExecutions(limit, getMcpTenantFilter(options.auditContext)), scope: 'local_node' });
      } catch (error) {
        return errorResult('invalid_runbook_execution_query', error instanceof Error ? error.message : 'Invalid runbook execution query');
      }
    }

    case 'ops_fleet_snapshot': {
      const host = dispatcher.getOpsServiceHost();
      return jsonText(await buildHubAuthoritativeFleetSnapshot(host, { refresh: args['refresh'] === true }));
    }

    case 'ops_node_diagnostics': {
      const nodeId = args['node_id'];
      if (typeof nodeId !== 'string' || !nodeId.trim()) {
        return errorResult('invalid_node_id', 'node_id must be a non-empty string');
      }
      try {
        const host = dispatcher.getOpsServiceHost();
        return jsonText(await buildHubNodeDiagnostics(host, nodeId.trim()));
      } catch (err) {
        if (err instanceof PolicyViolationError) {
          return errorResult(err.code, redactSensitiveText(err.message).slice(0, 400));
        }
        throw err;
      }
    }

    case 'ops_hub_cache_audit': {
      const host = dispatcher.getOpsServiceHost();
      return jsonText(await buildHubCacheAudit(host));
    }

    case 'ops_execute_action': {
      const host = dispatcher.getOpsServiceHost();
      if (options.readOnly && args['dry_run'] !== true) {
        return errorResult('readonly_endpoint_violation', 'Ops action execution is blocked on read-only endpoints (dry_run previews are allowed)');
      }
      const actionKind = typeof args['action_kind'] === 'string' ? args['action_kind'] : '';
      const targetNodeId = typeof args['target_node_id'] === 'string' && args['target_node_id'].trim()
        ? args['target_node_id'].trim()
        : undefined;
      const params = args['params'] && typeof args['params'] === 'object' && !Array.isArray(args['params'])
        ? args['params'] as Record<string, unknown>
        : {};
      const preview = args['preview'] && typeof args['preview'] === 'object' && !Array.isArray(args['preview'])
        ? args['preview'] as { items?: number; bytes?: number }
        : undefined;

      if (args['dry_run'] === true) {
        try {
          if (actionKind === 'release_rollout') {
            return jsonText(await buildOpsReleaseDryRun(dispatcher, params));
          }
          return jsonText(await evaluateOpsActionPreview(host, {
            action_kind: actionKind,
            ...(targetNodeId ? { target_node_id: targetNodeId } : {}),
            params,
            ...(preview ? { preview } : {}),
          }));
        } catch (err) {
          if (err instanceof PolicyViolationError) {
            return errorResult(err.code, redactSensitiveText(err.message).slice(0, 400));
          }
          return errorResult('ops_preview_failed', redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400));
        }
      }

      if (!(OPS_ACTION_KINDS as readonly string[]).includes(actionKind)) {
        return errorResult('invalid_action_kind', `Unknown action_kind '${actionKind}'`);
      }
      const stepKey = typeof args['step_key'] === 'string' && args['step_key'].trim()
        ? args['step_key'].trim()
        : 'default';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(stepKey)) {
        return errorResult('invalid_step_key', 'step_key must match ^[a-zA-Z0-9_-]{1,64}$');
      }
      const idempotencyScope = typeof args['idempotency_scope'] === 'string' && args['idempotency_scope'].trim()
        ? args['idempotency_scope'].trim()
        : undefined;
      if (idempotencyScope !== undefined && (idempotencyScope.length < 1 || idempotencyScope.length > 200)) {
        return errorResult('invalid_idempotency_scope', 'idempotency_scope must be 1-200 characters');
      }
      const humanApproval = args['human_approval'] && typeof args['human_approval'] === 'object' && !Array.isArray(args['human_approval'])
        ? args['human_approval'] as {
            workflow_run_id: string;
            node_id: string;
            approver_id: string;
            approved_at: string;
            action_hash: string;
          }
        : undefined;
      try {
        const stats = await executeOpsRemediateCore(
          host,
          {
            action_kind: actionKind,
            step_key: stepKey,
            ...(targetNodeId ? { target_node_id: targetNodeId } : {}),
            params,
            approval_node_id: undefined,
            ...(idempotencyScope ? { idempotency_scope: idempotencyScope } : {}),
            ...(humanApproval ? { human_approval: humanApproval } : {}),
          },
          { localTaskRunId: 'mcp:' + randomUUID(), localParentRunId: null },
        );
        return jsonText({ ok: true, stats });
      } catch (err) {
        return errorResult(
          err instanceof PolicyViolationError ? err.code : 'ops_action_failed',
          redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400),
        );
      }
    }

    case 'list_operation_audit_events': {
      const proposalId = args['proposal_id'];
      const afterId = typeof args['after_id'] === 'number' ? args['after_id'] : 0;
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
      if (typeof proposalId !== 'string') return errorResult('invalid_operation_audit_query', 'proposal_id is required');
      try {
        const result = dispatcher.stateStore.listOperationsEvents({
          resourceKind: 'system', resourceId: proposalId, afterId, limit, tenantId: getMcpTenantFilter(options.auditContext),
        });
        const items = result.items.filter((item) => item.event.eventType.startsWith('operation.'));
        return jsonText({ items, nextAfterId: result.nextAfterId, hasMore: result.hasMore, scope: 'local_node', proposalId });
      } catch (error) {
        return errorResult('invalid_operation_audit_query', error instanceof Error ? error.message : 'Invalid operation audit query');
      }
    }

    case 'list_operation_proposals': {
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
      try {
        const items = dispatcher.stateStore.listOperationProposals(limit, undefined, getMcpTenantFilter(options.auditContext)).map((stored) => ({
          ...stored,
          policy: evaluateOperationProposalPolicy(stored.proposal),
        }));
        return jsonText({ items, scope: 'local_registry' });
      } catch (error) {
        return errorResult('invalid_operation_proposal_query', error instanceof Error ? error.message : 'Invalid operation proposal query');
      }
    }

    case 'evaluate_operation_proposal': {
      const proposalId = args['proposal_id'];
      const fingerprint = args['proposal_fingerprint'];
      if (typeof proposalId !== 'string' || typeof fingerprint !== 'string') {
        return errorResult('invalid_request', 'proposal_id and proposal_fingerprint are required');
      }
      try {
        const stored = dispatcher.stateStore.getOperationProposal(proposalId, getMcpTenantFilter(options.auditContext));
        if (!stored) return errorResult('not_found', 'Operation proposal not found');
        if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
        const policy = evaluateOperationProposalPolicy(stored.proposal);
        recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposalId, {
          proposalFingerprint: fingerprint, policyDecision: policy.decision,
          policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
          runbookId: 'set_role_concurrency_limit',
        });
        return jsonText({
          proposal: stored.proposal,
          fingerprint: stored.fingerprint,
          status: stored.status,
          approvedBy: stored.approvedBy ?? null,
          approvedAt: stored.approvedAt ?? null,
          policy,
        });
      } catch (error) {
        return errorResult('invalid_operation_proposal', error instanceof Error ? error.message : 'Invalid operation proposal');
      }
    }

    case 'approve_operation_proposal': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Operation proposal approval is blocked on read-only endpoints');
      const actorId = getTrustedApprovalActor(options);
      if (!actorId) return errorResult('authenticated_operator_required', 'Approval requires a trusted authenticated remote MCP operator identity');
      const proposalId = args['proposal_id'];
      const fingerprint = args['proposal_fingerprint'];
      if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
        return errorResult('explicit_confirmation_required', 'Approval requires proposal_id, proposal_fingerprint and confirm=true');
      }
      try {
        const stored = dispatcher.stateStore.getOperationProposal(proposalId);
        if (!stored) return errorResult('not_found', 'Operation proposal not found');
        if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
        const policy = evaluateOperationProposalPolicy(stored.proposal);
        recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposalId, {
          proposalFingerprint: fingerprint, policyDecision: policy.decision,
          policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
          actorId, runbookId: 'set_role_concurrency_limit',
        });
        if (policy.decision === 'blocked') return errorResult('operation_proposal_policy_blocked', 'Policy blocked approval for this proposal', { policy });
        const approved = dispatcher.stateStore.approveOperationProposal(
          proposalId, fingerprint, actorId, OPERATION_PROPOSAL_POLICY_VERSION,
        );
        if (!approved) return errorResult('stale_operation_proposal', 'Proposal is expired, superseded or changed; fetch and review the latest proposal');
        recordOperationAuditEvent(dispatcher, 'operation_proposal_approved', proposalId, {
          proposalFingerprint: fingerprint, approverId: actorId,
          policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyDecision: policy.decision,
          runbookId: 'set_role_concurrency_limit', status: approved.status,
        });
        return jsonText({
          proposalId: approved.proposal.id,
          status: approved.status,
          approvedBy: approved.approvedBy ?? null,
          approvedAt: approved.approvedAt ?? null,
          policyVersion: approved.policyVersion ?? null,
          policy,
          executionAllowed: false,
          executed: false,
          message: 'Approval recorded. No operation was executed.',
        });
      } catch (error) {
        return errorResult('operation_proposal_approval_failed', error instanceof Error ? error.message : 'Unable to approve operation proposal');
      }
    }

    case 'list_operations_incidents': {
      const query: OperationsIncidentQuery = {
        ...(typeof args['after_id'] === 'number' ? { afterId: args['after_id'] } : {}),
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
        ...(typeof args['status'] === 'string' ? { status: args['status'] as OperationsIncidentQuery['status'] } : {}),
        ...(typeof args['category'] === 'string' ? { category: args['category'] as OperationsIncidentQuery['category'] } : {}),
        ...(typeof args['severity'] === 'string' ? { severity: args['severity'] as OperationsIncidentQuery['severity'] } : {}),
        ...(typeof args['resource_kind'] === 'string' ? { resourceKind: args['resource_kind'] as OperationsIncidentQuery['resourceKind'] } : {}),
        ...(typeof args['resource_id'] === 'string' ? { resourceId: args['resource_id'] } : {}),
        ...(typeof args['run_id'] === 'string' ? { runId: args['run_id'] } : {}),
        ...(typeof args['node_id'] === 'string' ? { nodeId: args['node_id'] } : {}),
        tenantId: getMcpTenantFilter(options.auditContext),
      };
      try { return jsonText(dispatcher.stateStore.listOperationsIncidents(query)); }
      catch (error) { return errorResult('invalid_incident_query', error instanceof Error ? error.message : 'Invalid incident query'); }
    }

    case 'get_operations_incident': {
      const id = args['incident_id'];
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return errorResult('invalid_request', 'incident_id must be a positive integer');
      const incident = dispatcher.stateStore.getOperationsIncident(id, getMcpTenantFilter(options.auditContext));
      return incident ? jsonText(incident) : errorResult('not_found', 'Operations incident not found');
    }

    case 'acknowledge_operations_incident': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Incident acknowledgement is blocked on read-only endpoints');
      const id = args['incident_id'];
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return errorResult('invalid_request', 'incident_id must be a positive integer');
      const actorId = typeof options.auditContext?.initiatorId === 'string' ? options.auditContext.initiatorId : 'local-operator';
      try { return jsonText(dispatcher.stateStore.acknowledgeOperationsIncident(id, actorId)); }
      catch (error) { return errorResult('incident_action_failed', error instanceof Error ? error.message : 'Unable to acknowledge incident'); }
    }

    case 'resolve_operations_incident': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Incident resolution is blocked on read-only endpoints');
      const id = args['incident_id'];
      const resolutionCode = args['resolution_code'];
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof resolutionCode !== 'string'
        || !OPERATIONS_INCIDENT_RESOLUTION_CODES.includes(resolutionCode as never)) {
        return errorResult('invalid_request', 'incident_id or resolution_code is invalid');
      }
      const actorId = typeof options.auditContext?.initiatorId === 'string' ? options.auditContext.initiatorId : 'local-operator';
      try { return jsonText(dispatcher.stateStore.resolveOperationsIncident(id, actorId, resolutionCode as OperationsIncidentResolutionCode)); }
      catch (error) { return errorResult('incident_action_failed', error instanceof Error ? error.message : 'Unable to resolve incident'); }
    }

    case 'get_trace_events': {
      const traceId = typeof args['trace_id'] === 'string' ? args['trace_id'] : '';
      if (!traceId) return errorResult('invalid_request', 'Missing trace_id');
      try {
        assertMcpTraceAccess(dispatcher, traceId, options.auditContext);
        return jsonText(dispatcher.getTraceEvents(
          traceId, typeof args['limit'] === 'number' ? args['limit'] : 100,
          typeof args['after_id'] === 'number' ? args['after_id'] : 0,
        ));
      } catch (error) {
        return errorResult('invalid_request', error instanceof Error ? error.message : 'Invalid trace_id');
      }
    }

    case 'get_trace_timeline': {
      const traceId = typeof args['trace_id'] === 'string' ? args['trace_id'] : '';
      if (!traceId) return errorResult('invalid_request', 'Missing trace_id');
      try {
        assertMcpTraceAccess(dispatcher, traceId, options.auditContext);
        return jsonText(await dispatcher.getTraceTimeline(
          traceId, typeof args['limit'] === 'number' ? args['limit'] : 100,
          typeof args['after_id'] === 'number' ? args['after_id'] : 0,
          typeof args['cursor'] === 'string' ? args['cursor'] : undefined,
          args['include_federated'] !== false,
          options.auditContext,
        ));
      } catch (error) {
        return errorResult('invalid_request', error instanceof Error ? error.message : 'Invalid trace_id');
      }
    }

    default:
      return null;
  }
}
