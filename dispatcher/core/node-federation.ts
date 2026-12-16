import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { interpolateEnvString } from './mcp-client-pool.js';
import { PolicyViolationError } from './policy.js';
import type {
  ComputeNodeConfig,
  NodeFederationInfo,
  NodeTrustZone,
  PressureLevel,
  RoleDefinition,
} from './types.js';

const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const FEDERATED_RUN_RE = /^node:([a-z][a-z0-9_-]{0,47})::(.+)$/;

export const ComputeNodeConfigSchema = z.object({
  id: z.string().regex(NODE_ID_RE).optional(),
  title: z.string().min(1),
  enabled: z.boolean().default(true),
  url: z.string().url(),
  token: z.string().optional(),
  readonly_only: z.boolean().default(false),
  trust_zone: z.enum(['private_lan', 'public_cloud']).default('private_lan'),
  allow_private_http: z.boolean().default(false),
  priority: z.number().int().min(-100).max(100).default(0),
  tags: z.array(z.string().min(1)).default([]),
  default_workspace: z.string().min(1).optional(),
  timeout_seconds: z.number().int().min(5).max(3600).default(300),
  description: z.string().default(''),
});

const NodesFileSchema = z.object({
  version: z.literal(1).default(1),
  nodes: z.record(z.string(), ComputeNodeConfigSchema).default({}),
});

export function assertValidNodeId(id: string): void {
  if (!NODE_ID_RE.test(id) || id === 'local' || id === 'auto') {
    throw new Error(
      `Invalid node id '${id}': must match [a-z][a-z0-9_-]{0,47} and cannot be 'local' or 'auto'`,
    );
  }
}

export function encodeFederatedRunId(nodeId: string, remoteRunId: string): string {
  return `node:${nodeId}::${remoteRunId}`;
}

export function parseFederatedRunId(
  runId: string,
): { nodeId: string; remoteRunId: string } | null {
  const m = FEDERATED_RUN_RE.exec(runId);
  if (!m?.[1] || !m[2]) return null;
  return { nodeId: m[1], remoteRunId: m[2] };
}

function isIpv4InCidr(ip: string, base: string, prefixLen: number): boolean {
  const toInt = (s: string) =>
    s.split('.').reduce((acc, oct) => ((acc << 8) | (Number(oct) & 0xff)) >>> 0, 0);
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (toInt(ip) & mask) === (toInt(base) & mask);
}

/**
 * SSRF & transport safety guard for outbound federation URLs:
 * - Unconditionally blocks cloud metadata IPs, link-local ranges, and unspecified addresses.
 * - Allows `https://`, Tailscale CGNAT (`http://100.64.0.0/10`), and loopback (`127.0.0.1`/`localhost`).
 * - Blocks plaintext RFC1918 LAN `http://` unless `allowPrivateHttp=true`.
 */
