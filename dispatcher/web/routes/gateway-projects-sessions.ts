import fs from 'node:fs';
import path from 'node:path';
import { detectDeviceInfo } from '../../core/device-identity.js';
import { loadProjectExtensions, scaffoldProjectExtensions, type ProjectExtensionsSummary } from '../../core/project-extensions.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../../core/policy.js';
import { GatewayAuthStore } from '../../core/remote-server.js';
import { SessionDeletionError } from '../../core/session-deletion-service.js';
import { redactSensitiveText } from '../../core/secret-hygiene.js';
import { readJsonBody, safeDecodePathSegment, sendJson, type WebRouteContext } from '../http.js';

export async function handleGatewayProjectsSessionsRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher } = ctx;

  // ---- Remote Gateway & Multi-Node Federation APIs ----

  if (method === 'GET' && pathname === '/api/gateway') {
    const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    const cfg = authStore.ensureInitialized();
    sendJson(res, 200, {
      node_id: cfg.node_id,
      device: detectDeviceInfo(),
      config_path: authStore.configPath,
      public_url: cfg.public_url ?? null,
      allowed_workspaces:
        dispatcher.config.security.allowedWorkspaces.length > 0
          ? dispatcher.config.security.allowedWorkspaces
          : (cfg.allowed_workspaces ?? [dispatcher.config.projectRoot]),
      active_pairing_codes: (cfg.pairing_codes ?? []).filter(
        (p) => !p.used && Date.parse(p.expires_at) > Date.now(),
      ).length,
      active_sessions: (cfg.issued_tokens ?? []).filter(
        (t) =>
          Date.parse(t.expires_at) > Date.now() ||
          (Boolean(t.refresh_hash) &&
            Date.parse(t.refresh_expires_at ?? t.expires_at) > Date.now()),
      ).length,
      oauth_clients: authStore.listOAuthClients(),
      has_master_token: Boolean(cfg.master_token),
    });
    return true;
  }

  if (pathname === '/api/gateway/clients') {
    const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    if (method === 'GET') {
      sendJson(res, 200, { clients: authStore.listOAuthClients() });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const created = authStore.createOAuthClient({
        name: typeof body['name'] === 'string' ? body['name'] : 'gemini-web',
        readOnly: Boolean(body['read_only']),
      });
      sendJson(res, 201, created);
      return true;
    }
  }

  const clientDelMatch = pathname.match(/^\/api\/gateway\/clients\/([^/]+)$/);
  if (method === 'DELETE' && clientDelMatch?.[1]) {
    const clientId = safeDecodePathSegment(clientDelMatch[1]);
    const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    const revoked = authStore.revokeOAuthClient(clientId);
    sendJson(res, revoked ? 200 : 404, { revoked, client_id: clientId });
    return true;
  }

  if (method === 'POST' && pathname === '/api/gateway/pair') {
    const body = await readJsonBody(req);
    const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    const issued = authStore.createPairingCode({
      readOnly: Boolean(body['read_only']),
      ttlSeconds: typeof body['ttl_seconds'] === 'number' ? body['ttl_seconds'] : 120,
    });
    sendJson(res, 200, issued);
    return true;
  }

  if (method === 'POST' && pathname === '/api/gateway/rotate-token') {
    const authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    const rotated = authStore.rotateMasterToken();
    sendJson(res, 200, rotated);
    return true;
  }

  if (pathname === '/api/projects') {
    if (method === 'GET') {
      const includeArchived =
        url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
      sendJson(res, 200, {
        ...(apiPrincipal?.platformWide ? {
          config_path: dispatcher.projectManager.configPath,
          projects_dir: dispatcher.projectManager.projectsDir,
          allowed_workspaces: dispatcher.config.security.allowedWorkspaces,
        } : {}),
        local_node_id: dispatcher.nodeFederation.localNodeId,
        projects: dispatcher.projectManager.listProjects({
          includeArchived,
          tenantId: apiPrincipal?.tenantId,
        }),
      });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const action = typeof body['action'] === 'string' ? body['action'] : 'create';
        const allowed = dispatcher.config.security.allowedWorkspaces;
        const rawPath = typeof body['path'] === 'string' ? body['path'].trim() : '';
        const nodeId = typeof body['node_id'] === 'string' && body['node_id'].trim() ? body['node_id'].trim() : undefined;
        const isLocalTarget = !nodeId || nodeId === 'local' || nodeId === dispatcher.nodeFederation.localNodeId;
        const expandedLocalPath =
          rawPath
            ? rawPath.startsWith('~/')
              ? path.join(process.env['HOME'] ?? '', rawPath.slice(2))
              : path.resolve(rawPath)
            : '';
        // BUG-127: Enforce workspace allowlist BEFORE probing fs.existsSync/statSync to prevent existence oracle.
        if (isLocalTarget && expandedLocalPath && allowed.length > 0) {
          assertWorkspaceAllowed(expandedLocalPath, allowed);
        }
        const shouldAttach =
          action === 'attach' ||
          (action === 'add' &&
            isLocalTarget &&
            Boolean(expandedLocalPath) &&
            fs.existsSync(expandedLocalPath) &&
            fs.statSync(expandedLocalPath).isDirectory());

        if (shouldAttach) {
          const attached = await dispatcher.projectManager.attachProject({
            id: typeof body['id'] === 'string' && body['id'].trim() ? body['id'].trim() : undefined,
            title: typeof body['title'] === 'string' && body['title'].trim() ? body['title'].trim() : undefined,
            path: rawPath,
            description: typeof body['description'] === 'string' ? body['description'] : undefined,
            nodeId,
            allowedWorkspaces: allowed,
            tenantId: apiPrincipal?.tenantId,
          });
          sendJson(res, 201, { project: attached });
          return true;
        }
        const created = await dispatcher.projectManager.createProject({
          id: typeof body['id'] === 'string' && body['id'].trim() ? body['id'].trim() : undefined,
          title: typeof body['title'] === 'string' ? body['title'] : '',
          description: typeof body['description'] === 'string' ? body['description'] : undefined,
          path: rawPath || undefined,
          nodeId,
          gitInit: Boolean(body['git_init']),
          allowedWorkspaces: allowed,
          tenantId: apiPrincipal?.tenantId,
        });
        sendJson(res, 201, { project: created });
        return true;
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, {
            error: {
              code: 'project_save_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return true;
      }
    }
  }

  const projectVerificationMatch = pathname.match(/^\/api\/projects\/([^/]+)\/verification$/);
  if (projectVerificationMatch?.[1]) {
    const id = safeDecodePathSegment(projectVerificationMatch[1]);
    if (method === 'GET') {
      try {
        const result = dispatcher.projectManager.getProjectVerificationSpec(id, {
          tenantId: apiPrincipal?.tenantId,
        });
        sendJson(res, 200, {
          project_id: result.project.id,
          verification: result.spec,
          audit: result.audit,
        });
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, {
            error: {
              code: 'project_verification_load_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const rawSpec = body['verification'] ?? body;
        const saved = dispatcher.projectManager.saveProjectVerificationSpec(id, rawSpec, {
          tenantId: apiPrincipal?.tenantId,
        });
        sendJson(res, 200, {
          project_id: saved.project.id,
          verification: saved.spec,
          audit: saved.audit,
        });
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, {
            error: {
              code: 'project_verification_save_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
      return true;
    }
  }

  const serializeProjectExtensions = (projectId: string, ext: ProjectExtensionsSummary) => ({
    project_id: projectId,
    has_kdk_dir: ext.hasKdkDir,
    has_project_md: ext.hasProjectMd,
    has_verification_yaml: ext.hasVerificationYaml,
    instructions: ext.instructions
      ? {
          present: true,
          relative_path: ext.instructions.relativePath,
          size_bytes: ext.instructions.sizeBytes,
          truncated: ext.instructions.truncated,
          preview: ext.instructions.content.slice(0, 600),
        }
      : { present: false },
    skills: ext.skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      relative_path: s.relativePath,
      size_bytes: s.sizeBytes,
    })),
    workflows: ext.workflows.map((w) => ({
      id: w.id,
      name: w.name,
      description: w.description,
      relative_path: w.relativePath,
      size_bytes: w.sizeBytes,
    })),
    warnings: ext.warnings,
  });

  const projectExtensionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/extensions$/);
  if ((method === 'GET' || method === 'HEAD') && projectExtensionsMatch?.[1]) {
    const id = safeDecodePathSegment(projectExtensionsMatch[1]);
    const proj = dispatcher.projectManager.getProject(id, { tenantId: apiPrincipal?.tenantId });
    if (!proj) {
      sendJson(res, 404, { error: { code: 'project_not_found', message: `Project not found: ${id}` } });
      return true;
    }
    const ext = dispatcher.projectManager.isLocalProject(proj)
      ? loadProjectExtensions(proj.root_path)
      : {
          rootPath: proj.root_path,
          hasKdkDir: false,
          hasProjectMd: false,
          hasVerificationYaml: false,
          instructions: null,
          skills: [],
          workflows: [],
          warnings: [],
        };
    if (method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end();
      return true;
    }
    sendJson(res, 200, serializeProjectExtensions(proj.id, ext));
    return true;
  }

  const projectExtensionsScaffoldMatch = pathname.match(/^\/api\/projects\/([^/]+)\/extensions\/scaffold$/);
  if (method === 'POST' && projectExtensionsScaffoldMatch?.[1]) {
    const id = safeDecodePathSegment(projectExtensionsScaffoldMatch[1]);
    const proj = dispatcher.projectManager.getProject(id, { tenantId: apiPrincipal?.tenantId });
    if (!proj) {
      sendJson(res, 404, { error: { code: 'project_not_found', message: `Project not found: ${id}` } });
      return true;
    }
    if (!dispatcher.projectManager.isLocalProject(proj)) {
      sendJson(res, 400, {
        error: {
          code: 'remote_project_unsupported',
          message: 'Scaffolding .kdk extensions is only supported for local projects on this node.',
        },
      });
      return true;
    }
    const allowed = dispatcher.config?.security?.allowedWorkspaces ?? [];
    try {
      if (allowed.length > 0) {
        assertWorkspaceAllowed(proj.root_path, allowed);
      }
      const result = scaffoldProjectExtensions(proj.root_path, { projectTitle: proj.title || proj.id });
      sendJson(res, 200, {
        ...serializeProjectExtensions(proj.id, result.extensions),
        created: result.created,
        skipped: result.skipped,
      });
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, {
          error: {
            code: 'project_extensions_scaffold_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
    return true;
  }

  const projectVerificationScaffoldMatch = pathname.match(
    /^\/api\/projects\/([^/]+)\/verification\/scaffold$/,
  );
  if (method === 'POST' && projectVerificationScaffoldMatch?.[1]) {
    const id = safeDecodePathSegment(projectVerificationScaffoldMatch[1]);
    const body = await readJsonBody(req);
    try {
      const result = dispatcher.projectManager.scaffoldProjectVerificationSpec(id, {
        tenantId: apiPrincipal?.tenantId,
        persist: Boolean(body['persist']),
      });
      sendJson(res, 200, {
        project_id: result.project.id,
        verification: result.spec,
        audit: result.audit,
        persisted: result.persisted,
      });
    } catch (err) {
      if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
        sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
      } else {
        sendJson(res, 400, {
          error: {
            code: 'project_verification_scaffold_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
    return true;
  }

  const projectItemMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectItemMatch?.[1]) {
    const id = safeDecodePathSegment(projectItemMatch[1]);
    if (method === 'GET') {
      try {
        const project = dispatcher.projectManager.getProject(id, { tenantId: apiPrincipal?.tenantId });
        if (!project) {
          sendJson(res, 404, { error: { code: 'project_not_found', message: `Project not found: ${id}` } });
          return true;
        }
        sendJson(res, 200, { project });
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, {
            error: { code: 'invalid_project', message: err instanceof Error ? err.message : String(err) },
          });
        }
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        const updated = await dispatcher.projectManager.updateProject(id, {
          title: typeof body['title'] === 'string' ? body['title'] : undefined,
          description: typeof body['description'] === 'string' ? body['description'] : undefined,
          archived: typeof body['archived'] === 'boolean' ? body['archived'] : undefined,
        }, { tenantId: apiPrincipal?.tenantId });
        sendJson(res, 200, { project: updated });
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, {
            error: { code: 'project_update_failed', message: err instanceof Error ? err.message : String(err) },
          });
        }
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleteFiles = url.searchParams.get('delete_files') === '1';
      try {
        const out = await dispatcher.projectManager.deleteProject(id, {
          deleteFiles,
          tenantId: apiPrincipal?.tenantId,
        });
        sendJson(res, out.deleted ? 200 : 404, out);
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'project_not_found') {
          sendJson(res, 404, { error: { code: 'project_not_found', message: 'Project not found.' } });
        } else {
          sendJson(res, 400, { error: { code: 'project_delete_failed', message: err instanceof Error ? err.message : String(err) } });
        }
      }
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/sessions') {
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const nodeIdRaw = url.searchParams.get('node_id')?.trim();
    const nodeId = nodeIdRaw || 'local';
    const workModeRaw = url.searchParams.get('work_mode');
    const workMode = workModeRaw === 'session' || workModeRaw === 'project' ? workModeRaw : undefined;
    const archivedRaw = url.searchParams.get('archived');
    const archived = archivedRaw === 'true' || archivedRaw === '1' ? true : archivedRaw === 'false' || archivedRaw === '0' ? false : undefined;
    const pinnedRaw = url.searchParams.get('pinned');
    const pinned = pinnedRaw === 'true' || pinnedRaw === '1' ? true : undefined;
    const sessions = dispatcher.listSessions({
      workMode,
      projectId: url.searchParams.get('project_id') || undefined,
      clientId: url.searchParams.get('client_id') || undefined,
      nodeId,
      localNodeId,
      archived,
      pinned,
      query: url.searchParams.get('q') || undefined,
      tenantId,
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    sendJson(res, 200, {
      sessions,
      current_node_id: localNodeId,
      node_filter: nodeId === 'local' ? localNodeId : nodeId,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/sessions') {
    const body = await readJsonBody(req);
    try {
      const requestedProjectId = typeof body['project_id'] === 'string' && body['project_id'].trim()
        ? body['project_id'].trim()
        : null;
      const callerTenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
      // BUG-126: Verify tenant owns the referenced project before binding it to a session.
      if (requestedProjectId && apiPrincipal && !apiPrincipal.platformWide) {
        let ownedProject: unknown = null;
        try {
          ownedProject = dispatcher.projectManager.getProject(requestedProjectId, { tenantId: callerTenantId });
        } catch {
          ownedProject = null;
        }
        if (!ownedProject) {
          sendJson(res, 404, { error: { code: 'project_not_found', message: `Project not found: ${requestedProjectId}` } });
          return true;
        }
      }
      const session = dispatcher.createSession({
        sessionId: typeof body['session_id'] === 'string' ? body['session_id'] : undefined,
        title: String(body['title'] ?? ''),
        workMode: body['work_mode'] === 'project' ? 'project' : 'session',
        projectId: requestedProjectId,
        clientId: typeof body['client_id'] === 'string' ? body['client_id'] : (apiPrincipal?.clientId ?? 'web'),
        tenantId: apiPrincipal?.platformWide ? (typeof body['tenant_id'] === 'string' ? body['tenant_id'] : null) : (apiPrincipal?.tenantId ?? null),
        defaultNodeId: typeof body['default_node_id'] === 'string' && body['default_node_id'].trim()
          ? body['default_node_id'].trim()
          : dispatcher.nodeFederation.localNodeId,
        tags: Array.isArray(body['tags']) ? body['tags'].map((x) => String(x)) : undefined,
        summary: typeof body['summary'] === 'string' ? body['summary'] : null,
        pinned: body['pinned'] === true,
      });
      sendJson(res, 201, { session });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_session', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const sessionDeletionPreviewMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/deletion-preview$/);
  if (method === 'GET' && sessionDeletionPreviewMatch?.[1]) {
    const mode = url.searchParams.get('mode');
    if (mode !== 'cleanup' && mode !== 'all') {
      sendJson(res, 400, { error: { code: 'invalid_deletion_mode', message: 'Mode must be cleanup or all' } });
      return true;
    }
    const sessionId = safeDecodePathSegment(sessionDeletionPreviewMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const preview = dispatcher.previewSessionDeletion(sessionId, mode, tenantId);
    if (!preview) sendJson(res, 404, { error: { code: 'session_not_found', message: `Session not found: ${sessionId}` } });
    else sendJson(res, 200, { ...preview, linked_chat_thread_id: dispatcher.chatSessionSync?.getLinkedThreadIdForSession(sessionId) ?? null });
    return true;
  }

  const sessionTimelineMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/timeline$/);
  if (method === 'GET' && sessionTimelineMatch?.[1]) {
    const sessionId = safeDecodePathSegment(sessionTimelineMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
    const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : undefined;
    const timeline = dispatcher.getSessionTimeline(sessionId, tenantId, { limit, offset });
    if (!timeline) {
      sendJson(res, 404, { error: { code: 'session_not_found', message: `Session not found: ${sessionId}` } });
      return true;
    }
    sendJson(res, 200, timeline);
    return true;
  }

  const sessionDispatchMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/dispatch$/);
  if (method === 'POST' && sessionDispatchMatch?.[1]) {
    const sessionId = safeDecodePathSegment(sessionDispatchMatch[1]);
    const body = await readJsonBody(req);
    try {
      const out = await dispatcher.dispatchInSession(sessionId, body, {
        initiator: 'web_api',
        initiatorId: apiPrincipal?.clientId ?? 'local-dashboard',
        tenantId: apiPrincipal?.platformWide || !apiPrincipal ? null : (apiPrincipal.tenantId ?? null),
        ...(apiPrincipal?.platformWide || !apiPrincipal ? { platformOperator: true } : {}),
      });
      sendJson(res, 202, out);
    } catch (err) {
      const code = err instanceof PolicyViolationError && err.code === 'session_not_found' ? 404 : 400;
      sendJson(res, code, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'session_dispatch_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const sessionPromoteMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/promote$/);
  if (method === 'POST' && sessionPromoteMatch?.[1]) {
    const sessionId = safeDecodePathSegment(sessionPromoteMatch[1]);
    const body = await readJsonBody(req);
    try {
      const out = await dispatcher.promoteSessionToProject(sessionId, {
        title: typeof body['title'] === 'string' ? body['title'] : undefined,
        description: typeof body['description'] === 'string' ? body['description'] : undefined,
        path: typeof body['path'] === 'string' ? body['path'] : undefined,
        tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
      });
      dispatcher.chatSessionSync?.onSessionUpdated(sessionId, apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId);
      sendJson(res, 200, out);
    } catch (err) {
      const code = err instanceof PolicyViolationError && err.code === 'session_not_found' ? 404 : 400;
      sendJson(res, code, {
        error: {
          code: err instanceof PolicyViolationError ? err.code : 'session_promote_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const sessionItemMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (sessionItemMatch?.[1]) {
    const sessionId = safeDecodePathSegment(sessionItemMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    if (method === 'GET') {
      const session = dispatcher.getSession(sessionId, tenantId);
      if (!session) sendJson(res, 404, { error: { code: 'session_not_found', message: `Session not found: ${sessionId}` } });
      else sendJson(res, 200, { session });
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        const patchProjectId = body['project_id'] === null
          ? null
          : (typeof body['project_id'] === 'string' ? body['project_id'].trim() : undefined);
        // BUG-126: Verify tenant owns the referenced project before re-binding a session.
        if (typeof patchProjectId === 'string' && patchProjectId && apiPrincipal && !apiPrincipal.platformWide) {
          let ownedProject: unknown = null;
          try {
            ownedProject = dispatcher.projectManager.getProject(patchProjectId, { tenantId });
          } catch {
            ownedProject = null;
          }
          if (!ownedProject) {
            sendJson(res, 404, { error: { code: 'project_not_found', message: `Project not found: ${patchProjectId}` } });
            return true;
          }
        }
        const updated = dispatcher.updateSession(
          sessionId,
          {
            title: typeof body['title'] === 'string' ? body['title'] : undefined,
            workMode: body['work_mode'] === 'project' ? 'project' : body['work_mode'] === 'session' ? 'session' : undefined,
            projectId: patchProjectId,
            defaultNodeId: body['default_node_id'] === null ? null : typeof body['default_node_id'] === 'string' ? body['default_node_id'] : undefined,
            tags: Array.isArray(body['tags']) ? body['tags'].map((x) => String(x)) : undefined,
            summary: body['summary'] === null ? null : typeof body['summary'] === 'string' ? body['summary'] : undefined,
            pinned: typeof body['pinned'] === 'boolean' ? body['pinned'] : undefined,
            archived: typeof body['archived'] === 'boolean' ? body['archived'] : undefined,
          },
          tenantId,
        );
        if (!updated) sendJson(res, 404, { error: { code: 'session_not_found', message: `Session not found: ${sessionId}` } });
        else sendJson(res, 200, { session: updated });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'session_update_failed', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      const includeChatRaw = url.searchParams.get('include_chat');
      const includeChat = includeChatRaw === '1' || includeChatRaw === 'true';
      const linkedThreadId = includeChat ? (dispatcher.chatSessionSync?.getLinkedThreadIdForSession(sessionId) ?? null) : null;
      const mode = url.searchParams.get('mode');
      if (mode === null) {
        const out = dispatcher.deleteSession(sessionId, tenantId);
        const purgedChat = out.deleted && linkedThreadId ? dispatcher.chatSessionSync.purgeChatRecordsOnly(linkedThreadId, tenantId).deleted : false;
        sendJson(res, out.deleted ? 200 : 404, { ...out, ...(linkedThreadId ? { linked_chat_deleted: purgedChat } : {}) });
        return true;
      }
      if (mode !== 'cleanup' && mode !== 'all') {
        sendJson(res, 400, { error: { code: 'invalid_deletion_mode', message: 'Mode must be cleanup or all' } });
        return true;
      }
      try {
        const out = await dispatcher.deleteSessionData(sessionId, mode, tenantId);
        const purgedChat = linkedThreadId ? dispatcher.chatSessionSync.purgeChatRecordsOnly(linkedThreadId, tenantId).deleted : false;
        sendJson(res, 200, { ...out, ...(linkedThreadId ? { linked_chat_deleted: purgedChat } : {}) });
      } catch (error) {
        const code = error instanceof SessionDeletionError ? error.code : 'session_deletion_failed';
        const status = code === 'session_not_found'
          ? 404
          : code === 'session_has_blockers' || code === 'session_changed'
            ? 409
            : 500;
        sendJson(res, status, {
          error: {
            code,
            message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          },
          ...(error instanceof SessionDeletionError && error.jobId ? { recovery_job_id: error.jobId } : {}),
        });
      }
      return true;
    }
  }

  return false;
}
