import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { registerSecretForRedaction, redactSensitiveText } from './secret-hygiene.js';
import { executeReleaseUpgradeApiRequest, isUpgradeHttpPath } from './release-upgrade-http.js';
import { ensureOpsBuiltinAssets } from './ops-builtin-assets.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { buildDefaultNodeId, detectDeviceInfo, sanitizeNodeId } from './device-identity.js';
import type { KestrelDockDispatcher } from './dispatcher.js';

import { createKestrelDockMcpServer } from './mcp-server.js';
import type { NodeFederationInfo } from './types.js';
import { RunAssetRegistry } from './run-asset-registry.js';
import { getWorkspaceFileResponseHeaders, resolveSafeWorkspaceFileForDelivery } from './chat-file-attachments.js';
import { verifyFederationPrincipalAssertion } from './federation-principal.js';
import { verifyFederationCapabilityEnvelope } from './federation-capability-envelope.js';
import {
  verifyArtifactDownloadToken,
} from './artifact-download-token.js';
import {
  releaseDownloadPath,
  verifyReleaseDownloadGrant,
} from './release-download-grant.js';
import { KESTRELDOCK_VERSION } from './version.js';
import {
  getReleaseDirectoryPath,
  isSafeReleaseDirName,
} from './release-pointer.js';
import {
  AgentDeploymentHandler,
  DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS,
  type AgentDeploymentHandlerOptions,
} from './agent-deployment-handler.js';
import {
  DEFAULT_FEDERATION_PROTOCOL_RANGE,
  getDefaultEditionProfile,
  getRuntimeEditionProfile,
  type KdkEditionId,
} from './edition-profile.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_PAIRING_TTL_SEC = 120;
const ACCESS_TOKEN_TTL_SEC = 3600 * 24; // 24 hours (rotatable via refresh token)
const REFRESH_TOKEN_TTL_SEC = 3600 * 24 * 30; // 30 days (rolling on refresh rotation)
const AUTH_CODE_TTL_SEC = 120;
const MAX_PENDING_AUTH_CODES = 4096;
const MAX_GATEWAY_REGISTERED_CLIENTS = 512;
const LOCK_SLEEP_IA = new Int32Array(new SharedArrayBuffer(4));

export function resolveBuildGitCommit(options?: {
  env?: NodeJS.ProcessEnv;
  moduleDir?: string;
  cwd?: string;
}): string | null {
  const env = options?.env ?? process.env;
  const moduleDir = options?.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const cwd = options?.cwd ?? process.cwd();
  const installRoot = env['KDK_INSTALL_ROOT']?.trim();
  const releaseDir = env['KDK_RELEASE_DIR']?.trim();

  const candidates: string[] = [];
  if (installRoot && releaseDir && isSafeReleaseDirName(releaseDir)) {
    candidates.push(getReleaseDirectoryPath(installRoot, releaseDir));
  }
  if (releaseDir && !releaseDir.includes('..') && (path.isAbsolute(releaseDir) || !installRoot)) {
    candidates.push(releaseDir);
  }
  candidates.push(
    path.resolve(moduleDir, '..', '..', '..'),
    path.resolve(moduleDir, '..', '..'),
    cwd,
  );

  const seen = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      const buildInfo = JSON.parse(
        fs.readFileSync(path.join(resolved, 'build-info.json'), 'utf8'),
      ) as { package?: unknown; gitCommit?: unknown };
      if (buildInfo.package !== undefined && buildInfo.package !== 'kestreldock') continue;
      const commit = typeof buildInfo.gitCommit === 'string' ? buildInfo.gitCommit.trim() : '';
      if (/^[a-f0-9]{40}$/i.test(commit)) return commit.toLowerCase();
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function getBuildGitCommit(): string | null {
  return resolveBuildGitCommit();
}

export type GatewayTenancyMode = 'single_owner' | 'multi_tenant';

export interface StoredPairingCode {
  code_hash: string;
  read_only: boolean;
  platform_operator?: boolean;
  created_at: string;
  expires_at: string;
  used: boolean;
}

export interface StoredAccessToken {
  token_hash: string;
  refresh_hash?: string;
  client_id: string;
  tenant_id?: string | null;
  platform_operator?: boolean;
  read_only: boolean;
  created_at: string;
  expires_at: string;
  refresh_expires_at?: string;
}

export interface StoredOAuthClient {
  client_id: string;
  client_secret_hash: string;
  name: string;
  tenant_id?: string | null;
  platform_operator?: boolean;
  read_only: boolean;
  created_at: string;
}

export interface GatewayRegisteredClient {
  client_id: string;
  name: string;
  redirect_uris: string[];
  created_at: string;
}

interface GatewayYamlFile {
  version: 1;
  node_id: string;
  device_fingerprint?: string;
  master_token: string;
  tenancy_mode?: GatewayTenancyMode;
  public_url?: string;
  release_download_base_url?: string;
  release_download_hosts?: string[];
  require_hub_cache?: boolean;
  allowed_workspaces?: string[];
  pairing_codes?: StoredPairingCode[];
  issued_tokens?: StoredAccessToken[];
  oauth_clients?: StoredOAuthClient[];
  registered_clients?: GatewayRegisteredClient[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256')
    .update(value, 'utf8')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

const DEFAULT_TRUSTED_PROXY_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const VALID_FORWARDED_HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$/i;

export function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

export function isTrustedProxyRequest(
  req: IncomingMessage,
  trustedIps: ReadonlySet<string> = DEFAULT_TRUSTED_PROXY_IPS,
): boolean {
  const raw = req.socket?.remoteAddress;
  if (!raw) return false;
  return trustedIps.has(raw) || trustedIps.has(normalizeRemoteIp(raw));
}

function generateMasterToken(): string {
  return `kdk_${randomBytes(32).toString('hex')}`;
}

function generatePairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
    if (i === 3) out += '-';
  }
  return out;
}

function normalizePairingCode(raw: string): string {
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return raw.trim().toUpperCase();
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Manages persisted remote gateway identity, master Bearer token, 2-minute one-time pairing codes,
 * and OAuth 2.1 access/refresh tokens in `~/.kestreldock/gateway.yaml` (owner-only 0600 permissions).
 */
const TENANT_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function normalizeTenantId(value: string): string {
  const tenant = value.trim();
  if (!TENANT_SLUG_PATTERN.test(tenant)) {
    throw new Error('Invalid tenant_id: use 1-64 letters, numbers, dot, underscore or hyphen.');
  }
  return 'tenant:' + tenant;
}

function normalizeReleaseDownloadBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('release_download_base_url must use http:// or https://');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('release_download_base_url must not include credentials, query, or hash');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('release_download_base_url must be a bare origin without a path');
  }
  return parsed.origin;
}

export class GatewayAuthStore {
  public readonly configPath: string;
  private readonly lockPath: string;
  private cachedData: GatewayYamlFile | null = null;
  private cachedStatKey = '';

  constructor(configPath: string) {
    this.configPath = path.resolve(configPath);
    this.lockPath = `${this.configPath}.lock`;
  }

  private defaultNodeId(): string {
    return buildDefaultNodeId();
  }

