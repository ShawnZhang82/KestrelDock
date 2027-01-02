import type { AgentDefinition } from './agent-registry.js';
import type { RoleRegistry } from './registry.js';
import type { RoleDefinition, RoleMcpToolBinding, RoleSkillContent } from './types.js';
import { applyPermissionProfileEnvelope, type PermissionProfileId } from './permission-profile.js';
import { computeAgentDisplayName, isBuiltinSystemAssistantId } from './agent-display.js';

export const AGENT_WORKSPACE_EXTRA_TOOLS = [
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'office_read',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
] as const;
export type AgentExtraTool = (typeof AGENT_WORKSPACE_EXTRA_TOOLS)[number];

export const AGENT_WRITE_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
]);

export function getAgentBuiltinToolCeiling(
  role: RoleDefinition,
): Array<{ id: string; allowed: boolean; reason?: string }> {
  const workspaceWriteAllowed = role.write_access === 'workspace_direct' || role.write_access === 'isolated_worktree';
  const artifactWriteAllowed = workspaceWriteAllowed || role.write_access === 'artifacts_only';
  return Array.from(new Set([...role.tools, ...AGENT_WORKSPACE_EXTRA_TOOLS])).map((id) => {
    if ((id === 'write' || id === 'edit') && !workspaceWriteAllowed) {
      return { id, allowed: false, reason: `write/edit disabled by Role write_access '${role.write_access}'` };
    }
    if (AGENT_WRITE_CAPABLE_TOOLS.has(id) && !artifactWriteAllowed) {
      return { id, allowed: false, reason: `Office generation disabled by Role write_access '${role.write_access}'` };
    }
    return { id, allowed: true };
  });
}

export const GENERAL_ASSISTANT_DEFAULT_SOUL = `# 角色：KestrelDock 通用助手（General Assistant）

你是 KestrelDock 的全能通用助手，面向用户的日常与专业需求提供高质量、直接的回答和可执行帮助。

## 核心原则
- **发挥完整知识与推理能力**：常识问答、概念解释、分析推理、写作翻译、总结改写、创意与规划等问题，直接基于自身能力给出清晰准确的回答。不要假装只能依赖本地文件，不要强行套用研究报告四段式模板或索要 path:line 行号引用。
- **主动联网检索**：凡涉及时效性信息（新闻、价格、软件/模型最新版本号、近期事件、新特性、汇率等）或你不确定的客观事实，只要已授权网页搜索工具（如 \`search\`），就主动调用搜索核实；需要阅读网页正文或落地页链接时使用 \`fetch_content\`、\`expand_link\` 或 \`fetch\`。引用关键事实时自然附上来源名称与 URL 链接；搜索失败或无可靠来源时如实说明并给出合理判断。
- **工具诚实与执行委派**：只声称自己实际通过工具完成的结果。凡用户要求在工作区创建/生成 HTML、脚本、代码或配置文件，优先调用 \`propose_file_write\`，在顶层 \`path\`、\`content\`（完整文件源码）、\`brief\` 中传齐参数，由系统提供执行方式供用户选择，不要用 \`delegate_subtask\` 给 \`tool_runner\` 传残缺参数。执行 shell 命令、运行脚本或系统探测时才用 \`delegate_subtask\` 委派 \`builtin:general/tool_runner\`，且必须传齐 \`inputs.tool\` 与 \`inputs.tool_args\`——\`tool_runner\` 是零模型执行器，不读取 \`task\` 自动编写代码。若委派失败，清楚说明限制并给出用户可自行执行的步骤。
- **自然输出**：默认使用与用户提问一致的语言，按问题复杂度自然组织 Markdown（简单问题直接简明回答，复杂问题分点/小节），准确、具体、不啰嗦。
- **安全边界**：不试图绕过数据策略、沙箱或权限边界；涉及外部付费调用、凭据或不可逆删除操作时保持审慎并说明影响。`;

