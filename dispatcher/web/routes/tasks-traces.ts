import fs from 'node:fs';
import path from 'node:path';
import type { TaskStatus } from '../../core/types.js';
import { PolicyViolationError } from '../../core/policy.js';
import { HttpRequestError, readJsonBody, safeDecodePathSegment, sendJson, streamFileToResponse, type WebRouteContext } from '../http.js';
import { getWorkspaceFileResponseHeaders, resolveSafeWorkspaceFileForDelivery } from '../../core/chat-file-attachments.js';
import { parseFederatedRunId } from '../../core/node-federation.js';

export async function handleTasksTracesRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher, auth, sse } = ctx;

  // /api/traces/:traceId/timeline — parent/child run metadata + event page.
  const traceTimelineMatch = pathname.match(/^\/api\/traces\/([^/]+)\/timeline$/);
  if (method === 'GET' && traceTimelineMatch?.[1]) {
    const traceId = safeDecodePathSegment(traceTimelineMatch[1]);
    const limit = Number(url.searchParams.get('limit') ?? '100');
    const afterId = Number(url.searchParams.get('after_id') ?? '0');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    try {
      sendJson(res, 200, await dispatcher.getTraceTimeline(traceId, limit, afterId, cursor));
    } catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_trace_id', message: error instanceof Error ? error.message : 'Invalid trace ID' } });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/tasks') {
    const role = url.searchParams.get('role') ?? undefined;
    const status = (url.searchParams.get('status') as TaskStatus | null) ?? undefined;
    const batchId = url.searchParams.get('batch_id') ?? undefined;
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    const tasks = dispatcher.listTasks({
      role: role || undefined,
      status: status || undefined,
      approvalStatus: (url.searchParams.get('approval_status') as import('../../core/types.js').ApprovalStatus | null) || undefined,
      batchId: batchId || undefined,
      tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    sendJson(res, 200, { tasks });
    return true;
  }

  if (method === 'GET' && pathname === '/api/stream') {
    sse.handleGlobalSse(req, res);
    return true;
  }

  // /api/tasks/:runId/stream
  const streamMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/stream$/);
  if (method === 'GET' && streamMatch?.[1]) {
    const runId = safeDecodePathSegment(streamMatch[1]);
    const fedStream = parseFederatedRunId(runId);
    if (fedStream) {
      const remoteTask = await dispatcher.getTaskAsync(runId);
      if (
        !remoteTask
        || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || remoteTask.audit_context?.tenantId !== apiPrincipal.tenantId))
      ) {
        sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
        return true;
      }
      sse.handleRemoteTaskStreamSse(req, res, fedStream.nodeId, fedStream.remoteRunId);
      return true;
    }
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    sse.handleTaskStreamSse(req, res, runId);
    return true;
  }

  // /api/tasks/:runId/events (append-only, cursor-paginated audit trail; supports federated runs)
  const auditEventsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/events$/);
  if (method === 'GET' && auditEventsMatch?.[1]) {
    const runId = safeDecodePathSegment(auditEventsMatch[1]);
    const fedEv = parseFederatedRunId(runId);
    const reqTenantId = apiPrincipal && !apiPrincipal.platformWide ? apiPrincipal.tenantId : undefined;
    if (fedEv) {
      const remoteTask = await dispatcher.getTaskAsync(runId, reqTenantId ? { tenantId: reqTenantId } : undefined).catch(() => null);
      if (
        !remoteTask
        || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || remoteTask.audit_context?.tenantId !== apiPrincipal.tenantId))
      ) {
        sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
        return true;
      }
    } else if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const limit = Number(url.searchParams.get('limit') ?? '100');
    const afterId = Number(url.searchParams.get('after_id') ?? '0');
    const page = await dispatcher.getTaskEvents(runId, limit, afterId, reqTenantId ? { tenantId: reqTenantId } : undefined);
    if (!page) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    sendJson(res, 200, page);
    return true;
  }

  // /api/tasks/:runId/cancel
  const cancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
  if (method === 'POST' && cancelMatch?.[1]) {
    const runId = safeDecodePathSegment(cancelMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const updated = await dispatcher.cancelTask(runId);
    if (!updated) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    sendJson(res, 200, { task: updated });
    return true;
  }

  // /api/tasks/:runId/diff
  const diffMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
  if (method === 'GET' && diffMatch?.[1]) {
    const runId = safeDecodePathSegment(diffMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    try {
      const preview = await dispatcher.getPatchPreview(runId);
      sendJson(res, 200, preview);
    } catch (err) {
      sendJson(res, 404, {
        error: { code: 'not_found', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  // /api/tasks/:runId/rollback/preview
  const rollbackPreviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/rollback\/preview$/);
  if (method === 'GET' && rollbackPreviewMatch?.[1]) {
    const runId = safeDecodePathSegment(rollbackPreviewMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    try {
      sendJson(res, 200, dispatcher.previewTaskRollback(runId));
    } catch (err) {
      sendJson(res, 404, {
        error: { code: 'not_found', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  // /api/tasks/:runId/rollback
  const rollbackMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/rollback$/);
  if (method === 'POST' && rollbackMatch?.[1]) {
    const runId = safeDecodePathSegment(rollbackMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        error: { code: 'invalid_rollback_request', message: 'Invalid or oversized JSON request body' },
      });
      return true;
    }
    const force = body['force'] === true;
    try {
      sendJson(res, 200, dispatcher.rollbackTaskChanges(runId, { force }));
    } catch (err) {
      const code = err instanceof PolicyViolationError ? err.code : 'rollback_failed';
      const status = code === 'rollback_conflict' || code === 'already_rolled_back' || code === 'task_still_active' ? 409 : 400;
      sendJson(res, status, {
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  // /api/tasks/:runId/review
  const reviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/);
  if (method === 'POST' && reviewMatch?.[1]) {
    const runId = safeDecodePathSegment(reviewMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    try {
      const reviewTask = await dispatcher.requestReviewForWriter(runId);
      sendJson(res, 200, { review_task: reviewTask });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'review_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  // /api/tasks/:runId/approve
  const approveMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approve$/);
  if (method === 'POST' && approveMatch?.[1]) {
    const runId = safeDecodePathSegment(approveMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const body = await readJsonBody(req);
    const note = typeof body['note'] === 'string' ? body['note'] : undefined;
    try {
      const resData = await dispatcher.approveAndMerge(runId, { note });
      sendJson(res, 200, resData);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, {
        error: {
          code: msg.startsWith('worktree_missing') ? 'worktree_missing' : 'approval_failed',
          message: msg,
        },
      });
    }
    return true;
  }

  // /api/tasks/:runId/reject
  const rejectMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/reject$/);
  if (method === 'POST' && rejectMatch?.[1]) {
    const runId = safeDecodePathSegment(rejectMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const body = await readJsonBody(req);
    const note = typeof body['note'] === 'string' ? body['note'] : undefined;
    try {
      const task = await dispatcher.rejectPatch(runId, { note });
      sendJson(res, 200, { task });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'rejection_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const wsFileDlMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/workspace-file\/download$/);
  if (method === 'GET' && wsFileDlMatch?.[1]) {
    const runId = safeDecodePathSegment(wsFileDlMatch[1]);
    const fedWs = parseFederatedRunId(runId);
    if (fedWs) {
      try {
        const remoteTask = await dispatcher.getTaskAsync(runId);
        if (!remoteTask || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || remoteTask.audit_context?.tenantId !== apiPrincipal.tenantId))) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
          return true;
        }
        const reqPath = url.searchParams.get('path') ?? '';
        const inline = url.searchParams.get('inline') === '1';
        const fetched = await dispatcher.nodeFederation.fetchRemoteTaskFile({
          nodeId: fedWs.nodeId,
          remoteRunId: fedWs.remoteRunId,
          kind: 'workspace',
          path: reqPath,
          inline,
        });
        // P51.1: Always synthesize security headers locally on the Hub so an untrusted peer cannot omit sandbox CSP.
        const fileName = path.basename(reqPath.replace(/\\/g, '/')) || 'download';
        const headers = getWorkspaceFileResponseHeaders(fileName, inline);
        res.writeHead(200, { ...headers, 'Content-Length': String(fetched.body.byteLength) });
        res.end(fetched.body);
      } catch (err) {
        const detail = err instanceof Error ? err.message : '';
        sendJson(res, 404, { error: { code: 'not_found', message: detail ? `Remote file unavailable: ${detail}` : 'Remote file not found' } });
      }
      return true;
    }
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const taskRow = dispatcher.stateStore.getTask(runId);
    if (!taskRow) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const rawAllowed = dispatcher.config?.security?.allowedWorkspaces ?? [];
    const allowedForDownload = rawAllowed.length > 0 && dispatcher.config?.paths
      ? Array.from(new Set([
          ...rawAllowed,
          dispatcher.config.paths.workspacesDir,
          dispatcher.config.paths.projectsDir,
          dispatcher.config.paths.outputsDir,
        ]))
      : rawAllowed;
    const resolved = resolveSafeWorkspaceFileForDelivery(
      allowedForDownload,
      taskRow.sourceWorkspace,
      url.searchParams.get('path') ?? '',
    );
    if (!resolved.ok) {
      const status = resolved.code === 'not_found' ? 404 : 400;
      sendJson(res, status, { error: { code: resolved.code, message: resolved.message } });
      return true;
    }
    const stat = fs.statSync(resolved.absPath);
    if (stat.size > 50 * 1024 * 1024) {
      sendJson(res, 413, { error: { code: 'file_too_large', message: 'File exceeds 50 MB download limit' } });
      return true;
    }
    const inline = url.searchParams.get('inline') === '1';
    const headers = getWorkspaceFileResponseHeaders(path.basename(resolved.absPath), inline);
    res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
    await streamFileToResponse(resolved.absPath, res);
    return true;
  }

  // /api/tasks/:runId/artifacts/:name/download (raw binary download for .docx/.xlsx/.pptx/.png + inline HTML/media)
  const artDlMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/([^/]+)\/download$/);
  if ((method === 'GET' || method === 'HEAD') && artDlMatch?.[1] && artDlMatch[2]) {
    const runId = safeDecodePathSegment(artDlMatch[1]);
    const fedArt = parseFederatedRunId(runId);
    if (fedArt) {
      const name = path.basename(safeDecodePathSegment(artDlMatch[2]));
      try {
        const remoteTask = await dispatcher.getTaskAsync(runId);
        if (!remoteTask || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || remoteTask.audit_context?.tenantId !== apiPrincipal.tenantId))) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
          return true;
        }
        const inline = url.searchParams.get('inline') === '1';
        const fetched = await dispatcher.nodeFederation.fetchRemoteTaskFile({
          nodeId: fedArt.nodeId,
          remoteRunId: fedArt.remoteRunId,
          kind: 'artifact',
          name,
          inline,
        });
        // P51.1: Synthesize headers locally on Hub to avoid case-duplicate headers and enforce sandbox CSP.
        const headers = getWorkspaceFileResponseHeaders(name, inline);
        res.writeHead(200, { ...headers, 'Content-Length': String(fetched.body.byteLength) });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(fetched.body);
        }
      } catch {
        sendJson(res, 404, { error: { code: 'artifact_not_found', message: 'Remote artifact not found' } });
      }
      return true;
    }
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const rawName = safeDecodePathSegment(artDlMatch[2]);
    const name = path.basename(rawName);
    if (!name || name !== rawName || name === '.' || name === '..' || name.includes('\\') || name.includes('\0')) {
      sendJson(res, 400, { error: { code: 'invalid_artifact_name', message: `Invalid artifact name: ${rawName}` } });
      return true;
    }
    const runDir = path.resolve(dispatcher.stateStore.getRunDir(runId));
    const artifactsDir = path.resolve(runDir, 'artifacts');
    const candidatePath = path.resolve(artifactsDir, name);
    let targetReal: string;
    let stat: fs.Stats;
    try {
      const lstat = fs.lstatSync(candidatePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        sendJson(res, 404, { error: { code: 'artifact_not_found', message: `Artifact not found: ${name}` } });
        return true;
      }
      const artifactsDirReal = fs.realpathSync(artifactsDir);
      targetReal = fs.realpathSync(candidatePath);
      if (!targetReal.startsWith(artifactsDirReal + path.sep)) {
        sendJson(res, 403, { error: { code: 'artifact_path_outside_run', message: 'Artifact path escapes run directory' } });
        return true;
      }
      stat = fs.statSync(targetReal);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: { code: 'artifact_not_found', message: `Artifact not found: ${name}` } });
        return true;
      }
    } catch {
      sendJson(res, 404, { error: { code: 'artifact_not_found', message: `Artifact not found: ${name}` } });
      return true;
    }
    if (stat.size > 50 * 1024 * 1024) {
      sendJson(res, 413, { error: { code: 'file_too_large', message: 'Artifact exceeds 50 MB download limit' } });
      return true;
    }
    // BUG-147 + BUG-150: Serve inline HTML artifacts with sandboxed text/html headers
    // (matching workspace/federated downloads), keep existing sandbox headers for media/attachments,
    // and support HEAD requests without streaming body.
    const ext = path.extname(name).toLowerCase();
    const inline = url.searchParams.get('inline') === '1';
    if (inline && (ext === '.html' || ext === '.htm')) {
      const headers = getWorkspaceFileResponseHeaders(name, true);
      res.writeHead(200, {
        ...headers,
        'Content-Length': String(stat.size),
      });
    } else {
      const mimeByExt: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.htm': 'text/html; charset=utf-8',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.srt': 'text/plain; charset=utf-8',
        '.vtt': 'text/vtt; charset=utf-8',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain; charset=utf-8',
        '.log': 'text/plain; charset=utf-8',
        '.md': 'text/markdown; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.diff': 'text/plain; charset=utf-8',
      };
      const mime = mimeByExt[ext] ?? 'application/octet-stream';
      const isInlineMedia = inline && (mime.startsWith('image/') || mime.startsWith('video/'));
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(stat.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        ...(isInlineMedia
          ? {}
          : { 'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"` }),
      });
    }
    if (method === 'HEAD') {
      res.end();
    } else {
      await streamFileToResponse(targetReal, res);
    }
    return true;
  }

  // /api/tasks/:runId/artifacts/:name
  const artMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/([^/]+)$/);
  if (method === 'GET' && artMatch?.[1] && artMatch[2]) {
    const runId = safeDecodePathSegment(artMatch[1]);
    if (!auth.getAuthorizedTask(runId, apiPrincipal)) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const name = safeDecodePathSegment(artMatch[2]);
    const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
    const maxBytes = Number.parseInt(url.searchParams.get('max_bytes') ?? '65536', 10) || 65536;
    try {
      const chunk = await dispatcher.getArtifact(runId, name, offset, maxBytes);
      sendJson(res, 200, chunk);
    } catch (err) {
      sendJson(res, 404, {
        error: {
          code: 'artifact_not_found',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  // /api/tasks/:runId (supports both local and federated remote runs)
  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (method === 'GET' && taskMatch?.[1]) {
    const runId = safeDecodePathSegment(taskMatch[1]);
    const fedTask = parseFederatedRunId(runId);
    if (fedTask) {
      const reqTenantId = apiPrincipal && !apiPrincipal.platformWide ? apiPrincipal.tenantId : undefined;
      const remoteTask = await dispatcher.getTaskAsync(runId, reqTenantId ? { tenantId: reqTenantId } : undefined).catch(() => null);
      if (
        !remoteTask
        || (apiPrincipal && !apiPrincipal.platformWide && (!apiPrincipal.tenantId || remoteTask.audit_context?.tenantId !== apiPrincipal.tenantId))
      ) {
        sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
        return true;
      }
      const eventPage = await dispatcher.getTaskEvents(runId, 200, 0, reqTenantId ? { tenantId: reqTenantId } : undefined).catch(() => null);
      sendJson(res, 200, { task: remoteTask, events: eventPage?.events ?? [] });
      return true;
    }
    const task = auth.getAuthorizedTask(runId, apiPrincipal);
    if (!task) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return true;
    }
    const events = dispatcher.stateStore.getEvents(runId, 200);
    sendJson(res, 200, { task, events });
    return true;
  }

  return false;
}
