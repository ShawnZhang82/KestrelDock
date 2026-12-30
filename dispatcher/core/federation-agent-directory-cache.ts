import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FederatedAgentDirectoryEntryV1Schema,
  computeAgentDirectoryDigest,
  type FederatedAgentDirectoryEntryV1,
} from './federation-agent-directory.js';

export interface CachedFederationAgentNodeDirectory {
  nodeId: string;
  digest: string;
  fetchedAt: string;
  fetchedAtMs: number;
  expiresAtMs: number;
  agents: FederatedAgentDirectoryEntryV1[];
  failureUntilMs?: number;
  lastError?: string | null;
}

export interface FederatedNodeAgentSummary {
  nodeId: string;
  online: boolean;
  stale: boolean;
  source: 'cache' | 'live' | 'persisted' | 'unavailable';
  cacheAgeMs: number | null;
  digest: string | null;
  agents: FederatedAgentDirectoryEntryV1[];
  error?: string | null;
}

export interface FederationDirectoryTransport {
  listNodes(): Array<{ id: string; enabled: boolean; title?: string }>;
  probeNode(id: string, options?: { forceRefresh?: boolean; timeoutMs?: number }): Promise<{
    online: boolean;
    info?: { agent_directory_summary?: { digest?: string } } | null;
  }>;
  callRemoteMcpTool(
    nodeId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
}

interface DirectoryRpcResponse {
  notModified?: boolean;
  digest?: string;
  entries?: unknown[];
}

const DEFAULT_TTL_MS = 120_000;
const FAILURE_BACKOFF_MS = 30_000;

export class FederationAgentDirectoryCache {
  private readonly transport: FederationDirectoryTransport;
  private readonly cacheFilePath?: string;
  private readonly ttlMs: number;
  private readonly memory = new Map<string, CachedFederationAgentNodeDirectory>();
  private readonly inflight = new Map<string, Promise<CachedFederationAgentNodeDirectory | null>>();
  private diskLoaded = false;

  constructor(options: { federation: FederationDirectoryTransport; cacheFilePath?: string; ttlMs?: number }) {
    this.transport = options.federation;
    this.cacheFilePath = options.cacheFilePath;
    const envTtl = Number(process.env['KDK_FEDERATION_AGENT_CACHE_TTL_MS']);
    this.ttlMs = options.ttlMs ?? (Number.isFinite(envTtl) && envTtl >= 5_000 ? envTtl : DEFAULT_TTL_MS);
  }

  public get defaultTtlMs(): number {
    return this.ttlMs;
  }

  private ensureDiskLoaded(): void {
    if (this.diskLoaded) return;
    this.diskLoaded = true;
    if (!this.cacheFilePath || !fs.existsSync(this.cacheFilePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cacheFilePath, 'utf8')) as { nodes?: Record<string, CachedFederationAgentNodeDirectory> };
      for (const [nodeId, rec] of Object.entries(parsed.nodes ?? {})) {
        if (!rec || typeof rec.nodeId !== 'string' || !Array.isArray(rec.agents)) continue;
        const agents = rec.agents
          .map((a) => FederatedAgentDirectoryEntryV1Schema.safeParse(a))
          .filter((r) => r.success)
          .map((r) => r.data);
        this.memory.set(nodeId, { ...rec, agents, failureUntilMs: 0 });
      }
    } catch { /* corrupt cache file ignored; live refresh repopulates */ }
  }

