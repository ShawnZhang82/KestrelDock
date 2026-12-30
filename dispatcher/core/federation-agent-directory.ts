import crypto from 'node:crypto';
import { z } from 'zod';
import type { AgentRegistryEntry } from './agent-registry.js';
import type { RoleDefinition } from './types.js';

const UNSAFE_CARD_TEXT_PATTERN = /(?:https?:\/\/|\bbearer(?:\s+|[:=])|\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]|(?:^|\s)(?:\/(?:home|root|etc|Users|var|opt)\/|[A-Za-z]:\\))/i;

const safeText = (max: number) =>
  z.string().trim().min(1).max(max).refine((v) => !UNSAFE_CARD_TEXT_PATTERN.test(v), 'Contains sensitive URL, path, or credential pattern');

export const FederatedAgentDirectoryEntryV1Schema = z.object({
  agentId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/),
  version: z.string().trim().min(1).max(40),
  displayName: safeText(80),
  description: z.string().trim().max(200).refine((v) => !UNSAFE_CARD_TEXT_PATTERN.test(v), 'Unsafe description'),
  roleId: z.string().regex(/^[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47}$/),
  roleGroup: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  focusTags: z.array(safeText(32)).max(8),
  skills: z.array(safeText(64)).max(12),
  preferredWorker: z.string().max(64).nullable(),
  model: z.object({
    modelId: z.string().trim().max(128),
    isLocal: z.boolean().nullable(),
    reasoningMode: z.string().trim().max(20).optional(),
  }),
  dataPolicy: z.enum(['local_only', 'cloud_allowed']),
  permissionTier: z.enum(['read', 'write', 'execute', 'deploy', 'admin']),
  networkScope: z.enum(['local_only', 'any']).nullable(),
  federationExposure: z.enum(['metadata_only', 'callable']),
  maxConcurrent: z.number().int().min(1).max(32).nullable(),
}).strict();

export type FederatedAgentDirectoryEntryV1 = z.infer<typeof FederatedAgentDirectoryEntryV1Schema>;

export interface LocalFederationAgentDirectoryV1 {
  schemaVersion: 1;
  nodeId: string;
  collectedAt: string;
  digest: string;
  entries: FederatedAgentDirectoryEntryV1[];
}

export interface BuildLocalDirectoryDeps {
  nodeId: string;
  agents: readonly AgentRegistryEntry[];
  getRole: (roleId: string) => RoleDefinition | undefined;
  getModelSummary: (agent: AgentRegistryEntry, role: RoleDefinition | undefined) => { modelId: string; isLocal: boolean | null; reasoningMode?: string };
}

export function computeAgentDirectoryDigest(entries: readonly FederatedAgentDirectoryEntryV1[]): string {
  const canonical = JSON.stringify(entries.map((e) => ({ ...e })));
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export function buildLocalFederationAgentDirectory(deps: BuildLocalDirectoryDeps): LocalFederationAgentDirectoryV1 {
  const cards: FederatedAgentDirectoryEntryV1[] = [];
  for (const agent of deps.agents) {
    const exposure = agent.federation_exposure ?? 'off';
    if (exposure === 'off') continue;
    if (!agent.enabled || agent.effective_enabled === false) continue;
    const role = deps.getRole(agent.role);
    const roleId = agent.role;
    const roleGroup = role?.group ?? (roleId.includes('/') ? roleId.split('/')[0]! : 'general');
    const rawDisplay = (agent.nickname || agent.display_name || agent.id).trim();
    const safeDisplay = UNSAFE_CARD_TEXT_PATTERN.test(rawDisplay) ? agent.id : rawDisplay.slice(0, 80);
    const rawDesc = (agent.description ?? '').trim().slice(0, 200);
    const safeDesc = UNSAFE_CARD_TEXT_PATTERN.test(rawDesc) ? '' : rawDesc;
    const preferred = agent.preferred_worker ?? role?.default_worker ?? null;
    const modelSummary = deps.getModelSummary(agent, role);
    const permissionTierRaw = role?.permission_tier ?? 'read';
    const permissionTier = (['read', 'write', 'execute', 'deploy', 'admin'].includes(permissionTierRaw)
      ? permissionTierRaw
      : 'read') as 'read' | 'write' | 'execute' | 'deploy' | 'admin';
    const candidate: FederatedAgentDirectoryEntryV1 = {
      agentId: agent.id,
      version: agent.version,
      displayName: safeDisplay || agent.id.slice(0, 80),
      description: safeDesc,
      roleId,
      roleGroup,
      focusTags: (agent.focus_bias ?? []).map((s) => s.trim().slice(0, 32)).filter((s) => s && !UNSAFE_CARD_TEXT_PATTERN.test(s)).slice(0, 8),
      skills: (agent.skills ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12),
      preferredWorker: preferred && !UNSAFE_CARD_TEXT_PATTERN.test(preferred) ? preferred.slice(0, 64) : null,
      model: {
        modelId: (modelSummary.modelId || '').slice(0, 128),
        isLocal: modelSummary.isLocal,
        ...(modelSummary.reasoningMode ? { reasoningMode: modelSummary.reasoningMode } : {}),
      },
      dataPolicy: agent.data_policy ?? role?.data_policy ?? 'local_only',
      permissionTier,
      networkScope: agent.network_scope ?? null,
      federationExposure: exposure,
      maxConcurrent: agent.federation_max_concurrent ?? null,
    };
    const parsed = FederatedAgentDirectoryEntryV1Schema.safeParse(candidate);
    if (parsed.success) cards.push(parsed.data);
  }
  cards.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return {
    schemaVersion: 1,
    nodeId: deps.nodeId,
    collectedAt: new Date().toISOString(),
    digest: computeAgentDirectoryDigest(cards),
    entries: cards,
  };
}