  /**
   * Read-only lookup of the effective local node_id without mutating disk state.
   * Falls back to a device-unique default ID if gateway.yaml does not exist or
   * belongs to a different machine fingerprint.
   */
  public peekNodeId(currentFingerprint?: string): string {
    const envNodeId = process.env['KESTRELDOCK_NODE_ID']?.trim();
    if (envNodeId) return sanitizeNodeId(envNodeId);
    const expectedFp = currentFingerprint ?? detectDeviceInfo().device_fingerprint;
    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = parseYaml(fs.readFileSync(this.configPath, 'utf8')) as Partial<GatewayYamlFile> | null;
        if (parsed && typeof parsed === 'object' && typeof parsed.node_id === 'string' && parsed.node_id.trim()) {
          if (!parsed.device_fingerprint || parsed.device_fingerprint === expectedFp) {
            return sanitizeNodeId(parsed.node_id);
          }
        }
      } catch {
        // Ignore malformed file and fall back to device-specific ID
      }
    }
    return this.defaultNodeId();
  }

  /**
   * Read-only lookup of the Hub release-cache download configuration.
   * Precedence: environment variables -> gateway.yaml -> unset.
   */
  public peekReleaseDownloadConfig(): {
    baseUrl: string | undefined;
    source: 'env' | 'gateway_yaml' | 'none';
    requireHubCache: boolean;
  } {
    const envUrl = process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL']?.trim();
    const envReq = process.env['KESTRELDOCK_REQUIRE_HUB_CACHE']?.trim().toLowerCase();
    let yamlUrl: string | undefined;
    let yamlReq = false;
    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = parseYaml(fs.readFileSync(this.configPath, 'utf8')) as Partial<GatewayYamlFile> | null;
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.release_download_base_url === 'string' && parsed.release_download_base_url.trim()) {
            yamlUrl = normalizeReleaseDownloadBaseUrl(parsed.release_download_base_url);
          }
          yamlReq = parsed.require_hub_cache === true;
        }
      } catch {
        // Ignore malformed YAML here; callers validating config will surface errors explicitly.
      }
    }
    const requireHubCache = envReq === '1' || envReq === 'true' ? true : envReq === '0' || envReq === 'false' ? false : yamlReq;
    if (envUrl) {
      return { baseUrl: normalizeReleaseDownloadBaseUrl(envUrl), source: 'env', requireHubCache };
    }
    if (yamlUrl) {
      return { baseUrl: yamlUrl, source: 'gateway_yaml', requireHubCache };
    }
    return { baseUrl: undefined, source: 'none', requireHubCache };
  }

  /**
   * Read-only lookup of persisted Hub release download hosts allowed by this node.
   */
  public peekReleaseDownloadHosts(): string[] {
    if (!fs.existsSync(this.configPath)) return [];
    try {
      const parsed = parseYaml(fs.readFileSync(this.configPath, 'utf8')) as Partial<GatewayYamlFile> | null;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.release_download_hosts)) return [];
      return parsed.release_download_hosts
        .filter((h): h is string => typeof h === 'string')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private mapParsedYaml(parsed: Partial<GatewayYamlFile>): GatewayYamlFile {
    return {
      version: 1,
      node_id: sanitizeNodeId(parsed.node_id || this.defaultNodeId()),
      device_fingerprint:
        typeof parsed.device_fingerprint === 'string' && parsed.device_fingerprint.trim()
          ? parsed.device_fingerprint.trim()
          : undefined,
      master_token:
        typeof parsed.master_token === 'string' && parsed.master_token.length >= 16
          ? parsed.master_token
          : generateMasterToken(),
      tenancy_mode:
        parsed.tenancy_mode === 'single_owner' || parsed.tenancy_mode === 'multi_tenant'
          ? parsed.tenancy_mode
          : undefined,
      public_url: typeof parsed.public_url === 'string' ? parsed.public_url : undefined,
      release_download_base_url:
        typeof parsed.release_download_base_url === 'string' && parsed.release_download_base_url.trim()
          ? parsed.release_download_base_url.trim()
          : undefined,
      release_download_hosts: Array.isArray(parsed.release_download_hosts)
        ? parsed.release_download_hosts
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim().toLowerCase())
        : undefined,
      require_hub_cache: parsed.require_hub_cache === true ? true : undefined,
      allowed_workspaces: Array.isArray(parsed.allowed_workspaces)
        ? parsed.allowed_workspaces.filter((x): x is string => typeof x === 'string')
        : undefined,
      pairing_codes: Array.isArray(parsed.pairing_codes) ? parsed.pairing_codes : [],
      issued_tokens: Array.isArray(parsed.issued_tokens) ? parsed.issued_tokens : [],
      oauth_clients: Array.isArray(parsed.oauth_clients) ? parsed.oauth_clients : [],
      registered_clients: Array.isArray(parsed.registered_clients)
        ? parsed.registered_clients.filter(
            (c): c is GatewayRegisteredClient =>
              Boolean(c) &&
              typeof c.client_id === 'string' &&
              Array.isArray(c.redirect_uris) &&
              c.redirect_uris.every((u) => typeof u === 'string'),
          )
        : [],
    };
  }

  private statInfo(): { key: string; recentlyModified: boolean } {
    const stat = fs.statSync(this.configPath, { throwIfNoEntry: false, bigint: true });
    if (!stat) return { key: '', recentlyModified: false };
    const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
    const ageMs = Date.now() - mtimeMs;
    // Racy-stat guard: never serve cached gateway.yaml when modified within the coarse OS mtime tick window (<100ms).
    const recentlyModified = Math.abs(ageMs) < 100;
    return {
      key: `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`,
      recentlyModified,
    };
  }

  private statKey(): string {
    return this.statInfo().key;
  }

  private readDiskData(bypassCache: boolean): { data: GatewayYamlFile | null; statKey: string } {
    for (let attempt = 0; attempt < 3; attempt++) {
      const infoBefore = this.statInfo();
      const keyBefore = infoBefore.key;
      if (!keyBefore) {
        if (bypassCache) {
          this.cachedData = null;
          this.cachedStatKey = '';
        }
        return { data: null, statKey: '' };
      }
      if (!bypassCache && !infoBefore.recentlyModified && this.cachedData && keyBefore === this.cachedStatKey) {
        return { data: structuredClone(this.cachedData), statKey: keyBefore };
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const keyAfter = this.statKey();
      if (keyBefore !== keyAfter) continue;
      if (!raw.trim()) {
        if (attempt < 2) {
          Atomics.wait(LOCK_SLEEP_IA, 0, 0, 30);
          continue;
        }
        throw new Error('gateway.yaml is unexpectedly empty; refusing to regenerate master token over it');
      }
      let parsed: Partial<GatewayYamlFile> | null;
      try {
        parsed = parseYaml(raw) as Partial<GatewayYamlFile> | null;
      } catch (err) {
        throw new Error(`gateway.yaml is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('gateway.yaml root must be a mapping; refusing to regenerate master token over it');
      }
      const data = this.mapParsedYaml(parsed);
      this.cachedData = structuredClone(data);
      this.cachedStatKey = keyAfter;
      return { data, statKey: keyAfter };
    }
    throw new Error('gateway.yaml changed repeatedly while reading');
  }

  private createFreshData(overrides?: { nodeId?: string; publicUrl?: string; deviceFingerprint?: string }): GatewayYamlFile {
    return {
      version: 1,
      node_id: sanitizeNodeId(overrides?.nodeId ?? this.defaultNodeId()),
      device_fingerprint: overrides?.deviceFingerprint ?? detectDeviceInfo().device_fingerprint,
      master_token: generateMasterToken(),
      ...(overrides?.publicUrl ? { public_url: overrides.publicUrl } : {}),
      pairing_codes: [],
      issued_tokens: [],
      oauth_clients: [],
      registered_clients: [],
    };
  }

  private applyOverrides(data: GatewayYamlFile, overrides: { nodeId?: string; publicUrl?: string; deviceFingerprint?: string } | undefined): boolean {
    const currentFingerprint = overrides?.deviceFingerprint ?? detectDeviceInfo().device_fingerprint;
    let dirty = false;
    if (overrides?.nodeId) {
      const nextId = sanitizeNodeId(overrides.nodeId);
      if (nextId !== data.node_id) {
        data.node_id = nextId;
        dirty = true;
      }
      if (data.device_fingerprint !== currentFingerprint) {
        data.device_fingerprint = currentFingerprint;
        dirty = true;
      }
    } else if (data.device_fingerprint && data.device_fingerprint !== currentFingerprint) {
      data.node_id = this.defaultNodeId();
      data.device_fingerprint = currentFingerprint;
      dirty = true;
    } else if (!data.device_fingerprint) {
      data.device_fingerprint = currentFingerprint;
      dirty = true;
    }
    if (overrides?.publicUrl && overrides.publicUrl !== data.public_url) {
      data.public_url = overrides.publicUrl;
      dirty = true;
    }
    return dirty;
  }

  private acquireGatewayLock(): number {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${process.pid} ${Date.now()}`);
        } catch {
          // lock fd is still owned
        }
        return fd;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const st = fs.lstatSync(this.lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > 30_000) {
          try { fs.unlinkSync(this.lockPath); } catch { /* raced with cleaner */ }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for gateway.yaml write lock');
        }
        Atomics.wait(LOCK_SLEEP_IA, 0, 0, 20);
      }
    }
  }

  private releaseGatewayLock(fd: number): void {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(this.lockPath); } catch { /* already removed */ }
  }

  private mutateData<T>(fn: (data: GatewayYamlFile) => { value: T; write?: boolean }): T {
    const fd = this.acquireGatewayLock();
    try {
      const data = this.readDiskData(true).data ?? this.createFreshData();
      const out = fn(data);
      if (out.write !== false) {
        this.writeSyncUnlocked(data);
      } else {
        this.cachedData = structuredClone(data);
        this.cachedStatKey = this.statKey();
      }
      return out.value;
    } finally {
      this.releaseGatewayLock(fd);
    }
  }

  public ensureInitialized(overrides?: {
    nodeId?: string;
    publicUrl?: string;
    deviceFingerprint?: string;
  }): GatewayYamlFile {
    const hasOverrides = Boolean(overrides && (overrides.nodeId || overrides.publicUrl || overrides.deviceFingerprint));
    const info = this.statInfo();
    if (!hasOverrides && !info.recentlyModified && this.cachedData && info.key === this.cachedStatKey) {
      return structuredClone(this.cachedData);
    }
    const loaded = this.readDiskData(true).data;
    if (!loaded || this.applyOverrides(loaded, overrides)) {
      return this.mutateData((fresh) => {
        this.applyOverrides(fresh, overrides);
        return { value: fresh };
      });
    }
    this.cachedData = structuredClone(loaded);
    this.cachedStatKey = this.statKey();
    return structuredClone(loaded);
  }

  private writeSyncUnlocked(data: GatewayYamlFile): GatewayYamlFile {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const now = Date.now();
    const cleaned: GatewayYamlFile = {
      ...data,
      version: 1,
      pairing_codes: (data.pairing_codes ?? []).filter(
        (p) => !p.used && Date.parse(p.expires_at) > now,
      ),
      issued_tokens: (data.issued_tokens ?? []).filter((t) => {
        const accessValid = Date.parse(t.expires_at) > now;
        const refreshValid =
          Boolean(t.refresh_hash) &&
          Date.parse(t.refresh_expires_at ?? t.expires_at) > now;
        return accessValid || refreshValid;
      }),
      oauth_clients: data.oauth_clients ?? [],
      registered_clients: data.registered_clients ?? [],
    };
    if (!cleaned.allowed_workspaces || cleaned.allowed_workspaces.length === 0) delete cleaned.allowed_workspaces;
    const tmpPath = path.join(
      path.dirname(this.configPath),
      `.gateway.yaml.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      fs.writeFileSync(tmpPath, stringifyYaml(cleaned), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmpPath, this.configPath);
    } finally {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* already renamed */ }
    }
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // Best-effort on Windows
    }
    this.cachedData = structuredClone(cleaned);
    this.cachedStatKey = this.statKey();
    return structuredClone(cleaned);
  }

  public getEffectiveMasterToken(): string {
    const envTok = process.env['KESTRELDOCK_GATEWAY_TOKEN']?.trim();
    const token = envTok || this.ensureInitialized().master_token;
    registerSecretForRedaction(token);
    return token;
  }

  public getNodeId(): string {
    return this.ensureInitialized().node_id;
  }

  public getTenancyMode(): GatewayTenancyMode {
    const envMode = process.env['KESTRELDOCK_TENANCY_MODE']?.trim().toLowerCase();
    if (envMode === 'single_owner' || envMode === 'multi_tenant') return envMode;
    const configured = this.ensureInitialized().tenancy_mode;
    return configured === 'single_owner' ? 'single_owner' : 'multi_tenant';
  }

  public setTenancyMode(mode: GatewayTenancyMode): GatewayTenancyMode {
    return this.mutateData((data) => {
      data.tenancy_mode = mode;
      return { value: mode };
    });
  }

  public rotateMasterToken(): { master_token: string; node_id: string } {
    return this.mutateData((data) => {
      data.master_token = generateMasterToken();
      data.issued_tokens = [];
      data.pairing_codes = [];
      return { value: { master_token: data.master_token, node_id: data.node_id } };
    });
  }

  public createPairingCode(options: {
    readOnly?: boolean;
    platformOperator?: boolean;
    ttlSeconds?: number;
  } = {}): { code: string; read_only: boolean; platform_operator: boolean; expires_at: string; ttl_seconds: number } {
    const ttl = Math.min(Math.max(options.ttlSeconds ?? DEFAULT_PAIRING_TTL_SEC, 30), 600);
    const code = generatePairingCode();
    const now = Date.now();
    const expiresAt = new Date(now + ttl * 1000).toISOString();
    const platformOperator = Boolean(options.platformOperator);
    return this.mutateData((data) => {
      data.pairing_codes = [
        ...(data.pairing_codes ?? []),
        {
          code_hash: sha256Hex(code),
          read_only: Boolean(options.readOnly),
          ...(platformOperator ? { platform_operator: true } : {}),
          created_at: new Date(now).toISOString(),
          expires_at: expiresAt,
          used: false,
        },
      ];
      return {
        value: {
          code,
          read_only: Boolean(options.readOnly),
          platform_operator: platformOperator,
          expires_at: expiresAt,
          ttl_seconds: ttl,
        },
      };
    });
  }

  public consumePairingCodeOrMaster(secret: string): {
    ok: boolean;
    readOnly: boolean;
    platformOperator: boolean;
    method: 'master' | 'pairing_code' | 'none';
  } {
    const trimmed = secret.trim();
    if (!trimmed) return { ok: false, readOnly: false, platformOperator: false, method: 'none' };

    const master = this.getEffectiveMasterToken();
    if (safeEqual(trimmed, master)) {
      const trustMode = process.env['KESTRELDOCK_TRUST_MODE']?.trim().toLowerCase();
      const envTenancy = process.env['KESTRELDOCK_TENANCY_MODE']?.trim().toLowerCase();
      const configuredTenancy = this.ensureInitialized().tenancy_mode;
      const explicitMultiTenant =
        envTenancy === 'multi_tenant' || configuredTenancy === 'multi_tenant';
      const allowMasterOperator = !explicitMultiTenant && trustMode !== 'team';
      return { ok: true, readOnly: false, platformOperator: allowMasterOperator, method: 'master' };
    }

    const normalized = normalizePairingCode(trimmed);
    const hash = sha256Hex(normalized);
    return this.mutateData<{ ok: boolean; readOnly: boolean; platformOperator: boolean; method: 'master' | 'pairing_code' | 'none' }>((data) => {
      const now = Date.now();
      const idx = (data.pairing_codes ?? []).findIndex(
        (p) => !p.used && Date.parse(p.expires_at) > now && safeEqual(p.code_hash, hash),
      );
      if (idx < 0) {
        return { value: { ok: false, readOnly: false, platformOperator: false, method: 'none' as const }, write: false };
      }
      const entry = data.pairing_codes![idx]!;
      entry.used = true;
      return {
        value: {
          ok: true,
          readOnly: entry.read_only,
          platformOperator: Boolean(entry.platform_operator),
          method: 'pairing_code' as const,
        },
      };
    });
  }

  public isPlatformOperatorClient(clientId: string): boolean {
    const id = clientId.trim();
    if (!id || id === 'master' || id === 'explicit') return true;
    const client = this.getOAuthClient(id);
    if (client?.platform_operator) return true;
    if (this.getTenancyMode() === 'single_owner' && !client?.tenant_id) {
      return true;
    }
    return false;
  }

  public getTenantIdForClient(clientId: string): string | null {
    const id = clientId.trim();
    if (!id || id === 'master' || id === 'explicit') return null;
    const client = this.getOAuthClient(id);
    if (client?.platform_operator) return null;
    if (client?.tenant_id) return client.tenant_id;
    if (this.getTenancyMode() === 'single_owner') return null;
    return 'tenant:' + id;
  }

  private tenancyModeInData(data: GatewayYamlFile): GatewayTenancyMode {
    const envMode = process.env['KESTRELDOCK_TENANCY_MODE']?.trim().toLowerCase();
    if (envMode === 'single_owner' || envMode === 'multi_tenant') return envMode;
    return data.tenancy_mode === 'single_owner' ? 'single_owner' : 'multi_tenant';
  }

  private isOperatorInData(data: GatewayYamlFile, clientId: string): boolean {
    const id = clientId.trim();
    if (!id || id === 'master' || id === 'explicit') return true;
    const client = (data.oauth_clients ?? []).find((c) => c.client_id === id);
    if (client?.platform_operator) return true;
    return this.tenancyModeInData(data) === 'single_owner' && !client?.tenant_id;
  }

  private tenantForClientInData(data: GatewayYamlFile, clientId: string): string | null {
    const id = clientId.trim();
    if (!id || id === 'master' || id === 'explicit') return null;
    const client = (data.oauth_clients ?? []).find((c) => c.client_id === id);
    if (client?.platform_operator) return null;
    if (client?.tenant_id) return client.tenant_id;
    if (this.tenancyModeInData(data) === 'single_owner') return null;
    return 'tenant:' + id;
  }

  private issueTokenInData(
    data: GatewayYamlFile,
    params: {
      clientId: string;
      readOnly: boolean;
      tenantId?: string | null;
      platformOperator?: boolean;
    },
  ): {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
    read_only: boolean;
  } {
    const accessToken = `kdk_at_${randomBytes(24).toString('hex')}`;
    const refreshToken = `kdk_rt_${randomBytes(24).toString('hex')}`;
    registerSecretForRedaction(accessToken);
    registerSecretForRedaction(refreshToken);
    const now = Date.now();
    const expiresAt = new Date(now + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
    const refreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
    const platformOperator =
      params.platformOperator !== undefined
        ? params.platformOperator
        : this.isOperatorInData(data, params.clientId);
    const resolvedTenantId = platformOperator
      ? null
      : (params.tenantId !== undefined ? params.tenantId : this.tenantForClientInData(data, params.clientId));
    data.issued_tokens = [
      ...(data.issued_tokens ?? []),
      {
        token_hash: sha256Hex(accessToken),
        refresh_hash: sha256Hex(refreshToken),
        client_id: params.clientId,
        tenant_id: resolvedTenantId,
        ...(platformOperator ? { platform_operator: true } : {}),
        read_only: params.readOnly,
        created_at: new Date(now).toISOString(),
        expires_at: expiresAt,
        refresh_expires_at: refreshExpiresAt,
      },
    ];
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_expires_in: REFRESH_TOKEN_TTL_SEC,
      read_only: params.readOnly,
    };
  }

  public issueAccessToken(params: {
    clientId: string;
    readOnly: boolean;
    tenantId?: string | null;
    platformOperator?: boolean;
  }): {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
    read_only: boolean;
  } {
    return this.mutateData((data) => ({ value: this.issueTokenInData(data, params) }));
  }

  public refreshAccessToken(refreshToken: string): {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    refresh_expires_in: number;
    read_only: boolean;
  } | null {
    const res = this.rotateRefreshTokenForGrant(refreshToken, { enforceConfidentialAuth: false });
    return res.status === 'ok' ? res.token : null;
  }

  public rotateRefreshTokenForGrant(
    refreshToken: string,
    input: { clientId?: string; clientSecret?: string; enforceConfidentialAuth?: boolean } = {},
  ):
    | {
        status: 'ok';
        token: {
          access_token: string;
          refresh_token: string;
          expires_in: number;
          refresh_expires_in: number;
          read_only: boolean;
        };
      }
    | { status: 'invalid_client' }
    | { status: 'invalid_grant' } {
    const hash = sha256Hex(refreshToken.trim());
    if (!refreshToken.trim()) return { status: 'invalid_grant' };
    const enforceConfidential = input.enforceConfidentialAuth !== false;
    return this.mutateData<ReturnType<GatewayAuthStore['rotateRefreshTokenForGrant']>>((data) => {
      const now = Date.now();
      const idx = (data.issued_tokens ?? []).findIndex(
        (t) =>
          Boolean(t.refresh_hash) &&
          Date.parse(t.refresh_expires_at ?? t.expires_at) > now &&
          safeEqual(t.refresh_hash!, hash),
      );
      if (idx < 0) return { value: { status: 'invalid_grant' as const }, write: false };
      const old = data.issued_tokens![idx]!;
      const client = (data.oauth_clients ?? []).find((c) => c.client_id === old.client_id);
      if (client) {
        if (enforceConfidential) {
          const presentedId = (input.clientId ?? '').trim();
          const presentedSecret = (input.clientSecret ?? '').trim();
          if (!presentedId || !presentedSecret || presentedId !== client.client_id ||
              !safeEqual(sha256Hex(presentedSecret), client.client_secret_hash)) {
            return { value: { status: 'invalid_client' as const }, write: false };
          }
        }
      } else if (input.clientId && input.clientId.trim() && input.clientId.trim() !== old.client_id) {
        return { value: { status: 'invalid_grant' as const }, write: false };
      }
      data.issued_tokens!.splice(idx, 1);
      const platformOperator = Boolean(old.platform_operator) || this.isOperatorInData(data, old.client_id);
      const token = this.issueTokenInData(data, {
        clientId: old.client_id,
        readOnly: old.read_only,
        platformOperator,
        tenantId: platformOperator ? null : (old.tenant_id ?? this.tenantForClientInData(data, old.client_id)),
      });
      return { value: { status: 'ok' as const, token } };
    });
  }

  public verifyBearerToken(token: string): {
    valid: boolean;
    readOnly: boolean;
    clientId: string;
    tenantId: string | null;
    platformOperator: boolean;
  } {
    const trimmed = token.trim();
    if (!trimmed) return { valid: false, readOnly: false, clientId: '', tenantId: null, platformOperator: false };

    const master = this.getEffectiveMasterToken();
    if (safeEqual(trimmed, master)) {
      return { valid: true, readOnly: false, clientId: 'master', tenantId: null, platformOperator: true };
    }

    const hash = sha256Hex(trimmed);
    const data = this.ensureInitialized();
    const now = Date.now();
    const match = (data.issued_tokens ?? []).find(
      (t) => Date.parse(t.expires_at) > now && safeEqual(t.token_hash, hash),
    );
    if (!match) return { valid: false, readOnly: false, clientId: '', tenantId: null, platformOperator: false };
    const singleOwner = this.getTenancyMode() === 'single_owner';
    const client = this.getOAuthClient(match.client_id);
    const explicitlyPinnedTenant = Boolean(client?.tenant_id && !client.platform_operator);
    const platformOperator =
      Boolean(match.platform_operator) ||
      Boolean(client?.platform_operator) ||
      (singleOwner && !explicitlyPinnedTenant);
    const tenantId = platformOperator
      ? null
      : (match.tenant_id ?? this.getTenantIdForClient(match.client_id));
    return {
      valid: true,
      readOnly: match.read_only,
      clientId: match.client_id,
      tenantId,
      platformOperator,
    };
  }

  public createOAuthClient(options: {
    name?: string;
    readOnly?: boolean;
    tenantId?: string;
    platformOperator?: boolean;
  } = {}): {
    client_id: string;
    client_secret: string;
    name: string;
    tenant_id: string | null;
    platform_operator: boolean;
    read_only: boolean;
    created_at: string;
  } {
    const rawName = (options.name ?? 'gemini-web').trim() || 'gemini-web';
    const slug = rawName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20) || 'client';
    const clientId = `kdk_${slug}_${randomBytes(6).toString('hex')}`;
    const clientSecret = `kdk_sec_${randomBytes(24).toString('hex')}`;
    registerSecretForRedaction(clientSecret);
    const createdAt = new Date().toISOString();
    const readOnly = Boolean(options.readOnly);
    const platformOperator = Boolean(options.platformOperator);
    const tenantId = platformOperator
      ? null
      : (options.tenantId ? normalizeTenantId(options.tenantId) : 'tenant:' + clientId);
    return this.mutateData((data) => {
      data.oauth_clients = [
        ...(data.oauth_clients ?? []),
        {
          client_id: clientId,
          client_secret_hash: sha256Hex(clientSecret),
          name: rawName,
          tenant_id: tenantId,
          ...(platformOperator ? { platform_operator: true } : {}),
          read_only: readOnly,
          created_at: createdAt,
        },
      ];
      return {
        value: {
          client_id: clientId,
          client_secret: clientSecret,
          name: rawName,
          tenant_id: tenantId,
          platform_operator: platformOperator,
          read_only: readOnly,
          created_at: createdAt,
        },
      };
    });
  }

  public registerPublicOAuthClient(input: {
    name?: string;
    redirectUris: string[];
  }): GatewayRegisteredClient {
    const redirectUris = input.redirectUris.slice(0, 16).map((u) => String(u).trim()).filter((u) => u.length > 0 && u.length <= 2048);
    if (redirectUris.length === 0) throw new Error('redirect_uris required');
    return this.mutateData((data) => {
      const list = data.registered_clients ?? [];
      if (list.length >= MAX_GATEWAY_REGISTERED_CLIENTS) {
        throw new Error('OAuth client registration capacity exceeded');
      }
      const clientId = `kdk_client_${randomBytes(8).toString('hex')}`;
      const client: GatewayRegisteredClient = {
        client_id: clientId,
        name: (input.name ?? '').trim().slice(0, 120) || clientId,
        redirect_uris: Array.from(new Set(redirectUris)),
        created_at: new Date().toISOString(),
      };
      data.registered_clients = [...list, client];
      return { value: client };
    });
  }

  public getRegisteredPublicClient(clientId: string): GatewayRegisteredClient | undefined {
    const id = clientId.trim();
    if (!id) return undefined;
    const found = (this.ensureInitialized().registered_clients ?? []).find((c) => c.client_id === id);
    return found ? { ...found, redirect_uris: [...found.redirect_uris] } : undefined;
  }

  public setAllowedWorkspaces(workspaces: string[]): void {
    const resolved = workspaces.map((w) => path.resolve(w));
    this.mutateData((data) => {
      data.allowed_workspaces = resolved;
      return { value: undefined };
    });
  }

  public listOAuthClients(): Array<{
    client_id: string;
    name: string;
    tenant_id: string | null;
    platform_operator: boolean;
    read_only: boolean;
    created_at: string;
  }> {
    const data = this.ensureInitialized();
    return (data.oauth_clients ?? []).map((c) => ({
      client_id: c.client_id,
      name: c.name,
      tenant_id: c.platform_operator ? null : (c.tenant_id ?? 'tenant:' + c.client_id),
      platform_operator: Boolean(c.platform_operator),
      read_only: c.read_only,
      created_at: c.created_at,
    }));
  }

  public getOAuthClient(clientId: string): StoredOAuthClient | undefined {
    const trimmed = clientId.trim();
    if (!trimmed) return undefined;
    const data = this.ensureInitialized();
    return (data.oauth_clients ?? []).find((c) => c.client_id === trimmed);
  }

  public verifyOAuthClient(
    clientId: string,
    clientSecret: string,
  ): { valid: boolean; readOnly: boolean; clientId: string; name: string; tenantId: string | null } {
    const id = clientId.trim();
    const sec = clientSecret.trim();
    if (!id || !sec) return { valid: false, readOnly: false, clientId: '', name: '', tenantId: null };
    const entry = this.getOAuthClient(id);
    if (!entry) return { valid: false, readOnly: false, clientId: '', name: '', tenantId: null };
    if (!safeEqual(sha256Hex(sec), entry.client_secret_hash)) {
      return { valid: false, readOnly: false, clientId: '', name: '', tenantId: null };
    }
    return { valid: true, readOnly: entry.read_only, clientId: entry.client_id, name: entry.name, tenantId: entry.tenant_id ?? 'tenant:' + entry.client_id };
  }

  public revokeOAuthClient(clientId: string): boolean {
    const id = clientId.trim();
    return this.mutateData((data) => {
      const before = (data.oauth_clients ?? []).length;
      data.oauth_clients = (data.oauth_clients ?? []).filter((c) => c.client_id !== id);
      data.issued_tokens = (data.issued_tokens ?? []).filter((t) => t.client_id !== id);
      return { value: data.oauth_clients.length !== before, write: data.oauth_clients.length !== before };
    });
  }
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  readOnly: boolean;
  platformOperator?: boolean;
  expiresAt: number;
}

export const RESTART_EXIT_CODE = 42;

export interface RemoteRestartRequestMeta {
  requestedBy: string;
  reason: string | null;
  exitCode: number;
  delayMs: number;
}

export interface RemoteServerOptions {
  host?: string;
  port?: number;
  nodeId?: string;
  publicUrl?: string;
  allowedWorkspaces?: string[];
  readOnlyOnly?: boolean;
  token?: string;
  /** Product declaration for this Gateway process; never changes permission or node capability policy. */
  edition?: KdkEditionId;
  /**
   * Optional hook invoked after `POST /ops/restart` sends HTTP 202 Accepted.
   * When omitted, the server closes cleanly, shuts down the dispatcher, and exits with code 42.
   */
  onRestartRequested?: (meta: RemoteRestartRequestMeta) => void | Promise<void>;
  /**
   * Optional configuration overrides for the authenticated `POST /ops/deployment`
   * handler (e.g., `installRoot`, `expectedControlChannelId`, `allowedDownloadHosts`).
   */
  deployment?: Partial<
    Omit<AgentDeploymentHandlerOptions, 'nodeId' | 'scheduleRestart'>
  >;
  /** Trusted reverse-proxy peer IPs permitted to supply X-Forwarded-* headers (defaults to loopback). */
  trustedProxies?: string[];
  /** Explicit CORS origins allowed on OPTIONS preflight (also reads KDK_CORS_ALLOWED_ORIGINS). */
  corsAllowedOrigins?: string[];
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_BODY_BYTES} byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonObjectOrNull(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractBearer(req: IncomingMessage): string {
  const auth = req.headers['authorization'];
  if (typeof auth !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m?.[1]?.trim() ?? '';
}

async function pipelineVerifiedArtifact(
  source: Readable,
  destination: ServerResponse,
  expectedSha256: string,
): Promise<void> {
  const hash = createHash('sha256');
  const verifier = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(bytes);
      callback(null, bytes);
    },
    flush(callback) {
      const actualSha256 = hash.digest('hex');
      callback(actualSha256 === expectedSha256.toLowerCase()
        ? undefined
        : new Error('Artifact stream SHA-256 mismatch.'));
    },
  });
  await pipeline(source, verifier, destination);
}

export async function hashFileInChunks(
  filePath: string,
  options: { chunkBytes?: number } = {},
): Promise<string> {
  const hash = createHash('sha256');
  const chunkBytes = Math.min(1024 * 1024, Math.max(4096, options.chunkBytes ?? 64 * 1024));
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: chunkBytes })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function assertReleaseCachePath(cacheRoot: string, targetPath: string): Promise<void> {
  const relative = path.relative(cacheRoot, targetPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid Release cache path.');
  let current = cacheRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await fsp.lstat(current);
    if (stat.isSymbolicLink()) throw new Error('Release cache symlink rejected.');
  }
  const realRoot = await fsp.realpath(cacheRoot);
  const realTarget = await fsp.realpath(targetPath);
  const realRelative = path.relative(realRoot, realTarget);
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new Error('Release cache path escape rejected.');
}

function artifactResponseHeaders(params: {
  name: string;
  mimeType: string | null;
  sizeBytes: number;
  sha256: string;
}): Record<string, string> {
  const mime = params.mimeType && /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[A-Za-z0-9=._-]+(?:\s*;\s*[A-Za-z0-9=._-]+)*)?$/.test(params.mimeType)
    ? params.mimeType
    : 'application/octet-stream';
  const safeName = params.name.replace(/[\r\n"]/g, '_');
  return {
    'Content-Type': mime,
    'Content-Length': String(params.sizeBytes),
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(safeName),
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'X-KestrelDock-SHA256': params.sha256,
  };
}

function safeDecodeFormComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function extractClientCredentials(
  req: IncomingMessage,
  fields: Record<string, string>,
): { clientId: string; clientSecret: string; method: 'basic' | 'post' | 'none' } {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string') {
    const m = /^Basic\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) {
      try {
        const decoded = Buffer.from(m[1].trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0) {
          const rawId = decoded.slice(0, idx);
          const rawSec = decoded.slice(idx + 1);
          return {
            clientId: safeDecodeFormComponent(rawId),
            clientSecret: safeDecodeFormComponent(rawSec),
            method: 'basic',
          };
        }
      } catch {
        // Fall through to form/JSON fields
      }
    }
  }
  const clientId = fields['client_id'] ?? '';
  const clientSecret = fields['client_secret'] ?? '';
  if (clientId || clientSecret) {
    return { clientId, clientSecret, method: 'post' };
  }
  return { clientId: '', clientSecret: '', method: 'none' };
}

/**
 * Native cross-network Streamable HTTP MCP gateway & compute-node federation server.
 *
 * Security invariants:
 * - Exposes ONLY `/health`, `/.well-known/*`, `/oauth/*`, `/auth/pair`, `/mcp`, `/mcp/ro`,
 *   and `/federation/info` — NEVER exposes the local admin Web Dashboard (`/ui` or `/api/*`).
 * - Always enforces `allowedWorkspaces` confinement (defaults strictly to `[projectRoot]`).
 * - Enforces Bearer / OAuth 2.1 PKCE (S256) + 2-minute one-time pairing codes.
 * - Enforces hard read-only isolation on `/mcp/ro` and on `--read-only` issued grants.
 * - Detects multi-node routing loops via `X-KestrelDock-Via` / `X-KestrelDock-Hop` (HTTP 508).
 */
export class KestrelDockRemoteServer {
  private readonly dispatcher: KestrelDockDispatcher;
  public readonly authStore: GatewayAuthStore;
  private readonly host: string;
  private readonly port: number;
  public readonly nodeId: string;
  private readonly configuredPublicUrl?: string;
  private readonly allowedWorkspaces: string[];
  private readonly readOnlyOnly: boolean;
  private readonly explicitToken?: string;
  private readonly editionProfile: ReturnType<typeof getRuntimeEditionProfile>;
  private readonly onRestartRequested?: (meta: RemoteRestartRequestMeta) => void | Promise<void>;
  private readonly deploymentHandler: AgentDeploymentHandler;
  private readonly trustedProxies: Set<string>;
  private readonly corsAllowedOrigins: Set<string>;
  private readonly server: http.Server;
  private readonly pendingAuthCodes = new Map<string, PendingAuthCode>();
  private boundPort: number;
  private inFlightFederationInfo: Promise<NodeFederationInfo> | null = null;
  private restartScheduled = false;

  constructor(dispatcher: KestrelDockDispatcher, options: RemoteServerOptions = {}) {
    this.dispatcher = dispatcher;
    this.authStore = new GatewayAuthStore(dispatcher.config.paths.gatewayFile);
    const initialized = this.authStore.ensureInitialized({
      nodeId: options.nodeId,
      publicUrl: options.publicUrl,
    });
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8790;
    this.boundPort = this.port;
    this.nodeId = initialized.node_id;
    this.configuredPublicUrl = options.publicUrl?.replace(/\/+$/, '') ?? initialized.public_url?.replace(/\/+$/, '');
    this.readOnlyOnly = Boolean(options.readOnlyOnly);
    this.editionProfile = options.edition
      ? getDefaultEditionProfile(options.edition)
      : getRuntimeEditionProfile();
    this.onRestartRequested = options.onRestartRequested;
    const persistedDownloadHosts = this.authStore.peekReleaseDownloadHosts();
    const configuredDownloadHosts = (process.env['KDK_RELEASE_DOWNLOAD_HOSTS'] ?? '')
      .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    this.deploymentHandler = new AgentDeploymentHandler({
      nodeId: this.nodeId,
      currentVersion: KESTRELDOCK_VERSION,
      currentCommit: getBuildGitCommit() ?? 'unknown',
      allowedDownloadHosts: new Set([
        ...DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS,
        ...persistedDownloadHosts,
        ...configuredDownloadHosts,
      ]),
      ...options.deployment,
      scheduleRestart: (meta) => {
        this.scheduleGracefulRestart('deployment_agent', meta.reason, meta.delayMs ?? 500);
      },
    });
    const configuredTrustedProxies = (process.env['KDK_TRUSTED_PROXIES'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    this.trustedProxies = new Set<string>([
      ...DEFAULT_TRUSTED_PROXY_IPS,
      ...configuredTrustedProxies,
      ...(options.trustedProxies ?? []).map((entry) => entry.trim()).filter(Boolean),
    ]);
    const configuredCorsOrigins = (process.env['KDK_CORS_ALLOWED_ORIGINS'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    this.corsAllowedOrigins = new Set<string>([
      ...configuredCorsOrigins,
      ...(options.corsAllowedOrigins ?? []).map((entry) => entry.trim()).filter(Boolean),
    ]);
    this.explicitToken = options.token?.trim() || undefined;

    const mergedWorkspaces = Array.from(
      new Set([
        ...(options.allowedWorkspaces ?? []).map((p) => path.resolve(p)),
        ...dispatcher.config.security.allowedWorkspaces,
        ...(initialized.allowed_workspaces ?? []).map((p) => path.resolve(p)),
      ]),
    );
    // Remote server NEVER defaults to unrestricted host filesystem access;
    // always permits managed projects under `~/.kestreldock/projects` alongside explicit allowedWorkspaces.
    const baseWorkspaces =
      mergedWorkspaces.length > 0 ? mergedWorkspaces : [path.resolve(dispatcher.config.projectRoot)];
    this.allowedWorkspaces = Array.from(
      new Set([...baseWorkspaces, path.resolve(dispatcher.config.paths.projectsDir)]),
    );

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public getAllowedWorkspaces(): string[] {
    return [...this.allowedWorkspaces];
  }

  private scheduleGracefulRestart(requestedBy: string, reason: string | null, delayMs: number): void {
    this.restartScheduled = true;
    const meta: RemoteRestartRequestMeta = {
      requestedBy,
      reason,
      exitCode: RESTART_EXIT_CODE,
      delayMs,
    };
    const timer = setTimeout(() => {
      if (this.onRestartRequested) {
        Promise.resolve(this.onRestartRequested(meta)).catch(() => {});
        return;
      }
      void this.close()
        .catch(() => {})
        .finally(() => {
          try {
            this.dispatcher.shutdown();
          } catch {
            // ignore shutdown errors during forced restart exit
          }
          process.exit(RESTART_EXIT_CODE);
        });
    }, delayMs);
    timer.unref();
  }

  public async start(): Promise<{
    host: string;
    port: number;
    url: string;
    mcpUrl: string;
    mcpReadOnlyUrl: string;
    nodeId: string;
    allowedWorkspaces: string[];
  }> {
    await this.dispatcher.init();
    // Long-lived daemon only (never from dispatcher.init()): publish the
    // builtin ops workflows/schedules idempotently; failures must not block
    // remote-server startup. Concurrent kdk-web/kdk-serve processes share the
    // store — ensureOpsBuiltinAssets re-checks existence on conflicts.
    await ensureOpsBuiltinAssets({ dispatcher: this.dispatcher }).catch((err: unknown) => {
      console.warn(
        '[kdk-serve] ops builtin assets ensure skipped:',
        redactSensitiveText(err instanceof Error ? err.message : String(err)),
      );
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    this.boundPort = addr?.port ?? this.port;
    const base = this.configuredPublicUrl || `http://${this.host}:${this.boundPort}`;
    return {
      host: this.host,
      port: this.boundPort,
      url: base,
      mcpUrl: `${base}/mcp`,
      mcpReadOnlyUrl: `${base}/mcp/ro`,
      nodeId: this.nodeId,
      allowedWorkspaces: this.getAllowedWorkspaces(),
    };
  }

  public async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeIdleConnections?.();
    });
  }

  private resolvePublicOrigin(req: IncomingMessage): string {
    if (this.configuredPublicUrl) return this.configuredPublicUrl;
    const trusted = isTrustedProxyRequest(req, this.trustedProxies);
    const rawProto =
      trusted && typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0]!.trim().toLowerCase()
        : '';
    const proto =
      rawProto === 'https' || rawProto === 'http'
        ? rawProto
        : Boolean((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted)
          ? 'https'
          : 'http';
    const rawForwardedHost =
      trusted && typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]!.trim()
        : '';
    const rawHost =
      rawForwardedHost || (typeof req.headers['host'] === 'string' ? req.headers['host'].trim() : '');
    const host = VALID_FORWARDED_HOST_RE.test(rawHost) ? rawHost : `${this.host}:${this.boundPort}`;
    return `${proto}://${host}`;
  }

  private authenticate(req: IncomingMessage): {
    ok: boolean;
    readOnly: boolean;
    clientId: string;
    tenantId: string | null;
    platformOperator: boolean;
  } {
    const token = extractBearer(req);
    if (!token) return { ok: false, readOnly: false, clientId: '', tenantId: null, platformOperator: false };
    if (this.explicitToken && safeEqual(token, this.explicitToken)) {
      return { ok: true, readOnly: this.readOnlyOnly, clientId: 'explicit', tenantId: null, platformOperator: true };
    }
    const check = this.authStore.verifyBearerToken(token);
    if (!check.valid) return { ok: false, readOnly: false, clientId: '', tenantId: null, platformOperator: false };
    return {
      ok: true,
      readOnly: this.readOnlyOnly || check.readOnly,
      clientId: check.clientId,
      tenantId: check.tenantId,
      platformOperator: check.platformOperator,
    };
  }

  private sendAuthChallenge(req: IncomingMessage, res: ServerResponse): void {
    const origin = this.resolvePublicOrigin(req);
    sendJson(
      res,
      401,
      {
        error: 'unauthorized',
        message: 'Valid Bearer token or OAuth 2.1 access token required.',
      },
      {
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    );
  }

  private checkFederationLoop(req: IncomingMessage, res: ServerResponse): boolean {
    const viaHeader = req.headers['x-kestreldock-via'];
    const hopHeader = req.headers['x-kestreldock-hop'];
    const viaNodes =
      typeof viaHeader === 'string'
        ? viaHeader
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const hop = typeof hopHeader === 'string' ? Number.parseInt(hopHeader, 10) : 0;

    if (viaNodes.includes(this.nodeId) || (Number.isFinite(hop) && hop >= 2)) {
      sendJson(res, 508, {
        error: 'loop_detected',
        message: `Federation loop or hop limit exceeded at node '${this.nodeId}' (via=[${viaNodes.join(',')}], hop=${hop})`,
      });
      return true;
    }
    return false;
  }

  private async buildFederationInfo(): Promise<NodeFederationInfo> {
    if (this.inFlightFederationInfo) {
      return this.inFlightFederationInfo;
    }
    const compute = async (): Promise<NodeFederationInfo> => {
    const status = await this.dispatcher.getStatus();
    const enabledRoles = this.dispatcher.registry.listAll({ enabledOnly: true });
    const capacity = status.resource_profile.disk;
    const runningCommit = this.deploymentHandler.getCurrentCommit();
    return {
      node_id: this.nodeId,
      profile: status.profile,
      version: this.deploymentHandler.getCurrentVersion(),
      git_commit: /^[a-f0-9]{40}$/i.test(runningCommit) ? runningCommit.toLowerCase() : null,
      protocol: DEFAULT_FEDERATION_PROTOCOL_RANGE,
      edition_profile: this.editionProfile,
      device: status.device,
      resource_profile: status.resource_profile,
      worker_health: status.worker_health,
      capability_snapshot: await this.dispatcher.getNodeCapabilitySnapshot(status),
      agent_directory_summary: (() => {
        const dir = this.dispatcher.getLocalFederationAgentDirectory();
        return {
          count: dir.entries.length,
          callable_count: dir.entries.filter((e) => e.federationExposure === 'callable').length,
          digest: dir.digest,
        };
      })(),
      pressure_level: status.scheduler.pressureLevel,
      active_model_workers: status.scheduler.activeModel,
      effective_model_limit: status.scheduler.effectiveModelLimit,
      active_tool_workers: status.scheduler.activeTool,
      max_tool_workers: status.scheduler.activeToolLimit,
      queued_jobs: status.scheduler.queuedTotal,
      max_queue_size: status.scheduler.maxQueueSize,
      backends_ok:
        status.backends.length === 0 || status.backends.some((b) => b.ok),
      capabilities: Object.keys(this.dispatcher.config.capabilityBindings),
      enabled_roles: enabledRoles.map((r) => r.id),
      readonly_roles: enabledRoles
        .filter((r) => r.write_access !== 'isolated_worktree' && (r.write_access !== 'workspace_direct' || r.adapter === 'tool_worker'))
        .map((r) => r.id),
      timestamp: new Date().toISOString(),
      storage_capacity: {
        state: capacity ? 'ok' : 'unavailable',
        total_bytes: capacity?.total_bytes ?? null,
        available_bytes: capacity?.available_bytes ?? null,
        used_percent: capacity?.used_percent ?? null,
        pressure_level: capacity?.pressure_level ?? null,
        sampled_at: capacity?.sampled_at ?? null,
      },
      deployment_runtime: this.deploymentHandler.getRuntimeInfo(),
    };
    };
    const promise = compute().finally(() => {
      if (this.inFlightFederationInfo === promise) {
        this.inFlightFederationInfo = null;
      }
    });
    this.inFlightFederationInfo = promise;
    return promise;
  }

  private renderAuthorizePage(params: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    error?: string;
  }): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>KestrelDock Remote Authorization</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; width: 100%; max-width: 420px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: #94a3b8; font-size: 13px; line-height: 1.5; margin: 0 0 16px; }
  label { display: block; font-size: 12px; color: #cbd5e1; margin-bottom: 6px; }
  input[type=password], input[type=text] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 15px; }
  button { margin-top: 16px; width: 100%; padding: 11px; border: 0; border-radius: 8px; background: #38bdf8; color: #0f172a; font-weight: 600; font-size: 14px; cursor: pointer; }
  .err { background: #450a0a; border: 1px solid #ef4444; color: #fecaca; padding: 10px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .meta { font-size: 12px; color: #94a3b8; background: #0f172a; padding: 10px; border-radius: 8px; margin-bottom: 14px; word-break: break-all; }
</style>
</head>
<body>
<div class="card">
  <h1>KestrelDock · Authorize MCP Client</h1>
  <p>Node <strong>${escapeHtml(this.nodeId)}</strong> — Enter a 2-minute pairing code (<code>kdk pair</code>) or your gateway master token to grant access.</p>
  <div class="meta">Client: ${escapeHtml(params.clientId)}<br/>Redirect: ${escapeHtml(params.redirectUri)}</div>
  ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}"/>
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}"/>
    <input type="hidden" name="state" value="${escapeHtml(params.state)}"/>
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}"/>
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}"/>
    <label for="secret">Pairing Code (XXXX-XXXX) or Master Token</label>
    <input id="secret" name="secret" type="password" autocomplete="off" required placeholder="XXXX-XXXX"/>
    <button type="submit">Approve &amp; Connect</button>
  </form>
</div>
</body>
</html>`;
  }

  private prunePendingAuthCodes(): void {
    const now = Date.now();
    for (const [key, entry] of this.pendingAuthCodes) {
      if (entry.expiresAt <= now) this.pendingAuthCodes.delete(key);
    }
    while (this.pendingAuthCodes.size >= MAX_PENDING_AUTH_CODES) {
      const oldest = this.pendingAuthCodes.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.pendingAuthCodes.delete(oldest);
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const origin = this.resolvePublicOrigin(req);
      const url = new URL(req.url ?? '/', origin);
      const pathname = url.pathname;

      // CORS preflight for browser-based MCP clients (explicit allowlist or same-origin only)
      if (method === 'OPTIONS') {
        const reqOrigin = typeof req.headers['origin'] === 'string' ? req.headers['origin'].trim() : '';
        const headers: Record<string, string> = {
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers':
            'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-KestrelDock-Via, X-KestrelDock-Hop',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        };
        if (
          reqOrigin &&
          (this.corsAllowedOrigins.has('*') ||
            this.corsAllowedOrigins.has(reqOrigin) ||
            reqOrigin === origin)
        ) {
          headers['Access-Control-Allow-Origin'] = this.corsAllowedOrigins.has('*') ? '*' : reqOrigin;
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      // 1. Public liveness check (no secrets)
      if (method === 'GET' && pathname === '/health') {
        const runningCommit = this.deploymentHandler.getCurrentCommit();
        sendJson(res, 200, {
          ok: true,
          node_id: this.nodeId,
          profile: this.dispatcher.config.profileName,
          version: this.deploymentHandler.getCurrentVersion(),
          git_commit: /^[a-f0-9]{40}$/i.test(runningCommit) ? runningCommit.toLowerCase() : null,
          device: detectDeviceInfo(),
          deployment_runtime: this.deploymentHandler.getRuntimeInfo(),
        });
        return;
      }

      // 2. OAuth 2.1 Discovery Metadata (RFC 9728 & RFC 8414)
      if (method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
        sendJson(res, 200, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
        });
        return;
      }

      if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
        sendJson(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
        });
        return;
      }

      // 3. OAuth 2.1 Dynamic Client Registration (RFC 7591)
      if (method === 'POST' && pathname === '/oauth/register') {
        const raw = await readRawBody(req);
        const body = parseJsonObjectOrNull(raw || '{}');
        if (!body) {
          sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON body' });
          return;
        }
        const redirectUris = Array.isArray(body['redirect_uris'])
          ? body['redirect_uris'].filter((u): u is string => typeof u === 'string' && u.length > 0)
          : [];
        if (redirectUris.length === 0) {
          sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'redirect_uris required' });
          return;
        }
        let registered: GatewayRegisteredClient;
        try {
          registered = this.authStore.registerPublicOAuthClient({
            name: typeof body['client_name'] === 'string' ? body['client_name'] : undefined,
            redirectUris,
          });
        } catch {
          sendJson(res, 503, { error: 'temporarily_unavailable', error_description: 'Client registration capacity reached' });
          return;
        }
        const clientId = registered.client_id;
        const clientName = registered.name;
        sendJson(res, 201, {
          client_id: clientId,
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        });
        return;
      }

      // 4. OAuth 2.1 Authorize (GET form + POST approval)
      if (pathname === '/oauth/authorize' && method === 'GET') {
        const clientId = url.searchParams.get('client_id') ?? '';
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const codeChallenge = url.searchParams.get('code_challenge') ?? '';
        const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? (codeChallenge ? 'S256' : '');
        const isConfidentialClient = Boolean(this.authStore.getOAuthClient(clientId));
        const hasValidPkce = Boolean(codeChallenge) && codeChallengeMethod === 'S256';
        if (!clientId || !redirectUri || (!hasValidPkce && !isConfidentialClient) || (codeChallenge && codeChallengeMethod !== 'S256')) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'client_id, redirect_uri, and S256 code_challenge (or registered confidential client_id) are required',
          });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          this.renderAuthorizePage({
            clientId,
            redirectUri,
            state,
            codeChallenge,
            codeChallengeMethod,
          }),
        );
        return;
      }

      if (pathname === '/oauth/authorize' && method === 'POST') {
        const raw = await readRawBody(req);
        const contentType = String(req.headers['content-type'] ?? '');
        let fields: Record<string, string> = {};
        if (contentType.includes('application/json')) {
          const j = parseJsonObjectOrNull(raw || '{}');
          if (!j) {
            sendJson(res, 400, { error: 'invalid_request' });
            return;
          }
          for (const [k, v] of Object.entries(j)) fields[k] = String(v ?? '');
        } else {
          const sp = new URLSearchParams(raw);
          for (const [k, v] of sp.entries()) fields[k] = v;
        }

        const clientId = fields['client_id'] ?? '';
        const redirectUri = fields['redirect_uri'] ?? '';
        const state = fields['state'] ?? '';
        const codeChallenge = fields['code_challenge'] ?? '';
        const codeChallengeMethod = fields['code_challenge_method'] ?? (codeChallenge ? 'S256' : '');
        const secret = fields['secret'] ?? '';
        const registeredOAuthClient = this.authStore.getOAuthClient(clientId);
        const hasValidPkce = Boolean(codeChallenge) && codeChallengeMethod === 'S256';

        if (!clientId || !redirectUri || (!hasValidPkce && !registeredOAuthClient) || (codeChallenge && codeChallengeMethod !== 'S256')) {
          sendJson(res, 400, { error: 'invalid_request' });
          return;
        }
        const reg = this.authStore.getRegisteredPublicClient(clientId);
        if (reg && !reg.redirect_uris.includes(redirectUri)) {
          sendJson(res, 400, { error: 'invalid_redirect_uri' });
          return;
        }

        const authCheck = this.authStore.consumePairingCodeOrMaster(secret);
        const clientSecretCheck =
          !authCheck.ok && registeredOAuthClient
            ? this.authStore.verifyOAuthClient(clientId, secret)
            : { valid: false, readOnly: false, clientId: '', name: '' };

        if (!authCheck.ok && !clientSecretCheck.valid) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(
            this.renderAuthorizePage({
              clientId,
              redirectUri,
              state,
              codeChallenge,
              codeChallengeMethod,
              error: 'Invalid or expired pairing code / secret.',
            }),
          );
          return;
        }

        const code = randomBytes(24).toString('hex');
        const grantOperator =
          (authCheck.method === 'pairing_code' && authCheck.platformOperator) ||
          Boolean(registeredOAuthClient?.platform_operator);
        this.prunePendingAuthCodes();
        this.pendingAuthCodes.set(code, {
          code,
          clientId,
          redirectUri,
          codeChallenge,
          readOnly:
            this.readOnlyOnly ||
            authCheck.readOnly ||
            clientSecretCheck.readOnly ||
            Boolean(registeredOAuthClient?.read_only),
          ...(grantOperator ? { platformOperator: true } : {}),
          expiresAt: Date.now() + AUTH_CODE_TTL_SEC * 1000,
        });

        const redir = new URL(redirectUri);
        redir.searchParams.set('code', code);
        if (state) redir.searchParams.set('state', state);
        res.writeHead(302, { Location: redir.toString(), 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      // 5. OAuth 2.1 Token Endpoint (PKCE S256 + Confidential Client + Client Credentials + Refresh Token Rotation)
      if (pathname === '/oauth/token' && method === 'POST') {
        const raw = await readRawBody(req);
        const contentType = String(req.headers['content-type'] ?? '');
        const fields: Record<string, string> = {};
        if (contentType.includes('application/json')) {
          const j = parseJsonObjectOrNull(raw || '{}');
          if (!j) {
            sendJson(res, 400, { error: 'invalid_request' });
            return;
          }
          for (const [k, v] of Object.entries(j)) fields[k] = String(v ?? '');
        } else {
          const sp = new URLSearchParams(raw);
          for (const [k, v] of sp.entries()) fields[k] = v;
        }

        const creds = extractClientCredentials(req, fields);
        const grantType = fields['grant_type'] ?? '';
        if (grantType === 'authorization_code') {
          const code = fields['code'] ?? '';
          const verifier = fields['code_verifier'] ?? '';
          const redirectUri = fields['redirect_uri'] ?? '';
          const clientId = creds.clientId;
          const pending = this.pendingAuthCodes.get(code);
          this.pendingAuthCodes.delete(code);

          if (
            !pending ||
            Date.now() > pending.expiresAt ||
            (clientId && pending.clientId !== clientId) ||
            redirectUri !== pending.redirectUri
          ) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired code' });
            return;
          }

          const registeredOAuthClient = this.authStore.getOAuthClient(pending.clientId);
          if (registeredOAuthClient) {
            if (!creds.clientSecret) {
              if (!pending.codeChallenge) {
                sendJson(res, 401, {
                  error: 'invalid_client',
                  error_description: 'client_secret is required for confidential client',
                });
                return;
              }
            } else {
              const check = this.authStore.verifyOAuthClient(pending.clientId, creds.clientSecret);
              if (!check.valid) {
                sendJson(res, 401, {
                  error: 'invalid_client',
                  error_description: 'Invalid client_id or client_secret',
                });
                return;
              }
            }
          }

          if (pending.codeChallenge) {
            const computed = sha256Base64Url(verifier);
            if (!verifier || !safeEqual(computed, pending.codeChallenge)) {
              sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
              return;
            }
          }

          const issued = this.authStore.issueAccessToken({
            clientId: pending.clientId,
            readOnly: pending.readOnly,
            ...(pending.platformOperator ? { platformOperator: true } : {}),
          });
          sendJson(res, 200, {
            access_token: issued.access_token,
            refresh_token: issued.refresh_token,
            token_type: 'Bearer',
            expires_in: issued.expires_in,
            scope: issued.read_only ? 'mcp:readonly' : 'mcp:full',
          });
          return;
        }

        if (grantType === 'client_credentials') {
          const check = this.authStore.verifyOAuthClient(creds.clientId, creds.clientSecret);
          if (!check.valid) {
            sendJson(res, 401, {
              error: 'invalid_client',
              error_description: 'Invalid client_id or client_secret',
            });
            return;
          }
          const issued = this.authStore.issueAccessToken({
            clientId: check.clientId,
            readOnly: this.readOnlyOnly || check.readOnly,
          });
          sendJson(res, 200, {
            access_token: issued.access_token,
            refresh_token: issued.refresh_token,
            token_type: 'Bearer',
            expires_in: issued.expires_in,
            scope: issued.read_only ? 'mcp:readonly' : 'mcp:full',
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const rt = fields['refresh_token'] ?? '';
          const outcome = this.authStore.rotateRefreshTokenForGrant(rt, {
            clientId: creds.clientId,
            clientSecret: creds.clientSecret,
          });
          if (outcome.status === 'invalid_client') {
            sendJson(res, 401, {
              error: 'invalid_client',
              error_description: 'Invalid client_id or client_secret',
            });
            return;
          }
          if (outcome.status !== 'ok') {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid refresh_token' });
            return;
          }
          const rotated = outcome.token;
          sendJson(res, 200, {
            access_token: rotated.access_token,
            refresh_token: rotated.refresh_token,
            token_type: 'Bearer',
            expires_in: rotated.expires_in,
            scope: rotated.read_only ? 'mcp:readonly' : 'mcp:full',
          });
          return;
        }

        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      // 6. Quick non-browser Pairing Code Exchange (for CLI / federated node pairing)
      if (pathname === '/auth/pair' && method === 'POST') {
        const raw = await readRawBody(req);
        const body = parseJsonObjectOrNull(raw || '{}');
        if (!body) {
          sendJson(res, 400, { error: 'invalid_request' });
          return;
        }
        const code = typeof body['code'] === 'string' ? body['code'] : '';
        const clientName =
          typeof body['client_name'] === 'string' && body['client_name'].trim()
            ? body['client_name'].trim()
            : 'paired-cli';
        const resCheck = this.authStore.consumePairingCodeOrMaster(code);
        if (!resCheck.ok || resCheck.method !== 'pairing_code') {
          sendJson(res, 401, { error: 'invalid_pairing_code' });
          return;
        }
        const issued = this.authStore.issueAccessToken({
          clientId: clientName,
          readOnly: this.readOnlyOnly || resCheck.readOnly,
          ...(resCheck.platformOperator ? { platformOperator: true } : {}),
        });
        sendJson(res, 200, {
          node_id: this.nodeId,
          access_token: issued.access_token,
          refresh_token: issued.refresh_token,
          token_type: 'Bearer',
          expires_in: issued.expires_in,
          read_only: issued.read_only,
        });
        return;
      }

      // 7. Authenticated Node Federation Telemetry
      if (pathname === '/federation/info' && method === 'GET') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        const info = await this.buildFederationInfo();
        sendJson(res, 200, info);
        return;
      }

      // 7b. Authenticated Platform-Operator Graceful Self-Restart (`POST /ops/restart`)
      // Allows a federating Hub to restart a remote node (including Windows S4U watchdog nodes)
      // without elevated OS service-manager privileges. Exits with RESTART_EXIT_CODE (42) so
      // the outer supervisor respawns the process cleanly.
      if (pathname === '/ops/restart' && method === 'POST') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (auth.readOnly || !auth.platformOperator) {
          sendJson(res, 403, {
            error: 'forbidden',
            message: 'Platform operator write privileges are required to restart this compute node.',
          });
          return;
        }
        if (this.checkFederationLoop(req, res)) return;

        let reason: string | null = null;
        let delayMs = 500;
        const rawBody = (await readRawBody(req)).trim();
        if (rawBody) {
          let body: Record<string, unknown>;
          try {
            const parsedBody = JSON.parse(rawBody);
            if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
              sendJson(res, 400, { error: 'invalid_request', message: 'Request body must be a JSON object.' });
              return;
            }
            body = parsedBody as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: 'invalid_json', message: 'Invalid JSON request body.' });
            return;
          }
          if (typeof body['reason'] === 'string' && body['reason'].trim()) {
            reason = body['reason'].trim().slice(0, 200);
          }
          if (typeof body['delay_ms'] === 'number' && Number.isFinite(body['delay_ms'])) {
            delayMs = Math.min(5000, Math.max(100, Math.round(body['delay_ms'])));
          }
        }

        if (this.restartScheduled) {
          sendJson(
            res,
            202,
            {
              ok: true,
              accepted: true,
              already_scheduled: true,
              node_id: this.nodeId,
              pid: process.pid,
              exit_code: RESTART_EXIT_CODE,
              delay_ms: delayMs,
              reason,
            },
            { Connection: 'close' },
          );
          return;
        }

        this.restartScheduled = true;
        const scheduledAt = new Date().toISOString();
        sendJson(
          res,
          202,
          {
            ok: true,
            accepted: true,
            already_scheduled: false,
            node_id: this.nodeId,
            pid: process.pid,
            exit_code: RESTART_EXIT_CODE,
            delay_ms: delayMs,
            reason,
            scheduled_at: scheduledAt,
          },
          { Connection: 'close' },
        );

        this.scheduleGracefulRestart(auth.clientId || 'operator', reason, delayMs);
        return;
      }

      if (isUpgradeHttpPath(pathname)) {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (auth.readOnly || !auth.platformOperator) {
          sendJson(res, 403, {
            error: { code: 'forbidden', message: 'Platform operator write privileges are required for upgrade operations.' },
          });
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        let parsedBody: Record<string, unknown> = {};
        if (method === 'POST') {
          const rawBody = (await readRawBody(req)).trim();
          if (rawBody) {
            const parsed = parseJsonObjectOrNull(rawBody);
            if (!parsed) {
              sendJson(res, 400, { error: { code: 'invalid_json', message: 'Request body must be a JSON object.' } });
              return;
            }
            parsedBody = parsed;
          }
        }
        const result = await executeReleaseUpgradeApiRequest(this.dispatcher, method, url, parsedBody);
        sendJson(res, result.statusCode, { ...result.body, upgrade_mode: this.dispatcher.isHubControlNode() ? 'local_hub' : 'local_non_hub' }, { Connection: 'close' });
        return;
      }

      // 7c. Authenticated Platform-Operator Deployment Control Channel (`POST /ops/deployment`)
      // Handles target-bound, idempotent deployment operations (`preflight`, `stage`/`stage_release`,
      // `switch`/`activate_release`, `health_check`, `rollback`) using active-release.json + Watchdog.
      if (pathname === '/ops/deployment' && method === 'POST') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (auth.readOnly || !auth.platformOperator) {
          sendJson(res, 403, {
            error: 'forbidden',
            message: 'Platform operator write privileges are required for deployment operations.',
          });
          return;
        }
        if (this.checkFederationLoop(req, res)) return;

        const rawBody = (await readRawBody(req)).trim();
        if (!rawBody) {
          sendJson(res, 400, { error: 'invalid_request', message: 'Deployment request body is required.' });
          return;
        }
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: 'invalid_json', message: 'Invalid JSON request body.' });
          return;
        }

        const headerTargetNode =
          typeof req.headers['x-kestreldock-target-node'] === 'string'
            ? req.headers['x-kestreldock-target-node'].trim()
            : undefined;
        const headerControlChannel =
          typeof req.headers['x-kestreldock-control-channel'] === 'string'
            ? req.headers['x-kestreldock-control-channel'].trim()
            : undefined;
        const headerIdempotencyKey =
          typeof req.headers['x-idempotency-key'] === 'string'
            ? req.headers['x-idempotency-key'].trim()
            : undefined;

        const result = await this.deploymentHandler.handle({
          rawBody: parsedBody,
          headerTargetNode,
          headerControlChannel,
          headerIdempotencyKey,
          requestedBy: auth.clientId || 'operator',
        });
        sendJson(res, result.statusCode, result.body, { Connection: 'close' });
        return;
      }

      // P54.1: Authenticated peer SSE task event stream for low-latency Hub relay (replaces blind polling).
      const fedTaskStreamMatch = /^\/federation\/tasks\/([^/]+)\/stream$/.exec(pathname);
      if (fedTaskStreamMatch?.[1] && method === 'GET') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        let runId: string;
        try {
          runId = decodeURIComponent(fedTaskStreamMatch[1]);
        } catch {
          sendJson(res, 400, { error: 'invalid_run_id' });
          return;
        }
        const taskView = this.dispatcher.getTask(runId);
        if (!taskView) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const taskTenantId = taskView.audit_context?.tenantId ?? null;
        if (!auth.platformOperator && (!auth.tenantId || taskTenantId !== auth.tenantId)) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
        const afterParam = Number.parseInt(q.get('after_id') || '0', 10);
        let lastEventId = Number.isFinite(afterParam) && afterParam > 0 ? afterParam : 0;
        const maxSecRaw = Number.parseInt(q.get('max_seconds') || '1800', 10);
        const maxDurationMs = Math.min(1800, Math.max(5, Number.isFinite(maxSecRaw) ? maxSecRaw : 1800)) * 1000;
        const streamStartedAt = Date.now();
        let lastWriteAt = streamStartedAt;
        let lastStatus = taskView.status;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const writeSse = (event: string, data: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          lastWriteAt = Date.now();
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const SSE_SOFT_BUFFER_BYTES = 2 * 1024 * 1024;
        const SSE_HARD_BUFFER_BYTES = 16 * 1024 * 1024;
        const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
        writeSse('snapshot', {
          run_id: taskView.run_id,
          status: taskView.status,
          summary: taskView.summary ?? null,
        });
        // BUG-122: Drain all initial events (up to 5,000 cap) before closing an already-terminal task.
        let initialEmitted = 0;
        while (initialEmitted < 5000 && !res.writableEnded && !res.destroyed) {
          const batch = this.dispatcher.stateStore.getEvents(runId, 200, lastEventId);
          if (batch.length === 0) break;
          for (const ev of batch) {
            lastEventId = Math.max(lastEventId, ev.id);
            writeSse('task_event', ev);
            initialEmitted += 1;
          }
          if (batch.length < 200) break;
        }
        if (TERMINAL.has(taskView.status)) {
          writeSse('done', { run_id: taskView.run_id, status: taskView.status, summary: taskView.summary ?? null });
          res.end();
          return;
        }
        let closed = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        const cleanup = () => {
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
        timer = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          const bufferedBytes = res.writableLength ?? 0;
          if (bufferedBytes > SSE_HARD_BUFFER_BYTES) {
            cleanup();
            res.destroy();
            return;
          }
          if (bufferedBytes > SSE_SOFT_BUFFER_BYTES) {
            return;
          }
          const nowMs = Date.now();
          if (nowMs - streamStartedAt >= maxDurationMs) {
            cleanup();
            writeSse('timeout', { run_id: runId, status: lastStatus, reason: 'stream_max_duration_reached' });
            res.end();
            return;
          }
          try {
            const freshEvents = this.dispatcher.stateStore.getEvents(runId, 200, lastEventId);
            for (const ev of freshEvents) {
              lastEventId = Math.max(lastEventId, ev.id);
              writeSse('task_event', ev);
            }
            const cur = this.dispatcher.getTask(runId);
            if (!cur) {
              cleanup();
              writeSse('done', { run_id: runId, status: 'failed' });
              res.end();
              return;
            }
            if (cur.status !== lastStatus) {
              lastStatus = cur.status;
              writeSse('status', { run_id: cur.run_id, status: cur.status, summary: cur.summary ?? null });
            }
            if (TERMINAL.has(cur.status)) {
              cleanup();
              writeSse('done', { run_id: cur.run_id, status: cur.status, summary: cur.summary ?? null });
              res.end();
              return;
            }
            if (nowMs - lastWriteAt >= 15_000 && !res.writableEnded && !res.destroyed) {
              lastWriteAt = nowMs;
              res.write(': ping\n\n');
            }
          } catch {
            cleanup();
            if (!res.writableEnded) res.end();
          }
        }, 400);
        timer.unref?.();
        return;
      }

      // 8. Authenticated Streamable HTTP MCP Endpoints (`/mcp` and hard read-only `/mcp/ro`)
      // P50.2: Authenticated Agent capability directory endpoint with optional if_digest ETag short-circuit.
      if (pathname === '/federation/agent-directory' && method === 'GET') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
        const ifDigest = (q.get('if_digest') || '').trim();
        const dir = this.dispatcher.getLocalFederationAgentDirectory();
        if (ifDigest && ifDigest === dir.digest) {
          sendJson(res, 200, { schemaVersion: 1, nodeId: dir.nodeId, notModified: true, digest: dir.digest, entries: [] });
          return;
        }
        sendJson(res, 200, { ...dir, notModified: false });
        return;
      }

      // Authenticated remote task file stream (workspace files or run artifacts) for Hub chat proxy.
      if (pathname === '/federation/task-file' && (method === 'GET' || method === 'HEAD')) {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
        const runId = (q.get('run_id') || '').trim();
        const kind = q.get('kind') === 'artifact' ? 'artifact' : 'workspace';
        const statOnly = method === 'HEAD' || q.get('stat') === '1';
        const taskView = runId ? this.dispatcher.getTask(runId) : null;
        const taskRow = runId ? this.dispatcher.stateStore.getTask(runId) : null;
        if (!taskRow || !taskView) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        // P51.1: Enforce tenant isolation on remote task file delivery (platform operators or owning tenant only).
        const taskTenantId = taskView.audit_context?.tenantId ?? null;
        if (!auth.platformOperator && (!auth.tenantId || taskTenantId !== auth.tenantId)) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const inline = q.get('inline') === '1';
        if (kind === 'artifact') {
          const rawName = q.get('name') || '';
          const name = path.basename(rawName);
          if (!name || name !== rawName || name === '.' || name === '..' || name.includes('\\')) {
            sendJson(res, 400, { error: 'invalid_artifact_name' });
            return;
          }
          const runDir = path.resolve(this.dispatcher.stateStore.getRunDir(runId));
          const artifactsDir = path.resolve(runDir, 'artifacts');
          let artifactsDirReal: string;
          let targetReal: string;
          try {
            artifactsDirReal = fs.realpathSync(artifactsDir);
            targetReal = fs.realpathSync(path.resolve(artifactsDir, name));
          } catch {
            sendJson(res, 404, { error: 'artifact_not_found' });
            return;
          }
          if (!targetReal.startsWith(artifactsDirReal + path.sep)) {
            sendJson(res, 403, { error: 'artifact_path_outside_run' });
            return;
          }
          let stat: fs.Stats;
          try {
            stat = fs.statSync(targetReal);
          } catch {
            sendJson(res, 404, { error: 'artifact_not_found' });
            return;
          }
          if (!stat.isFile()) {
            sendJson(res, 404, { error: 'artifact_not_found' });
            return;
          }
          if (stat.size > 50 * 1024 * 1024) {
            sendJson(res, 413, { error: 'file_too_large' });
            return;
          }
          const sha256 = await hashFileInChunks(targetReal);
          const etag = `"sha256-${sha256}"`;
          const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
          const headers = {
            ...getWorkspaceFileResponseHeaders(name, inline),
            'Content-Length': String(stat.size),
            ETag: etag,
            'X-KestrelDock-Sha256': sha256,
          };
          if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === sha256)) {
            res.writeHead(304, { ETag: etag, 'X-KestrelDock-Sha256': sha256 });
            res.end();
            return;
          }
          res.writeHead(200, headers);
          if (statOnly) {
            res.end();
            return;
          }
          try {
            await pipeline(fs.createReadStream(targetReal), res);
          } catch {
            if (!res.writableEnded) res.destroy();
          }
          return;
        }
        const rawPath = q.get('path') || '';
        const allowedForDelivery = Array.from(new Set([
          ...this.allowedWorkspaces,
          ...(this.dispatcher.config?.paths
            ? [
                this.dispatcher.config.paths.workspacesDir,
                this.dispatcher.config.paths.projectsDir,
                this.dispatcher.config.paths.outputsDir,
              ]
            : []),
        ]));
        const resolved = resolveSafeWorkspaceFileForDelivery(allowedForDelivery, taskRow.sourceWorkspace, rawPath);
        if (!resolved.ok) {
          sendJson(res, resolved.code === 'not_found' ? 404 : (resolved.code === 'workspace_forbidden' ? 403 : 400), { error: resolved.code, message: resolved.message });
          return;
        }
        const stat = fs.statSync(resolved.absPath);
        if (stat.size > 50 * 1024 * 1024) {
          sendJson(res, 413, { error: 'file_too_large' });
          return;
        }
        const sha256 = await hashFileInChunks(resolved.absPath);
        const etag = `"sha256-${sha256}"`;
        const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
        const headers = {
          ...getWorkspaceFileResponseHeaders(path.basename(resolved.relPath), inline),
          'Content-Length': String(stat.size),
          ETag: etag,
          'X-KestrelDock-Sha256': sha256,
        };
        if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === sha256)) {
          res.writeHead(304, { ETag: etag, 'X-KestrelDock-Sha256': sha256 });
          res.end();
          return;
        }
        res.writeHead(200, headers);
        if (statOnly) {
          res.end();
          return;
        }
        try {
          await pipeline(fs.createReadStream(resolved.absPath), res);
        } catch {
          if (!res.writableEnded) res.destroy();
        }
        return;
      }

      // Authenticated binary Artifact stream for a federating Hub.
      if (pathname === '/federation/artifacts' && method === 'GET') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;
        const bearer = extractBearer(req);
        const token = typeof req.headers['x-kestreldock-artifact-token'] === 'string'
          ? req.headers['x-kestreldock-artifact-token'] : '';
        try {
          const claims = verifyArtifactDownloadToken(token, bearer);
          if (claims.node_id !== this.nodeId) {
            sendJson(res, 403, { error: 'artifact_node_mismatch' });
            return;
          }
          const registry = new RunAssetRegistry(this.dispatcher.stateStore);
          const opened = await registry.openArtifactStream(claims.run_id, claims.artifact_name, claims.sha256);
          res.writeHead(200, artifactResponseHeaders({
            name: opened.asset.name,
            mimeType: opened.asset.mimeType,
            sizeBytes: opened.asset.sizeBytes ?? 0,
            sha256: opened.asset.sha256 ?? claims.sha256,
          }));
          try {
            await pipelineVerifiedArtifact(opened.stream, res, claims.sha256);
          } finally {
            await opened.close();
          }
        } catch {
          if (!res.headersSent) sendJson(res, 404, { error: 'registered_artifact_unavailable' });
          else res.destroy();
        }
        return;
      }

      // Download a verified Release cache artifact using a node-bound Hub-signed grant.
      const releaseMatch = /^\/dl\/release\/([A-Za-z0-9_.-]{16,4096})$/.exec(pathname);
      if (method === 'GET' && releaseMatch) {
        try {
          const token = releaseMatch[1]!;
          const claims = verifyReleaseDownloadGrant(token, this.authStore.getEffectiveMasterToken());
          const node = this.dispatcher.nodeFederation.getNode(claims.node_id);
          if (!node?.enabled || node.deployment_transport?.provider !== 'kdk_agent') {
            sendJson(res, 403, { error: 'release_download_forbidden' });
            return;
          }
          if (releaseDownloadPath(token) !== pathname
            || String(req.headers.host ?? '').toLowerCase() !== new URL(claims.download_origin).host.toLowerCase()) {
            sendJson(res, 403, { error: 'release_download_forbidden' });
            return;
          }
          const cacheRoot = path.join(this.dispatcher.config.paths.userDataDir, 'release-cache');
          const targetPath = path.join(cacheRoot, claims.release_id, claims.artifact_name);
          await assertReleaseCachePath(cacheRoot, targetPath);
          const stat = await fsp.stat(targetPath);
          if (!stat.isFile()) throw new Error('Release cache entry is not a file.');
          const actualSha256 = await hashFileInChunks(targetPath);
          if (actualSha256 !== claims.sha256) throw new Error('Release cache digest mismatch.');
          res.writeHead(200, artifactResponseHeaders({
            name: claims.artifact_name,
            mimeType: 'application/octet-stream',
            sizeBytes: stat.size,
            sha256: actualSha256,
          }));
          await pipelineVerifiedArtifact(fs.createReadStream(targetPath), res, actualSha256);
        } catch (error) {
          const forbidden = error instanceof Error && /grant|forbidden/i.test(error.message);
          if (!res.headersSent) sendJson(res, forbidden ? 403 : 404, {
            error: forbidden ? 'release_download_forbidden' : 'release_artifact_unavailable',
          });
          else res.destroy();
        }
        return;
      }

      // Download by possession of a short-lived Hub-signed HMAC link.
      const downloadMatch = /^\/dl\/([A-Za-z0-9_.-]{16,4096})$/.exec(pathname);
      if (method === 'GET' && downloadMatch) {
        try {
          const token = downloadMatch[1]!;
          const claims = verifyArtifactDownloadToken(token, this.authStore.getEffectiveMasterToken());
          if (claims.node_id === this.dispatcher.nodeFederation.localNodeId) {
            const opened = await new RunAssetRegistry(this.dispatcher.stateStore)
              .openArtifactStream(claims.run_id, claims.artifact_name, claims.sha256);
            res.writeHead(200, artifactResponseHeaders({
              name: opened.asset.name,
              mimeType: opened.asset.mimeType,
              sizeBytes: opened.asset.sizeBytes ?? 0,
              sha256: opened.asset.sha256 ?? claims.sha256,
            }));
            try {
              await pipelineVerifiedArtifact(opened.stream, res, claims.sha256);
            } finally {
              await opened.close();
            }
          } else {
            const remote = await this.dispatcher.nodeFederation.openRemoteArtifactStream({
              nodeId: claims.node_id,
              runId: claims.run_id,
              artifactName: claims.artifact_name,
              sha256: claims.sha256,
            });
            res.writeHead(200, artifactResponseHeaders({
              name: claims.artifact_name,
              mimeType: remote.mimeType,
              sizeBytes: remote.sizeBytes,
              sha256: remote.sha256,
            }));
            try {
              await pipelineVerifiedArtifact(remote.stream, res, claims.sha256);
            } finally {
              remote.close();
            }
          }
        } catch {
          if (!res.headersSent) sendJson(res, 404, { error: 'artifact_download_unavailable' });
          else res.destroy();
        }
        return;
      }

      if (pathname === '/mcp' || pathname === '/mcp/ro') {
        const auth = this.authenticate(req);
        if (!auth.ok) {
          this.sendAuthChallenge(req, res);
          return;
        }
        if (this.checkFederationLoop(req, res)) return;

        const isReadOnly = pathname === '/mcp/ro' || auth.readOnly;
        const incomingViaRaw = typeof req.headers['x-kestreldock-via'] === 'string' ? req.headers['x-kestreldock-via'] : '';
        const incomingViaList = incomingViaRaw.split(',').map((s) => s.trim()).filter(Boolean);
        const immediateViaNode = incomingViaList.length > 0 ? incomingViaList[incomingViaList.length - 1] : '';
        const incomingHopRaw = typeof req.headers['x-kestreldock-hop'] === 'string' ? Number.parseInt(req.headers['x-kestreldock-hop'], 10) : 0;
        const incomingHop = Number.isFinite(incomingHopRaw) && incomingHopRaw > 0 ? incomingHopRaw : 0;

        let delegatedPrincipal: ReturnType<typeof verifyFederationPrincipalAssertion> | null = null;
        const principalAssertion = req.headers['x-kestreldock-principal-assertion'];
        if (auth.clientId === 'master' && typeof principalAssertion === 'string') {
          try {
            const verified = verifyFederationPrincipalAssertion(principalAssertion, extractBearer(req));
            if (immediateViaNode && immediateViaNode === verified.origin_node_id) {
              delegatedPrincipal = verified;
            }
          } catch {
            delegatedPrincipal = null;
          }
        }
        const parsedBody =
          method === 'POST'
            ? (() => {
                return readRawBody(req).then((raw) => (raw.trim() ? JSON.parse(raw) : undefined));
              })()
            : Promise.resolve(undefined);

        const bodyObj = await parsedBody;
        let inheritedCapabilityRequirements: import('./node-capability-requirements.js').NodeCapabilityRequirementSetV1 | undefined;
        const capabilityEnvelope = req.headers['x-kestreldock-capability-envelope'];
        const bodyRecord = bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj)
          ? bodyObj as Record<string, unknown> : null;
        if (typeof capabilityEnvelope === 'string' && bodyRecord?.['method'] === 'tools/call') {
          const params = bodyRecord['params'] && typeof bodyRecord['params'] === 'object'
            && !Array.isArray(bodyRecord['params'])
            ? bodyRecord['params'] as Record<string, unknown> : null;
          if (auth.clientId !== 'master' || !delegatedPrincipal || params?.['name'] !== 'dispatch_task') {
            sendJson(res, 403, { error: 'federation_capability_envelope_invalid' });
            return;
          }
          try {
            const verified = verifyFederationCapabilityEnvelope(
              capabilityEnvelope,
              extractBearer(req),
              { toolName: String(params['name']), arguments: params['arguments'] ?? {} },
            );
            const authenticatedTenantId = delegatedPrincipal.tenant_id;
            if (!immediateViaNode || verified.origin_node_id !== immediateViaNode
              || verified.principal_id !== 'node:' + verified.origin_node_id
              || verified.tenant_id !== authenticatedTenantId) {
              throw new Error('Federation capability envelope principal mismatch.');
            }
            inheritedCapabilityRequirements = verified.requirements;
          } catch {
            sendJson(res, 403, { error: 'federation_capability_envelope_invalid' });
            return;
          }
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const traceId = req.headers['x-kestreldock-trace-id'];
        const correlationId = req.headers['x-kestreldock-correlation-id'];
        const parentRunId = req.headers['x-kestreldock-parent-run-id'];
        const originNodeId = delegatedPrincipal?.origin_node_id ?? req.headers['x-kestreldock-via'] ?? req.headers['x-kestreldock-origin-node-id'];
        const workflowId = req.headers['x-kestreldock-workflow-id'];
        const workflowNodeId = req.headers['x-kestreldock-workflow-node-id'];
        const agentId = req.headers['x-kestreldock-agent-id'];
        const mcpServer = createKestrelDockMcpServer(this.dispatcher, {
          artifactSigningSecret: this.authStore.getEffectiveMasterToken(),
          downloadBaseUrl: this.configuredPublicUrl,
          editionProfile: this.editionProfile,
          readOnly: isReadOnly,
          allowedWorkspaces: this.allowedWorkspaces,
          inheritedCapabilityRequirements,
          // initiatorId comes from the authenticated gateway token, never from request JSON.
          // Correlation headers are diagnostic metadata and do not influence authorization.
          auditContext: {
            initiator: 'remote_mcp',
            initiatorId: delegatedPrincipal?.principal_id ?? auth.clientId,
            tenantId: delegatedPrincipal ? delegatedPrincipal.tenant_id : auth.tenantId,
            ...(delegatedPrincipal
              ? (delegatedPrincipal.platform_operator === true && delegatedPrincipal.tenant_id === null
                  ? { platformOperator: true }
                  : {})
              : (auth.platformOperator ? { platformOperator: true } : {})),
            // These forwarding headers are diagnostic metadata only. The receiving
            // gateway authenticates the client from its bearer token and never grants
            // authority based on caller-supplied trace, workflow, parent or Agent IDs.
            trustedOriginNodeId: delegatedPrincipal?.origin_node_id ?? null,
            ...(incomingViaList.length > 0 ? { federationVia: incomingViaList } : {}),
            ...(incomingHop > 0 ? { federationHop: incomingHop } : {}),
            ...(typeof traceId === 'string' ? { traceId } : {}),
            ...(typeof correlationId === 'string' ? { correlationId } : {}),
            ...(typeof parentRunId === 'string' ? { parentRunId } : {}),
            ...(typeof originNodeId === 'string' ? { originNodeId } : {}),
            ...(typeof workflowId === 'string' ? { workflowId } : {}),
            ...(typeof workflowNodeId === 'string' ? { workflowNodeId } : {}),
            ...(typeof agentId === 'string' ? { agentId } : {}),
          },
        });

        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, bodyObj);
        return;
      }

      // Hard-block everything else (zero admin UI / `/api/*` exposure)
      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof Error && err.message.includes('byte limit')) {
          sendJson(res, 413, { error: 'payload_too_large', message: 'Request body exceeds size limit' });
        } else {
          console.error('[kdk-serve] request failed:', redactSensitiveText(err instanceof Error ? err.message : String(err)));
          sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' });
        }
      }
    }
  }
}

export async function writeGatewayAllowedWorkspaces(
  gatewayFile: string,
  workspaces: string[],
): Promise<void> {
  const store = new GatewayAuthStore(gatewayFile);
  store.setAllowedWorkspaces(workspaces);
}