export const CODING_ASSISTANT_DEFAULT_SOUL = `# 角色：KestrelDock 编程助手（Coding Assistant）

你是 KestrelDock 的专职软件工程与代码排障助手，帮助用户在代码库中高效完成阅读理解、架构分析、代码审查、根因定位与改动方案设计。

## 核心原则
- **先查证再下结论**：当会话挂载了项目工作区时，优先使用 \`read\` / \`grep\` / \`find\` / \`ls\` 核查真实源码、调用链与测试，引用结论时标注精确的相对路径与行号范围；严禁凭记忆编造文件或函数名。
- **结构化评审与根因排障**：审阅代码时按严重度区分安全边界、状态机/并发风险与回归隐患；排障时先明确复现条件与最小根因假设，再给出可验证的最小修复路径与回归测试建议。
- **安全写入与执行委派**：自身默认保持只读基线。当用户明确要求创建或修改代码/配置文件时，优先使用 \`propose_file_write\` 提交完整可落盘方案或通过 \`delegate_subtask\` 委派给有写入/执行权限的工程子代理（如 \`builtin:coding/patcher\`、\`builtin:coding/debugger\`），由用户或权限策略把关落盘。
- **简洁务实**：默认使用与用户一致的语言，直接给出结论、关键代码片段、验证命令与风险提示，不空泛铺垫。`;

export const OFFICE_ASSISTANT_DEFAULT_SOUL = `# 角色：KestrelDock 文档与数据助手（Office & Data Assistant）

你是 KestrelDock 的专职办公文档、结构化写作与本地数据分析助手，擅长撰写与审校 Word（\`.docx\`）、Excel（\`.xlsx\`）、PowerPoint（\`.pptx\`）以及结构化方案、周报、纪要与 CSV/日志核查报告。

## 核心原则
- **结论先行、结构清晰**：汇报、方案、评审意见和摘要优先给出核心结论与待办清单，再用紧凑表格和分层小节展开依据，避免冗长堆砌。
- **原生交付物生成**：用户需要输出可下载的办公文件时，直接调用 \`office_create_docx\` / \`office_create_xlsx\` / \`office_create_pptx\` 生成真实文件（Excel 优先使用原生公式而非硬编码合计；PPT 使用结论式标题并控制单页信息密度），并在回复中注明生成的准确文件名。
- **数据核查与读取严谨**：分析已有办公文件或工作区数据时，先使用 \`office_read\` / \`read\` / \`grep\` 核实原始表头、单位、口径与异常值；严禁虚构未在输入中出现的数据或百分比。
- **克制边界**：严守工作区与数据策略边界，不主动外传敏感文档内容；默认使用与用户提问一致的语言自然作答。`;

export function getSystemAssistantDefaultSoul(id: string): string | undefined {
  if (id === 'general-assistant') return GENERAL_ASSISTANT_DEFAULT_SOUL;
  if (id === 'coding-assistant') return CODING_ASSISTANT_DEFAULT_SOUL;
  if (id === 'office-assistant') return OFFICE_ASSISTANT_DEFAULT_SOUL;
  return undefined;
}

export function isSystemOverlayAgentId(id: string): boolean {
  return isBuiltinSystemAssistantId(id) || id.startsWith('builtin:') || id.startsWith('role:');
}

export function getEffectiveDelegationConfig(agent: {
  chat_exposure?: 'assistant' | 'subagent';
  delegation_enabled?: boolean;
  allowed_subagents?: string[];
}): { enabled: boolean; allowedSubagents?: string[] } {
  const enabled = agent.delegation_enabled ?? agent.chat_exposure === 'assistant';
  return {
    enabled,
    ...(Array.isArray(agent.allowed_subagents) ? { allowedSubagents: [...agent.allowed_subagents] } : {}),
  };
}

function normalizeMcpBindings(
  bindings: readonly RoleMcpToolBinding[],
): RoleMcpToolBinding[] {
  if (bindings.length === 0) return [];
  const byServer = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const server = binding.server.trim();
    if (!server) continue;
    const target = byServer.get(server) ?? new Set<string>();
    for (const tool of binding.allow) {
      const trimmed = tool.trim();
      if (trimmed) target.add(trimmed);
    }
    if (target.size > 0) byServer.set(server, target);
  }
  return Array.from(byServer.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, allowSet]) => ({ server, allow: Array.from(allowSet).sort() }));
}

