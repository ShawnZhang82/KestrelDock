import fs from 'node:fs';
import path from 'node:path';
import { PolicyViolationError } from '../../core/policy.js';
import { resolveSafeWorkspaceFileForDelivery, getWorkspaceFileResponseHeaders } from '../../core/chat-file-attachments.js';
import { prepareChatInputAttachments, type RawChatInputAttachment } from '../../core/chat-input-attachments.js';
import { normalizeLimit, normalizeOffset } from '../../core/store/sqlite-helpers.js';
import { ChatSyncError } from '../../core/chat-session-sync.js';
import type {
  AgentTeamMember,
  ChatTargetKind,
  TeamCoordinationMode,
  TeamRunMode,
} from '../../core/state-store.js';
import {
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
  streamFileToResponse,
  type WebRouteContext,
} from '../http.js';

function strField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function optStrOrNull(obj: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  for (const k of keys) {
    if (k in obj) {
      const v = obj[k];
      if (v === null || v === '') return null;
      if (typeof v === 'string') return v.trim() || null;
    }
  }
  return undefined;
}

export async function handleTeamsRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher } = ctx;
  const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;

  // ---- Workgroup Teams CRUD ----

  if (method === 'GET' && pathname === '/api/teams') {
    const teams = dispatcher.agentTeams.listTeams(tenantId, Number(url.searchParams.get('limit') ?? 100));
    sendJson(res, 200, { teams });
    return true;
  }

  if (method === 'POST' && pathname === '/api/teams') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const modeRaw = strField(body, 'coordination_mode', 'coordinationMode') ?? 'collaborative';
      const coordinationMode: TeamCoordinationMode =
        modeRaw === 'pipeline' || modeRaw === 'debate' || modeRaw === 'supervisor'
          ? modeRaw
          : 'collaborative';
      const members = Array.isArray(body['members']) ? (body['members'] as AgentTeamMember[]) : [];
      const rawGroupPolicy = strField(body, 'default_group_policy', 'defaultGroupPolicy');
      const defaultGroupPolicy =
        rawGroupPolicy === 'all_discuss' || rawGroupPolicy === 'coordinator_only' || rawGroupPolicy === 'smart_host'
          ? rawGroupPolicy
          : undefined;
      const team = dispatcher.agentTeams.createTeam(
        {
          teamId: strField(body, 'team_id', 'teamId'),
          name: strField(body, 'name') ?? '',
          description: optStrOrNull(body, 'description'),
          coordinationMode,
          leadAgentId: optStrOrNull(body, 'lead_agent_id', 'leadAgentId'),
          leadRoleId: optStrOrNull(body, 'lead_role_id', 'leadRoleId'),
          members,
          sharedInstructions: optStrOrNull(body, 'shared_instructions', 'sharedInstructions'),
          ...(defaultGroupPolicy ? { defaultGroupPolicy } : {}),
        },
        tenantId,
      );
      sendJson(res, 201, { team });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_team', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const teamRunActionMatch = pathname.match(/^\/api\/teams\/([^/]+)\/run$/);
  if (method === 'POST' && teamRunActionMatch?.[1]) {
    const teamId = safeDecodePathSegment(teamRunActionMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const prompt = strField(body, 'prompt', 'task', 'message') ?? '';
      const teamRun = await dispatcher.agentTeams.runTeamTask(teamId, {
        prompt,
        threadId: optStrOrNull(body, 'thread_id', 'threadId'),
        workspace: strField(body, 'workspace'),
        targetNode: optStrOrNull(body, 'target_node', 'targetNode'),
        tenantId,
      });
      sendJson(res, 200, { teamRun });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes('not found') ? 404 : 400, {
        error: { code: msg.includes('not found') ? 'team_not_found' : 'team_run_failed', message: msg },
      });
    }
    return true;
  }

  const teamItemMatch = pathname.match(/^\/api\/teams\/([^/]+)$/);
  if (teamItemMatch?.[1]) {
    const teamId = safeDecodePathSegment(teamItemMatch[1]);
    if (method === 'GET') {
      const team = dispatcher.agentTeams.getTeam(teamId, tenantId);
      if (!team) {
        sendJson(res, 404, { error: { code: 'team_not_found', message: `Team not found: ${teamId}` } });
      } else {
        sendJson(res, 200, { team });
      }
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      try {
        const modeRaw = strField(body, 'coordination_mode', 'coordinationMode');
        const updated = dispatcher.agentTeams.updateTeam(
          teamId,
          {
            ...('name' in body ? { name: strField(body, 'name') } : {}),
            ...('description' in body ? { description: optStrOrNull(body, 'description') } : {}),
            ...(modeRaw
              ? {
                  coordinationMode: (
                    modeRaw === 'pipeline' || modeRaw === 'debate' || modeRaw === 'supervisor'
                      ? modeRaw
                      : 'collaborative'
                  ) as TeamCoordinationMode,
                }
              : {}),
            ...('lead_agent_id' in body || 'leadAgentId' in body
              ? { leadAgentId: optStrOrNull(body, 'lead_agent_id', 'leadAgentId') }
              : {}),
            ...('lead_role_id' in body || 'leadRoleId' in body
              ? { leadRoleId: optStrOrNull(body, 'lead_role_id', 'leadRoleId') }
              : {}),
            ...(Array.isArray(body['members'])
              ? { members: body['members'] as AgentTeamMember[] }
              : {}),
            ...('shared_instructions' in body || 'sharedInstructions' in body
              ? { sharedInstructions: optStrOrNull(body, 'shared_instructions', 'sharedInstructions') }
              : {}),
            ...(() => {
              const rawGp = strField(body, 'default_group_policy', 'defaultGroupPolicy');
              return rawGp === 'smart_host' || rawGp === 'all_discuss' || rawGp === 'coordinator_only'
                ? { defaultGroupPolicy: rawGp }
                : {};
            })(),
          },
          tenantId,
        );
        if (!updated) {
          sendJson(res, 404, { error: { code: 'team_not_found', message: `Team not found: ${teamId}` } });
        } else {
          sendJson(res, 200, { team: updated });
        }
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'invalid_team', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = dispatcher.agentTeams.deleteTeam(teamId, tenantId);
      sendJson(
        res,
        deleted ? 200 : 404,
        deleted ? { deleted: true, teamId } : { error: { code: 'team_not_found', message: `Team not found: ${teamId}` } },
      );
      return true;
    }
  }

  // ---- Team Runs & Multi-Team Arena ----

  if (method === 'GET' && pathname === '/api/team-runs') {
    const modeParam = url.searchParams.get('mode');
    const mode: TeamRunMode | undefined =
      modeParam === 'arena' || modeParam === 'single_team' || modeParam === 'interrogate'
        ? modeParam
        : undefined;
    const archivedRaw = url.searchParams.get('archived');
    const runs = dispatcher.agentTeams.listTeamRuns({
      mode,
      tenantId,
      limit: Number(url.searchParams.get('limit') ?? 40),
      archived: archivedRaw === 'all' ? undefined : archivedRaw === '1' || archivedRaw === 'true',
    });
    sendJson(res, 200, { runs });
    return true;
  }

  if (method === 'POST' && pathname === '/api/team-runs/arena') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const teamIds = Array.isArray(body['team_ids'])
        ? body['team_ids'].map((x) => String(x))
        : Array.isArray(body['teamIds'])
          ? body['teamIds'].map((x) => String(x))
          : [];
      const rubric = Array.isArray(body['rubric'])
        ? body['rubric'].map((x) => String(x)).filter(Boolean)
        : undefined;
      const teamRun = await dispatcher.agentTeams.runTeamArena({
        teamIds,
        prompt: strField(body, 'prompt', 'task', 'message') ?? '',
        rubric,
        judgeAgentId: optStrOrNull(body, 'judge_agent_id', 'judgeAgentId'),
        judgeRoleId: optStrOrNull(body, 'judge_role_id', 'judgeRoleId'),
        judgeVendorHint: optStrOrNull(body, 'judge_vendor_hint', 'judgeVendorHint'),
        blinded: typeof body['blinded'] === 'boolean' ? body['blinded'] : undefined,
        swapOrder:
          typeof body['swap_order'] === 'boolean'
            ? body['swap_order']
            : typeof body['swapOrder'] === 'boolean'
              ? body['swapOrder']
              : undefined,
        graft: typeof body['graft'] === 'boolean' ? body['graft'] : undefined,
        graftAgentId: optStrOrNull(body, 'graft_agent_id', 'graftAgentId'),
        graftRoleId: optStrOrNull(body, 'graft_role_id', 'graftRoleId'),
        threadId: optStrOrNull(body, 'thread_id', 'threadId'),
        workspace: strField(body, 'workspace'),
        targetNode: optStrOrNull(body, 'target_node', 'targetNode'),
        tenantId,
      });
      sendJson(res, 200, { teamRun });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes('not found') ? 404 : 400, {
        error: { code: 'arena_failed', message: msg },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/team-runs/interrogate') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const teamIds = Array.isArray(body['team_ids'])
        ? body['team_ids'].map((x) => String(x))
        : Array.isArray(body['teamIds'])
          ? body['teamIds'].map((x) => String(x))
          : [];
      const rubric = Array.isArray(body['rubric'])
        ? body['rubric'].map((x) => String(x)).filter(Boolean)
        : undefined;
      const { teamRun, report } = await dispatcher.agentTeams.runTeamInterrogate({
        teamIds,
        intent: strField(body, 'intent') ?? '',
        targetDescription:
          strField(body, 'target_description', 'targetDescription', 'prompt', 'scope') ?? '',
        rubric,
        threadId: optStrOrNull(body, 'thread_id', 'threadId'),
        workspace: strField(body, 'workspace'),
        targetNode: optStrOrNull(body, 'target_node', 'targetNode'),
        tenantId,
      });
      sendJson(res, 200, { teamRun, report });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes('not found') ? 404 : 400, {
        error: { code: 'interrogate_failed', message: msg },
      });
    }
    return true;
  }

  const pickWinnerMatch = pathname.match(/^\/api\/team-runs\/([^/]+)\/pick-winner$/);
  if (method === 'POST' && pickWinnerMatch?.[1]) {
    const teamRunId = safeDecodePathSegment(pickWinnerMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const winnerTeamId = strField(body, 'winner_team_id', 'winnerTeamId');
    if (!winnerTeamId) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'winner_team_id is required' } });
      return true;
    }
    try {
      const updated = dispatcher.agentTeams.pickArenaWinner(
        teamRunId,
        winnerTeamId,
        strField(body, 'note'),
        tenantId,
      );
      if (!updated) {
        sendJson(res, 404, { error: { code: 'team_run_not_found', message: `Team run not found: ${teamRunId}` } });
      } else {
        sendJson(res, 200, { teamRun: updated });
      }
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'pick_winner_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const teamRunItemMatch = pathname.match(/^\/api\/team-runs\/([^/]+)$/);
  if (teamRunItemMatch?.[1]) {
    const teamRunId = safeDecodePathSegment(teamRunItemMatch[1]);
    if (method === 'GET') {
      const teamRun = dispatcher.agentTeams.getTeamRun(teamRunId, tenantId);
      if (!teamRun) {
        sendJson(res, 404, { error: { code: 'team_run_not_found', message: `Team run not found: ${teamRunId}` } });
      } else {
        sendJson(res, 200, { teamRun });
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      if (typeof body['archived'] !== 'boolean') {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'archived must be a boolean' } });
        return true;
      }
      const updated = dispatcher.agentTeams.archiveTeamRun(teamRunId, body['archived'], tenantId);
      if (!updated) {
        sendJson(res, 404, { error: { code: 'team_run_not_found', message: `Team run not found: ${teamRunId}` } });
      } else {
        sendJson(res, 200, { teamRun: updated });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const deleted = dispatcher.agentTeams.deleteTeamRun(teamRunId, tenantId);
        if (!deleted) {
          sendJson(res, 404, { error: { code: 'team_run_not_found', message: `Team run not found: ${teamRunId}` } });
        } else {
          sendJson(res, 200, { deleted: true, teamRunId });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/still running/i.test(msg)) {
          sendJson(res, 409, { error: { code: 'team_run_still_running', message: msg } });
        } else {
          sendJson(res, 400, { error: { code: 'team_run_delete_failed', message: msg } });
        }
      }
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/federation/agent-directory') {
    try {
      const requestedRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
      const forceRefresh = requestedRefresh && apiPrincipal?.platformWide !== false;
      const items = await dispatcher.federationAgentDirectoryCache.getAllPeerDirectories({ forceRefresh });
      sendJson(res, 200, {
        checkedAt: new Date().toISOString(),
        ttlMs: dispatcher.federationAgentDirectoryCache.defaultTtlMs,
        localNodeId: dispatcher.nodeFederation.localNodeId,
        items,
      });
    } catch (err) {
      sendJson(res, 500, { error: { code: 'agent_directory_failed', message: err instanceof Error ? err.message : String(err) } });
    }
    return true;
  }

  // ---- Group Chat (session-scoped members, async group turns) ----

  if (method === 'POST' && pathname === '/api/agent-chat/group/send') {
    const body = (await readJsonBody(req, 12 * 1024 * 1024)) as Record<string, unknown>;
    try {
      const preparedGroupAttachments = await prepareChatInputAttachments(body['attachments']);
      const rawGroupMsg = strField(body, 'message', 'prompt', 'content') ?? '';
      const groupMessage = preparedGroupAttachments.promptSection
        ? `${rawGroupMsg || '请各位查看并分析我附加的内容。'}\n\n${preparedGroupAttachments.promptSection}`
        : rawGroupMsg;
      const mentionRaw = body['mention_member_ids'] ?? body['mentionMemberIds'];
      const mentionMemberIds = Array.isArray(mentionRaw) ? mentionRaw.map((x) => String(x)).filter(Boolean) : undefined;
      const rawRounds = 'discussion_rounds' in body ? body['discussion_rounds'] : body['discussionRounds'];
      if (rawRounds !== undefined && (typeof rawRounds !== 'number' || !Number.isInteger(rawRounds) || rawRounds < 1 || rawRounds > 3)) {
        sendJson(res, 400, { error: { code: 'invalid_discussion_rounds', message: 'discussion_rounds must be an integer between 1 and 3' } });
        return true;
      }
      const rawPolicy = strField(body, 'policy');
      const groupPolicy = rawPolicy === 'smart_host' || rawPolicy === 'all_discuss' || rawPolicy === 'coordinator_only' ? rawPolicy : undefined;
      const rawMembers = Array.isArray(body['members']) ? body['members'] as Array<Record<string, unknown>> : undefined;
      const members = rawMembers ? rawMembers.map((m) => ({
        ...(typeof m['memberKey'] === 'string' && m['memberKey'] ? { memberKey: m['memberKey'] } : {}),
        agentId: typeof m['agentId'] === 'string' && m['agentId'] ? m['agentId'] : null,
        roleId: typeof m['roleId'] === 'string' ? m['roleId'] : '',
        label: typeof m['label'] === 'string' ? m['label'] : '',
        responsibility: typeof m['responsibility'] === 'string' && m['responsibility'] ? m['responsibility'] : null,
        workerRef: typeof m['workerRef'] === 'string' && m['workerRef'] ? m['workerRef'] : null,
        nodeId: typeof m['nodeId'] === 'string' ? m['nodeId'] : (typeof m['node_id'] === 'string' ? m['node_id'] : null),
        remoteAgentId: typeof m['remoteAgentId'] === 'string' ? m['remoteAgentId'] : (typeof m['remote_agent_id'] === 'string' ? m['remote_agent_id'] : null),
        isCoordinator: m['isCoordinator'] === true,
      })) : undefined;
      const rawBudgetMs = 'max_wall_clock_ms' in body ? body['max_wall_clock_ms'] : body['maxWallClockMs'];
      const rawBudgetTok = 'max_total_tokens' in body ? body['max_total_tokens'] : body['maxTotalTokens'];
      const rawEarlyStop = 'early_stop_on_convergence' in body ? body['early_stop_on_convergence'] : body['earlyStopOnConvergence'];
      const maxWallClockMs = typeof rawBudgetMs === 'number' && Number.isFinite(rawBudgetMs) && rawBudgetMs > 0 ? rawBudgetMs : undefined;
      const maxTotalTokens = typeof rawBudgetTok === 'number' && Number.isFinite(rawBudgetTok) && rawBudgetTok > 0 ? rawBudgetTok : undefined;
      const earlyStopOnConvergence = typeof rawEarlyStop === 'boolean' ? rawEarlyStop : undefined;
      const result = dispatcher.agentTeams.startGroupTurn({
        threadId: optStrOrNull(body, 'thread_id', 'threadId') ?? null,
        teamId: strField(body, 'team_id', 'teamId') ?? '',
        message: groupMessage,
        ...(mentionMemberIds ? { mentionMemberIds } : {}),
        ...(members ? { members } : {}),
        ...(groupPolicy ? { policy: groupPolicy } : {}),
        ...(rawRounds !== undefined ? { discussionRounds: rawRounds as number } : {}),
        ...(maxWallClockMs !== undefined ? { maxWallClockMs } : {}),
        ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
        ...(earlyStopOnConvergence !== undefined ? { earlyStopOnConvergence } : {}),
        targetNode: optStrOrNull(body, 'target_node', 'targetNode') ?? null,
        workspace: strField(body, 'workspace') ?? undefined,
        ...(tenantId !== undefined ? { tenantId } : {}),
      });
      sendJson(res, 202, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PolicyViolationError) {
        sendJson(res, err.code === 'chat_thread_deleted' ? 409 : 403, { error: { code: err.code, message: msg } });
      } else if (msg.includes('already running')) {
        sendJson(res, 409, { error: { code: 'group_turn_in_progress', message: msg } });
      } else {
        sendJson(res, msg.includes('not found') ? 404 : 400, { error: { code: 'group_send_failed', message: msg } });
      }
    }
    return true;
  }

  const groupArtifactFileMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/artifact-file$/);
  if ((method === 'GET' || method === 'HEAD') && groupArtifactFileMatch?.[1]) {
    const threadId = safeDecodePathSegment(groupArtifactFileMatch[1]);
    try {
      dispatcher.agentTeams.getGroupConfig(threadId, tenantId);
    } catch (err) {
      const code = err instanceof PolicyViolationError ? 403 : 400;
      sendJson(res, code, { error: { code: 'artifact_forbidden', message: err instanceof Error ? err.message : String(err) } });
      return true;
    }
    const art = dispatcher.stateStore.getThreadArtifact(threadId);
    if (!art) {
      sendJson(res, 404, { error: { code: 'artifact_not_found', message: 'No active artifact for this thread' } });
      return true;
    }
    const relPath = url.searchParams.get('path') ?? '';
    const allowedRel = !relPath.includes('\0')
      && !relPath.includes('\\')
      && (relPath === art.path || (relPath.startsWith('versions/') && !relPath.includes('..')));
    if (!allowedRel) {
      sendJson(res, 400, { error: { code: 'invalid_artifact_path', message: 'Only canonical or versioned artifact files are downloadable here' } });
      return true;
    }
    const resolved = resolveSafeWorkspaceFileForDelivery([art.workspaceDir], art.workspaceDir, relPath);
    if (!resolved.ok) {
      sendJson(res, resolved.code === 'not_found' ? 404 : 400, { error: { code: resolved.code, message: resolved.message } });
      return true;
    }
    try {
      const stat = fs.statSync(resolved.absPath);
      if (stat.size > 50 * 1024 * 1024) {
        sendJson(res, 413, { error: { code: 'file_too_large', message: 'Artifact file exceeds 50 MB download limit' } });
        return true;
      }
      const headers = getWorkspaceFileResponseHeaders(path.basename(resolved.absPath), url.searchParams.get('inline') === '1');
      if (method === 'HEAD') {
        res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
        res.end();
        return true;
      }
      res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
      await streamFileToResponse(resolved.absPath, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 404, { error: { code: 'not_found', message: 'Artifact file not found' } });
      }
    }
    return true;
  }

  const groupThreadConfigMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/group$/);
  if (groupThreadConfigMatch?.[1]) {
    const threadId = safeDecodePathSegment(groupThreadConfigMatch[1]);
    if (method === 'GET') {
      try {
        sendJson(res, 200, { group: dispatcher.agentTeams.getGroupConfig(threadId, tenantId) });
      } catch (err) {
        if (err instanceof PolicyViolationError) {
          sendJson(res, 403, { error: { code: err.code, message: err.message } });
        } else {
          sendJson(res, 400, { error: { code: 'group_get_failed', message: err instanceof Error ? err.message : String(err) } });
        }
      }
      return true;
    }
    if (method === 'PUT') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      try {
        const members = Array.isArray(body['members']) ? (body['members'] as Array<Record<string, unknown>>).map((m) => ({
          ...(typeof m['memberKey'] === 'string' && m['memberKey'] ? { memberKey: m['memberKey'] } : {}),
          agentId: typeof m['agentId'] === 'string' && m['agentId'] ? m['agentId'] : null,
          roleId: typeof m['roleId'] === 'string' ? m['roleId'] : '',
          label: typeof m['label'] === 'string' ? m['label'] : '',
          responsibility: typeof m['responsibility'] === 'string' && m['responsibility'] ? m['responsibility'] : null,
          workerRef: typeof m['workerRef'] === 'string' && m['workerRef'] ? m['workerRef'] : null,
        nodeId: typeof m['nodeId'] === 'string' ? m['nodeId'] : (typeof m['node_id'] === 'string' ? m['node_id'] : null),
        remoteAgentId: typeof m['remoteAgentId'] === 'string' ? m['remoteAgentId'] : (typeof m['remote_agent_id'] === 'string' ? m['remote_agent_id'] : null),
          isCoordinator: m['isCoordinator'] === true,
        })) : undefined;
        const rawRounds = 'discussion_rounds' in body ? body['discussion_rounds'] : body['discussionRounds'];
        if (rawRounds !== undefined && (typeof rawRounds !== 'number' || !Number.isInteger(rawRounds) || rawRounds < 1 || rawRounds > 3)) {
          sendJson(res, 400, { error: { code: 'invalid_discussion_rounds', message: 'discussion_rounds must be an integer between 1 and 3' } });
          return true;
        }
        const rawPolicy = strField(body, 'policy');
        const policy = rawPolicy === 'smart_host' || rawPolicy === 'all_discuss' || rawPolicy === 'coordinator_only' ? rawPolicy : undefined;
        if ('policy' in body && !policy) {
          sendJson(res, 400, { error: { code: 'invalid_group_policy', message: 'policy must be smart_host, all_discuss or coordinator_only' } });
          return true;
        }
        const syncToTeam = body['sync_to_team'] === true || body['syncToTeam'] === true;
        const rawBudget = body['budget'];
        const budget = rawBudget === null
          ? null
          : (rawBudget && typeof rawBudget === 'object' && !Array.isArray(rawBudget)
              ? {
                  ...(typeof (rawBudget as Record<string, unknown>)['maxWallClockMs'] === 'number'
                    ? { maxWallClockMs: (rawBudget as Record<string, unknown>)['maxWallClockMs'] as number }
                    : {}),
                  ...(typeof (rawBudget as Record<string, unknown>)['maxTotalTokens'] === 'number'
                    ? { maxTotalTokens: (rawBudget as Record<string, unknown>)['maxTotalTokens'] as number }
                    : {}),
                  ...(typeof (rawBudget as Record<string, unknown>)['earlyStopOnConvergence'] === 'boolean'
                    ? { earlyStopOnConvergence: (rawBudget as Record<string, unknown>)['earlyStopOnConvergence'] as boolean }
                    : {}),
                }
              : undefined);
        const group = dispatcher.agentTeams.saveGroupConfig(threadId, {
          ...(members ? { members } : {}),
          ...(policy ? { policy } : {}),
          ...(rawRounds !== undefined ? { discussionRounds: rawRounds as number } : {}),
          ...(budget !== undefined ? { budget } : {}),
          ...(syncToTeam ? { syncToTeam: true } : {}),
        }, tenantId);
        sendJson(res, 200, { group });
      } catch (err) {
        if (err instanceof PolicyViolationError) {
          sendJson(res, 403, { error: { code: err.code, message: err.message } });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 400, { error: { code: 'group_save_failed', message: msg } });
        }
      }
      return true;
    }
  }

  const groupSteerMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/group\/steer$/);
  if (method === 'POST' && groupSteerMatch?.[1]) {
    const threadId = safeDecodePathSegment(groupSteerMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const instruction = strField(body, 'instruction', 'message', 'text') ?? '';
    if (!instruction) {
      sendJson(res, 400, { error: { code: 'invalid_steering_instruction', message: 'instruction is required' } });
      return true;
    }
    try {
      const result = dispatcher.agentTeams.steerGroupTurnByThread(threadId, instruction, tenantId);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: err.message } });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, msg.includes('No active') || msg.includes('No running') ? 409 : 400, {
          error: { code: 'group_steer_failed', message: msg },
        });
      }
    }
    return true;
  }

  const groupTurnActionMatch = pathname.match(/^\/api\/agent-chat\/group\/turns\/([^/]+)\/(cancel|status)$/);
  if (groupTurnActionMatch?.[1] && groupTurnActionMatch[2]) {
    const turnId = safeDecodePathSegment(groupTurnActionMatch[1]);
    if (method === 'POST' && groupTurnActionMatch[2] === 'cancel') {
      const visible = dispatcher.agentTeams.getGroupTurn(turnId, tenantId);
      if (!visible) {
        sendJson(res, 404, { error: { code: 'group_turn_not_found', message: `Group turn not found: ${turnId}` } });
        return true;
      }
      const cancelled = dispatcher.agentTeams.cancelGroupTurn(turnId, tenantId);
      sendJson(res, 200, { cancelled, turn: dispatcher.agentTeams.getGroupTurn(turnId, tenantId) });
      return true;
    }
    if (method === 'GET') {
      const turn = dispatcher.agentTeams.getGroupTurn(turnId, tenantId);
      if (!turn) {
        sendJson(res, 404, { error: { code: 'group_turn_not_found', message: `Group turn not found: ${turnId}` } });
      } else {
        sendJson(res, 200, { turn });
      }
      return true;
    }
  }

  // ---- Conversational Agent / Team / Arena Chat Console ----

  if (method === 'GET' && pathname === '/api/agent-chat/threads') {
    const archParam = url.searchParams.get('archived');
    const baseOpts = archParam === 'only'
      ? { archivedOnly: true }
      : (archParam === 'all' || archParam === '1' || archParam === 'true' ? { includeArchived: true } : {});
    const rawTargetKind = url.searchParams.get('target_kind');
    const targetKind: ChatTargetKind | undefined =
      rawTargetKind === 'agent' || rawTargetKind === 'team' || rawTargetKind === 'arena'
        ? rawTargetKind
        : undefined;
    const targetId = url.searchParams.get('target_id')?.trim() || undefined;
    const opts = {
      ...baseOpts,
      offset: normalizeOffset(url.searchParams.get('offset') ?? 0),
      ...(targetKind ? { targetKind } : {}),
      ...(targetId ? { targetId } : {}),
    };
    const threads = dispatcher.agentTeams.listChatThreads(tenantId, normalizeLimit(url.searchParams.get('limit') ?? 50, 50, 500), opts);
    sendJson(res, 200, { threads });
    return true;
  }

  if (method === 'POST' && pathname === '/api/agent-chat/workflow-runs') {
    const body = (await readJsonBody(req, 4 * 1024 * 1024)) as Record<string, unknown>;
    const workflowId = strField(body, 'workflow_id', 'workflowId') ?? '';
    if (!workflowId) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'workflow_id is required' } });
      return true;
    }
    const rawInputs = body['inputs'];
    const inputs =
      rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
        ? (rawInputs as Record<string, unknown>)
        : {};
    try {
      const result = await dispatcher.agentTeams.startChatWorkflow({
        threadId: optStrOrNull(body, 'thread_id', 'threadId'),
        workflowId,
        workflowName: strField(body, 'workflow_name', 'workflowName'),
        inputs,
        version: strField(body, 'version'),
        title: optStrOrNull(body, 'title') ?? undefined,
        message: strField(body, 'message', 'prompt', 'text'),
        tenantId,
      });
      const messages = dispatcher.agentTeams.listChatMessages(result.threadId, tenantId);
      sendJson(res, 202, {
        threadId: result.threadId,
        run: result.run,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        messages,
      });
    } catch (err) {
      const code = err instanceof PolicyViolationError ? err.code : 'workflow_start_failed';
      const status =
        code === 'chat_thread_deleted' ? 409 :
        code === 'unknown_chat_thread' ? 404 : 400;
      const chatThreadId = (err as { chatThreadId?: string } | null)?.chatThreadId;
      sendJson(res, status, {
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
          ...(chatThreadId ? { chatThreadId } : {}),
        },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/agent-chat/send') {
    const body = (await readJsonBody(req, 12 * 1024 * 1024)) as Record<string, unknown>;
    const rm = body['reasoning_mode'];
    if (rm !== undefined && rm !== 'off' && rm !== 'low' && rm !== 'medium' && rm !== 'high') {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'reasoning_mode must be off, low, medium, or high' } });
      return true;
    }
    try {
      const kindRaw = strField(body, 'target_kind', 'targetKind') ?? 'agent';
      const targetKind: ChatTargetKind =
        kindRaw === 'team' ? 'team' : kindRaw === 'arena' ? 'arena' : 'agent';
      const teamIds = Array.isArray(body['team_ids'])
        ? body['team_ids'].map((x) => String(x))
        : Array.isArray(body['teamIds'])
          ? body['teamIds'].map((x) => String(x))
          : undefined;
      const rubric = Array.isArray(body['rubric'])
        ? body['rubric'].map((x) => String(x)).filter(Boolean)
        : undefined;
      const result = await dispatcher.agentTeams.sendChatMessage({
        threadId: optStrOrNull(body, 'thread_id', 'threadId'),
        title: optStrOrNull(body, 'title'),
        targetKind,
        targetId: strField(body, 'target_id', 'targetId'),
        teamIds,
        message: strField(body, 'message', 'prompt', 'content') ?? '',
        ...(Array.isArray(body['attachments']) ? { attachments: body['attachments'] as RawChatInputAttachment[] } : {}),
        rubric,
        judgeAgentId: optStrOrNull(body, 'judge_agent_id', 'judgeAgentId'),
        judgeRoleId: optStrOrNull(body, 'judge_role_id', 'judgeRoleId'),
        targetNode: optStrOrNull(body, 'target_node', 'targetNode'),
        workspace: strField(body, 'workspace'),
        allowRuntimeDelegation:
          body['allow_runtime_delegation'] === true || body['allowRuntimeDelegation'] === true,
        ...(body['subagent_policy'] === 'auto_review' || body['subagent_policy'] === 'always_ask' || body['subagent_policy'] === 'auto_all'
          ? { subagentPolicy: body['subagent_policy'] }
          : {}),
        ...(rm ? { reasoningMode: rm } : {}),
        tenantId,
      });
      sendJson(res, 200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PolicyViolationError && err.code === 'chat_thread_deleted') {
        sendJson(res, 409, { error: { code: err.code, message: msg } });
      } else if (err instanceof PolicyViolationError) {
        sendJson(res, 403, { error: { code: err.code, message: msg } });
      } else {
        sendJson(res, msg.includes('not found') ? 404 : 400, {
          error: { code: 'chat_send_failed', message: msg },
        });
      }
    }
    return true;
  }

  // ---- Dynamic Subagent Proposals (P42) ----

  if (method === 'GET' && pathname === '/api/agent-chat/subagent-proposals') {
    const threadId = url.searchParams.get('thread_id')?.trim();
    if (!threadId) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'thread_id query parameter is required' } });
      return true;
    }
    sendJson(res, 200, { proposals: dispatcher.subagentProposals.getForThread(threadId, tenantId) });
    return true;
  }

  const subagentGrantsMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/subagent-grants$/);
  if (subagentGrantsMatch?.[1]) {
    const threadId = safeDecodePathSegment(subagentGrantsMatch[1]);
    if (tenantId !== undefined) {
      const meta = dispatcher.stateStore.getChatThreadMeta(threadId);
      const existingAny = dispatcher.stateStore.getChatThread(threadId);
      if (
        (meta && (meta.tenantId ?? null) !== tenantId) ||
        (existingAny && !dispatcher.stateStore.getChatThread(threadId, tenantId))
      ) {
        sendJson(res, 403, { error: { code: 'chat_thread_forbidden', message: 'Conversation does not belong to this tenant' } });
        return true;
      }
    }
    if (method === 'GET') {
      sendJson(res, 200, { grants: dispatcher.stateStore.listSessionApprovalGrants(threadId, tenantId ?? null) });
      return true;
    }
    if (method === 'DELETE') {
      sendJson(res, 200, {
        cleared: dispatcher.stateStore.clearSessionApprovalGrants(threadId, tenantId !== undefined ? tenantId : null),
      });
      return true;
    }
  }

  const subagentProposalMatch = pathname.match(/^\/api\/agent-chat\/subagent-proposals\/([^/]+)(?:\/(decision))?$/);
  if (subagentProposalMatch?.[1]) {
    const proposalId = safeDecodePathSegment(subagentProposalMatch[1]);
    const action = subagentProposalMatch[2] ?? null;
    if (method === 'GET' && !action) {
      const proposal = dispatcher.subagentProposals.getById(proposalId, tenantId);
      if (!proposal) {
        sendJson(res, 404, { error: { code: 'subagent_proposal_not_found', message: 'Subagent proposal not found' } });
      } else {
        sendJson(res, 200, { proposal });
      }
      return true;
    }
    if (method === 'POST' && action === 'decision') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const decision = body['decision'];
      if (decision !== 'approve' && decision !== 'inline' && decision !== 'cancel') {
        sendJson(res, 400, { error: { code: 'invalid_request', message: "decision must be 'approve', 'inline', or 'cancel'" } });
        return true;
      }
      let selectedItemIds: string[] | undefined;
      if (body['selected_item_ids'] !== undefined) {
        if (!Array.isArray(body['selected_item_ids']) || !body['selected_item_ids'].every((x) => typeof x === 'string')) {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'selected_item_ids must be an array of strings' } });
          return true;
        }
        selectedItemIds = body['selected_item_ids'] as string[];
      }
      try {
        const out = await dispatcher.subagentProposals.decide(proposalId, decision, {
          ...(tenantId !== undefined ? { tenantId } : {}),
          ...(selectedItemIds !== undefined ? { selectedItemIds } : {}),
          rememberSession: body['remember_session'] === true,
        });
        sendJson(res, out.started ? 202 : 200, { proposal: out.proposal, started: out.started });
      } catch (err) {
        if (err instanceof PolicyViolationError && err.code === 'subagent_proposal_not_found') {
          sendJson(res, 404, { error: { code: err.code, message: err.message } });
        } else if (err instanceof PolicyViolationError && err.code === 'subagent_proposal_already_decided') {
          sendJson(res, 409, { error: { code: err.code, message: err.message } });
        } else {
          sendJson(res, 400, { error: { code: 'decision_failed', message: err instanceof Error ? err.message : String(err) } });
        }
      }
      return true;
    }
  }

  const chatThreadActionMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/(deletion-preview|cancel-tasks)$/);
  if (chatThreadActionMatch?.[1]) {
    const threadId = safeDecodePathSegment(chatThreadActionMatch[1]);
    const action = chatThreadActionMatch[2];
    try {
      if (method === 'GET' && action === 'deletion-preview') {
        const rawMode = url.searchParams.get('mode');
        const mode = rawMode === 'all' || rawMode === 'chat_only' ? rawMode : 'cleanup';
        const preview = dispatcher.chatSessionSync?.previewThreadDelete(threadId, tenantId, mode);
        if (!preview) sendJson(res, 404, { error: { code: 'chat_thread_not_found', message: 'Conversation not found' } });
        else sendJson(res, 200, preview);
        return true;
      }
      if (method === 'POST' && action === 'cancel-tasks') {
        const out = await dispatcher.chatSessionSync.cancelThreadTasks(threadId, tenantId);
        sendJson(res, 200, out);
        return true;
      }
    } catch (err) {
      if (err instanceof ChatSyncError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'thread_action_failed', message: err instanceof Error ? err.message : String(err) } });
      }
      return true;
    }
    return false;
  }

  const chatThreadContextMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)\/(context-stats|compact|fork)$/);
  if (chatThreadContextMatch?.[1]) {
    const threadId = safeDecodePathSegment(chatThreadContextMatch[1]);
    const action = chatThreadContextMatch[2];
    try {
      if (method === 'GET' && action === 'context-stats') {
        const stats = dispatcher.agentTeams.getThreadContextStats(threadId, tenantId);
        sendJson(res, 200, { threadId, contextStats: stats });
        return true;
      }
      if (method === 'POST' && action === 'compact') {
        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const keepRecent = typeof body['keep_recent'] === 'number'
          ? body['keep_recent']
          : typeof body['keepRecent'] === 'number'
            ? body['keepRecent']
            : undefined;
        const out = dispatcher.agentTeams.compactChatThread({
          threadId,
          ...(keepRecent !== undefined ? { keepRecent } : {}),
          tenantId,
        });
        sendJson(res, 200, out);
        return true;
      }
      if (method === 'POST' && action === 'fork') {
        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const upToRaw = body['up_to_message_id'] ?? body['upToMessageId'];
        const upToMessageId = typeof upToRaw === 'number' && Number.isFinite(upToRaw) ? upToRaw : undefined;
        const out = dispatcher.agentTeams.forkChatThread({
          sourceThreadId: threadId,
          ...(upToMessageId !== undefined ? { upToMessageId } : {}),
          title: optStrOrNull(body, 'title'),
          tenantId,
        });
        sendJson(res, 201, out);
        return true;
      }
    } catch (err) {
      if (err instanceof PolicyViolationError && err.code === 'unknown_chat_thread') {
        sendJson(res, 404, { error: { code: err.code, message: err.message } });
      } else {
        sendJson(res, 400, { error: { code: 'thread_context_action_failed', message: err instanceof Error ? err.message : String(err) } });
      }
      return true;
    }
    return false;
  }

  const chatThreadMatch = pathname.match(/^\/api\/agent-chat\/threads\/([^/]+)$/);
  if (chatThreadMatch?.[1]) {
    const threadId = safeDecodePathSegment(chatThreadMatch[1]);
    if (method === 'GET') {
      try { await dispatcher.agentTeams.reconcilePendingChatMessages(threadId, tenantId); } catch { /* best-effort */ }
      const limit = normalizeLimit(url.searchParams.get('limit') ?? 200, 200, 1000);
      const beforeRaw = url.searchParams.get('before_id');
      const beforeId = beforeRaw !== null && Number.isFinite(Number(beforeRaw)) && Number(beforeRaw) > 0 ? Number(beforeRaw) : undefined;
      const rows = dispatcher.agentTeams.listChatMessages(threadId, tenantId, limit + 1, beforeId);
      const hasMore = rows.length > limit;
      const messages = hasMore ? rows.slice(rows.length - limit) : rows;
      const contextStats = beforeId === undefined
        ? dispatcher.agentTeams.getThreadContextStats(threadId, tenantId)
        : undefined;
      sendJson(res, 200, {
        threadId,
        messages,
        hasMore,
        nextBeforeId: hasMore && messages[0] ? messages[0].id : null,
        ...(contextStats ? { contextStats } : {}),
      });
      return true;
    }
    if (method === 'PATCH') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const hasTitle = 'title' in body;
      const hasArchived = 'archived' in body;
      const hasProject = 'project_id' in body;
      if (!hasTitle && !hasArchived && !hasProject) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'At least one of title, archived, project_id is required' } });
        return true;
      }
      if (hasTitle && (typeof body['title'] !== 'string' || !body['title'].trim())) {
        sendJson(res, 400, { error: { code: 'invalid_title', message: 'title must be a non-empty string' } });
        return true;
      }
      if (hasArchived && typeof body['archived'] !== 'boolean') {
        sendJson(res, 400, { error: { code: 'invalid_archived', message: 'archived must be a boolean' } });
        return true;
      }
      if (hasProject && body['project_id'] !== null && (typeof body['project_id'] !== 'string' || !body['project_id'].trim())) {
        sendJson(res, 400, { error: { code: 'invalid_project_id', message: 'project_id must be a non-empty string or null' } });
        return true;
      }
      if (hasProject && typeof body['project_id'] === 'string' && body['project_id'].trim()) {
        const pid = body['project_id'].trim();
        let proj: unknown = null;
        try {
          proj = dispatcher.projectManager.getProject(pid, tenantId !== undefined ? { tenantId } : {});
        } catch {
          proj = null;
        }
        if (!proj) {
          sendJson(res, 404, { error: { code: 'project_not_found', message: `Project '${pid}' not found` } });
          return true;
        }
      }
      try {
        const patchObj = {
          threadId,
          ...(hasTitle ? { title: String(body['title']) } : {}),
          ...(hasArchived ? { archived: body['archived'] as boolean } : {}),
          ...(hasProject ? { projectId: body['project_id'] as string | null } : {}),
        };
        const updated = dispatcher.chatSessionSync
          ? dispatcher.chatSessionSync.updateThread(patchObj, tenantId)
          : dispatcher.stateStore.upsertChatThreadMeta({
              threadId,
              ...(tenantId !== undefined ? { tenantId } : {}),
              ...(hasTitle ? { title: String(body['title']) } : {}),
              ...(hasArchived ? { archived: body['archived'] as boolean } : {}),
              ...(hasProject ? { projectId: body['project_id'] as string | null } : {}),
            });
        if (!updated) {
          sendJson(res, 404, { error: { code: 'chat_thread_not_found', message: 'Chat thread not found' } });
          return true;
        }
        sendJson(res, 200, { thread: updated });
      } catch (err) {
        if (err instanceof ChatSyncError) {
          sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        } else {
          sendJson(res, 400, { error: { code: 'thread_update_failed', message: err instanceof Error ? err.message : String(err) } });
        }
      }
      return true;
    }
    if (method === 'DELETE') {
      const rawMode = url.searchParams.get('mode');
      if (rawMode && rawMode !== 'chat_only' && rawMode !== 'cleanup' && rawMode !== 'all') {
        sendJson(res, 400, { error: { code: 'invalid_deletion_mode', message: 'mode must be chat_only, cleanup, or all' } });
        return true;
      }
      if (dispatcher.chatSessionSync) {
        try {
          const mode = (rawMode ?? 'chat_only') as 'chat_only' | 'cleanup' | 'all';
          const out = await dispatcher.chatSessionSync.deleteThread({
            threadId,
            ...(tenantId !== undefined ? { tenantId } : {}),
            mode,
          });
          sendJson(res, 200, out);
        } catch (err) {
          if (err instanceof ChatSyncError) {
            sendJson(res, err.status, { error: { code: err.code, message: err.message }, ...(err.preview ? { preview: err.preview } : {}) });
          } else {
            sendJson(res, 400, { error: { code: 'thread_delete_failed', message: err instanceof Error ? err.message : String(err) } });
          }
        }
        return true;
      }
      const deleted = dispatcher.agentTeams.deleteChatThread(threadId, tenantId);
      sendJson(res, 200, { deleted, threadId });
      return true;
    }
  }

  return false;
}
