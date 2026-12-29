import type { KestrelDockDispatcher } from '../../core/dispatcher.js';
import { PolicyViolationError } from '../../core/policy.js';
import {
  MAX_WORKFLOW_BUNDLE_REQUEST_BYTES,
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
  type WebRouteContext,
} from '../http.js';

export async function handleWorkflowsRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/agent-workflows') {
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    sendJson(res, 200, { workflows: dispatcher.listAgentWorkflows(Number(url.searchParams.get('limit') ?? 50), tenantId) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/agent-workflows') {
    const body = await readJsonBody(req);
    try {
      const workflow = dispatcher.createAgentWorkflow(body, {
        initiator: 'web_api',
        initiatorId: apiPrincipal?.platformWide ? 'master' : (apiPrincipal?.clientId ?? 'master'),
        tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
      });
      sendJson(res, 202, { workflow });
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_agent_workflow', message: 'Agent workflow specification is invalid' } });
    }
    return true;
  }

  const agentWorkflowEventsMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)\/events$/);
  if (method === 'GET' && agentWorkflowEventsMatch?.[1]) {
    const workflowId = safeDecodePathSegment(agentWorkflowEventsMatch[1]);
    const page = dispatcher.getAgentWorkflowEvents(
      workflowId,
      Number(url.searchParams.get('limit') ?? 100),
      Number(url.searchParams.get('after_id') ?? 0),
      apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
    );
    if (!page) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
    else sendJson(res, 200, page);
    return true;
  }

  const agentWorkflowActionMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)\/(wait|resume|cancel)$/);
  if (agentWorkflowActionMatch?.[1] && agentWorkflowActionMatch[2]) {
    const workflowId = safeDecodePathSegment(agentWorkflowActionMatch[1]);
    const action = agentWorkflowActionMatch[2];
    if (method === 'POST' && action === 'wait') {
      const workflow = await dispatcher.waitForAgentWorkflow(
        workflowId,
        Number(url.searchParams.get('timeout_seconds') ?? 25),
        apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
      );
      if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
      else sendJson(res, 200, { workflow });
      return true;
    }
    if (method === 'POST' && action === 'resume') {
      try {
        const workflow = dispatcher.resumeAgentWorkflow(
          workflowId, apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
        );
        if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
        else sendJson(res, 202, { workflow });
      } catch {
        sendJson(res, 409, { error: { code: 'workflow_not_resumable', message: 'Agent workflow is not resumable' } });
      }
      return true;
    }
    if (method === 'POST' && action === 'cancel') {
      const workflow = await dispatcher.cancelAgentWorkflow(
        workflowId, apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
      );
      if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
      else sendJson(res, 200, { workflow });
      return true;
    }
  }

  const agentWorkflowMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)$/);
  if (method === 'GET' && agentWorkflowMatch?.[1]) {
    const workflow = dispatcher.getAgentWorkflow(
      safeDecodePathSegment(agentWorkflowMatch[1]),
      apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
    );
    if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
    else sendJson(res, 200, { workflow });
    return true;
  }

  // ======================================================================
  // P15.6 Versioned Workflow Platform REST APIs
  // ======================================================================
  if (method === 'GET' && pathname === '/api/workflows') {
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    sendJson(res, 200, { workflows: dispatcher.listWorkflowCatalog(tenantId) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/workflows/templates') {
    sendJson(res, 200, {
      templates: [
        {
          id: 'ops.workspace_check',
          title: 'Workspace Diagnostic Check',
          description: 'Single-stage deterministic diagnostic workflow using worker_tool.',
          version: '1.0.0',
          definition: {
            schemaVersion: 1,
            workflowId: 'ops.workspace_check',
            name: 'Workspace Diagnostic Check',
            owner: 'platform',
            description: 'Deterministic workspace health and git status check.',
            tags: ['ops', 'deterministic'],
            inputSchema: { fields: { target: { type: 'string', required: false } } },
            outputSchema: { fields: { summary: { type: 'string', required: false } } },
            permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] },
            compatibility: { minKdkVersion: '0.5.0' },
            placement: { scope: 'fleet_portable', strategy: 'per_stage' },
            maxParallel: 1,
            failurePolicy: 'stop',
            nodes: [
              {
                id: 'inspect_workspace',
                kind: 'worker_tool',
                dependsOn: [],
                toolName: 'shell_exec',
                toolArgs: { command: 'pwd' },
              },
            ],
            edges: [],
          },
        },
        {
          id: 'code.review_pipeline',
          title: 'Two-Stage Code Scout & Review',
          description: 'Scouts target files first, then runs a structured reviewer stage.',
          version: '1.0.0',
          definition: {
            schemaVersion: 1,
            workflowId: 'code.review_pipeline',
            name: 'Two-Stage Code Scout & Review',
            owner: 'platform',
            description: 'Scout repository changes and run read-only code review.',
            tags: ['coding', 'review'],
            inputSchema: { fields: { brief: { type: 'string', required: true } } },
            outputSchema: { fields: { report: { type: 'string', required: false } } },
            permissionRequirements: { maxTier: 'read', allowedTools: ['fs_read', 'fs_search', 'git_diff'] },
            compatibility: { minKdkVersion: '0.5.0' },
            placement: { scope: 'fleet_portable', strategy: 'per_stage' },
            maxParallel: 2,
            failurePolicy: 'stop',
            nodes: [
              { id: 'scout_code', kind: 'agent', dependsOn: [], agentId: 'coding/scout', taskPrompt: 'Map relevant files for: {{brief}}' },
              { id: 'review_code', kind: 'agent', dependsOn: ['scout_code'], agentId: 'coding/reviewer', taskPrompt: 'Review mapped files for: {{brief}}' },
            ],
            edges: [],
          },
        },
        {
          id: 'office.approval_pipeline',
          title: 'Draft, Human Approval & Finalize',
          description: 'Demonstrates an explicit approval gate between draft and release.',
          version: '1.0.0',
          definition: {
            schemaVersion: 1,
            workflowId: 'office.approval_pipeline',
            name: 'Draft, Human Approval & Finalize',
            owner: 'platform',
            description: 'Draft content, pause at explicit operator approval gate, then finalize.',
            tags: ['office', 'approval'],
            inputSchema: { fields: { topic: { type: 'string', required: true } } },
            outputSchema: { fields: { deliverable: { type: 'string', required: false } } },
            permissionRequirements: { maxTier: 'write', allowedTools: ['fs_read', 'fs_write'] },
            compatibility: { minKdkVersion: '0.5.0' },
            placement: { scope: 'fleet_portable', strategy: 'per_stage' },
            maxParallel: 1,
            failurePolicy: 'stop',
            nodes: [
              { id: 'draft_outline', kind: 'agent', dependsOn: [], agentId: 'copywriting/drafter', taskPrompt: 'Draft outline for: {{topic}}' },
              { id: 'operator_gate', kind: 'approval', dependsOn: ['draft_outline'], approverPolicy: 'operator_manual', description: 'Review draft outline before finalization.' },
              { id: 'finalize_doc', kind: 'agent', dependsOn: ['operator_gate'], agentId: 'copywriting/copy_editor', taskPrompt: 'Polish final deliverable for: {{topic}}' },
            ],
            edges: [],
          },
        },
      ],
    });
    return true;
  }

  const wfBundleExportMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions\/([^/]+)\/bundle$/);
  if (method === 'GET' && wfBundleExportMatch?.[1] && wfBundleExportMatch?.[2]) {
    const workflowId = safeDecodePathSegment(wfBundleExportMatch[1]);
    const version = safeDecodePathSegment(wfBundleExportMatch[2]);
    const stripNodePins = url.searchParams.get('strip_node_pins') !== 'false' && url.searchParams.get('sanitize') !== 'false';
    const stripLocalPaths = url.searchParams.get('strip_local_paths') !== 'false' && url.searchParams.get('sanitize') !== 'false';
    const includeTools = url.searchParams.get('include_tools') !== 'false';
    try {
      const built = dispatcher.exportWorkflowBundle(workflowId, version, {
        tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
        includeCustomTools: includeTools,
        sanitize: {
          stripNodePins,
          stripLocalPaths,
          blockOnSecrets: true,
        },
      });
      if (!built.ok || !built.bundle) {
        sendJson(res, 422, {
          error: {
            code: built.issues[0]?.code ?? 'workflow_bundle_export_blocked',
            message: built.issues[0]?.message ?? 'Bundle export blocked by security sanitizer.',
          },
          issues: built.issues,
          sanitizeReport: built.sanitizeReport,
        });
        return true;
      }
      if (url.searchParams.get('download') === '1') {
        const safeWf = workflowId.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const safeVer = version.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const filename = `${safeWf}_${safeVer}.kdkwf.json`;
        const bodyStr = JSON.stringify(built.bundle, null, 2);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(bodyStr);
        return true;
      }
      sendJson(res, 200, built);
    } catch (err) {
      sendJson(res, err instanceof PolicyViolationError && err.code === 'workflow_version_not_found' ? 404 : 400, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_export_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/workflows/bundles/inspect') {
    const body = await readJsonBody(req, MAX_WORKFLOW_BUNDLE_REQUEST_BYTES);
    try {
      const bundle = body['bundle'] !== undefined ? body['bundle'] : body;
      const resolvePlacement = body['resolve_placement'] !== false;
      const inspected = await dispatcher.inspectWorkflowBundle(
        bundle as Parameters<KestrelDockDispatcher['inspectWorkflowBundle']>[0],
        { resolvePlacement },
      );
      sendJson(res, inspected.ok ? 200 : 422, inspected);
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_inspect_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/workflows/bundles/import') {
    const body = await readJsonBody(req, MAX_WORKFLOW_BUNDLE_REQUEST_BYTES);
    try {
      const bundle = body['bundle'];
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        throw new PolicyViolationError('invalid_workflow_bundle', 'bundle object is required');
      }
      const result = await dispatcher.installWorkflowBundle(
        bundle as Parameters<KestrelDockDispatcher['installWorkflowBundle']>[0],
        {
          dryRun: body['dry_run'] === true,
          installTools: body['install_tools'] !== false,
          overwriteTools: body['overwrite_tools'] === true,
          allowToolInstall: apiPrincipal ? apiPrincipal.platformWide : true,
          conflictPolicy: (typeof body['conflict_policy'] === 'string' ? body['conflict_policy'] : 'fail') as 'fail' | 'rename_id' | 'bump_version' | 'skip',
          overrideWorkflowId: typeof body['override_workflow_id'] === 'string' ? body['override_workflow_id'] : undefined,
          overrideVersion: typeof body['override_version'] === 'string' ? body['override_version'] : undefined,
          syncToNodes:
            body['sync_to_nodes'] === 'all_online'
              ? 'all_online'
              : Array.isArray(body['sync_to_nodes'])
                ? body['sync_to_nodes'].filter((n): n is string => typeof n === 'string')
                : undefined,
          tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
          actor: apiPrincipal?.clientId ?? 'web_api',
        },
      );
      sendJson(res, result.ok ? 201 : 422, result);
    } catch (err) {
      const status = err instanceof PolicyViolationError && err.code === 'workflow_version_conflict'
        ? 409
        : err instanceof PolicyViolationError && err.code === 'platform_operator_required'
          ? 403
          : 400;
      sendJson(res, status, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_import_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'GET' && /^\/api\/workflows\/[^/]+\/fleet-readiness$/.test(pathname)) {
    const workflowId = safeDecodePathSegment(pathname.split('/')[3] ?? '');
    const version = url.searchParams.get('version') ?? undefined;
    try {
      const report = await dispatcher.getWorkflowFleetReadiness(workflowId, {
        version,
        tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
      });
      sendJson(res, 200, report);
    } catch (err) {
      const status = err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 400;
      sendJson(res, status, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_fleet_readiness_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && /^\/api\/workflows\/[^/]+\/sync-tools$/.test(pathname)) {
    const workflowId = safeDecodePathSegment(pathname.split('/')[3] ?? '');
    const body = await readJsonBody(req);
    try {
      const result = await dispatcher.syncWorkflowToolsToNodes(workflowId, {
        version: typeof body['version'] === 'string' ? body['version'] : undefined,
        targetNodes: Array.isArray(body['target_nodes'])
          ? body['target_nodes'].filter((n): n is string => typeof n === 'string')
          : undefined,
        toolNames: Array.isArray(body['tool_names'])
          ? body['tool_names'].filter((t): t is string => typeof t === 'string')
          : undefined,
        overwrite: body['overwrite'] !== false,
        dryRun: body['dry_run'] === true,
        refreshCapabilities: body['refresh_capabilities'] !== false,
        allowToolSync: apiPrincipal ? apiPrincipal.platformWide : true,
        tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
        actor: apiPrincipal?.clientId ?? 'web_api',
      });
      sendJson(res, result.ok ? 200 : 422, result);
    } catch (err) {
      const status = err instanceof PolicyViolationError && err.code === 'platform_operator_required'
        ? 403
        : err instanceof PolicyViolationError && err.code === 'workflow_not_found'
          ? 404
          : 400;
      sendJson(res, status, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_tool_sync_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/workflows/tools/pull') {
    const body = await readJsonBody(req);
    try {
      const sourceNodeId = typeof body['source_node_id'] === 'string' ? body['source_node_id'] : '';
      const toolName = typeof body['tool_name'] === 'string' ? body['tool_name'] : '';
      const rawAttach =
        body['attach_to_workflow'] &&
        typeof body['attach_to_workflow'] === 'object' &&
        !Array.isArray(body['attach_to_workflow'])
          ? (body['attach_to_workflow'] as Record<string, unknown>)
          : null;
      const result = await dispatcher.pullCustomToolFromNode({
        sourceNodeId,
        toolName,
        overwriteLocal: body['overwrite_local'] !== false,
        dryRun: body['dry_run'] === true,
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
        allowToolPull: apiPrincipal ? apiPrincipal.platformWide : true,
        tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
        actor: apiPrincipal?.clientId ?? 'web_api',
      });
      sendJson(res, 200, result);
    } catch (err) {
      const status = err instanceof PolicyViolationError && err.code === 'platform_operator_required'
        ? 403
        : err instanceof PolicyViolationError && err.code === 'tool_already_exists'
          ? 409
          : 400;
      sendJson(res, status, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_tool_pull_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/workflows/validate') {
    const body = await readJsonBody(req);
    try {
      const def = body['definition'] !== undefined ? body['definition'] : body;
      const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
      const result = await dispatcher.validateWorkflowDefinition(def, {
        resolvePlacement: body['resolve_placement'] === true || url.searchParams.get('resolve_placement') === 'true',
        ...(tenantId !== undefined ? { tenantId } : {}),
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_validation_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wfCatalogDeleteMatch = pathname.match(/^\/api\/workflows\/([^/]+)$/);
  if (method === 'DELETE' && wfCatalogDeleteMatch?.[1]) {
    const workflowId = safeDecodePathSegment(wfCatalogDeleteMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const actor = apiPrincipal?.clientId ?? 'web_api';
    try {
      const out = dispatcher.deleteWorkflow(workflowId, {
        ...(tenantId !== undefined ? { tenantId } : {}),
        actor,
      });
      sendJson(res, 200, out);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? 'workflow_delete_failed';
      const statusCode = code === 'workflow_not_found' ? 404 : (code === 'workflow_runs_active' || code === 'workflow_referenced_by_subworkflow') ? 409 : 400;
      const extra = err as { runIds?: string[]; references?: string[] } | null;
      sendJson(res, statusCode, {
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
          ...(Array.isArray(extra?.runIds) ? { runIds: extra.runIds } : {}),
          ...(Array.isArray(extra?.references) ? { references: extra.references } : {}),
        },
      });
    }
    return true;
  }

  const wfDraftsMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/drafts$/);
  if (method === 'POST' && wfDraftsMatch?.[1]) {
    const body = await readJsonBody(req);
    const workflowId = safeDecodePathSegment(wfDraftsMatch[1]);
    const version = typeof body['version'] === 'string' ? body['version'] : '';
    const definition = body['definition'];
    try {
      if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
        throw new PolicyViolationError('invalid_workflow_definition', 'definition object is required');
      }
      const rec = dispatcher.createWorkflowDraft(
        { ...(definition as Record<string, unknown>), workflowId },
        version,
        {
          tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
          actor: apiPrincipal?.clientId ?? 'web_api',
        },
      );
      sendJson(res, 201, { version: rec });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'invalid_workflow_draft',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wfRollbackMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/rollback$/);
  if (method === 'POST' && wfRollbackMatch?.[1]) {
    const body = await readJsonBody(req);
    const workflowId = safeDecodePathSegment(wfRollbackMatch[1]);
    const version = typeof body['version'] === 'string' ? body['version'] : '';
    const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
    try {
      const rec = dispatcher.rollbackWorkflowVersion(workflowId, version, reason, {
        tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
        actor: apiPrincipal?.clientId ?? 'web_api',
      });
      sendJson(res, 200, { version: rec });
    } catch (err) {
      sendJson(res, 409, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_rollback_rejected',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wfRunsCreateMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/runs$/);
  if (method === 'POST' && wfRunsCreateMatch?.[1]) {
    const body = await readJsonBody(req);
    const workflowId = safeDecodePathSegment(wfRunsCreateMatch[1]);
    try {
      const run = await dispatcher.startWorkflowRun(workflowId, {
        version: typeof body['version'] === 'string' ? body['version'] : undefined,
        inputs:
          body['inputs'] && typeof body['inputs'] === 'object' && !Array.isArray(body['inputs'])
            ? (body['inputs'] as Record<string, unknown>)
            : {},
        tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
        workspace: typeof body['workspace'] === 'string' ? body['workspace'] : undefined,
        sessionId: typeof body['session_id'] === 'string' ? body['session_id'] : (typeof body['sessionId'] === 'string' ? body['sessionId'] : undefined),
        chatThreadId: typeof body['chat_thread_id'] === 'string' ? body['chat_thread_id'] : (typeof body['chatThreadId'] === 'string' ? body['chatThreadId'] : undefined),
      });
      sendJson(res, 202, { run });
    } catch (err) {
      const statusCode =
        err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 400;
      sendJson(res, statusCode, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'workflow_run_start_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wfVersionsMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions$/);
  if (method === 'GET' && wfVersionsMatch?.[1]) {
    const workflowId = safeDecodePathSegment(wfVersionsMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const versions = dispatcher.listWorkflowVersions(workflowId, tenantId);
    if (versions.length === 0) {
      sendJson(res, 404, { error: { code: 'workflow_not_found', message: `Workflow not found: ${workflowId}` } });
      return true;
    }
    sendJson(res, 200, {
      versions,
      events: dispatcher.getWorkflowCatalogEvents(workflowId, 100, 0),
    });
    return true;
  }

  const wfVersionActionMatch = pathname.match(
    /^\/api\/workflows\/([^/]+)\/versions\/([^/]+)\/(validate|publish|deprecate|archive)$/,
  );
  if (method === 'POST' && wfVersionActionMatch?.[1] && wfVersionActionMatch[2] && wfVersionActionMatch[3]) {
    const workflowId = safeDecodePathSegment(wfVersionActionMatch[1]);
    const version = safeDecodePathSegment(wfVersionActionMatch[2]);
    const action = wfVersionActionMatch[3];
    const body = await readJsonBody(req);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const actor = apiPrincipal?.clientId ?? 'web_api';
    try {
      if (action === 'validate') {
        sendJson(res, 200, dispatcher.validateWorkflowVersion(workflowId, version, { tenantId, actor }));
      } else if (action === 'publish') {
        sendJson(
          res,
          200,
          dispatcher.publishWorkflowVersion(workflowId, version, {
            allowBreakingUpgrade: body['allow_breaking_upgrade'] === true,
            tenantId,
            actor,
          }),
        );
      } else if (action === 'deprecate') {
        const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
        sendJson(res, 200, {
          version: dispatcher.deprecateWorkflowVersion(workflowId, version, reason, { tenantId, actor }),
        });
      } else {
        sendJson(res, 200, {
          version: dispatcher.archiveWorkflowVersion(workflowId, version, { tenantId, actor }),
        });
      }
    } catch (err) {
      const code = err instanceof PolicyViolationError ? err.code : 'workflow_version_action_failed';
      const statusCode =
        code === 'workflow_not_found' ? 404 :
        code === 'workflow_agent_binding_invalid' ? 422 : 409;
      const issues = Array.isArray((err as { issues?: unknown[] } | null)?.issues)
        ? (err as { issues: unknown[] }).issues
        : undefined;
      sendJson(res, statusCode, {
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
          ...(issues ? { issues } : {}),
        },
        ...(issues ? { issues } : {}),
      });
    }
    return true;
  }

  const wfVersionItemMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions\/([^/]+)$/);
  if (wfVersionItemMatch?.[1] && wfVersionItemMatch[2]) {
    const workflowId = safeDecodePathSegment(wfVersionItemMatch[1]);
    const version = safeDecodePathSegment(wfVersionItemMatch[2]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    if (method === 'GET') {
      const rec = dispatcher.getWorkflowVersion(workflowId, version, tenantId);
      if (!rec) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Workflow version not found' } });
      else sendJson(res, 200, { version: rec });
      return true;
    }
    if (method === 'DELETE') {
      try {
        const out = dispatcher.deleteWorkflowVersion(workflowId, version, {
          ...(tenantId !== undefined ? { tenantId } : {}),
          actor: apiPrincipal?.clientId ?? 'web_api',
        });
        sendJson(res, 200, out);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code ?? 'workflow_version_delete_failed';
        const statusCode =
          code === 'workflow_version_not_found' ? 404 :
          (code === 'workflow_version_active' || code === 'workflow_version_in_use_by_run' || code === 'workflow_version_in_use_by_workflow') ? 409 : 400;
        const extra = err as { runIds?: string[]; references?: string[] } | null;
        sendJson(res, statusCode, {
          error: {
            code,
            message: err instanceof Error ? err.message : String(err),
            ...(Array.isArray(extra?.runIds) ? { runIds: extra.runIds } : {}),
            ...(Array.isArray(extra?.references) ? { references: extra.references } : {}),
          },
        });
      }
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const def = body['definition'] !== undefined ? body['definition'] : body;
        const updated = dispatcher.updateWorkflowDraft(workflowId, version, def, {
          tenantId,
          actor: apiPrincipal?.clientId ?? 'web_api',
        });
        sendJson(res, 200, { version: updated });
      } catch (err) {
        const statusCode =
          err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 409;
        sendJson(res, statusCode, {
          error: {
            code: err instanceof PolicyViolationError ? err.code : 'workflow_draft_update_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/workflow-runs') {
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const workflowId = url.searchParams.get('workflow_id') || undefined;
    const status = url.searchParams.get('status') || undefined;
    const limit = Number(url.searchParams.get('limit') ?? 50);
    sendJson(res, 200, {
      runs: dispatcher.listWorkflowRuns({
        workflowId,
        status: status as Parameters<KestrelDockDispatcher['listWorkflowRuns']>[0] extends infer F
          ? F extends { status?: infer S } ? S : never
          : never,
        tenantId,
        limit: Number.isFinite(limit) ? limit : 50,
      }),
    });
    return true;
  }

  const wfRunEventsMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/events$/);
  if (method === 'GET' && wfRunEventsMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunEventsMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const page = dispatcher.getWorkflowRunEvents(
      runId,
      Number(url.searchParams.get('limit') ?? 100),
      Number(url.searchParams.get('after_id') ?? 0),
      tenantId,
    );
    if (!page) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
    else sendJson(res, 200, page);
    return true;
  }

  const wfRunArtifactsMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/artifacts$/);
  if (method === 'GET' && wfRunArtifactsMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunArtifactsMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    if (!dispatcher.getWorkflowRun(runId, tenantId)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
      return true;
    }
    sendJson(res, 200, { artifacts: dispatcher.listWorkflowRunArtifacts(runId, tenantId) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/workflow-approvals/pending') {
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const workflowId = url.searchParams.get('workflow_id') || undefined;
    const limit = Number(url.searchParams.get('limit') ?? 50);
    sendJson(res, 200, {
      approvals: dispatcher.listPendingWorkflowApprovals({
        workflowId,
        tenantId,
        limit: Number.isFinite(limit) ? limit : 50,
      }),
    });
    return true;
  }

  const wfRunBlackboardMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/blackboard$/);
  if (wfRunBlackboardMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunBlackboardMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    if (method === 'GET') {
      const blackboard = dispatcher.getWorkflowRunBlackboard(runId, tenantId);
      if (!blackboard) {
        sendJson(res, 404, { error: { code: 'workflow_run_not_found', message: `Workflow run not found: ${runId}` } });
      } else {
        sendJson(res, 200, { runId, blackboard });
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const expectedVersion = Number(body['expected_version'] ?? body['expectedVersion']);
      const entries =
        body['entries'] && typeof body['entries'] === 'object' && !Array.isArray(body['entries'])
          ? (body['entries'] as Record<string, unknown>)
          : null;
      if (!entries) {
        sendJson(res, 400, { error: { code: 'invalid_patch', message: 'entries object is required' } });
        return true;
      }
      const patchRes = dispatcher.patchWorkflowRunBlackboard(runId, {
        expectedVersion,
        entries,
        writerStageId: typeof body['writer_stage_id'] === 'string' ? body['writer_stage_id'] : 'web_api',
        tenantId,
      });
      if (!patchRes.ok) {
        const status =
          patchRes.code === 'not_found'
            ? 404
            : patchRes.code === 'cas_conflict'
              ? 409
              : patchRes.code === 'namespace_forbidden'
                ? 403
                : 400;
        sendJson(res, status, { error: { code: patchRes.code ?? 'patch_failed', message: patchRes.message }, blackboard: patchRes.blackboard });
      } else {
        sendJson(res, 200, { runId, blackboard: patchRes.blackboard });
      }
      return true;
    }
  }

  const wfRunCollabMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/collaboration$/);
  if (method === 'GET' && wfRunCollabMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunCollabMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const collaboration = dispatcher.getWorkflowRunCollaboration(runId, tenantId);
    if (!collaboration) {
      sendJson(res, 404, { error: { code: 'workflow_run_not_found', message: `Workflow run not found: ${runId}` } });
    } else {
      sendJson(res, 200, collaboration);
    }
    return true;
  }

  const wfStageApprovalCtxMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/stages\/([^/]+)\/approval-context$/);
  if (method === 'GET' && wfStageApprovalCtxMatch?.[1] && wfStageApprovalCtxMatch?.[2]) {
    const runId = safeDecodePathSegment(wfStageApprovalCtxMatch[1]);
    const stageId = safeDecodePathSegment(wfStageApprovalCtxMatch[2]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const approval = dispatcher.getWorkflowApprovalContext(runId, stageId, tenantId);
    if (!approval) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Approval context not found for ${runId}/${stageId}` } });
    } else {
      sendJson(res, 200, { approval });
    }
    return true;
  }

  const wfStageApproveMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/stages\/([^/]+)\/approve$/);
  if (method === 'POST' && wfStageApproveMatch?.[1] && wfStageApproveMatch[2]) {
    const runId = safeDecodePathSegment(wfStageApproveMatch[1]);
    const stageId = safeDecodePathSegment(wfStageApproveMatch[2]);
    const body = await readJsonBody(req);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    try {
      const decisionStatus = body['status'] === 'rejected' ? 'rejected' : 'approved';
      const approverId =
        typeof body['approver_id'] === 'string' && body['approver_id'].trim()
          ? body['approver_id'].trim()
          : (apiPrincipal?.clientId ?? 'operator');
      const run = dispatcher.approveWorkflowStage(
        runId,
        stageId,
        {
          status: decisionStatus,
          approverId,
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
          ...(body['decisions'] && typeof body['decisions'] === 'object' && !Array.isArray(body['decisions'])
            ? { decisions: body['decisions'] as Record<string, unknown> }
            : {}),
          ...(Array.isArray(body['redo_stages'])
            ? { redoStages: body['redo_stages'].filter((x): x is string => typeof x === 'string') }
            : {}),
          ...(body['input_overrides'] && typeof body['input_overrides'] === 'object' && !Array.isArray(body['input_overrides'])
            ? { inputOverrides: body['input_overrides'] as Record<string, unknown> }
            : {}),
        },
        { tenantId },
      );
      if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
      else sendJson(res, 200, { run });
    } catch (err) {
      sendJson(res, 409, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'approval_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wfRunActionMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/(wait|resume|cancel)$/);
  if (method === 'POST' && wfRunActionMatch?.[1] && wfRunActionMatch[2]) {
    const runId = safeDecodePathSegment(wfRunActionMatch[1]);
    const action = wfRunActionMatch[2];
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    if (action === 'wait') {
      const run = await dispatcher.waitForWorkflowRun(
        runId,
        Number(url.searchParams.get('timeout_seconds') ?? 25),
        tenantId,
      );
      if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
      else sendJson(res, 200, { run });
      return true;
    }
    if (action === 'resume') {
      try {
        const run = dispatcher.resumeWorkflowRun(runId, { tenantId });
        if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
        else sendJson(res, 202, { run });
      } catch (err) {
        sendJson(res, 409, {
          error: {
            code: err instanceof PolicyViolationError ? err.code : 'workflow_not_resumable',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    const run = await dispatcher.cancelWorkflowRun(runId, tenantId);
    if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
    else sendJson(res, 200, { run });
    return true;
  }

  const wfRunMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)$/);
  if (method === 'DELETE' && wfRunMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    try {
      const out = dispatcher.deleteWorkflowRun(runId, {
        ...(tenantId !== undefined ? { tenantId } : {}),
        actor: apiPrincipal?.clientId ?? 'web_api',
      });
      sendJson(res, 200, out);
    } catch (err) {
      const code = err instanceof PolicyViolationError ? err.code : 'workflow_run_delete_failed';
      const statusCode = code === 'workflow_run_not_found' ? 404 : code === 'workflow_run_active' ? 409 : 400;
      sendJson(res, statusCode, {
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }
  if (method === 'GET' && wfRunMatch?.[1]) {
    const runId = safeDecodePathSegment(wfRunMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const run = dispatcher.getWorkflowRun(runId, tenantId);
    if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
    else sendJson(res, 200, { run });
    return true;
  }

  const wfArtifactLineageMatch = pathname.match(/^\/api\/workflow-artifacts\/([^/]+)\/lineage$/);
  if (method === 'GET' && wfArtifactLineageMatch?.[1]) {
    const artifactId = safeDecodePathSegment(wfArtifactLineageMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const lineage = dispatcher.traceWorkflowArtifactLineage(artifactId, tenantId);
    if (!lineage) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow artifact not found: ${artifactId}` } });
    else sendJson(res, 200, { lineage });
    return true;
  }

  return false;
}