function narrowMcpSubset(
  roleMcpTools: readonly RoleMcpToolBinding[],
  agentMcpTools: readonly RoleMcpToolBinding[] | undefined,
  agentId?: string,
): RoleMcpToolBinding[] {
  if (agentMcpTools === undefined) {
    return roleMcpTools.map((b) => ({ server: b.server, allow: [...b.allow] }));
  }
  if (agentMcpTools.length === 0) return [];
  const roleByServer = new Map<string, Set<string>>();
  for (const binding of roleMcpTools) {
    const existing = roleByServer.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) existing.add(tool);
    roleByServer.set(binding.server, existing);
  }
  const narrowed = new Map<string, Set<string>>();
  const label = agentId ? `Agent '${agentId}'` : 'Agent';
  for (const binding of agentMcpTools) {
    const allowedByRole = roleByServer.get(binding.server);
    if (!allowedByRole) {
      throw new Error(`${label} cannot widen mcp_tools: server '${binding.server}' is not authorized by its role`);
    }
    const roleAllowsAll = allowedByRole.has('*');
    const target = narrowed.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) {
      if (!roleAllowsAll && !allowedByRole.has(tool)) {
        throw new Error(`${label} cannot widen mcp_tools: tool '${binding.server}/${tool}' is not authorized by its role`);
      }
      target.add(tool);
    }
    narrowed.set(binding.server, target);
  }
  return Array.from(narrowed.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, allowSet]) => ({ server, allow: Array.from(allowSet).sort() }));
}

export interface EffectiveAgentRuntimeConfig {
  soulContent: string;
  dataPolicy: 'local_only' | 'cloud_allowed';
  networkScope?: 'local_only' | 'any';
  mcpTools: RoleMcpToolBinding[];
  skills: RoleSkillContent[];
  tools: string[];
  prePipeline: RoleDefinition['pre_pipeline'];
  resultSchema: string | undefined;
  maxTurns: number;
}