  private persistDisk(): void {
    if (!this.cacheFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true });
      const nodes: Record<string, CachedFederationAgentNodeDirectory> = {};
      for (const [k, v] of this.memory) nodes[k] = v;
      const tmp = `${this.cacheFilePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, nodes }), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.cacheFilePath);
    } catch { /* best-effort persistence */ }
  }

  public getCachedNode(nodeId: string): CachedFederationAgentNodeDirectory | null {
    this.ensureDiskLoaded();
    return this.memory.get(nodeId) ?? null;
  }

  public invalidateNode(nodeId: string): void {
    this.memory.delete(nodeId);
  }

  private toSummary(rec: CachedFederationAgentNodeDirectory | null, online: boolean, source: FederatedNodeAgentSummary['source'], stale: boolean, error?: string | null): FederatedNodeAgentSummary {
    const now = Date.now();
    return {
      nodeId: rec?.nodeId ?? '',
      online,
      stale,
      source,
      cacheAgeMs: rec ? Math.max(0, now - rec.fetchedAtMs) : null,
      digest: rec?.digest ?? null,
      agents: rec ? rec.agents.map((a) => ({ ...a })) : [],
      ...(error || rec?.lastError ? { error: error ?? rec?.lastError ?? null } : {}),
    };
  }

  public async getNodeDirectory(nodeId: string, options: { forceRefresh?: boolean } = {}): Promise<FederatedNodeAgentSummary> {
    this.ensureDiskLoaded();
    const probe = await this.transport
      .probeNode(nodeId, { timeoutMs: 3500 })
      .catch(() => ({ online: false, info: null }));
    const online = Boolean(probe.online);
    const remoteDigest = probe.info?.agent_directory_summary?.digest ?? null;
    const existing = this.memory.get(nodeId) ?? null;
    const now = Date.now();

    if (!online) {
      return {
        ...this.toSummary(existing ? { ...existing, nodeId } : { nodeId, digest: '', fetchedAt: '', fetchedAtMs: 0, expiresAtMs: 0, agents: [] }, false, existing ? 'persisted' : 'unavailable', true, 'node_offline'),
      };
    }

    if (!options.forceRefresh && existing) {
      if (remoteDigest && remoteDigest === existing.digest && (existing.failureUntilMs ?? 0) < now) {
        existing.expiresAtMs = now + this.ttlMs;
        return { ...this.toSummary({ ...existing, nodeId }, true, 'cache', false), nodeId };
      }
      if (Date.now() < existing.expiresAtMs && !remoteDigest) {
        return { ...this.toSummary(existing, true, 'cache', false), nodeId };
      }
      if (Date.now() < existing.expiresAtMs && existing.digest === remoteDigest) {
        return { ...this.toSummary(existing, true, 'cache', false), nodeId };
      }
      if ((existing.failureUntilMs ?? 0) > now) {
        return { ...this.toSummary(existing, true, existing.fetchedAtMs > 0 ? 'persisted' : 'unavailable', true, existing.lastError), nodeId };
      }
    }

    const running = this.inflight.get(nodeId);
    if (running && !options.forceRefresh) {
      await running.catch(() => null);
    } else {
      let p!: Promise<CachedFederationAgentNodeDirectory | null>;
      p = this.refreshNode(nodeId, existing).finally(() => {
        // P51.2: Only clear inflight if it still points to this exact promise (forceRefresh may have replaced it).
        if (this.inflight.get(nodeId) === p) {
          this.inflight.delete(nodeId);
        }
      });
      this.inflight.set(nodeId, p);
      await p.catch(() => null);
    }
    const after = this.memory.get(nodeId) ?? null;
    return {
      ...this.toSummary(after, true, after?.failureUntilMs && after.failureUntilMs > Date.now() && after.fetchedAtMs === 0 ? 'unavailable' : (after && after.expiresAtMs > Date.now() ? (Date.now() - after.fetchedAtMs < 2000 ? 'live' : 'cache') : 'persisted'), after ? after.expiresAtMs <= Date.now() || Boolean(after.failureUntilMs && after.failureUntilMs > Date.now()) : true, after?.lastError),
      nodeId,
    };
  }

  private async refreshNode(nodeId: string, existing: CachedFederationAgentNodeDirectory | null): Promise<CachedFederationAgentNodeDirectory | null> {
    try {
      const res = (await this.transport.callRemoteMcpTool(
        nodeId,
        'list_agent_directory',
        { ...(existing?.digest ? { if_digest: existing.digest } : {}) },
        { timeoutMs: 10_000 },
      )) as DirectoryRpcResponse;
      const now = Date.now();
      if (res && res.notModified && existing) {
        existing.expiresAtMs = now + this.ttlMs;
        existing.lastError = null;
        existing.failureUntilMs = 0;
        this.memory.set(nodeId, existing);
        this.persistDisk();
        return existing;
      }
      const entries = Array.isArray(res?.entries) ? res!.entries : [];
      const agents = entries
        .map((e) => FederatedAgentDirectoryEntryV1Schema.safeParse(e))
        .filter((r) => r.success)
        .map((r) => r.data)
        .sort((a, b) => a.agentId.localeCompare(b.agentId));
      const digest = typeof res?.digest === 'string' && res.digest ? res.digest : computeAgentDirectoryDigest(agents);
      const rec: CachedFederationAgentNodeDirectory = {
        nodeId,
        digest,
        fetchedAt: new Date(now).toISOString(),
        fetchedAtMs: now,
        expiresAtMs: now + this.ttlMs,
        agents,
        lastError: null,
      };
      this.memory.set(nodeId, rec);
      this.persistDisk();
      return rec;
    } catch (err) {
      const now = Date.now();
      const msg = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
      if (existing) {
        const updated: CachedFederationAgentNodeDirectory = {
          ...existing,
          failureUntilMs: now + FAILURE_BACKOFF_MS,
          lastError: msg,
        };
        this.memory.set(nodeId, updated);
        return updated;
      }
      const placeholder: CachedFederationAgentNodeDirectory = {
        nodeId,
        digest: '',
        fetchedAt: '',
        fetchedAtMs: 0,
        expiresAtMs: 0,
        agents: [],
        failureUntilMs: now + FAILURE_BACKOFF_MS,
        lastError: msg,
      };
      this.memory.set(nodeId, placeholder);
      return placeholder;
    }
  }

  public async getAllPeerDirectories(options: { forceRefresh?: boolean } = {}): Promise<FederatedNodeAgentSummary[]> {
    const nodes = this.transport.listNodes().filter((n) => n.enabled !== false);
    const out: FederatedNodeAgentSummary[] = [];
    const concurrency = 4;
    for (let i = 0; i < nodes.length; i += concurrency) {
      const batch = nodes.slice(i, i + concurrency);
      const results = await Promise.all(batch.map((n) => this.getNodeDirectory(n.id, options)));
      out.push(...results.map((r, idx) => ({ ...r, nodeId: batch[idx]!.id })));
    }
    return out.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }
}