export function assertSafeNodeUrl(rawUrl: string, allowPrivateHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PolicyViolationError('invalid_node_url', `Invalid node URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PolicyViolationError(
      'invalid_node_url',
      `Node URL must use http:// or https:// (got ${parsed.protocol})`,
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new PolicyViolationError('invalid_node_url', `Missing hostname in URL: ${rawUrl}`);
  }

  // Unconditionally blocked metadata & link-local addresses
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'fd00:ec2::254' ||
    host === 'metadata.google.internal' ||
    host.startsWith('fe80:')
  ) {
    throw new PolicyViolationError(
      'ssrf_blocked',
      `Refused blocked cloud metadata / link-local node host: ${host}`,
    );
  }

  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    if (isIpv4InCidr(host, '169.254.0.0', 16) || isIpv4InCidr(host, '0.0.0.0', 8)) {
      throw new PolicyViolationError('ssrf_blocked', `Refused link-local/unspecified IP: ${host}`);
    }
    const isLoopback = isIpv4InCidr(host, '127.0.0.0', 8);
    const isTailscale = isIpv4InCidr(host, '100.64.0.0', 10);
    const isPrivateLan =
      isIpv4InCidr(host, '10.0.0.0', 8) ||
      isIpv4InCidr(host, '172.16.0.0', 12) ||
      isIpv4InCidr(host, '192.168.0.0', 16);

    if (parsed.protocol === 'http:' && !isLoopback && !isTailscale) {
      if (isPrivateLan && !allowPrivateHttp) {
        throw new PolicyViolationError(
          'plaintext_lan_blocked',
          `Plaintext HTTP to private LAN host '${host}' requires allow_private_http=true (or use https:// / Tailscale).`,
        );
      }
      if (!isPrivateLan) {
        throw new PolicyViolationError(
          'plaintext_public_blocked',
          `Plaintext HTTP to public IP '${host}' is forbidden; use https://.`,
        );
      }
    }
  } else if (ipVer === 0) {
    const isLoopbackName = host === 'localhost' || host.endsWith('.localhost');
    const isLocalLanName = host.endsWith('.local') || host.endsWith('.lan');
    if (parsed.protocol === 'http:' && !isLoopbackName) {
      if (isLocalLanName && !allowPrivateHttp) {
        throw new PolicyViolationError(
          'plaintext_lan_blocked',
          `Plaintext HTTP to LAN host '${host}' requires allow_private_http=true.`,
        );
      }
      if (!isLocalLanName) {
        throw new PolicyViolationError(
          'plaintext_public_blocked',
          `Plaintext HTTP to remote host '${host}' is forbidden; use https://.`,
        );
      }
    }
  }

  return parsed;
}

export interface SaveNodeInput {
  id: string;
  title?: string;
  enabled?: boolean;
  url: string;
  token?: string;
  readonly_only?: boolean;
  trust_zone?: NodeTrustZone;
  allow_private_http?: boolean;
  priority?: number;
  tags?: string[];
  default_workspace?: string;
  timeout_seconds?: number;
  description?: string;
}

export interface NodeProbeResult {
  node: ComputeNodeConfig;
  online: boolean;
  latencyMs: number;
  info?: NodeFederationInfo;
  error?: string;
  checkedAt: string;
}

interface CachedProbe {
  result: NodeProbeResult;
  expiresAt: number;
}

export class NodeFederationManager {
  public readonly configPath: string;
  public readonly localNodeId: string;
  private readonly probeCache = new Map<string, CachedProbe>();
  private readonly probeTtlMs: number;