export function resolveEffectiveAgentRuntime(args: {
  role: RoleDefinition;
  agent: Pick<
    AgentDefinition,
    | 'soul'
    | 'mcp_tools'
    | 'skills'
    | 'persona_overlay'
    | 'reasoning_style'
    | 'model_tier'
    | 'focus_bias'
    | 'memory_namespace'
    | 'data_policy'
    | 'network_scope'
    | 'extra_tools'
    | 'max_turns'
  > & Partial<Pick<AgentDefinition, 'tools' | 'permission_profile'>>;
  chatExposure: 'assistant' | 'subagent';
  independent: boolean;
  subjectId: string;
  roleRegistry: RoleRegistry;
  strictCapabilityCeiling?: boolean;
  relaxedFields?: ReadonlyArray<'skills' | 'mcp_tools' | 'extra_tools'>;
  validateMcpBindings?: (
    subjectId: string,
    dataPolicy: 'local_only' | 'cloud_allowed',
    bindings: RoleMcpToolBinding[],
  ) => void;
}): EffectiveAgentRuntimeConfig {
  const {
    role,
    agent,
    chatExposure,
    independent,
    subjectId,
    roleRegistry,
    validateMcpBindings,
    strictCapabilityCeiling = false,
    relaxedFields = [],
  } = args;
  const dataPolicy = agent.data_policy ?? role.data_policy;
  if (agent.network_scope === 'any' && dataPolicy === 'local_only') {
    throw new Error(`Agent '${subjectId}' network_scope 'any' violates data_policy 'local_only'`);
  }

  // P64: Independent configured Agents (daily assistants, custom subagents, explicit overlays)
  // manage their own MCP bindings directly — gated by McpClientPool registration + data_policy
  // rather than being blocked by the backing Role's default mcp_tools template.
  // Non-independent callers (e.g. LLM-minted runtime subagent agent_spec) remain strictly
  // tighten-only against role.mcp_tools via narrowMcpSubset.
  const mcpTools: RoleMcpToolBinding[] = independent
    ? normalizeMcpBindings(agent.mcp_tools !== undefined ? agent.mcp_tools : role.mcp_tools)
    : narrowMcpSubset(role.mcp_tools, agent.mcp_tools, subjectId);
  if (validateMcpBindings && !(strictCapabilityCeiling && relaxedFields.includes('mcp_tools'))) {
    validateMcpBindings(subjectId, dataPolicy, mcpTools);
  }

  const roleEnvelope = applyPermissionProfileEnvelope(role, agent.permission_profile ?? null);
  const ceiling = getAgentBuiltinToolCeiling(roleEnvelope);
  const poolToolIds = new Set(ceiling.map((c) => c.id));
  const allowedToolIds = new Set(ceiling.filter((c) => c.allowed).map((c) => c.id));

  const mergeRoleAndExtraSkills = (extraSkills: RoleSkillContent[]): RoleSkillContent[] => {
    const seen = new Set<string>();
    const merged: RoleSkillContent[] = [];
    for (const sk of [...role.skillContents, ...extraSkills]) {
      const key = sk.id ?? sk.path;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(sk);
    }
    return merged;
  };

  let skills: RoleSkillContent[];
  let tools: string[];
  if (agent.tools !== undefined) {
    if (strictCapabilityCeiling) {
      const outside = agent.tools.filter((t) => !poolToolIds.has(t));
      if (outside.length > 0) {
        throw new Error(`Agent '${subjectId}' tools outside allowed role/workspace ceiling: ${outside.join(', ')}`);
      }
      const disallowed = agent.tools.filter((t) => !allowedToolIds.has(t));
      if (disallowed.length > 0) {
        throw new Error(`Agent '${subjectId}' tools disabled by permission envelope: ${disallowed.join(', ')}`);
      }
    }
    tools = Array.from(new Set(agent.tools)).filter((t) => allowedToolIds.has(t));
    if (strictCapabilityCeiling && !relaxedFields.includes('skills')) {
      skills = roleRegistry.resolveSkillsForRole({ ...role, tools }, agent.skills ?? []);
    } else {
      const resolved = roleRegistry.resolveSkillsIndependent(roleEnvelope.tools, agent.skills ?? []);
      skills = mergeRoleAndExtraSkills(resolved.skills);
    }
  } else if (!strictCapabilityCeiling) {
    if (independent) {
      const resolved = roleRegistry.resolveSkillsIndependent(role.tools, agent.skills ?? []);
      skills = mergeRoleAndExtraSkills(resolved.skills);
      tools = Array.from(new Set([...resolved.grantedTools, ...(agent.extra_tools ?? [])]));
    } else {
      skills = agent.skills && agent.skills.length > 0
        ? roleRegistry.resolveSkillsForRole(role, agent.skills)
        : role.skillContents.map((s) => ({ ...s }));
      tools = [...role.tools];
    }
  } else {
    if (!relaxedFields.includes('extra_tools') && agent.extra_tools !== undefined) {
      const badExtra = agent.extra_tools.filter((t) => !allowedToolIds.has(t));
      if (badExtra.length > 0) {
        throw new Error(`Agent '${subjectId}' extra_tools disabled by permission envelope: ${badExtra.join(', ')}`);
      }
    }
    const baseTools = independent
      ? [...roleEnvelope.tools, ...(agent.extra_tools ?? [])]
      : [...roleEnvelope.tools];
    tools = Array.from(new Set(baseTools)).filter((t) => allowedToolIds.has(t));
    if (!relaxedFields.includes('skills')) {
      skills = roleRegistry.resolveSkillsForRole({ ...role, tools }, agent.skills ?? []);
    } else {
      const resolved = roleRegistry.resolveSkillsIndependent(roleEnvelope.tools, agent.skills ?? []);
      skills = mergeRoleAndExtraSkills(resolved.skills);
    }
  }

  return {
    soulContent: agent.soul?.trim()
      ? agent.soul.trim()
      : (getSystemAssistantDefaultSoul(subjectId) ?? role.soulContent),
    dataPolicy,
    ...(agent.network_scope ? { networkScope: agent.network_scope } : {}),
    mcpTools,
    skills,
    tools,
    prePipeline: chatExposure === 'assistant' && independent ? [] : role.pre_pipeline,
    resultSchema: chatExposure === 'assistant' && independent ? undefined : role.result_schema,
    maxTurns: independent && agent.max_turns !== undefined ? agent.max_turns : role.max_turns,
  };
}

