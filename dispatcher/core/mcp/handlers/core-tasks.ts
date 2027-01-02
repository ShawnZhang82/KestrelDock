import { createArtifactDownloadToken } from '../../artifact-download-token.js';
import type { KestrelDockDispatcher } from '../../dispatcher.js';
import { bootstrapVpsNode, type VpsBootstrapAuthMode } from '../../node-bootstrap.js';
import { parseFederatedRunId } from '../../node-federation.js';
import { executeNodeOpsShell, type NodeOpsShellChannel } from '../../node-ops-shell.js';
import { PolicyViolationError } from '../../policy.js';
import { splitRoleDefinition } from '../../role-layers.js';
import { RunAssetRegistry } from '../../run-asset-registry.js';
import { getAuditTenantId, isPrivilegedArtifactPrincipal } from '../../tenant-scope.js';
import type { TaskStatus } from '../../types.js';
import {
  assertMcpTaskAccess,
  compactListNodesResult,
  compactTaskView,
  errorResult,
  getMcpTenantFilter,
  jsonText,
  type McpHandlerContext,
  type McpToolCallResult,
} from '../context.js';

export async function handleCoreTaskTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
): Promise<McpToolCallResult | null> {
  const { dispatcher, options, editionProfile } = ctx;
  switch (toolName) {
    case 'list_roles': {
      const groupFilter =
        typeof args['group'] === 'string' && args['group'].trim()
          ? args['group'].trim()
          : undefined;
      const includeDisabled = args['include_disabled'] === true;
      const groups = dispatcher.registry
        .listGroups()
        .filter((g) => (!groupFilter || g.id === groupFilter) && (includeDisabled || g.enabled))
        .map((g) => ({
          id: g.id,
          title: g.title,
          description: g.description,
          enabled: g.enabled,
          source: g.source,
          roles: dispatcher.registry
            .listAll({ group: g.id, enabledOnly: !includeDisabled })
            .filter((r) => !options.readOnly || (r.write_access !== 'isolated_worktree' && (r.write_access !== 'workspace_direct' || r.adapter === 'tool_worker')))
            .map((r) => {
              const layers = splitRoleDefinition(r, dispatcher.config.capabilityBindings, editionProfile);
              return {
                id: r.id,
                name: r.name,
                description: r.description,
                enabled: r.enabled && r.groupEnabled,
                adapter: r.adapter,
                worker_id: r.worker_id ?? null,
                // Legacy declaration retained for existing clients; it is not proof of runtime readiness.
                capability: r.capability,
                write_access: r.write_access,
                data_policy: r.data_policy,
                tools: r.tools,
                mcp_tools: r.mcp_tools,
                execution_policy: {
                  sandbox_profile: layers.policy.sandbox_profile,
                  permission_tier: layers.policy.permission_tier ?? 'read',
                  write_access: layers.policy.write_access,
                  data_policy: layers.policy.data_policy,
                  tool_allowlist: layers.policy.tools,
                  mcp_tool_allowlist: layers.policy.mcp_tools,
                  max_retries: layers.policy.max_retries,
                  max_concurrent_tasks: layers.policy.max_concurrent_tasks ?? null,
                  timeout_seconds: layers.policy.timeout_seconds,
                  max_turns: layers.policy.max_turns,
                },
                inference_binding: {
                  mode: layers.inference.mode,
                  capability: layers.inference.capability,
                  ...(layers.inference.backend ? { backend: layers.inference.backend } : {}),
                  ...(layers.inference.model_id ? { model_id: layers.inference.model_id } : {}),
                  ...(layers.inference.quant ? { quant: layers.inference.quant } : {}),
                  ...(layers.inference.reasoning_mode ? { reasoning_mode: layers.inference.reasoning_mode } : {}),
                  ...(layers.inference.thinking_budget !== undefined
                    ? { thinking_budget: layers.inference.thinking_budget } : {}),
                  ...(layers.inference.max_context_tokens !== undefined
                    ? { max_context_tokens: layers.inference.max_context_tokens } : {}),
                  ...(layers.inference.max_output_tokens !== undefined
                    ? { max_output_tokens: layers.inference.max_output_tokens } : {}),
                  multi_turn_tool_loop: layers.inference.multiTurnToolLoop,
                },
              };
            }),
        }));
      return jsonText({ groups, read_only: Boolean(options.readOnly) });
    }

    case 'list_nodes': {
      const forceRefresh = args['refresh'] === true;
      const verbose =
        typeof args['verbose'] === 'boolean'
          ? args['verbose']
          : Boolean(dispatcher.config.security.mcpVerboseDefault);
      const res = await dispatcher.listNodes({ forceRefresh });
      return jsonText(verbose ? res : compactListNodesResult(res as unknown as Record<string, unknown>));
    }

    case 'manage_project': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      const action = typeof args['action'] === 'string' ? args['action'].trim() : 'list';
      const mutatingActions = new Set(['create', 'attach', 'promote', 'archive', 'delete']);
      if (options.readOnly && mutatingActions.has(action)) {
        return errorResult(
          'readonly_endpoint_violation',
          `Project action '${action}' is blocked on read-only endpoints`,
        );
      }
      const allowed = options.allowedWorkspaces ?? dispatcher.config.security.allowedWorkspaces;
      switch (action) {
        case 'list': {
          const projects = dispatcher.projectManager.listProjects({
            includeArchived: args['include_archived'] === true,
            nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
            tenantId,
          });
          return jsonText({
            ...(tenantId === undefined ? { projects_dir: dispatcher.projectManager.projectsDir } : {}),
            count: projects.length,
            projects,
          });
        }
        case 'get': {
          const id = typeof args['id'] === 'string' ? args['id'] : '';
          if (!id) return errorResult('invalid_request', 'manage_project get requires "id"');
          const proj = dispatcher.projectManager.getProject(id, { tenantId });
          if (!proj) return errorResult('project_not_found', `Project not found: ${id}`);
          return jsonText(proj);
        }
        case 'create': {
          const title = typeof args['title'] === 'string' ? args['title'] : '';
          const proj = await dispatcher.projectManager.createProject({
            id: typeof args['id'] === 'string' ? args['id'] : undefined,
            title,
            description: typeof args['description'] === 'string' ? args['description'] : undefined,
            path: typeof args['path'] === 'string' ? args['path'] : undefined,
            nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
            gitInit: args['git_init'] === true,
            allowedWorkspaces: allowed,
            tenantId,
          });
          return jsonText({ created: true, project: proj });
        }
        case 'attach': {
          const dirPath = typeof args['path'] === 'string' ? args['path'] : '';
          const proj = await dispatcher.projectManager.attachProject({
            id: typeof args['id'] === 'string' ? args['id'] : undefined,
            title: typeof args['title'] === 'string' ? args['title'] : undefined,
            path: dirPath,
            description: typeof args['description'] === 'string' ? args['description'] : undefined,
            nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
            allowedWorkspaces: allowed,
            tenantId,
          });
          return jsonText({ attached: true, project: proj });
        }
        case 'promote': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          if (!runId) return errorResult('invalid_request', 'manage_project promote requires "run_id"');
          const task = await dispatcher.getTaskAsync(runId, options.auditContext);
          try { assertMcpTaskAccess(task, options.auditContext); }
          catch { return errorResult('not_found', 'Task not found: ' + runId); }
          const res = await dispatcher.projectManager.promoteRunToProject({
            runId,
            projectId: typeof args['id'] === 'string' ? args['id'] : undefined,
            title: typeof args['title'] === 'string' ? args['title'] : undefined,
            path: typeof args['path'] === 'string' ? args['path'] : undefined,
            stateStore: dispatcher.stateStore,
            allowedWorkspaces: allowed,
            tenantId,
          });
          return jsonText(res);
        }
        case 'archive': {
          const id = typeof args['id'] === 'string' ? args['id'] : '';
          if (!id) return errorResult('invalid_request', 'manage_project archive requires "id"');
          const proj = await dispatcher.projectManager.archiveProject(id, true, { tenantId });
          return jsonText({ archived: true, project: proj });
        }
        case 'delete': {
          const id = typeof args['id'] === 'string' ? args['id'] : '';
          if (!id) return errorResult('invalid_request', 'manage_project delete requires "id"');
          const res = await dispatcher.projectManager.deleteProject(id, {
            deleteFiles: args['delete_files'] === true,
            tenantId,
          });
          return jsonText(res);
        }
        default:
          return errorResult('invalid_request', `Unknown manage_project action: '${action}'`);
      }
    }

    case 'run_node_shell': {
      const rawChannel = typeof args['channel'] === 'string' ? args['channel'].trim() : 'agent';
      if (rawChannel !== 'agent' && rawChannel !== 'ssh' && rawChannel !== 'auto') {
        return errorResult('invalid_request', `Invalid channel '${rawChannel}': expected "agent", "ssh", or "auto"`);
      }
      const res = await executeNodeOpsShell(dispatcher, {
        targetNode: typeof args['target_node'] === 'string' ? args['target_node'] : '',
        command: typeof args['command'] === 'string' ? args['command'] : '',
        reason: typeof args['reason'] === 'string' ? args['reason'] : '',
        channel: rawChannel as NodeOpsShellChannel,
        timeoutSeconds: typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : undefined,
        waitSeconds: typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : undefined,
        subdir: typeof args['subdir'] === 'string' ? args['subdir'] : undefined,
        stdin: typeof args['stdin'] === 'string' ? args['stdin'] : undefined,
        readOnly: options.readOnly,
        allowedWorkspaces: options.allowedWorkspaces,
        auditContext: options.auditContext ?? { initiator: 'mcp_client' },
        inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
      });
      return jsonText(res);
    }

    case 'bootstrap_vps_node': {
      const authMode = args['auth_mode'];
      if (authMode !== 'key' && authMode !== 'password') {
        return errorResult('invalid_request', 'auth_mode must be "key" or "password"');
      }
      const res = await bootstrapVpsNode(dispatcher, {
        nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : '',
        host: typeof args['host'] === 'string' ? args['host'] : '',
        port: typeof args['port'] === 'number' ? args['port'] : undefined,
        username: typeof args['username'] === 'string' ? args['username'] : undefined,
        authMode: authMode as VpsBootstrapAuthMode,
        password: typeof args['password'] === 'string' ? args['password'] : undefined,
        identityFile: typeof args['identity_file'] === 'string' ? args['identity_file'] : undefined,
        tailscaleAuthKey: typeof args['tailscale_auth_key'] === 'string' ? args['tailscale_auth_key'] : undefined,
        hubTailscaleIp: typeof args['hub_tailscale_ip'] === 'string' ? args['hub_tailscale_ip'] : undefined,
        allowWorkspace: typeof args['allow_workspace'] === 'string' ? args['allow_workspace'] : undefined,
        tags: Array.isArray(args['tags']) ? args['tags'].filter((t): t is string => typeof t === 'string') : undefined,
        disablePasswordAuth: args['disable_password_auth'] === true,
        dryRun: args['dry_run'] === true,
        reason: typeof args['reason'] === 'string' ? args['reason'] : '',
        readOnly: options.readOnly,
        auditContext: options.auditContext ?? { initiator: 'mcp_client' },
      });
      if (res['ok'] === false) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
        };
      }
      return jsonText(res);
    }

    case 'dispatch_task': {
      const verbose =
        typeof args['verbose'] === 'boolean'
          ? args['verbose']
          : Boolean(dispatcher.config.security.mcpVerboseDefault);
      const dispatchArgs = { ...args };
      delete dispatchArgs['verbose'];
      const remoteTargetId = typeof dispatchArgs['remote_target_agent_id'] === 'string' ? dispatchArgs['remote_target_agent_id'].trim() : '';
      if (remoteTargetId) {
        if (options.readOnly) return errorResult('read_only_forbidden', 'Remote Agent invocation is blocked on read-only gateway');
        const entry = dispatcher.agentRegistry.getAgent(remoteTargetId);
        if (!entry || entry.effective_enabled === false || (entry.federation_exposure ?? 'off') !== 'callable') {
          return errorResult('remote_agent_not_callable', `Agent '${remoteTargetId}' is not enabled with federation_exposure='callable' on this node`);
        }
        const allowedCallers = entry.federation_allowed_callers;
        if (Array.isArray(allowedCallers) && allowedCallers.length > 0) {
          // P51.1: Authorize caller allowlist exclusively against the cryptographically verified origin node ID,
          // never against raw unauthenticated forwarding headers (X-KestrelDock-Via / X-KestrelDock-Origin-Node-Id).
          const callerNode = options.auditContext?.trustedOriginNodeId ?? '';
          if (!callerNode || !allowedCallers.includes(callerNode)) {
            return errorResult('remote_agent_caller_forbidden', `Caller node '${callerNode || 'unknown'}' is not in this Agent's federation_allowed_callers`);
          }
        }
        const maxConc = entry.federation_max_concurrent ?? 0;
        let slotToken = '';
        if (maxConc > 0) {
          const slot = dispatcher.acquireRemoteAgentSlot(entry.id, maxConc);
          if (!slot.ok) {
            return errorResult('remote_agent_busy', `Agent '${remoteTargetId}' has reached max concurrent cross-node calls (${maxConc})`);
          }
          slotToken = slot.slotToken;
        }
        const cleanInputs = dispatchArgs['inputs'] && typeof dispatchArgs['inputs'] === 'object' && !Array.isArray(dispatchArgs['inputs'])
          ? { ...dispatchArgs['inputs'] } as Record<string, unknown>
          : undefined;
        if (cleanInputs) delete cleanInputs['workspace'];
        const localReq: Record<string, unknown> = {
          role: entry.role,
          agent_id: entry.id,
          task: dispatchArgs['task'],
          wait_seconds: typeof dispatchArgs['wait_seconds'] === 'number' ? dispatchArgs['wait_seconds'] : 0,
        };
        if (cleanInputs && Object.keys(cleanInputs).length > 0) localReq['inputs'] = cleanInputs;
        let view: Awaited<ReturnType<typeof dispatcher.dispatchTask>> | null = null;
        try {
          view = await dispatcher.dispatchTask(localReq, {
            readOnlyMode: false,
            allowedWorkspaces: options.allowedWorkspaces,
            inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
            auditContext: {
              ...(options.auditContext ?? { initiator: 'remote_mcp' }),
              initiator: 'remote_mcp',
            },
          });
        } finally {
          if (maxConc > 0) {
            dispatcher.commitRemoteAgentSlot(entry.id, slotToken, view?.run_id ?? null, view?.status ?? null);
          }
        }
        return jsonText(verbose ? view : compactTaskView(view as unknown as Record<string, unknown>));
      }
      const view = await dispatcher.dispatchTask(dispatchArgs, {
        readOnlyMode: options.readOnly,
        allowedWorkspaces: options.allowedWorkspaces,
        auditContext: options.auditContext ?? { initiator: 'mcp_client' },
        inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
      });
      return jsonText(verbose ? view : compactTaskView(view as unknown as Record<string, unknown>));
    }

    case 'dispatch_batch': {
      const tasks = args['tasks'];
      const batchId =
        typeof args['batch_id'] === 'string' ? args['batch_id'] : undefined;
      const res = await dispatcher.dispatchBatch(tasks as unknown[], batchId, {
        readOnlyMode: options.readOnly,
        allowedWorkspaces: options.allowedWorkspaces,
        auditContext: options.auditContext ?? { initiator: 'mcp_client' },
        inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
      });
      return jsonText(res);
    }

    case 'wait_for_tasks': {
      const runIds = Array.isArray(args['run_ids'])
        ? args['run_ids'].filter((x): x is string => typeof x === 'string')
        : [];
      if (runIds.length === 0) {
        return errorResult('invalid_request', 'run_ids must be a non-empty string array');
      }
      const mode = args['mode'] === 'any' ? 'any' : 'all';
      const timeoutSeconds =
        typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 25;
      for (const runId of runIds) {
        if (!parseFederatedRunId(runId)) {
          const task = dispatcher.getTask(runId);
          try { assertMcpTaskAccess(task, options.auditContext); }
          catch { return errorResult('not_found', 'One or more tasks were not found'); }
        }
      }
      let res: Awaited<ReturnType<KestrelDockDispatcher['waitForTasks']>>;
      try {
        res = await dispatcher.waitForTasks(runIds, mode, timeoutSeconds, options.auditContext);
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'not_found') {
          return errorResult('not_found', 'One or more tasks were not found');
        }
        throw err;
      }
      const seenIds = new Set<string>();
      for (const task of res.tasks) {
        try { assertMcpTaskAccess(task, options.auditContext); }
        catch { return errorResult('not_found', 'One or more tasks were not found'); }
        seenIds.add(task.run_id);
      }
      for (const runId of runIds) {
        if (!seenIds.has(runId)) {
          return errorResult('not_found', 'One or more tasks were not found');
        }
      }
      return jsonText(res);
    }

    case 'get_task': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      if (!runId) return errorResult('invalid_request', 'Missing run_id');
      const verbose =
        typeof args['verbose'] === 'boolean'
          ? args['verbose']
          : Boolean(dispatcher.config.security.mcpVerboseDefault);
      const task = await dispatcher.getTaskAsync(runId, options.auditContext);
      if (!task) return errorResult('not_found', 'Task not found: ' + runId);
      try { assertMcpTaskAccess(task, options.auditContext); }
      catch { return errorResult('not_found', 'Task not found: ' + runId); }
      return jsonText(verbose ? task : compactTaskView(task as unknown as Record<string, unknown>));
    }

    case 'get_task_events': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      if (!runId) return errorResult('invalid_request', 'Missing run_id');
      const page = await dispatcher.getTaskEvents(
        runId,
        typeof args['limit'] === 'number' ? args['limit'] : 100,
        typeof args['after_id'] === 'number' ? args['after_id'] : 0,
        options.auditContext,
      );
      if (!page) return errorResult('not_found', 'Task not found: ' + runId);
      try { assertMcpTaskAccess(page, options.auditContext); }
      catch { return errorResult('not_found', 'Task not found: ' + runId); }
      return jsonText(page);
    }

    case 'list_agent_directory': {
      const dir = dispatcher.getLocalFederationAgentDirectory();
      const ifDigest = typeof args['if_digest'] === 'string' ? args['if_digest'] : '';
      if (ifDigest && ifDigest === dir.digest) {
        return jsonText({ schemaVersion: 1, nodeId: dir.nodeId, notModified: true, digest: dir.digest, entries: [] });
      }
      return jsonText({ ...dir, notModified: false });
    }

    case 'get_node_capability_snapshot': {
      const nodeId = args['node_id'];
      if (nodeId !== undefined && (typeof nodeId !== 'string' || nodeId.trim().length === 0 || nodeId.length > 128)) {
        return errorResult('invalid_capability_query', 'Invalid node_id');
      }
      try {
        return jsonText(await dispatcher.queryNodeCapabilitySnapshot(nodeId as string | undefined));
      } catch {
        return errorResult('capability_snapshot_unavailable', 'Capability snapshot is unavailable');
      }
    }

    case 'match_node_capability_candidates': {
      const requirementSet = args['requirement_set'];
      if (!requirementSet || typeof requirementSet !== 'object' || Array.isArray(requirementSet)) {
        return errorResult('invalid_capability_match', 'Missing or invalid requirement_set');
      }
      const limit = args['limit'] === undefined ? 25 : args['limit'];
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
        return errorResult('invalid_capability_match', 'Invalid candidate limit');
      }
      try {
        const result = await dispatcher.previewNodeCapabilityMatch(requirementSet, limit);
        if (result.validationStatus !== 'valid') return errorResult('invalid_capability_match', result.reasonCode ?? 'Invalid capability requirements');
        return jsonText(result);
      } catch {
        return errorResult('capability_match_unavailable', 'Capability match preview is unavailable');
      }
    }

    case 'list_federated_node_capability_snapshots': {
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 25;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
        return errorResult('invalid_capability_query', 'Invalid limit');
      }
      try {
        return jsonText(await dispatcher.listFederatedNodeCapabilitySnapshots(limit));
      } catch {
        return errorResult('federated_capability_query_unavailable', 'Federated capability query is unavailable');
      }
    }

    case 'list_tasks': {
      const tenantFilter = isPrivilegedArtifactPrincipal(options.auditContext)
        ? undefined
        : getMcpTenantFilter(options.auditContext);
      const tasks = dispatcher.listTasks({
        batchId: typeof args['batch_id'] === 'string' ? args['batch_id'] : undefined,
        role: typeof args['role'] === 'string' ? args['role'] : undefined,
        status: typeof args['status'] === 'string' ? (args['status'] as TaskStatus) : undefined,
        ...(tenantFilter !== undefined ? { tenantId: tenantFilter } : {}),
        limit: typeof args['limit'] === 'number' ? args['limit'] : undefined,
      }).filter((task) => {
        if (isPrivilegedArtifactPrincipal(options.auditContext)) return true;
        return getAuditTenantId(task.audit_context) === getMcpTenantFilter(options.auditContext);
      });
      return jsonText({ tasks });
    }

    case 'cancel_task': {
      if (options.readOnly) {
        return errorResult('readonly_endpoint_violation', 'Cancelling tasks is blocked on read-only endpoints');
      }
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      if (!runId) return errorResult('invalid_request', 'Missing run_id');
      const task = await dispatcher.getTaskAsync(runId, options.auditContext);
      try { assertMcpTaskAccess(task, options.auditContext); }
      catch { return errorResult('not_found', 'Task not found: ' + runId); }
      const res = await dispatcher.cancelTask(runId, options.auditContext);
      if (!res) return errorResult('not_found', `Task not found: ${runId}`);
      return jsonText(res);
    }

    case 'create_artifact_download_link': {
      if (!options.artifactSigningSecret) {
        return errorResult('download_link_unavailable', 'Download links are available only through an initialized authenticated Gateway.');
      }
      const runId = typeof args['run_id'] === 'string' ? args['run_id'].trim() : '';
      const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
      const ttlSeconds = typeof args['ttl_seconds'] === 'number' ? args['ttl_seconds'] : 900;
      if (!runId || !name || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 1800) {
        return errorResult('invalid_request', 'run_id, name and ttl_seconds (30–1800) are required.');
      }

      const federated = parseFederatedRunId(runId);
      const nodeId = federated?.nodeId ?? dispatcher.nodeFederation.localNodeId;
      const targetRunId = federated?.remoteRunId ?? runId;
      const listing = federated
        ? await dispatcher.nodeFederation.callRemoteMcpTool<ReturnType<RunAssetRegistry['list']>>(
          nodeId, 'assets_list', { run_id: targetRunId, kind: 'artifact', limit: 1000, offset: 0 },
          { auditContext: options.auditContext },
        )
        : new RunAssetRegistry(dispatcher.stateStore).list({
          runId: targetRunId, tenantId: getMcpTenantFilter(options.auditContext), kind: 'artifact', limit: 1000,
        });
      const matches = listing.items.filter((asset) => asset.kind === 'artifact' && asset.name === name);
      if (matches.length !== 1 || matches[0]!.state !== 'available') {
        return errorResult('artifact_not_found', 'A unique, available registered artifact with this name was not found.');
      }
      const asset = matches[0]!;
      const verification = federated
        ? await dispatcher.nodeFederation.callRemoteMcpTool<ReturnType<RunAssetRegistry['verify']>>(
          nodeId, 'assets_verify', { run_id: targetRunId, kind: 'artifact', limit: 1000, offset: 0 },
          { auditContext: options.auditContext },
        )
        : new RunAssetRegistry(dispatcher.stateStore).verify({
          runId: targetRunId,
          tenantId: getMcpTenantFilter(options.auditContext),
          kind: 'artifact',
          limit: 1000,
          offset: 0,
        });
      const verified = verification.items.find((item) => item.assetId === asset.assetId);
      if (!verified || (verified.state !== 'match' && verified.state !== 'hashed') || !verified.actualSha256) {
        return errorResult('artifact_integrity_failed', 'The registered artifact could not pass SHA-256 verification.');
      }

      const token = createArtifactDownloadToken({
        nodeId,
        runId: targetRunId,
        artifactName: name,
        sha256: verified.actualSha256,
      }, options.artifactSigningSecret, { ttlSeconds });
      const downloadPath = '/dl/' + token;
      const downloadUrl = options.downloadBaseUrl
        ? new URL(downloadPath, options.downloadBaseUrl).toString()
        : null;
      return jsonText({
        node_id: nodeId,
        run_id: targetRunId,
        artifact_name: name,
        sha256: verified.actualSha256,
        size_bytes: verified.sizeBytes,
        mime_type: asset.mimeType,
        expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
        expires_in_seconds: ttlSeconds,
        download_path: downloadPath,
        download_url: downloadUrl,
        url_note: downloadUrl ? undefined : 'Append download_path to this node Gateway public URL.',
      });
    }

    case 'get_artifact': {
      const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
      const name = typeof args['name'] === 'string' ? args['name'] : '';
      if (!runId || !name) {
        return errorResult('invalid_request', 'Both run_id and name are required');
      }
      const offset = typeof args['offset'] === 'number' ? args['offset'] : 0;
      const maxBytes = typeof args['max_bytes'] === 'number' ? args['max_bytes'] : undefined;
      const task = await dispatcher.getTaskAsync(runId, options.auditContext);
      try { assertMcpTaskAccess(task, options.auditContext); }
      catch { return errorResult('not_found', 'Artifact not found'); }
      const chunk = await dispatcher.getArtifact(runId, name, offset, maxBytes, options.auditContext);
      return jsonText(chunk);
    }

    default:
      return null;
  }
}