  constructor(
    configPath: string,
    options: { localNodeId?: string; probeTtlMs?: number } = {},
  ) {
    this.configPath = path.resolve(configPath);
    this.localNodeId =
      options.localNodeId ??
      (process.env['KESTRELDOCK_NODE_ID'] ?? os.hostname())
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) ??
      'kdk-local';
    this.probeTtlMs = options.probeTtlMs ?? 5000;
  }

  private loadFileSync(): Map<string, ComputeNodeConfig> {
    const map = new Map<string, ComputeNodeConfig>();
    if (!fs.existsSync(this.configPath)) return map;
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsed = NodesFileSchema.parse(parseYaml(raw) ?? {});
    for (const [id, entry] of Object.entries(parsed.nodes)) {
      assertValidNodeId(id);
      map.set(id, {
        id,
        title: entry.title,
        enabled: entry.enabled,
        url: entry.url.replace(/\/+$/, ''),
        token: entry.token,
        readonly_only: entry.readonly_only,
        trust_zone: entry.trust_zone,
        allow_private_http: entry.allow_private_http,
        priority: entry.priority,
        tags: entry.tags,
        default_workspace: entry.default_workspace,
        timeout_seconds: entry.timeout_seconds,
        description: entry.description,
      });
    }
    return map;
  }

  private async saveFile(nodes: Map<string, ComputeNodeConfig>): Promise<void> {
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
    const serialized: Record<string, Record<string, unknown>> = {};
    for (const id of Array.from(nodes.keys()).sort((a, b) => a.localeCompare(b))) {
      const n = nodes.get(id)!;
      const item: Record<string, unknown> = {
        title: n.title,
        enabled: n.enabled,
        url: n.url,
        readonly_only: n.readonly_only,
        trust_zone: n.trust_zone,
        allow_private_http: n.allow_private_http,
        priority: n.priority,
        tags: n.tags,
        timeout_seconds: n.timeout_seconds,
        description: n.description ?? '',
      };
      if (n.token) item['token'] = n.token;
      if (n.default_workspace) item['default_workspace'] = n.default_workspace;
      serialized[id] = item;
    }
    await fsp.writeFile(
      this.configPath,
      stringifyYaml({ version: 1, nodes: serialized }),
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  public listNodes(): ComputeNodeConfig[] {
    return Array.from(this.loadFileSync().values()).sort(
      (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
    );
  }

  public getNode(id: string): ComputeNodeConfig | undefined {
    return this.loadFileSync().get(id);
  }

  public async saveNode(input: SaveNodeInput): Promise<ComputeNodeConfig> {
    assertValidNodeId(input.id);
    const nodes = this.loadFileSync();
    const existing = nodes.get(input.id);

    const allowPrivateHttp = input.allow_private_http ?? existing?.allow_private_http ?? false;
    const normalizedUrl = input.url.trim().replace(/\/+$/, '');
    assertSafeNodeUrl(normalizedUrl, allowPrivateHttp);

    const parsed = ComputeNodeConfigSchema.parse({
      id: input.id,
      title: (input.title ?? existing?.title ?? input.id).trim(),
      enabled: input.enabled ?? existing?.enabled ?? true,
      url: normalizedUrl,
      token: input.token !== undefined ? input.token.trim() || undefined : existing?.token,
      readonly_only: input.readonly_only ?? existing?.readonly_only ?? false,
      trust_zone: input.trust_zone ?? existing?.trust_zone ?? 'private_lan',
      allow_private_http: allowPrivateHttp,
      priority: input.priority ?? existing?.priority ?? 0,
      tags: input.tags ?? existing?.tags ?? [],
      default_workspace:
        input.default_workspace !== undefined
          ? input.default_workspace.trim() || undefined
          : existing?.default_workspace,
      timeout_seconds: input.timeout_seconds ?? existing?.timeout_seconds ?? 300,
      description: (input.description ?? existing?.description ?? '').trim(),
    });

    const saved: ComputeNodeConfig = {
      id: input.id,
      title: parsed.title,
      enabled: parsed.enabled,
      url: parsed.url.replace(/\/+$/, ''),
      token: parsed.token,
      readonly_only: parsed.readonly_only,
      trust_zone: parsed.trust_zone,
      allow_private_http: parsed.allow_private_http,
      priority: parsed.priority,
      tags: parsed.tags,
      default_workspace: parsed.default_workspace,
      timeout_seconds: parsed.timeout_seconds,
      description: parsed.description,
    };

    nodes.set(input.id, saved);
    this.probeCache.delete(input.id);
    await this.saveFile(nodes);
    return saved;
  }

  public async setNodeEnabled(id: string, enabled: boolean): Promise<ComputeNodeConfig> {
    assertValidNodeId(id);
    const nodes = this.loadFileSync();
    const existing = nodes.get(id);
    if (!existing) throw new Error(`Unknown compute node '${id}'`);
    existing.enabled = enabled;
    nodes.set(id, existing);
    this.probeCache.delete(id);
    await this.saveFile(nodes);
    return existing;
  }

  public async deleteNode(id: string): Promise<{ removed: boolean }> {
    assertValidNodeId(id);
    const nodes = this.loadFileSync();
    if (!nodes.has(id)) return { removed: false };
    nodes.delete(id);
    this.probeCache.delete(id);
    await this.saveFile(nodes);
    return { removed: true };
  }

  public assertRoleAllowedOnNode(role: RoleDefinition, node: ComputeNodeConfig): void {
    if (!node.enabled) {
      throw new PolicyViolationError(
        'node_disabled',
        `Compute node '${node.id}' is currently disabled.`,
      );
    }
    if (role.data_policy === 'local_only' && node.trust_zone !== 'private_lan') {
      throw new PolicyViolationError(
        'data_policy_violation',
        `Role '${role.id}' enforces data_policy='local_only' and cannot be dispatched to node '${node.id}' (trust_zone='${node.trust_zone}').`,
      );
    }
    if (node.readonly_only && role.write_access === 'isolated_worktree') {
      throw new PolicyViolationError(
        'readonly_node_violation',
        `Compute node '${node.id}' is configured as readonly_only and cannot run write role '${role.id}'.`,
      );
    }
  }

  private resolveAuthHeaders(node: ComputeNodeConfig, hop = 1): Record<string, string> {
    const headers: Record<string, string> = {
      'X-KestrelDock-Via': this.localNodeId,
      'X-KestrelDock-Hop': String(hop),
    };
    if (node.token) {
      const resolved = interpolateEnvString(node.token);
      headers['Authorization'] = `Bearer ${resolved}`;
    }
    return headers;
  }

  private buildMcpEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const suffix = node.readonly_only ? '/mcp/ro' : '/mcp';
    const cleanPath = base.pathname.replace(/\/+$/, '');
    if (cleanPath.endsWith('/mcp') || cleanPath.endsWith('/mcp/ro')) {
      return base;
    }
    return new URL(`${base.origin}${cleanPath}${suffix}`);
  }

  private buildInfoEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    return new URL(`${base.origin}${cleanPath}/federation/info`);
  }

  public async probeNode(
    id: string,
    options: { forceRefresh?: boolean; timeoutMs?: number } = {},
  ): Promise<NodeProbeResult> {
    const node = this.getNode(id);
    if (!node) throw new Error(`Unknown compute node '${id}'`);

    const cached = this.probeCache.get(id);
    if (!options.forceRefresh && cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }

    const start = Date.now();
    const checkedAt = new Date().toISOString();
    try {
      const url = this.buildInfoEndpointUrl(node);
      const headers = this.resolveAuthHeaders(node, 1);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        const latencyMs = Date.now() - start;
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const result: NodeProbeResult = {
            node,
            online: false,
            latencyMs,
            error: `HTTP ${res.status}: ${text.slice(0, 200)}`,
            checkedAt,
          };
          this.probeCache.set(id, { result, expiresAt: Date.now() + 2000 });
          return result;
        }
        const info = (await res.json()) as NodeFederationInfo;
        const result: NodeProbeResult = {
          node,
          online: true,
          latencyMs,
          info,
          checkedAt,
        };
        this.probeCache.set(id, { result, expiresAt: Date.now() + this.probeTtlMs });
        return result;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const result: NodeProbeResult = {
        node,
        online: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
      this.probeCache.set(id, { result, expiresAt: Date.now() + 2000 });
      return result;
    }
  }

  public async probeAllNodes(
    options: { forceRefresh?: boolean; enabledOnly?: boolean } = {},
  ): Promise<NodeProbeResult[]> {
    const nodes = this.listNodes().filter((n) => (options.enabledOnly ? n.enabled : true));
    return Promise.all(
      nodes.map((n) => this.probeNode(n.id, { forceRefresh: options.forceRefresh })),
    );
  }

  /**
   * Calls a standard KestrelDock MCP tool on a federated compute node over Streamable HTTP.
   */
  public async callRemoteMcpTool<T = Record<string, unknown>>(
    nodeId: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    const node = this.getNode(nodeId);
    if (!node) throw new Error(`Unknown compute node '${nodeId}'`);
    if (!node.enabled) {
      throw new PolicyViolationError('node_disabled', `Compute node '${nodeId}' is disabled`);
    }

    const endpoint = this.buildMcpEndpointUrl(node);
    const headers = this.resolveAuthHeaders(node, 1);

    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers },
    });
    const client = new Client(
      { name: `kestreldock-federation:${this.localNodeId}`, version: '0.2.0' },
      { capabilities: {} },
    );

    const timeoutMs = options.timeoutMs ?? node.timeout_seconds * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      await client.connect(transport);
      const raw = (await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal: controller.signal, timeout: timeoutMs },
      )) as {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
      };

      const text = (raw.content ?? [])
        .filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('\n')
        .trim();

      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        // Keep raw text if not JSON
      }

      if (raw.isError) {
        const errObj =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? (parsed as { error?: { code?: string; message?: string } }).error
            : undefined;
        if (errObj?.code) {
          throw new PolicyViolationError(
            errObj.code,
            `Remote node '${nodeId}' rejected ${toolName}: ${errObj.message ?? text}`,
          );
        }
        throw new Error(
          `Remote node '${nodeId}' error on ${toolName}: ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`,
        );
      }

      return parsed as T;
    } finally {
      clearTimeout(timer);
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }

  /**
   * Selects the best compute node (`'local'` or a remote node ID) for a given role
   * using live pressure, available worker headroom, priority, and trust-zone policy.
   */
  public async selectBestNodeForRole(params: {
    role: RoleDefinition;
    localStats: {
      pressureLevel: PressureLevel;
      activeModelWorkers: number;
      effectiveModelLimit: number;
      activeToolWorkers: number;
      maxToolWorkers: number;
      queuedJobs: number;
      backendsOk: boolean;
    };
  }): Promise<{ target: 'local' | string; reason: string }> {
    const { role, localStats } = params;
    const isTool = role.adapter === 'tool_worker';

    const localHeadroom = isTool
      ? localStats.maxToolWorkers - localStats.activeToolWorkers
      : localStats.effectiveModelLimit - localStats.activeModelWorkers;
    const localCanRun =
      (isTool || localStats.backendsOk) && localStats.pressureLevel !== 'critical';

    const localScore = localCanRun
      ? localHeadroom * 15 +
        (localStats.pressureLevel === 'normal' ? 30 : -20) -
        localStats.queuedJobs * 5 +
        10 // Local locality bonus when healthy & uncontended
      : -1000;

    const probes = await this.probeAllNodes({ enabledOnly: true });
    let bestTarget: 'local' | string = 'local';
    let bestScore = localScore;
    let bestReason = `local (pressure=${localStats.pressureLevel}, headroom=${localHeadroom})`;

    for (const p of probes) {
      if (!p.online || !p.info) continue;
      try {
        this.assertRoleAllowedOnNode(role, p.node);
      } catch {
        continue;
      }

      const info = p.info;
      if (!isTool && !info.backends_ok) continue;
      if (info.pressure_level === 'critical') continue;

      const rolePool = p.node.readonly_only ? info.readonly_roles : info.enabled_roles;
      const supportsRole = rolePool.includes(role.id) || rolePool.includes(role.name);
      if (!supportsRole) continue;

      const headroom = isTool
        ? info.max_tool_workers - info.active_tool_workers
        : info.effective_model_limit - info.active_model_workers;
      const score =
        headroom * 15 +
        (info.pressure_level === 'normal' ? 30 : -20) -
        info.queued_jobs * 5 +
        p.node.priority * 2;

      if (score > bestScore) {
        bestScore = score;
        bestTarget = p.node.id;
        bestReason = `node:${p.node.id} (pressure=${info.pressure_level}, headroom=${headroom}, priority=${p.node.priority})`;
      }
    }

    return { target: bestTarget, reason: bestReason };
  }
}