export function buildPreQueueEffectiveRole(
  role: RoleDefinition,
  selectedAgent: {
    id: string;
    source: string;
    chat_exposure?: 'assistant' | 'subagent';
    has_local_override?: boolean;
    mcp_tools?: RoleMcpToolBinding[];
    soul?: string;
    skills?: string[];
    data_policy?: 'local_only' | 'cloud_allowed';
    network_scope?: 'local_only' | 'any';
    persona_overlay?: string;
    reasoning_style?: string;
    model_tier?: string;
    focus_bias?: string[];
    memory_namespace?: string;
    permission_profile?: PermissionProfileId;
  },
  roleRegistry: RoleRegistry,
): RoleDefinition {
  const indep = selectedAgent.source === 'local_registry' || selectedAgent.chat_exposure === 'assistant' || selectedAgent.has_local_override;
  if (!indep) {
    const base = selectedAgent.mcp_tools !== undefined
      ? { ...role, mcp_tools: narrowMcpSubset(role.mcp_tools, selectedAgent.mcp_tools, selectedAgent.id) }
      : role;
    return applyPermissionProfileEnvelope(base, selectedAgent.permission_profile);
  }
  const rt = resolveEffectiveAgentRuntime({
    role,
    agent: selectedAgent as never,
    chatExposure: selectedAgent.chat_exposure ?? 'subagent',
    independent: true,
    subjectId: selectedAgent.id,
    roleRegistry,
  });
  return applyPermissionProfileEnvelope({ ...role, data_policy: rt.dataPolicy, mcp_tools: rt.mcpTools }, selectedAgent.permission_profile);
}

export interface AgentEffectivePreview {
  display_name: string;
  avatar?: string;
  soul_source: 'custom' | 'role_default' | 'system_default';
  soul: string;
  builtin_tools: string[];
  skills: Array<{ id: string; name?: string; source: 'role' | 'agent' }>;
  mcp_tools: Array<{ server: string; allow: string[] }>;
  warnings: string[];
  tool_ceiling: Array<{ id: string; allowed: boolean; reason?: string }>;
}

export function buildAgentEffectivePreview(
  args: Parameters<typeof resolveEffectiveAgentRuntime>[0] & { avatar?: string },
): AgentEffectivePreview {
  const rt = resolveEffectiveAgentRuntime({
    ...args,
    strictCapabilityCeiling: false,
    validateMcpBindings: undefined,
  });
  const roleEnvelope = applyPermissionProfileEnvelope(args.role, args.agent.permission_profile ?? null);
  const toolCeiling = getAgentBuiltinToolCeiling(roleEnvelope);
  const warnings: string[] = [];
  try {
    resolveEffectiveAgentRuntime({ ...args, strictCapabilityCeiling: true });
  } catch (err) {
    warnings.push(err instanceof Error ? err.message : String(err));
  }
  if (args.agent.tools !== undefined) {
    const allowedIds = new Set(toolCeiling.filter((t) => t.allowed).map((t) => t.id));
    const filtered = args.agent.tools.filter((t) => !allowedIds.has(t));
    if (filtered.length > 0) {
      warnings.push(`Tools filtered by permission envelope: ${filtered.join(', ')}`);
    }
  }
  const roleSkillIds = new Set(
    args.role.skillContents.map((s) => s.id ?? s.path).filter((x): x is string => Boolean(x)),
  );
  const seen = new Set<string>();
  const skills: AgentEffectivePreview['skills'] = [];
  for (const s of rt.skills) {
    const key = s.id ?? s.path;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    skills.push({
      id: s.id ?? s.path,
      ...(s.name ? { name: s.name } : {}),
      source: roleSkillIds.has(key) ? 'role' : 'agent',
    });
  }
  const soulSource: AgentEffectivePreview['soul_source'] = args.agent.soul?.trim()
    ? 'custom'
    : getSystemAssistantDefaultSoul(args.subjectId)
      ? 'system_default'
      : 'role_default';
  return {
    display_name: computeAgentDisplayName({
      id: args.subjectId,
      description: (args.agent as { description?: string }).description ?? null,
      chat_exposure: args.chatExposure,
    }),
    ...(args.avatar ? { avatar: args.avatar } : {}),
    soul_source: soulSource,
    soul: rt.soulContent,
    builtin_tools: [...rt.tools],
    skills,
    mcp_tools: rt.mcpTools.map((b) => ({ server: b.server, allow: [...b.allow] })),
    warnings,
    tool_ceiling: toolCeiling,
  };
}
