import fs from 'node:fs';
import { parseSkillMarkdown, scanSharedSkillsCatalog } from '../../core/skills.js';
import { deleteUserSkill, upsertUserSkill } from '../../core/user-skill-store.js';
import type {
  McpNetworkPolicy,
  McpTransportType,
  RoleMcpToolBinding,
  WorkerAdapterName,
  WorkerOutputMode,
  WorkerPromptMode,
} from '../../core/types.js';
import { isBuiltinSystemAssistantId } from '../../core/agent-display.js';
import { createAssistantForExternalWorker } from '../../core/onboarding-service.js';
import { EXTERNAL_WORKER_CAPABILITIES } from '../../core/worker-registry.js';
import { readJsonBody, safeDecodePathSegment, sendJson, type WebRouteContext } from '../http.js';

function parseMcpToolsField(raw: unknown): RoleMcpToolBinding[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  const out: RoleMcpToolBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const server = typeof obj['server'] === 'string' ? obj['server'].trim() : '';
    const allow = Array.isArray(obj['allow'])
      ? obj['allow'].map((t) => String(t).trim()).filter(Boolean)
      : [];
    if (server && allow.length > 0) {
      out.push({ server, allow });
    }
  }
  return out;
}

export async function handleRolesWorkersRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/groups') {
    const groups = dispatcher.registry.listGroups().map((g) => ({
      ...g,
      roles: dispatcher.registry.listAll({ group: g.id }).map((r) => ({
        id: r.id,
        group: r.group,
        name: r.name,
        description: r.description,
        source: r.source,
        enabled: r.enabled,
        groupEnabled: r.groupEnabled,
        effectiveEnabled: r.enabled && r.groupEnabled,
        adapter: r.adapter,
        worker_id: r.worker_id ?? null,
        allowed_workers: r.allowed_workers ?? null,
        default_worker: r.default_worker ?? null,
        capability: r.capability,
        data_policy: r.data_policy,
        sandbox_profile: r.sandbox_profile,
        write_access: r.write_access,
        permission_tier: r.permission_tier ?? 'read',
        tools: r.tools,
        mcp_tools: r.mcp_tools,
        skills: r.skills,
        skill_refs: r.skillContents.map((s) => s.ref ?? s.id ?? s.path),
        timeout_seconds: r.timeout_seconds,
        max_turns: r.max_turns,
        allow_nested_subagents: r.allow_nested_subagents,
        idempotent: r.idempotent,
        max_retries: r.max_retries,
        queue_priority: r.queue_priority ?? 0,
        max_concurrent_tasks: r.max_concurrent_tasks ?? null,
        result_schema: r.result_schema,
        configHash: r.configHash,
        soulContent: r.soulContent,
      })),
    }));
    const tomb = await dispatcher.roleManager.getTombstonedOverrides();
    sendJson(res, 200, {
      tombstoned_role_ids: tomb.roles,
      tombstoned_group_ids: tomb.groups,
      user_roles_dir: dispatcher.roleManager.userRolesDir,
      capabilities: Object.keys(dispatcher.config.capabilityBindings),
      groups,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/skills') {
    const skills = dispatcher.roleManager.listSkills().map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      version: entry.version,
      ref: entry.ref,
      source: entry.source,
      sha256: entry.sha256,
      estimated_tokens: entry.estimated_tokens,
      required_tools: entry.required_tools,
      optional_mcp_servers: entry.optional_mcp_servers,
      tags: entry.tags,
    }));
    sendJson(res, 200, {
      builtin_skills_dir: dispatcher.roleManager.builtinSharedSkillsDir,
      user_skills_dir: dispatcher.roleManager.userSkillsDir,
      skills,
    });
    return true;
  }

  const skillItemMatch = pathname.match(/^\/api\/skills\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && skillItemMatch?.[1] && skillItemMatch[2]) {
    const domain = safeDecodePathSegment(skillItemMatch[1]);
    const name = safeDecodePathSegment(skillItemMatch[2]);
    if (!domain || !name) {
      sendJson(res, 400, { error: { code: 'invalid_skill_id', message: 'Invalid skill identifier' } });
      return true;
    }
    const skillId = `${domain}/${name}`;
    const entry = dispatcher.roleManager.listSkills().find((s) => s.id === skillId);
    if (!entry) {
      sendJson(res, 404, { error: { code: 'skill_not_found', message: `Unknown skill '${skillId}'` } });
      return true;
    }
    try {
      const parsed = parseSkillMarkdown(fs.readFileSync(entry.path, 'utf8'), {
        requireFrontmatter: entry.source === 'builtin_shared',
        expectedId: entry.id,
        sourceLabel: entry.id,
      });
      sendJson(res, 200, {
        skill: {
          id: entry.id,
          name: entry.name,
          description: entry.description,
          version: entry.version,
          ref: entry.ref,
          source: entry.source,
          sha256: entry.sha256,
          estimated_tokens: entry.estimated_tokens,
          required_tools: entry.required_tools,
          optional_mcp_servers: entry.optional_mcp_servers,
          tags: entry.tags,
          content: parsed.body,
        },
      });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_skill', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  if (method === 'PUT' && skillItemMatch?.[1] && skillItemMatch[2]) {
    const domain = safeDecodePathSegment(skillItemMatch[1]);
    const name = safeDecodePathSegment(skillItemMatch[2]);
    try {
      const builtinSkillIds = new Set(
        scanSharedSkillsCatalog({
          builtinSharedSkillsDir: dispatcher.roleManager.builtinSharedSkillsDir,
        }).map((s) => s.id),
      );
      const out = upsertUserSkill({
        userSkillsDir: dispatcher.roleManager.userSkillsDir,
        builtinSharedSkillsDir: dispatcher.roleManager.builtinSharedSkillsDir,
        domain,
        name,
        input: await readJsonBody(req),
        builtinSkillIds,
      });
      dispatcher.reloadRegistry();
      sendJson(res, 200, { skill: out });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_skill', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  if (method === 'DELETE' && skillItemMatch?.[1] && skillItemMatch[2]) {
    const domain = safeDecodePathSegment(skillItemMatch[1]);
    const name = safeDecodePathSegment(skillItemMatch[2]);
    const skillId = `${domain}/${name}`;
    try {
      const builtinSkillIds = new Set(
        scanSharedSkillsCatalog({
          builtinSharedSkillsDir: dispatcher.roleManager.builtinSharedSkillsDir,
        }).map((s) => s.id),
      );
      const userSkillPath = `${dispatcher.roleManager.userSkillsDir}/${domain}/${name}/SKILL.md`;
      if (fs.existsSync(userSkillPath) && !builtinSkillIds.has(skillId)) {
        const refs: string[] = [];
        for (const r of dispatcher.roleManager.loadRegistry().listAll()) {
          if (Array.isArray(r.skills) && r.skills.includes(skillId)) refs.push(`role:${r.id}`);
        }
        for (const a of dispatcher.listAgents()) {
          if (Array.isArray(a.skills) && a.skills.includes(skillId)) refs.push(`agent:${a.id}`);
        }
        if (refs.length > 0) {
          sendJson(res, 409, {
            error: {
              code: 'skill_in_use',
              message: `Skill '${skillId}' is referenced by: ${refs.join(', ')}`,
              references: refs,
            },
          });
          return true;
        }
      }
      const out = deleteUserSkill({
        userSkillsDir: dispatcher.roleManager.userSkillsDir,
        domain,
        name,
        builtinSkillIds,
      });
      if (!out.deleted) {
        sendJson(res, 404, {
          error: { code: 'user_skill_not_found', message: `No user skill '${skillId}' exists` },
        });
        return true;
      }
      dispatcher.reloadRegistry();
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'delete_skill_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/groups') {
    const body = await readJsonBody(req);
    try {
      const group = await dispatcher.roleManager.createGroup({
        id: String(body['id'] ?? ''),
        title: String(body['title'] ?? ''),
        description: typeof body['description'] === 'string' ? body['description'] : '',
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
      });
      dispatcher.reloadRegistry();
      sendJson(res, 201, { group });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_group', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const groupRestoreMatch = pathname.match(/^\/api\/groups\/([^/]+)\/restore-default$/);
  if (method === 'POST' && groupRestoreMatch?.[1]) {
    const groupId = safeDecodePathSegment(groupRestoreMatch[1]);
    try {
      const out = await dispatcher.roleManager.restoreDefaultGroup(groupId);
      dispatcher.reloadRegistry();
      sendJson(res, 200, out);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      sendJson(res, code === 'group_not_found' ? 404 : 400, {
        error: { code: code ?? 'restore_group_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const groupItemMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
  if (groupItemMatch?.[1]) {
    const groupId = safeDecodePathSegment(groupItemMatch[1]);
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        if (typeof body['enabled'] !== 'boolean') {
          throw new Error('PATCH /api/groups/:group requires boolean "enabled"');
        }
        const group = await dispatcher.roleManager.setGroupEnabled(groupId, body['enabled']);
        dispatcher.reloadRegistry();
        sendJson(res, 200, { group });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'invalid_group', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const memberIds = new Set(dispatcher.registry.listAll({ group: groupId }).map((r) => r.id));
        if (memberIds.size > 0) {
          const refs = dispatcher
            .listAgents({})
            .filter(
              (a) =>
                Boolean(a.role && memberIds.has(a.role)) &&
                !isBuiltinSystemAssistantId(a.id) &&
                a.id !== `builtin:${a.role}` &&
                a.id !== `role:${a.role}`,
            )
            .map((a) => a.id);
          if (refs.length > 0) {
            sendJson(res, 409, {
              error: {
                code: 'role_in_use',
                message: `Group '${groupId}' has member roles referenced by Agents: ${refs.join(', ')}`,
                references: refs,
              },
            });
            return true;
          }
        }
        const out = await dispatcher.roleManager.deleteGroup(groupId);
        dispatcher.reloadRegistry();
        sendJson(res, 200, out);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        sendJson(res, code === 'group_not_empty' ? 409 : 400, {
          error: { code: code ?? 'delete_group_failed', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
  }

  if (method === 'POST' && pathname === '/api/roles') {
    const body = await readJsonBody(req);
    try {
      const parsedMcpTools = parseMcpToolsField(body['mcp_tools']) ?? [];
      const dataPolicy = (body['data_policy'] as 'local_only' | 'cloud_allowed') ?? 'local_only';
      const adapter = (body['adapter'] as WorkerAdapterName) ?? 'generic_agent';
      const workerId =
        typeof body['worker_id'] === 'string' && body['worker_id'].trim()
          ? body['worker_id'].trim()
          : undefined;
      const previewRole = {
        id: `${String(body['group'] ?? '')}/${String(body['name'] ?? '')}`,
        adapter,
        worker_id: workerId,
        data_policy: dataPolicy,
        mcp_tools: parsedMcpTools,
      } as unknown as import('../../core/types.js').RoleDefinition;
      if (parsedMcpTools.length > 0) {
        dispatcher.mcpPool.assertRoleBindingsAllowed(previewRole);
      }
      if (adapter === 'cli_worker') {
        dispatcher.workerRegistry.assertRoleWorkerAllowed(previewRole);
      }
      const role = await dispatcher.roleManager.saveRole({
        group: String(body['group'] ?? ''),
        name: String(body['name'] ?? ''),
        description: typeof body['description'] === 'string' ? body['description'] : '',
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
        adapter,
        worker_id: workerId,
        allowed_workers: Array.isArray(body['allowed_workers'])
          ? body['allowed_workers'].map((w) => String(w).trim()).filter(Boolean)
          : undefined,
        default_worker:
          typeof body['default_worker'] === 'string' && body['default_worker'].trim()
            ? body['default_worker'].trim()
            : undefined,
        capability:
          body['capability'] === null || body['capability'] === ''
            ? null
            : String(body['capability'] ?? 'general_research'),
        data_policy: dataPolicy,
        sandbox_profile:
          (body['sandbox_profile'] as 'readonly_local_only' | 'workspace_test_no_net' | 'worktree_rw_no_net') ??
          'readonly_local_only',
        write_access:
          (body['write_access'] as 'none' | 'artifacts_only' | 'workspace_direct' | 'isolated_worktree') ?? 'artifacts_only',
        permission_tier:
          (body['permission_tier'] as 'read' | 'write' | 'execute' | 'deploy' | 'admin') ?? 'read',
        tools: Array.isArray(body['tools'])
          ? body['tools'].map((t) => String(t).trim()).filter(Boolean)
          : ['read'],
        mcp_tools: parsedMcpTools,
        skills: Array.isArray(body['skills'])
          ? body['skills'].map((s) => String(s).trim()).filter(Boolean)
          : undefined,
        allow_nested_subagents:
          typeof body['allow_nested_subagents'] === 'boolean' ? body['allow_nested_subagents'] : undefined,
        timeout_seconds:
          typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : 240,
        max_turns: typeof body['max_turns'] === 'number' ? body['max_turns'] : 4,
        queue_priority: typeof body['queue_priority'] === 'number' ? body['queue_priority'] : undefined,
        max_concurrent_tasks: body['max_concurrent_tasks'] === null
          ? null
          : typeof body['max_concurrent_tasks'] === 'number' ? body['max_concurrent_tasks'] : undefined,
        soulContent: String(body['soulContent'] ?? ''),
      });
      dispatcher.reloadRegistry();
      sendJson(res, 201, { role });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const roleRestoreMatch = pathname.match(/^\/api\/roles\/([^/]+)\/([^/]+)\/restore-default$/);
  if (method === 'POST' && roleRestoreMatch?.[1] && roleRestoreMatch[2]) {
    const groupId = safeDecodePathSegment(roleRestoreMatch[1]);
    const roleName = safeDecodePathSegment(roleRestoreMatch[2]);
    try {
      const out = await dispatcher.roleManager.restoreDefaultRole(groupId, roleName);
      dispatcher.reloadRegistry();
      sendJson(res, 200, out);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      sendJson(res, code === 'not_builtin_role' ? 400 : 400, {
        error: { code: code ?? 'restore_role_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const roleItemMatch = pathname.match(/^\/api\/roles\/([^/]+)\/([^/]+)$/);
  if (roleItemMatch?.[1] && roleItemMatch[2]) {
    const groupId = safeDecodePathSegment(roleItemMatch[1]);
    const roleName = safeDecodePathSegment(roleItemMatch[2]);
    const canonicalId = `${groupId}/${roleName}`;

    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const parsedMcpTools = parseMcpToolsField(body['mcp_tools']);
        const dataPolicy = (body['data_policy'] as 'local_only' | 'cloud_allowed') ?? 'local_only';
        const adapter = (body['adapter'] as WorkerAdapterName) ?? 'generic_agent';
        const workerId =
          typeof body['worker_id'] === 'string' && body['worker_id'].trim()
            ? body['worker_id'].trim()
            : undefined;
        const effectiveMcpTools =
          parsedMcpTools ?? dispatcher.registry.get(canonicalId)?.mcp_tools ?? [];
        const previewRole = {
          id: canonicalId,
          adapter,
          worker_id: workerId,
          data_policy: dataPolicy,
          mcp_tools: effectiveMcpTools,
        } as unknown as import('../../core/types.js').RoleDefinition;
        if (effectiveMcpTools.length > 0) {
          dispatcher.mcpPool.assertRoleBindingsAllowed(previewRole);
        }
        if (adapter === 'cli_worker') {
          dispatcher.workerRegistry.assertRoleWorkerAllowed(previewRole);
        }
        const role = await dispatcher.roleManager.saveRole({
          group: groupId,
          name: roleName,
          description: typeof body['description'] === 'string' ? body['description'] : undefined,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
          adapter,
          worker_id: workerId,
          allowed_workers: Array.isArray(body['allowed_workers'])
            ? body['allowed_workers'].map((w) => String(w).trim()).filter(Boolean)
            : undefined,
          default_worker:
            typeof body['default_worker'] === 'string' && body['default_worker'].trim()
              ? body['default_worker'].trim()
              : undefined,
          allow_nested_subagents:
            typeof body['allow_nested_subagents'] === 'boolean' ? body['allow_nested_subagents'] : undefined,
          capability:
            body['capability'] === null || body['capability'] === ''
              ? null
              : String(body['capability'] ?? 'general_research'),
          data_policy: dataPolicy,
          sandbox_profile:
            (body['sandbox_profile'] as 'readonly_local_only' | 'workspace_test_no_net' | 'worktree_rw_no_net') ??
            'readonly_local_only',
          write_access:
            (body['write_access'] as 'none' | 'artifacts_only' | 'isolated_worktree') ?? 'artifacts_only',
          permission_tier: typeof body['permission_tier'] === 'string'
            ? body['permission_tier'] as 'read' | 'write' | 'execute' | 'deploy' | 'admin'
            : undefined,
          tools: Array.isArray(body['tools'])
            ? body['tools'].map((t) => String(t).trim()).filter(Boolean)
            : undefined,
          mcp_tools: parsedMcpTools,
          skills: Array.isArray(body['skills'])
            ? body['skills'].map((s) => String(s).trim()).filter(Boolean)
            : undefined,
          timeout_seconds:
            typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : undefined,
          max_turns: typeof body['max_turns'] === 'number' ? body['max_turns'] : undefined,
          queue_priority: typeof body['queue_priority'] === 'number' ? body['queue_priority'] : undefined,
          max_concurrent_tasks: body['max_concurrent_tasks'] === null
            ? null
            : typeof body['max_concurrent_tasks'] === 'number' ? body['max_concurrent_tasks'] : undefined,
          soulContent: String(body['soulContent'] ?? ''),
        });
        dispatcher.reloadRegistry();
        sendJson(res, 200, { role });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }

    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        if (typeof body['enabled'] !== 'boolean') {
          throw new Error('PATCH /api/roles/:group/:name requires boolean "enabled"');
        }
        const role = await dispatcher.roleManager.setRoleEnabled(canonicalId, body['enabled']);
        dispatcher.reloadRegistry();
        sendJson(res, 200, { role });
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }

    if (method === 'DELETE') {
      try {
        const refs = dispatcher
          .listAgents({})
          .filter(
            (a) =>
              a.role === canonicalId &&
              a.id !== `builtin:${canonicalId}` &&
              a.id !== `role:${canonicalId}` &&
              !isBuiltinSystemAssistantId(a.id),
          )
          .map((a) => a.id);
        if (refs.length > 0) {
          sendJson(res, 409, {
            error: {
              code: 'role_in_use',
              message: `Role '${canonicalId}' is referenced by Agents: ${refs.join(', ')}`,
              references: refs,
            },
          });
          return true;
        }
        const out = await dispatcher.roleManager.deleteOrRevertRole(groupId, roleName);
        dispatcher.reloadRegistry();
        sendJson(res, 200, out);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        sendJson(res, code === 'role_not_found' ? 404 : 400, {
          error: { code: code ?? 'delete_role_failed', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/workers') {
    const st = await dispatcher.getStatus();
    const piState = st.worker_health?.builtin_adapters?.pi_worker?.state
      ?? (st.workerRuntimes.pi.available ? 'ready' : st.workerRuntimes.pi.fallbackEnabled ? 'degraded_fallback' : 'unavailable');
    sendJson(res, 200, {
      config_path: dispatcher.workerRegistry.configPath,
      pi: { ...st.workerRuntimes.pi, state: piState },
      workers: dispatcher.workerRegistry.listWorkers(),
      presets: dispatcher.workerRegistry.listPresets(),
    });
    return true;
  }

  const workerTestMatch = pathname.match(/^\/api\/workers\/([^/]+)\/test$/);
  if (method === 'POST' && workerTestMatch?.[1]) {
    const workerId = safeDecodePathSegment(workerTestMatch[1]);
    try {
      const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
      const live = body['live'] === true || url.searchParams.get('live') === '1' || url.searchParams.get('live') === 'true';
      const result = live
        ? await dispatcher.workerRegistry.liveSmokeTestWorker(workerId)
        : await dispatcher.workerRegistry.testWorker(workerId);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        workerId,
        command: '',
        resolvedPath: null,
        envOk: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const workerAssistantMatch = pathname.match(/^\/api\/workers\/([^/]+)\/create-assistant$/);
  if (method === 'POST' && workerAssistantMatch?.[1]) {
    const workerId = safeDecodePathSegment(workerAssistantMatch[1]);
    try {
      const result = createAssistantForExternalWorker(dispatcher, workerId);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const workerItemMatch = pathname.match(/^\/api\/workers\/([^/]+)$/);
  if (workerItemMatch?.[1]) {
    const workerId = safeDecodePathSegment(workerItemMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const parseEnv = (v: unknown): Record<string, string> | undefined => {
          if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
          const rec: Record<string, string> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            if (k.trim() && val !== undefined && val !== null) rec[k.trim()] = String(val);
          }
          return rec;
        };
        const worker = await dispatcher.saveWorker({
          id: workerId,
          title: typeof body['title'] === 'string' ? body['title'] : undefined,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
          description: typeof body['description'] === 'string' ? body['description'] : '',
          command: String(body['command'] ?? ''),
          args: Array.isArray(body['args']) ? body['args'].map((a) => String(a)) : [],
          ...(body['protocol'] === 'cli' || body['protocol'] === 'acp'
            ? { protocol: body['protocol'] }
            : {}),
          prompt_mode: (body['prompt_mode'] as WorkerPromptMode) ?? 'arg',
          output_mode: (body['output_mode'] as WorkerOutputMode) ?? 'text',
          ...(body['capabilities'] === null
            ? { capabilities: null }
            : Array.isArray(body['capabilities'])
              ? {
                  capabilities: body['capabilities']
                    .map((c) => String(c))
                    .filter((c): c is (typeof EXTERNAL_WORKER_CAPABILITIES)[number] =>
                      (EXTERNAL_WORKER_CAPABILITIES as readonly string[]).includes(c),
                    ),
                }
              : {}),
          env: parseEnv(body['env']),
          ...(body['auth_check'] === null
            ? { auth_check: null }
            : body['auth_check'] && typeof body['auth_check'] === 'object' && !Array.isArray(body['auth_check'])
              ? { auth_check: body['auth_check'] as import('../../core/types.js').ExternalWorkerAuthCheckConfig }
              : {}),
          ...(typeof body['inference_mode'] === 'string'
            ? { inference_mode: body['inference_mode'] as import('../../core/types.js').ExternalWorkerInferenceMode }
            : {}),
          ...(body['backend'] === null || typeof body['backend'] === 'string' ? { backend: body['backend'] } : {}),
          ...(body['model_id'] === null || typeof body['model_id'] === 'string' ? { model_id: body['model_id'] } : {}),
          ...(typeof body['use_node_backend_proxy'] === 'boolean'
            ? { use_node_backend_proxy: body['use_node_backend_proxy'] }
            : {}),
          network_policy: (body['network_policy'] as McpNetworkPolicy) ?? 'allow_egress',
          use_os_sandbox: typeof body['use_os_sandbox'] === 'boolean' ? body['use_os_sandbox'] : false,
          fallback_to_builtin:
            typeof body['fallback_to_builtin'] === 'boolean' ? body['fallback_to_builtin'] : true,
          fallback_on_error:
            typeof body['fallback_on_error'] === 'boolean' ? body['fallback_on_error'] : false,
          timeout_seconds:
            typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : 300,
        });
        sendJson(res, 200, { worker });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_worker',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        if (typeof body['enabled'] !== 'boolean') {
          throw new Error('PATCH /api/workers/:id requires boolean "enabled"');
        }
        const worker = await dispatcher.workerRegistry.setWorkerEnabled(
          workerId,
          body['enabled'],
        );
        sendJson(res, 200, { worker });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_worker',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const out = await dispatcher.workerRegistry.deleteWorker(workerId);
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'delete_worker_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
  }

  const workerBindMatch = pathname.match(/^\/api\/workers\/([^/]+)\/bind$/);
  if (workerBindMatch?.[1] && method === 'POST') {
    const workerRef = safeDecodePathSegment(workerBindMatch[1]);
    try {
      const body = await readJsonBody(req);
      const groups = Array.isArray(body['groups'])
        ? body['groups'].map((g) => String(g).trim()).filter(Boolean)
        : [];
      const roles = Array.isArray(body['roles'])
        ? body['roles'].map((r) => String(r).trim()).filter(Boolean)
        : [];
      const setDefault = Boolean(body['set_default']);
      const unbind = Boolean(body['unbind']);
      const result = await dispatcher.roleManager.bindWorkerToTargets(
        { workerRef, groups, roles, setDefault, unbind },
        dispatcher.workerRegistry,
      );
      dispatcher.reloadRegistry();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'worker_bind_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/backends') {
    let healthMap: Map<string, import('../../core/types.js').BackendHealth> | undefined;
    if (url.searchParams.get('probe') === '1') {
      const checks = await Promise.all(
        Array.from(dispatcher.backends.values()).map((b) => b.healthCheck()),
      );
      healthMap = new Map(checks.map((c) => [c.backend, c]));
    }
    const snapshot = dispatcher.backendStore.getPublicSnapshot(healthMap);
    const poolHealth = dispatcher.getBackendPoolHealth();
    const builtinRoles = dispatcher.registry
      .listAll()
      .filter((r) => r.source === 'builtin' && r.adapter !== 'tool_worker')
      .map((r) => ({
        id: r.id,
        name: r.name,
        capability: r.capability,
        data_policy: r.data_policy,
      }));
    sendJson(res, 200, {
      ...snapshot,
      pool_health: poolHealth,
      trust_mode: dispatcher.config.security.trustMode ?? 'personal',
      builtin_roles: builtinRoles,
      available_drivers: [
        'openai_compat',
        'llamacpp_openai',
        'omlx_openai',
        'vllm_openai',
        'sglang_openai',
      ],
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/backends/health') {
    const backendFilter = url.searchParams.get('backend')?.trim() || undefined;
    sendJson(res, 200, dispatcher.getBackendPoolHealth(backendFilter));
    return true;
  }

  if (method === 'POST' && pathname === '/api/backends/test') {
    const body = await readJsonBody(req);
    try {
      const baseUrl = String(body['base_url'] ?? '').trim();
      const name = typeof body['name'] === 'string' ? body['name'].trim() : 'draft';
      if (!baseUrl) {
        throw new Error('base_url is required');
      }
      const result = await dispatcher.testBackendConfig({
        name,
        driver: (body['driver'] as import('../../core/types.js').BackendConfig['driver']) ?? 'openai_compat',
        base_url: baseUrl,
        health_check: typeof body['health_check'] === 'string' ? body['health_check'] : '/v1/models',
        api_key: typeof body['api_key'] === 'string' ? body['api_key'] : undefined,
        api_key_env: typeof body['api_key_env'] === 'string' ? body['api_key_env'] : undefined,
        clear_api_key: body['clear_api_key'] === true,
        is_local: typeof body['is_local'] === 'boolean' ? body['is_local'] : false,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        backend: 'draft',
        driver: 'openai_compat',
        baseUrl: '',
        latencyMs: 0,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === 'PUT' && pathname === '/api/backends/config') {
    const body = await readJsonBody(req);
    try {
      const rawBudget = typeof body['reasoning_budget'] === 'string' ? body['reasoning_budget'].trim() : undefined;
      const reasoningBudget =
        rawBudget === 'small' || rawBudget === 'medium' || rawBudget === 'large'
          ? rawBudget
          : rawBudget !== undefined
            ? (() => {
                throw new Error(`Invalid reasoning_budget '${rawBudget}': expected small | medium | large`);
              })()
            : undefined;
      const snapshot = dispatcher.backendStore.saveBindingsAndPolicy({
        allow_cloud_for_builtin_roles:
          typeof body['allow_cloud_for_builtin_roles'] === 'boolean'
            ? body['allow_cloud_for_builtin_roles']
            : undefined,
        ...(reasoningBudget !== undefined ? { reasoning_budget: reasoningBudget } : {}),
        role_policy_overrides:
          body['role_policy_overrides'] &&
          typeof body['role_policy_overrides'] === 'object' &&
          !Array.isArray(body['role_policy_overrides'])
            ? (body['role_policy_overrides'] as Record<string, import('../../core/types.js').DataPolicy>)
            : undefined,
        capability_bindings:
          body['capability_bindings'] &&
          typeof body['capability_bindings'] === 'object' &&
          !Array.isArray(body['capability_bindings'])
            ? (body['capability_bindings'] as Record<
                string,
                {
                  backend: string;
                  model_id: string;
                  reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
                  max_context_tokens?: number;
                  max_output_tokens?: number;
                  fallbacks?: import('../../core/types.js').CapabilityFallbackTarget[];
                }
              >)
            : undefined,
      });
      const reloaded = dispatcher.reloadBackends();
      sendJson(res, 200, { snapshot, reloaded, pool_health: dispatcher.getBackendPoolHealth() });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'invalid_backend_config',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const backendModelsProbeMatch = pathname.match(/^\/api\/backends\/([^/]+)\/models\/probe$/);
  if (method === 'POST' && backendModelsProbeMatch?.[1]) {
    const backendName = safeDecodePathSegment(backendModelsProbeMatch[1]);
    const body = await readJsonBody(req);
    try {
      const modelIds = Array.isArray(body['model_ids'])
        ? body['model_ids'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : (typeof body['model_id'] === 'string' && body['model_id'].trim() ? [body['model_id'].trim()] : undefined);
      const summary = await dispatcher.probeBackendModels(backendName, {
        modelIds,
        force: body['force'] !== false,
        checkTools: body['check_tools'] !== false,
      });
      sendJson(res, 200, {
        summary,
        pool_health: dispatcher.getBackendPoolHealth(backendName),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'model_probe_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const backendModelToggleMatch = pathname.match(/^\/api\/backends\/([^/]+)\/models\/(.+)$/);
  if (method === 'PATCH' && backendModelToggleMatch?.[1] && backendModelToggleMatch?.[2]) {
    const backendName = safeDecodePathSegment(backendModelToggleMatch[1]);
    const modelId = safeDecodePathSegment(backendModelToggleMatch[2]);
    const body = await readJsonBody(req);
    try {
      if (typeof body['enabled'] !== 'boolean') {
        throw new Error('enabled boolean is required');
      }
      const backend = dispatcher.setBackendModelEnabled(backendName, modelId, body['enabled'], {
        ...(typeof body['priority'] === 'number' ? { priority: body['priority'] } : {}),
        ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
        ...(typeof body['supports_tools'] === 'boolean' ? { supports_tools: body['supports_tools'] } : {}),
      });
      sendJson(res, 200, {
        backend,
        snapshot: dispatcher.backendStore.getPublicSnapshot(),
        pool_health: dispatcher.getBackendPoolHealth(backendName),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'model_toggle_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const backendKeyToggleMatch = pathname.match(/^\/api\/backends\/([^/]+)\/keys\/([^/]+)$/);
  if (method === 'PATCH' && backendKeyToggleMatch?.[1] && backendKeyToggleMatch?.[2]) {
    const backendName = safeDecodePathSegment(backendKeyToggleMatch[1]);
    const keyId = safeDecodePathSegment(backendKeyToggleMatch[2]);
    const body = await readJsonBody(req);
    try {
      if (typeof body['enabled'] !== 'boolean') {
        throw new Error('enabled boolean is required');
      }
      const backend = dispatcher.setBackendKeyEnabled(backendName, keyId, body['enabled']);
      sendJson(res, 200, {
        backend,
        snapshot: dispatcher.backendStore.getPublicSnapshot(),
        pool_health: dispatcher.getBackendPoolHealth(backendName),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'key_toggle_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const backendTestMatch = pathname.match(/^\/api\/backends\/([^/]+)\/test$/);
  if (method === 'POST' && backendTestMatch?.[1]) {
    const backendName = safeDecodePathSegment(backendTestMatch[1]);
    try {
      const result = await dispatcher.testBackendConfig(backendName);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        backend: backendName,
        driver: 'unknown',
        baseUrl: '',
        latencyMs: 0,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const buildSaveBackendInput = (body: Record<string, unknown>): import('../../core/backend-store.js').SaveBackendInput => ({
    driver: (body['driver'] as import('../../core/types.js').BackendConfig['driver']) ?? 'openai_compat',
    base_url: String(body['base_url'] ?? ''),
    health_check: typeof body['health_check'] === 'string' ? body['health_check'] : undefined,
    api_key: typeof body['api_key'] === 'string' ? body['api_key'] : undefined,
    api_key_env: typeof body['api_key_env'] === 'string' ? body['api_key_env'] : undefined,
    clear_api_key: body['clear_api_key'] === true,
    ...(Array.isArray(body['api_keys']) ? { api_keys: body['api_keys'] as import('../../core/backend-store.js').SaveBackendApiKeyInput[] } : {}),
    ...(body['key_strategy'] === 'round_robin' || body['key_strategy'] === 'failover'
      ? { key_strategy: body['key_strategy'] }
      : {}),
    ...(body['compat'] && typeof body['compat'] === 'object' && !Array.isArray(body['compat'])
      ? { compat: body['compat'] as import('../../core/types.js').BackendCompatOptions }
      : {}),
    ...(Array.isArray(body['models'])
      ? { models: body['models'] as NonNullable<import('../../core/backend-store.js').SaveBackendInput['models']> }
      : {}),
    ...(body['probe'] && typeof body['probe'] === 'object' && !Array.isArray(body['probe'])
      ? { probe: body['probe'] as Partial<import('../../core/types.js').BackendProbeConfig> }
      : {}),
    is_local: typeof body['is_local'] === 'boolean' ? body['is_local'] : false,
  });

  if (method === 'POST' && pathname === '/api/backends') {
    const body = await readJsonBody(req);
    try {
      const backendName = String(body['name'] ?? '').trim();
      const backend = dispatcher.backendStore.saveBackend(backendName, buildSaveBackendInput(body));
      dispatcher.reloadBackends();
      sendJson(res, 200, {
        backend,
        snapshot: dispatcher.backendStore.getPublicSnapshot(),
        pool_health: dispatcher.getBackendPoolHealth(),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'invalid_backend',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const backendItemMatch = pathname.match(/^\/api\/backends\/([^/]+)$/);
  if (backendItemMatch?.[1]) {
    const backendName = safeDecodePathSegment(backendItemMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const backend = dispatcher.backendStore.saveBackend(backendName, buildSaveBackendInput(body));
        dispatcher.reloadBackends();
        sendJson(res, 200, {
          backend,
          snapshot: dispatcher.backendStore.getPublicSnapshot(),
          pool_health: dispatcher.getBackendPoolHealth(),
        });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_backend',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const out = dispatcher.backendStore.deleteBackend(backendName);
        dispatcher.reloadBackends();
        sendJson(res, 200, { ...out, snapshot: dispatcher.backendStore.getPublicSnapshot() });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'delete_backend_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/mcp-servers') {
    sendJson(res, 200, {
      config_path: dispatcher.mcpPool.configPath,
      servers: dispatcher.mcpPool.listServers(),
      presets: dispatcher.mcpPool.listPresets(),
    });
    return true;
  }

  const mcpTestMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)\/test$/);
  if (method === 'POST' && mcpTestMatch?.[1]) {
    const serverId = safeDecodePathSegment(mcpTestMatch[1]);
    try {
      const result = await dispatcher.mcpPool.testAndDiscover(serverId);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        serverId,
        latencyMs: 0,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const mcpItemMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)$/);
  if (mcpItemMatch?.[1]) {
    const serverId = safeDecodePathSegment(mcpItemMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const parseStringRecord = (v: unknown): Record<string, string> | undefined => {
          if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
          const rec: Record<string, string> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            if (k.trim() && val !== undefined && val !== null) {
              rec[k.trim()] = String(val);
            }
          }
          return Object.keys(rec).length > 0 ? rec : undefined;
        };
        const server = await dispatcher.mcpPool.saveServer({
          id: serverId,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
          transport: (body['transport'] as McpTransportType) ?? 'stdio',
          description: typeof body['description'] === 'string' ? body['description'] : '',
          command: typeof body['command'] === 'string' ? body['command'] : undefined,
          args: Array.isArray(body['args'])
            ? body['args'].map((a) => String(a))
            : undefined,
          cwd: typeof body['cwd'] === 'string' ? body['cwd'] : undefined,
          env: parseStringRecord(body['env']),
          url: typeof body['url'] === 'string' ? body['url'] : undefined,
          headers: parseStringRecord(body['headers']),
          network_policy: (body['network_policy'] as McpNetworkPolicy) ?? 'local_only',
          max_concurrency:
            typeof body['max_concurrency'] === 'number' ? body['max_concurrency'] : undefined,
          tool_timeout_seconds:
            typeof body['tool_timeout_seconds'] === 'number'
              ? body['tool_timeout_seconds']
              : undefined,
          idle_ttl_seconds:
            typeof body['idle_ttl_seconds'] === 'number' ? body['idle_ttl_seconds'] : undefined,
        });
        sendJson(res, 200, { server });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_mcp_server',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        if (typeof body['enabled'] !== 'boolean') {
          throw new Error('PATCH /api/mcp-servers/:id requires boolean "enabled"');
        }
        const server = await dispatcher.mcpPool.setServerEnabled(
          serverId,
          body['enabled'],
        );
        sendJson(res, 200, { server });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_mcp_server',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const out = await dispatcher.mcpPool.deleteServer(serverId);
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'delete_mcp_server_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
  }

  return false;
}
