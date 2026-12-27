import type { McpServerSummary } from '../../lib/api';

export interface McpServerFormState {
  id: string;
  transport: 'stdio' | 'streamable_http';
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  networkPolicy: 'local_only' | 'allow_egress';
  description: string;
  enabled: boolean;
  envText: string;
  headersText: string;
  maxConcurrency: number;
  toolTimeoutSeconds: number;
  idleTtlSeconds: number;
}

function kv(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function formatKvLines(obj: Record<string, string> | undefined): string {
  if (!obj) return '';
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n');
}

export function mcpServerToFormState(existing?: Partial<McpServerSummary> | null): McpServerFormState {
  return {
    id: existing?.id ?? '',
    transport: existing?.transport === 'streamable_http' ? 'streamable_http' : 'stdio',
    command: existing?.command ?? '',
    argsText: (existing?.args ?? []).join(', '),
    cwd: existing?.cwd ?? '',
    url: existing?.url ?? '',
    networkPolicy: existing?.network_policy === 'allow_egress' ? 'allow_egress' : 'local_only',
    description: existing?.description ?? '',
    enabled: existing?.enabled ?? true,
    envText: formatKvLines(existing?.env),
    headersText: formatKvLines(existing?.headers),
    maxConcurrency: typeof existing?.max_concurrency === 'number' ? existing.max_concurrency : 2,
    toolTimeoutSeconds: typeof existing?.tool_timeout_seconds === 'number' ? existing.tool_timeout_seconds : 180,
    idleTtlSeconds: typeof existing?.idle_ttl_seconds === 'number' ? existing.idle_ttl_seconds : 600,
  };
}

export function parseArgsText(text: string): string[] {
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

export function buildMcpServerSaveBody(s: McpServerFormState): Record<string, unknown> {
  const isStdio = s.transport === 'stdio';
  return {
    enabled: s.enabled,
    transport: s.transport,
    description: s.description.trim(),
    command: isStdio ? s.command.trim() : undefined,
    args: isStdio ? parseArgsText(s.argsText) : undefined,
    cwd: isStdio ? s.cwd.trim() : undefined,
    env: isStdio ? kv(s.envText) : undefined,
    url: !isStdio ? s.url.trim() : undefined,
    headers: !isStdio ? kv(s.headersText) : undefined,
    network_policy: s.networkPolicy,
    max_concurrency: Math.max(1, Math.round(Number(s.maxConcurrency) || 2)),
    tool_timeout_seconds: Math.max(1, Math.round(Number(s.toolTimeoutSeconds) || 180)),
    idle_ttl_seconds: Math.max(0, Math.round(Number.isFinite(Number(s.idleTtlSeconds)) ? Number(s.idleTtlSeconds) : 600)),
  };
}
