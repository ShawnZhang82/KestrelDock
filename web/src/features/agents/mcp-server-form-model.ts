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
  maxConcurrency: number | '';
  toolTimeoutSeconds: number | '';
  idleTtlSeconds: number | '';
}

export interface McpPresetLike {
  id: string;
  title?: string;
  category?: string;
  description?: string;
  config?: Record<string, unknown>;
  envHints?: string[];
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

export function formatMcpArgsText(args: string[]): string {
  if (args.some((a) => a.includes('\n'))) return JSON.stringify(args);
  if (args.some((a) => a.includes(','))) {
    const joined = args.join('\n');
    const reparsed = parseArgsText(joined);
    const exact = joined.includes('\n') && reparsed.length === args.length && reparsed.every((v, i) => v === args[i]);
    if (exact) return joined;
    return JSON.stringify(args);
  }
  return args.join(', ');
}

export function mcpServerToFormState(existing?: Partial<McpServerSummary> | null): McpServerFormState {
  return {
    id: existing?.id ?? '',
    transport: existing?.transport === 'streamable_http' ? 'streamable_http' : 'stdio',
    command: existing?.command ?? '',
    argsText: formatMcpArgsText(existing?.args ?? []),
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

export function mcpFormStateFromPreset(preset: McpPresetLike): McpServerFormState {
  const c = preset.config ?? {};
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    id: preset.id,
    transport: c['transport'] === 'streamable_http' ? 'streamable_http' : 'stdio',
    command: typeof c['command'] === 'string' ? c['command'] as string : '',
    argsText: formatMcpArgsText(Array.isArray(c['args']) ? (c['args'] as unknown[]).map(String) : []),
    cwd: typeof c['cwd'] === 'string' ? c['cwd'] as string : '',
    url: typeof c['url'] === 'string' ? c['url'] as string : '',
    networkPolicy: c['network_policy'] === 'allow_egress' ? 'allow_egress' : 'local_only',
    description: typeof c['description'] === 'string' && c['description'] ? c['description'] as string : (preset.description ?? ''),
    enabled: c['enabled'] !== false,
    envText: formatKvLines(c['env'] as Record<string, string> | undefined),
    headersText: formatKvLines(c['headers'] as Record<string, string> | undefined),
    maxConcurrency: num(c['max_concurrency'], 2),
    toolTimeoutSeconds: num(c['tool_timeout_seconds'], 180),
    idleTtlSeconds: num(c['idle_ttl_seconds'], 600),
  };
}

export function parseArgsText(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch {
      // fall through to delimiter splitting
    }
  }
  if (text.includes('\n')) return text.split('\n').map((s) => s.trim()).filter(Boolean);
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

export function buildMcpServerSaveBody(s: McpServerFormState): Record<string, unknown> {
  const isStdio = s.transport === 'stdio';
  const maxConcNum = s.maxConcurrency === '' ? NaN : Number(s.maxConcurrency);
  const toolTimeoutNum = s.toolTimeoutSeconds === '' ? NaN : Number(s.toolTimeoutSeconds);
  const idleTtlNum = s.idleTtlSeconds === '' ? NaN : Number(s.idleTtlSeconds);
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
    max_concurrency: Number.isFinite(maxConcNum) ? Math.min(32, Math.max(1, Math.round(maxConcNum))) : 2,
    tool_timeout_seconds: Number.isFinite(toolTimeoutNum) ? Math.min(3600, Math.max(5, Math.round(toolTimeoutNum))) : 180,
    idle_ttl_seconds: Number.isFinite(idleTtlNum) ? Math.min(86400, Math.max(10, Math.round(idleTtlNum))) : 600,
  };
}
