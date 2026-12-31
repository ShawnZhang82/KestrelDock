import { isPrivilegedArtifactPrincipal } from '../../tenant-scope.js';
import {
  errorResult,
  getMcpTenantFilter,
  jsonText,
  type McpHandlerContext,
  type McpToolCallResult,
} from '../context.js';

export async function handleWorkflowTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
): Promise<McpToolCallResult | null> {
  const { dispatcher, options } = ctx;
  switch (toolName) {
    case 'list_workflows': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      return jsonText({ workflows: dispatcher.listWorkflowCatalog(tenantId) });
    }

    case 'validate_workflow': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      const result = await dispatcher.validateWorkflowDefinition(args['definition'], {
        resolvePlacement: args['resolve_placement'] === true,
        ...(tenantId !== undefined ? { tenantId } : {}),
      });
      return jsonText(result);
    }

    case 'manage_workflow_version': {
      if (options.readOnly && args['action'] !== 'list_versions') {
        return errorResult('read_only_endpoint', 'Workflow version mutation is blocked on read-only endpoints');
      }
      const action = String(args['action'] ?? '');
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const actor = options.auditContext?.initiatorId ?? 'mcp_client';
      if (action === 'list_versions') {
        const versions = dispatcher.listWorkflowVersions(workflowId, tenantId);
        // BUG-132: Do not expose workflow catalog audit events when the caller owns no versions of workflowId.
        if (versions.length === 0 && tenantId !== undefined) {
          return errorResult('not_found', `Workflow not found: ${workflowId}`);
        }
        return jsonText({
          versions,
          events: versions.length > 0 ? dispatcher.getWorkflowCatalogEvents(workflowId, 100, 0) : [],
        });
      }
      if (action === 'create_draft') {
        const def = args['definition'];
        if (!def || typeof def !== 'object' || Array.isArray(def)) {
          return errorResult('invalid_request', 'definition object is required for create_draft');
        }
        return jsonText({
          version: dispatcher.createWorkflowDraft(
            { ...(def as Record<string, unknown>), workflowId },
            version,
            { tenantId: tenantId ?? null, actor },
          ),
        });
      }
      if (action === 'update_draft') {
        return jsonText({
          version: dispatcher.updateWorkflowDraft(workflowId, version, args['definition'], { tenantId, actor }),
        });
      }
      if (action === 'validate') {
        return jsonText(dispatcher.validateWorkflowVersion(workflowId, version, { tenantId, actor }));
      }
      if (action === 'publish') {
        return jsonText(
          dispatcher.publishWorkflowVersion(workflowId, version, {
            allowBreakingUpgrade: args['allow_breaking_upgrade'] === true,
            tenantId,
            actor,
          }),
        );
      }
      if (action === 'deprecate') {
        return jsonText({
          version: dispatcher.deprecateWorkflowVersion(
            workflowId,
            version,
            typeof args['reason'] === 'string' ? args['reason'] : '',
            { tenantId, actor },
          ),
        });
      }
      if (action === 'archive') {
        return jsonText({
          version: dispatcher.archiveWorkflowVersion(workflowId, version, { tenantId, actor }),
        });
      }
      if (action === 'rollback') {
        return jsonText({
          version: dispatcher.rollbackWorkflowVersion(
            workflowId,
            version,
            typeof args['reason'] === 'string' ? args['reason'] : '',
            { tenantId, actor },
          ),
        });
      }
      return errorResult('invalid_request', `Unsupported workflow action: ${action}`);
    }

    case 'start_workflow_run': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Starting workflow runs is blocked on read-only endpoints');
      }
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const started = await dispatcher.startWorkflowRun(workflowId, {
        version: typeof args['version'] === 'string' ? args['version'] : undefined,
        inputs:
          args['inputs'] && typeof args['inputs'] === 'object' && !Array.isArray(args['inputs'])
            ? (args['inputs'] as Record<string, unknown>)
            : {},
        tenantId: tenantId ?? null,
      });
      const waitSec = typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : 0;
      const run = waitSec > 0
        ? (await dispatcher.waitForWorkflowRun(started.runId, waitSec, tenantId)) ?? started
        : started;
      const pendingApprovals =
        run.status === 'awaiting_approval'
          ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
              .filter((a) => a.runId === run.runId)
          : [];
      return jsonText({ run, ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}) });
    }

    case 'wait_for_workflow_run': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const waitSec = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 25;
      const run = runId ? await dispatcher.waitForWorkflowRun(runId, waitSec, tenantId) : null;
      if (!run) return errorResult('not_found', `Workflow run not found: ${runId}`);
      const pendingApprovals =
        run.status === 'awaiting_approval'
          ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
              .filter((a) => a.runId === run.runId)
          : [];
      const compactStages = Object.fromEntries(
        Object.entries(run.stages).map(([id, st]) => [
          id,
          {
            status: st.status,
            assignedNodeId: st.assignedNodeId,
            summary: st.summary,
            errorCode: st.errorCode,
            artifactCount: st.artifactIds.length,
          },
        ]),
      );
      return jsonText({
        run: {
          runId: run.runId,
          workflowId: run.workflowId,
          pinnedVersion: run.pinnedVersion,
          status: run.status,
          errorCode: run.errorCode,
          errorMessage: run.errorMessage,
          stages: compactStages,
          updatedAt: run.updatedAt,
        },
        ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}),
      });
    }

    case 'list_pending_approvals': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      const approvals = dispatcher.listPendingWorkflowApprovals({
        workflowId: typeof args['workflow_id'] === 'string' ? args['workflow_id'] : undefined,
        tenantId,
        limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
      });
      return jsonText({ approvals });
    }

    case 'get_workflow_approval_context': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      const stageId = typeof args['stage_id'] === 'string' && args['stage_id'].trim() ? args['stage_id'].trim() : undefined;
      const tenantId = getMcpTenantFilter(options.auditContext);
      const approval = runId ? dispatcher.getWorkflowApprovalContext(runId, stageId, tenantId) : null;
      if (!approval) return errorResult('not_found', `Approval context not found for run '${runId}'${stageId ? ` stage '${stageId}'` : ''}`);
      return jsonText({ approval });
    }

    case 'get_workflow_run': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const run = runId ? dispatcher.getWorkflowRun(runId, tenantId) : null;
      if (!run) return errorResult('not_found', `Workflow run not found: ${runId}`);
      const events = args['include_events'] === true
        ? dispatcher.getWorkflowRunEvents(runId, 100, 0, tenantId)?.events ?? []
        : undefined;
      return jsonText({ run, ...(events ? { events } : {}) });
    }

    case 'list_workflow_runs': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      return jsonText({
        runs: dispatcher.listWorkflowRuns({
          workflowId: typeof args['workflow_id'] === 'string' ? args['workflow_id'] : undefined,
          status: typeof args['status'] === 'string' ? (args['status'] as 'queued' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'partial') : undefined,
          tenantId,
          limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
        }),
      });
    }

    case 'approve_workflow_stage': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Approving workflow stages is blocked on read-only endpoints');
      }
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      const stageId = typeof args['stage_id'] === 'string' ? args['stage_id'] : '';
      const status = args['status'] === 'rejected' ? 'rejected' : 'approved';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const approvedRun = dispatcher.approveWorkflowStage(
        runId,
        stageId,
        {
          status,
          approverId:
            typeof args['approver_id'] === 'string' && args['approver_id'].trim()
              ? args['approver_id'].trim()
              : (options.auditContext?.initiatorId ?? 'mcp_operator'),
          ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
          ...(args['decisions'] && typeof args['decisions'] === 'object' && !Array.isArray(args['decisions'])
            ? { decisions: args['decisions'] as Record<string, unknown> }
            : {}),
          ...(Array.isArray(args['redo_stages'])
            ? { redoStages: args['redo_stages'].filter((x): x is string => typeof x === 'string') }
            : {}),
          ...(args['input_overrides'] && typeof args['input_overrides'] === 'object' && !Array.isArray(args['input_overrides'])
            ? { inputOverrides: args['input_overrides'] as Record<string, unknown> }
            : {}),
        },
        { tenantId },
      );
      if (!approvedRun) return errorResult('not_found', `Workflow run not found: ${runId}`);
      const waitSec = typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : 0;
      const run = waitSec > 0
        ? (await dispatcher.waitForWorkflowRun(runId, waitSec, tenantId)) ?? approvedRun
        : approvedRun;
      const pendingApprovals =
        run.status === 'awaiting_approval'
          ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
              .filter((a) => a.runId === run.runId)
          : [];
      return jsonText({ run, ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}) });
    }

    case 'export_workflow_bundle': {
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : undefined;
      const tenantId = getMcpTenantFilter(options.auditContext);
      const built = dispatcher.exportWorkflowBundle(workflowId, version, {
        tenantId,
        includeCustomTools: args['include_custom_tools'] !== false,
        sanitize: {
          stripNodePins: args['strip_node_pins'] !== false,
          stripLocalPaths: args['strip_local_paths'] !== false,
          blockOnSecrets: true,
        },
      });
      return jsonText(built);
    }

    case 'inspect_workflow_bundle': {
      const bundle = args['bundle'];
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        return errorResult('invalid_request', 'bundle object is required');
      }
      const inspected = await dispatcher.inspectWorkflowBundle(
        bundle as Parameters<typeof dispatcher.inspectWorkflowBundle>[0],
        { resolvePlacement: args['resolve_placement'] !== false },
      );
      return jsonText(inspected);
    }

    case 'install_workflow_bundle': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Workflow bundle installation is blocked on read-only endpoints');
      }
      const bundle = args['bundle'];
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        return errorResult('invalid_request', 'bundle object is required');
      }
      const tenantId = getMcpTenantFilter(options.auditContext);
      const actor = options.auditContext?.initiatorId ?? 'mcp_client';
      const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
      const result = await dispatcher.installWorkflowBundle(
        bundle as Parameters<typeof dispatcher.installWorkflowBundle>[0],
        {
          dryRun: args['dry_run'] === true,
          installTools: args['install_tools'] !== false,
          overwriteTools: args['overwrite_tools'] === true,
          allowToolInstall: isPlatformCaller,
          conflictPolicy: (typeof args['conflict_policy'] === 'string' ? args['conflict_policy'] : 'fail') as 'fail' | 'rename_id' | 'bump_version' | 'skip',
          overrideWorkflowId: typeof args['override_workflow_id'] === 'string' ? args['override_workflow_id'] : undefined,
          overrideVersion: typeof args['override_version'] === 'string' ? args['override_version'] : undefined,
          syncToNodes:
            args['sync_to_nodes'] === 'all_online'
              ? 'all_online'
              : Array.isArray(args['sync_to_nodes'])
                ? args['sync_to_nodes'].filter((n): n is string => typeof n === 'string')
                : undefined,
          tenantId: tenantId ?? null,
          actor,
        },
      );
      return jsonText(result);
    }

    case 'uninstall_workflow_bundle': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Workflow bundle uninstallation is blocked on read-only endpoints');
      }
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const actor = options.auditContext?.initiatorId ?? 'mcp_client';
      const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
      const result = await dispatcher.uninstallWorkflowBundle(workflowId, version, {
        purgeTools: args['purge_tools'] === true,
        allowPurgeTools: isPlatformCaller,
        tenantId,
        actor,
      });
      return jsonText(result);
    }

    case 'get_workflow_fleet_readiness': {
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : undefined;
      const tenantId = getMcpTenantFilter(options.auditContext);
      const report = await dispatcher.getWorkflowFleetReadiness(workflowId, {
        version,
        tenantId,
      });
      return jsonText(report);
    }

    case 'sync_workflow_tools': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Workflow tool synchronization is blocked on read-only endpoints');
      }
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : undefined;
      const tenantId = getMcpTenantFilter(options.auditContext);
      const actor = options.auditContext?.initiatorId ?? 'mcp_client';
      const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
      const result = await dispatcher.syncWorkflowToolsToNodes(workflowId, {
        version,
        targetNodes: Array.isArray(args['target_nodes'])
          ? args['target_nodes'].filter((n): n is string => typeof n === 'string')
          : undefined,
        toolNames: Array.isArray(args['tool_names'])
          ? args['tool_names'].filter((t): t is string => typeof t === 'string')
          : undefined,
        overwrite: args['overwrite'] !== false,
        dryRun: args['dry_run'] === true,
        refreshCapabilities: args['refresh_capabilities'] !== false,
        allowToolSync: isPlatformCaller,
        tenantId,
        actor,
      });
      return jsonText(result);
    }

    case 'pull_workflow_tool_from_node': {
      if (options.readOnly) {
        return errorResult('read_only_endpoint', 'Pulling custom tools onto Hub is blocked on read-only endpoints');
      }
      const sourceNodeId = typeof args['source_node_id'] === 'string' ? args['source_node_id'] : '';
      const toolName = typeof args['tool_name'] === 'string' ? args['tool_name'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const actor = options.auditContext?.initiatorId ?? 'mcp_client';
      const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
      const rawAttach =
        args['attach_to_workflow'] &&
        typeof args['attach_to_workflow'] === 'object' &&
        !Array.isArray(args['attach_to_workflow'])
          ? (args['attach_to_workflow'] as Record<string, unknown>)
          : null;
      const result = await dispatcher.pullCustomToolFromNode({
        sourceNodeId,
        toolName,
        overwriteLocal: args['overwrite_local'] !== false,
        dryRun: args['dry_run'] === true,
        ...(rawAttach && typeof rawAttach['workflow_id'] === 'string'
          ? {
              attachToWorkflow: {
                workflowId: rawAttach['workflow_id'],
                baseVersion: typeof rawAttach['base_version'] === 'string' ? rawAttach['base_version'] : undefined,
                nextVersion: typeof rawAttach['next_version'] === 'string' ? rawAttach['next_version'] : undefined,
                pinSha256: rawAttach['pin_sha256'] !== false,
                publish: rawAttach['publish'] === true,
                allowBreakingUpgrade: rawAttach['allow_breaking_upgrade'] === true,
              },
            }
          : {}),
        allowToolPull: isPlatformCaller,
        tenantId,
        actor,
      });
      return jsonText(result);
    }

    case 'get_workflow_artifact_lineage': {
      const artifactId = typeof args['artifact_id'] === 'string' ? args['artifact_id'] : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      const lineage = artifactId ? dispatcher.traceWorkflowArtifactLineage(artifactId, tenantId) : null;
      return lineage ? jsonText({ lineage }) : errorResult('not_found', `Workflow artifact not found: ${artifactId}`);
    }

    default:
      return null;
  }
}
