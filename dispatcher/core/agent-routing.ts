import { z } from 'zod';
import type { AgentCapabilityProfile } from './agent-capability-profile.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const TASK_CLASS_RE = /^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/;

export const AgentRoutingRequirementsSchema = z.object({
  task_class: z.string().regex(TASK_CLASS_RE),
  required_tools: z.array(z.string().regex(NAME_RE)).max(32).default([]),
  required_mcp_tools: z.array(z.string().regex(NAME_RE)).max(32).default([]),
  backend: z.string().regex(NAME_RE).optional(),
  model_id: z.string().regex(NAME_RE).optional(),
  min_context_tokens: z.number().int().safe().min(1).max(1_000_000).optional(),
  min_output_tokens: z.number().int().safe().min(1).max(1_000_000).optional(),
  requires_vision: z.boolean().optional(),
  allow_partial: z.boolean().default(false),
  verify: z.boolean().default(false),
}).strict();

export type AgentRoutingRequirements = z.infer<typeof AgentRoutingRequirementsSchema>;
export type AgentRouteMatchStatus = 'exact' | 'partial' | 'unavailable' | 'incompatible';

export interface AgentCandidateMatch {
  agent_id: string;
  agent_version: string;
  role_id: string;
  status: AgentRouteMatchStatus;
  score: number;
  matched: string[];
  missing: string[];
  reasons: string[];
}

export interface AgentRoutePlan {
  task_class: string;
  status: AgentRouteMatchStatus;
  selected_agent_id: string | null;
  selected_agent_version: string | null;
  selected_role: string | null;
  fallback_used: boolean;
  allow_partial: boolean;
  required_backend?: string;
  required_model_id?: string;
  candidates: AgentCandidateMatch[];
  candidates_truncated: boolean;
}

export function assessAgentCandidate(
  profile: AgentCapabilityProfile,
  requirements: AgentRoutingRequirements,
  options: { qualityBonus?: number } = {},
): AgentCandidateMatch {
  const matched: string[] = [];
  const missing: string[] = [];
  const reasons: string[] = [];
  const matchesTaskClass = profile.role.id === requirements.task_class ||
    profile.role.group === requirements.task_class;

  if (!matchesTaskClass) {
    return {
      agent_id: profile.agent.id,
      agent_version: profile.agent.version,
      role_id: profile.role.id,
      status: 'incompatible',
      score: -100000,
      matched,
      missing: [`task_class:${requirements.task_class}`],
      reasons: ['task_class_mismatch'],
    };
  }
  if (!profile.agent.effective_enabled) {
    const reason = profile.role.enabled ? 'agent_or_runtime_incompatible' : 'role_disabled';
    return {
      agent_id: profile.agent.id,
      agent_version: profile.agent.version,
      role_id: profile.role.id,
      status: 'incompatible',
      score: -100000,
      matched,
      missing: ['effective_enabled'],
      reasons: [reason],
    };
  }

  for (const tool of requirements.required_tools) {
    if (profile.verified.built_in_tools.allowed.includes(tool)) {
      matched.push(`tool:${tool}`);
    } else if (profile.verified.built_in_tools.denied.some((entry) => entry.name === tool)) {
      missing.push(`tool:${tool}`);
      reasons.push('tool_permission_denied');
    } else if (profile.declared.tools.built_in.includes(tool)) {
      missing.push(`tool:${tool}`);
      reasons.push('tool_permission_not_verified');
    } else {
      missing.push(`tool:${tool}`);
      reasons.push('tool_not_declared');
    }
  }

  for (const qualifiedTool of requirements.required_mcp_tools) {
    const slash = qualifiedTool.indexOf('/');
    const server = slash > 0 ? qualifiedTool.slice(0, slash) : '';
    const tool = slash > 0 ? qualifiedTool.slice(slash + 1) : qualifiedTool;
    const declared = profile.declared.tools.mcp.some((binding) =>
      binding.server === server && (binding.allow.includes('*') || binding.allow.includes(tool)),
    );
    if (!declared) {
      missing.push(`mcp:${qualifiedTool}`);
      reasons.push('mcp_tool_not_declared');
    } else if (profile.verified.mcp_tools.resolved.some((entry) =>
      entry === qualifiedTool || entry === `${server}__${tool}`,
    )) {
      matched.push(`mcp:${qualifiedTool}`);
    } else if (profile.verified.mcp_tools.status === 'unavailable' ||
      profile.verified.mcp_tools.missing.some((entry) => entry === qualifiedTool || entry === `${server}/${tool}`)) {
      missing.push(`mcp:${qualifiedTool}`);
      reasons.push(profile.verified.mcp_tools.reason_code ?? 'mcp_tool_unavailable');
    } else {
      missing.push(`mcp:${qualifiedTool}`);
      reasons.push('mcp_tool_not_verified');
    }
  }

  if (requirements.backend) {
    if (!profile.declared.backend || profile.declared.backend.backend !== requirements.backend) {
      missing.push(`backend:${requirements.backend}`);
      reasons.push('backend_not_declared');
    } else if (profile.verified.backend.status === 'verified') {
      matched.push(`backend:${requirements.backend}`);
    } else if (profile.verified.backend.status === 'unavailable') {
      missing.push(`backend:${requirements.backend}`);
      reasons.push(profile.verified.backend.reason_code ?? 'backend_unavailable');
    } else {
      missing.push(`backend:${requirements.backend}`);
      reasons.push('backend_not_verified');
    }
  }

  if (requirements.model_id) {
    if (!profile.declared.backend || profile.declared.backend.model_id !== requirements.model_id) {
      missing.push(`model:${requirements.model_id}`);
      reasons.push('model_not_declared');
    } else if (profile.verified.backend.status === 'verified' && profile.verified.backend.model_available === true) {
      matched.push(`model:${requirements.model_id}`);
    } else if (profile.verified.backend.status === 'unavailable' || profile.verified.backend.model_available === false) {
      missing.push(`model:${requirements.model_id}`);
      reasons.push(profile.verified.backend.reason_code ?? 'model_unavailable');
    } else {
      missing.push(`model:${requirements.model_id}`);
      reasons.push('model_not_verified');
    }
  }

  if (requirements.min_context_tokens !== undefined) {
    const declaredLimit = profile.declared.backend?.max_context_tokens;
    if (declaredLimit === undefined || declaredLimit < requirements.min_context_tokens) {
      missing.push(`context_tokens:${requirements.min_context_tokens}`);
      reasons.push('context_limit_below_requirement');
    } else if (profile.verified.context_limits.observed_context_tokens === null ||
      profile.verified.context_limits.observed_context_tokens < requirements.min_context_tokens) {
      missing.push(`context_tokens:${requirements.min_context_tokens}`);
      reasons.push('context_window_not_measured');
    } else {
      matched.push(`context_tokens:${requirements.min_context_tokens}`);
    }
  }

  if (requirements.min_output_tokens !== undefined) {
    const declaredLimit = profile.declared.backend?.max_output_tokens;
    if (declaredLimit === undefined || declaredLimit < requirements.min_output_tokens) {
      missing.push(`output_tokens:${requirements.min_output_tokens}`);
      reasons.push('output_limit_below_requirement');
    } else {
      matched.push(`output_tokens:${requirements.min_output_tokens}`);
    }
  }

  if (requirements.requires_vision) {
    if (!profile.declared.backend || profile.declared.backend.supports_vision !== true) {
      missing.push('vision');
      reasons.push('vision_capability_not_declared');
    } else if (profile.verified.backend.status === 'verified' && profile.verified.backend.model_available === true) {
      matched.push('vision');
    } else {
      missing.push('vision');
      reasons.push(profile.verified.backend.status === 'unavailable'
        ? profile.verified.backend.reason_code ?? 'vision_backend_unavailable'
        : 'vision_capability_not_verified');
    }
  }

  const hardUnavailable = reasons.some((reason) => ![
    'tool_permission_not_verified', 'mcp_tool_not_verified', 'backend_not_verified',
    'model_not_verified', 'context_window_not_measured',
  ].includes(reason));
  const status: AgentRouteMatchStatus = hardUnavailable
    ? 'unavailable'
    : missing.length > 0 ? 'partial' : 'exact';
  const rawBonus = typeof options.qualityBonus === 'number' && Number.isFinite(options.qualityBonus)
    ? Math.max(-5, Math.min(5, options.qualityBonus))
    : 0;
  const effectiveBonus = status === 'exact' || status === 'partial' ? rawBonus : 0;
  return {
    agent_id: profile.agent.id,
    agent_version: profile.agent.version,
    role_id: profile.role.id,
    status,
    score: Math.round((matched.length * 10 - missing.length * 3 + effectiveBonus) * 100) / 100,
    matched,
    missing,
    reasons: [...new Set(reasons)],
  };
}

/**
 * P36.3 — Derives bounded [-5, +5] routing score adjustments from competition win rates.
 * Requires >= 2 observations before adjusting score so single outliers don't skew routing.
 */
export function computeCompetitionQualityBonuses(
  outcomes: ReadonlyArray<{ agentId: string; won: boolean }>,
): Record<string, number> {
  const tally = new Map<string, { wins: number; total: number }>();
  for (const item of outcomes) {
    if (!item.agentId) continue;
    const entry = tally.get(item.agentId) ?? { wins: 0, total: 0 };
    entry.total += 1;
    if (item.won) entry.wins += 1;
    tally.set(item.agentId, entry);
  }
  const bonuses: Record<string, number> = {};
  for (const [agentId, { wins, total }] of tally.entries()) {
    if (total < 2) continue;
    const winRate = wins / total;
    // Map [0..1] win rate -> [-4..+4], scaled gently by confidence (saturates at 10 matches)
    const confidence = Math.min(1, total / 10);
    bonuses[agentId] = Math.round(((winRate - 0.5) * 8 * confidence) * 100) / 100;
  }
  return bonuses;
}

export function planAgentRoute(
  profiles: AgentCapabilityProfile[],
  requirements: AgentRoutingRequirements,
  options: {
    candidatesTruncated?: boolean;
    qualityBonusByAgentId?: Readonly<Record<string, number>>;
  } = {},
): AgentRoutePlan {
  const candidates = profiles
    .map((profile) =>
      assessAgentCandidate(profile, requirements, {
        qualityBonus: options.qualityBonusByAgentId?.[profile.agent.id],
      }),
    )
    .sort((a, b) => {
    const rank: Record<AgentRouteMatchStatus, number> = {
      exact: 0, partial: 1, unavailable: 2, incompatible: 3,
    };
    return rank[a.status] - rank[b.status] || b.score - a.score || a.agent_id.localeCompare(b.agent_id);
  });
  const exact = candidates.find((candidate) => candidate.status === 'exact');
  const partial = candidates.find((candidate) => candidate.status === 'partial');
  const selected = exact ?? (requirements.allow_partial ? partial : undefined);
  const status: AgentRouteMatchStatus = selected?.status ?? (
    candidates.length === 0 ? 'unavailable' :
    partial ? 'partial' : candidates.some((candidate) => candidate.status === 'unavailable')
      ? 'unavailable'
      : 'incompatible'
  );
  return {
    task_class: requirements.task_class,
    status,
    selected_agent_id: selected?.agent_id ?? null,
    selected_agent_version: selected?.agent_version ?? null,
    selected_role: selected?.role_id ?? null,
    fallback_used: Boolean(selected && selected.status === 'partial'),
    allow_partial: requirements.allow_partial,
    ...(requirements.backend ? { required_backend: requirements.backend } : {}),
    ...(requirements.model_id ? { required_model_id: requirements.model_id } : {}),
    candidates,
    candidates_truncated: options.candidatesTruncated === true,
  };
}
