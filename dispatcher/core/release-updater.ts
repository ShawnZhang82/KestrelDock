/**
 * GitHub Latest Release Checker & Dynamic Online-Node Manual Upgrade Engine.
 *
 * Security & operational guarantees:
 * - Zero hardcoded hostnames, IPs, or SSH accounts — targets are discovered dynamically
 *   from ~/.kestreldock/nodes.yaml + ~/.kestreldock/deployment-profiles.yaml + live /health probes.
 * - Newly joined enabled read-write nodes default to Hub-managed `federation_agent` upgrades
 *   unless explicitly opted out (e.g. mac-m5 / purpose=development / deploy_enabled=false / readonly_only).
 * - Strictly non-shell subprocess execution (`execFile`) for artifact verification, push-release,
 *   git fetch/checkout, and build steps.
 * - Validates GitHub repo slug, release tag format, HTTPS GitHub asset download origins,
 *   and SHA-256 checksums pinned from the release's SHA256SUMS.txt before remote installation.
 * - Single-flight concurrency lock + explicit `confirm: true` guard + pre-upgrade Hub backup.
 * - Development-only nodes (e.g. mac-m5 / purpose=development / deploy_enabled=false) remain excluded.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { redactSensitiveText } from './secret-hygiene.js';
import type { NodeProbeResult } from './node-federation.js';
import type { RolloutExecutionReport, RolloutNodeReport } from './deployment-rollout.js';
import type { ComputeNodeConfig } from './types.js';
import { KESTRELDOCK_VERSION } from './version.js';

const execFileAsync = promisify(execFile);

const DEFAULT_GITHUB_REPO = 'ShawnZhang82/KestrelDock';
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELEASE_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FULL_COMMIT_HEX_RE = /^[a-f0-9]{40}$/i;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const MAX_RELEASE_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_RELEASE_TEXT_BYTES = 16 * 1024 * 1024;

async function readBodyWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`Release download exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Release download exceeds maximum allowed size (${maxBytes} bytes)`);
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const buf = Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      try { await res.body.cancel(); } catch { /* ignore */ }
      throw new Error(`Release download exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads a release asset with per-hop manual redirect validation so redirect targets are
 * verified BEFORE any request is sent to them, and bounds total downloaded bytes.
 */
export async function fetchAllowedReleaseAsset(
  fetchImpl: typeof globalThis.fetch,
  initialUrl: string,
  options: { maxBytes: number; signal?: AbortSignal; allowedHosts?: ReadonlySet<string>; customErrorPrefix?: string },
): Promise<Buffer> {
  const allowedHosts = options.allowedHosts ?? ALLOWED_DOWNLOAD_HOSTS;
  const assertAllowed = (u: URL) => {
    if (u.protocol !== 'https:' || !allowedHosts.has(u.hostname)) {
      throw new Error(`Blocked untrusted release download URL: ${u.origin}`);
    }
  };
  let current = new URL(initialUrl);
  assertAllowed(current);
  for (let hop = 0; hop <= 6; hop++) {
    const res = await fetchImpl(current.toString(), {
      headers: { 'User-Agent': `KestrelDock/${KESTRELDOCK_VERSION}` },
      signal: options.signal,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (!location) throw new Error(`Release download redirect missing location (HTTP ${res.status})`);
      if (hop === 6) throw new Error('Release download exceeded maximum redirects');
      const next = new URL(location, current);
      assertAllowed(next);
      current = next;
      continue;
    }
    if (res.url) assertAllowed(new URL(res.url));
    if (!res.ok) {
      throw new Error(`${options.customErrorPrefix ?? 'Failed to download'} ${path.basename(current.pathname)} (HTTP ${res.status})`);
    }
    return readBodyWithLimit(res, options.maxBytes);
  }
  throw new Error('Release download exceeded maximum redirects');
}

const RELEASE_CACHE_TTL_MS = 5 * 60_000;
const ASSET_DOWNLOAD_TIMEOUT_MS = 60_000;

export type UpgradeDeployMethod = 'ssh_release' | 'federation_agent';
export type UpgradeTargetPlatform = 'linux' | 'macos' | 'windows';

function normalizeAssetPlatform(raw: string | null | undefined): UpgradeTargetPlatform | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'linux') return 'linux';
  if (v === 'macos' || v === 'darwin') return 'macos';
  if (v === 'windows' || v === 'win32') return 'windows';
  return null;
}

function normalizeAssetArch(raw: string | null | undefined): 'x64' | 'arm64' | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'x64' || v === 'amd64') return 'x64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  return null;
}

export interface ReleaseAssetInfo {
  name: string;
  size: number;
  download_url: string;
  platform: 'linux' | 'macos' | 'any' | null;
  arch: 'x64' | 'arm64' | 'any' | null;
  kind: 'deploy_archive' | 'deploy_manifest' | 'npm_tarball' | 'checksum' | 'other';
}

export interface GitHubReleaseCheckResult {
  checked_at: string;
  repo: string;
  current_version: string;
  latest_version: string | null;
  latest_tag: string | null;
  update_available: boolean;
  release_name: string | null;
  release_url: string | null;
  published_at: string | null;
  release_notes: string | null;
  assets: ReleaseAssetInfo[];
  error: string | null;
}

export interface UpgradeNodePlanEntry {
  node_id: string;
  title: string;
  online: boolean;
  current_version: string | null;
  current_commit: string | null;
  platform: string | null;
  arch: string | null;
  action: 'upgrade' | 'skip';
  reason_code: string;
  reason: string;
  deploy_method?: UpgradeDeployMethod | null;
  profile_source?: 'explicit' | 'default_managed';
}

export interface UpgradePlanPreview {
  generated_at: string;
  scope: 'nodes' | 'hub' | 'all';
  target_tag: string | null;
  target_version: string | null;
  target_commit?: string | null;
  current_hub_version: string;
  hub_update_needed: boolean;
  release: GitHubReleaseCheckResult;
  nodes: UpgradeNodePlanEntry[];
  eligible_node_count: number;
  skipped_node_count: number;
  artifact_source?: 'hub_cache' | 'github_direct';
  release_download_origin?: string | null;
  release_download_config_source?: 'env' | 'gateway_yaml' | 'none';
  require_hub_cache?: boolean;
}

export interface UpgradeNodeExecutionResult {
  node_id: string;
  status: 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed';
  message: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface UpgradeJobStatus {
  job_id: string | null;
  state: 'idle' | 'running' | 'succeeded' | 'failed';
  scope: 'nodes' | 'hub' | 'all' | null;
  target_tag: string | null;
  started_at: string | null;
  finished_at: string | null;
  current_step: string | null;
  hub_result: { status: 'skipped' | 'running' | 'succeeded' | 'failed'; message: string; backup_dir?: string | null } | null;
  node_results: UpgradeNodeExecutionResult[];
  logs: string[];
  error: string | null;
}

export function normalizeSemver(raw: string): string {
  return String(raw ?? '').trim().replace(/^v/i, '');
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const parse = (v: string) => {
    const clean = normalizeSemver(v);
    const [corePart, prePart = ''] = clean.split('-', 2);
    const parts = (corePart ?? '0.0.0').split('.').map((n) => Number.parseInt(n, 10) || 0);
    return {
      major: parts[0] ?? 0,
      minor: parts[1] ?? 0,
      patch: parts[2] ?? 0,
      pre: prePart,
    };
  };
  const a = parse(aRaw);
  const b = parse(bRaw);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre.localeCompare(b.pre);
}

export function classifyReleaseAsset(raw: {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
}): ReleaseAssetInfo | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const urlStr = typeof raw.browser_download_url === 'string' ? raw.browser_download_url.trim() : '';
  if (!name || !urlStr) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsedUrl.hostname)) {
    return null;
  }

  let platform: 'linux' | 'macos' | 'any' | null = null;
  let arch: 'x64' | 'arm64' | 'any' | null = null;
  let kind: ReleaseAssetInfo['kind'] = 'other';

  const universalArchiveMatch = /^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-universal\.tar\.gz$/.test(name);
  const universalManifestMatch = /^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-universal\.tar\.gz\.manifest\.json$/.test(name);
  const deployArchiveMatch = /^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-(linux|macos)-(x64|arm64)\.tar\.gz$/.exec(name);
  const deployManifestMatch = /^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-(linux|macos)-(x64|arm64)\.tar\.gz\.manifest\.json$/.exec(name);
  if (universalArchiveMatch) {
    kind = 'deploy_archive';
    platform = 'any';
    arch = 'any';
  } else if (universalManifestMatch) {
    kind = 'deploy_manifest';
    platform = 'any';
    arch = 'any';
  } else if (deployArchiveMatch) {
    kind = 'deploy_archive';
    platform = deployArchiveMatch[1] as 'linux' | 'macos';
    arch = deployArchiveMatch[2] as 'x64' | 'arm64';
  } else if (deployManifestMatch) {
    kind = 'deploy_manifest';
    platform = deployManifestMatch[1] as 'linux' | 'macos';
    arch = deployManifestMatch[2] as 'x64' | 'arm64';
  } else if (/^kestreldock-[0-9]+\.[0-9]+\.[0-9]+.*\.tgz$/.test(name)) {
    kind = 'npm_tarball';
  } else if (/SHA256SUMS\.txt$/i.test(name)) {
    kind = 'checksum';
  }

  return {
    name,
    size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : 0,
    download_url: parsedUrl.toString(),
    platform,
    arch,
    kind,
  };
}

export function resolveGitHubRepoSlug(explicit?: string): string {
  const candidate = (explicit ?? process.env['KESTRELDOCK_GITHUB_REPO'] ?? DEFAULT_GITHUB_REPO).trim();
  if (!GITHUB_REPO_RE.test(candidate)) {
    throw new Error(`Invalid GitHub repository slug: '${candidate}'`);
  }
  return candidate;
}

export async function checkLatestGitHubRelease(options: {
  repo?: string;
  currentVersion?: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
  targetTag?: string;
} = {}): Promise<GitHubReleaseCheckResult> {
  const requestedTag = options.targetTag?.trim() || null;
  if (requestedTag && !RELEASE_TAG_RE.test(requestedTag)) {
    throw new Error(`Invalid target release tag '${requestedTag}' (expected vX.Y.Z)`);
  }
  const checkedAt = new Date().toISOString();
  const currentVersion = options.currentVersion ?? KESTRELDOCK_VERSION;
  const repo = resolveGitHubRepoSlug(options.repo);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `KestrelDock/${currentVersion}`,
    };
    const token = process.env['GITHUB_TOKEN']?.trim();
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const releaseEndpoint = requestedTag
      ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(requestedTag)}`
      : `https://api.github.com/repos/${repo}/releases/latest`;
    const res = await fetchFn(releaseEndpoint, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        checked_at: checkedAt,
        repo,
        current_version: currentVersion,
        latest_version: null,
        latest_tag: null,
        update_available: false,
        release_name: null,
        release_url: null,
        published_at: null,
        release_notes: null,
        assets: [],
        error: `GitHub API returned HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as {
      tag_name?: unknown;
      name?: unknown;
      html_url?: unknown;
      published_at?: unknown;
      body?: unknown;
      assets?: unknown[];
    };
    const latestTag = typeof body.tag_name === 'string' ? body.tag_name.trim() : null;
    if (!latestTag || !RELEASE_TAG_RE.test(latestTag) || (requestedTag && latestTag !== requestedTag)) {
      return {
        checked_at: checkedAt,
        repo,
        current_version: currentVersion,
        latest_version: null,
        latest_tag: latestTag,
        update_available: false,
        release_name: null,
        release_url: null,
        published_at: null,
        release_notes: null,
        assets: [],
        error: 'GitHub release tag is missing, invalid, or does not match the requested target',
      };
    }

    const latestVersion = normalizeSemver(latestTag);
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    const assets: ReleaseAssetInfo[] = Array.isArray(body.assets)
      ? body.assets
          .map((a) => classifyReleaseAsset((a ?? {}) as Record<string, unknown>))
          .filter((a): a is ReleaseAssetInfo => a !== null)
      : [];
    const htmlUrl =
      typeof body.html_url === 'string' && body.html_url.startsWith('https://github.com/')
        ? body.html_url
        : `https://github.com/${repo}/releases/tag/${latestTag}`;
    const rawNotes = typeof body.body === 'string' ? body.body.trim() : '';

    return {
      checked_at: checkedAt,
      repo,
      current_version: currentVersion,
      latest_version: latestVersion,
      latest_tag: latestTag,
      update_available: updateAvailable,
      release_name: typeof body.name === 'string' ? body.name.trim() : latestTag,
      release_url: htmlUrl,
      published_at: typeof body.published_at === 'string' ? body.published_at : null,
      release_notes: rawNotes ? redactSensitiveText(rawNotes).slice(0, 4000) : null,
      assets,
      error: null,
    };
  } catch (err) {
    return {
      checked_at: checkedAt,
      repo,
      current_version: currentVersion,
      latest_version: null,
      latest_tag: null,
      update_available: false,
      release_name: null,
      release_url: null,
      published_at: null,
      release_notes: null,
      assets: [],
      error: redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

interface RawDeploymentProfile {
  deploy_enabled?: boolean;
  purpose?: string;
  platform?: { os?: string; architecture?: string };
  install?: { service_name?: string; install_root?: string; node_executable?: string };
}

function loadDeploymentProfiles(nodesFilePath: string): Map<string, RawDeploymentProfile> {
  const map = new Map<string, RawDeploymentProfile>();
  const profilesFile = path.join(path.dirname(nodesFilePath), 'deployment-profiles.yaml');
  if (!fs.existsSync(profilesFile)) return map;
  try {
    const parsed = (parseYaml(fs.readFileSync(profilesFile, 'utf8')) ?? {}) as {
      profiles?: Record<string, RawDeploymentProfile>;
    };
    for (const [id, prof] of Object.entries(parsed.profiles ?? {})) {
      if (prof && typeof prof === 'object') map.set(id, prof);
    }
  } catch {
    // Fail closed: unreadable profile file leaves all nodes unconfigured.
  }
  return map;
}

export function parseSha256SumsForAsset(checksumText: string, assetName: string): string | null {
  if (!checksumText || !assetName) return null;
  const target = path.basename(assetName).trim();
  for (const rawLine of checksumText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const fileToken = path.basename(match[2]!.trim());
    if (fileToken === target) return hash;
  }
  return null;
}

export function buildOnlineUpgradePlan(params: {
  scope: 'nodes' | 'hub' | 'all';
  targetTag?: string | null;
  targetCommit?: string | null;
  targetNodes?: string[];
  force?: boolean;
  release: GitHubReleaseCheckResult;
  registeredNodes: ComputeNodeConfig[];
  probes: NodeProbeResult[];
  nodesFilePath: string;
}): UpgradePlanPreview {
  const targetTag = params.targetTag?.trim() || params.release.latest_tag || `v${KESTRELDOCK_VERSION}`;
  const targetVersion = normalizeSemver(targetTag);
  const targetCommit =
    typeof params.targetCommit === 'string' && FULL_COMMIT_HEX_RE.test(params.targetCommit.trim())
      ? params.targetCommit.trim().toLowerCase()
      : null;
  const currentHubVersion = params.release.current_version || KESTRELDOCK_VERSION;
  const hubUpdateNeeded = compareSemver(targetVersion, currentHubVersion) > 0;
  const profiles = loadDeploymentProfiles(params.nodesFilePath);
  const probeById = new Map(params.probes.map((p) => [p.node.id, p]));
  const filterSet = Array.isArray(params.targetNodes) && params.targetNodes.length > 0
    ? new Set(params.targetNodes)
    : null;

  const nodes: UpgradeNodePlanEntry[] = [];
  for (const node of params.registeredNodes) {
    const probe = probeById.get(node.id);
    const profile = profiles.get(node.id);
    const online = probe?.online === true;
    const currentVersion = probe?.info?.version ?? null;
    const rawCommit = probe?.info?.git_commit;
    const currentCommit =
      typeof rawCommit === 'string' && FULL_COMMIT_HEX_RE.test(rawCommit.trim())
        ? rawCommit.trim().toLowerCase()
        : null;
    const rawOs = profile?.platform?.os ?? probe?.info?.device?.platform ?? null;
    const nodePlatform = normalizeAssetPlatform(rawOs) ?? rawOs;
    const nodeArch = profile?.platform?.architecture ?? probe?.info?.device?.arch ?? null;
    const profileSource: 'explicit' | 'default_managed' = profile ? 'explicit' : 'default_managed';
    const deployMethod: UpgradeDeployMethod =
      profile && node.deployment_transport?.provider === 'ssh' && normalizeAssetPlatform(nodePlatform) === 'linux'
        ? 'ssh_release'
        : 'federation_agent';

    const push = (
      action: 'upgrade' | 'skip',
      reasonCode: string,
      reason: string,
      overrideMethod: UpgradeDeployMethod | null = deployMethod,
    ) => {
      nodes.push({
        node_id: node.id,
        title: node.title,
        online,
        current_version: currentVersion,
        current_commit: currentCommit,
        platform: nodePlatform,
        arch: nodeArch,
        action,
        reason_code: reasonCode,
        reason,
        deploy_method: overrideMethod,
        profile_source: profileSource,
      });
    };

    if (filterSet && !filterSet.has(node.id)) {
      push('skip', 'filtered_out', 'Not in requested target_nodes filter.', null);
      continue;
    }
    if (!node.enabled) {
      push('skip', 'node_disabled', 'Node is disabled in nodes.yaml.', null);
      continue;
    }
    if (node.readonly_only) {
      push('skip', 'node_readonly', 'Node is marked readonly_only.', null);
      continue;
    }
    if (profile && (profile.purpose === 'development' || profile.deploy_enabled !== true)) {
      push(
        'skip',
        'deployment_disabled',
        `Protected node (purpose=${profile.purpose ?? 'unknown'}, deploy_enabled=${String(profile.deploy_enabled)}).`,
        null,
      );
      continue;
    }
    if (!online) {
      push('skip', 'node_offline', `Node is currently offline (${probe?.error ?? 'unreachable'}).`, deployMethod);
      continue;
    }
    if (deployMethod === 'federation_agent' && probe?.info?.deployment_runtime?.managed === false) {
      push(
        'skip',
        'deployment_misconfigured',
        'Node reports deployment_runtime.managed=false (missing KDK_INSTALL_ROOT layout) and has no SSH transport configured.',
        null,
      );
      continue;
    }
    const semverCmp = currentVersion ? compareSemver(targetVersion, currentVersion) : 1;
    const hasCommitDrift =
      semverCmp === 0 && Boolean(targetCommit && currentCommit && currentCommit !== targetCommit);
    if (!params.force && currentVersion && semverCmp <= 0 && !hasCommitDrift) {
      push('skip', 'already_up_to_date', `Already on v${currentVersion} (>= v${targetVersion}).`, deployMethod);
      continue;
    }
    if (hasCommitDrift) {
      push(
        'upgrade',
        'eligible_commit_drift',
        `Same semver v${currentVersion} but commit drift detected (${currentCommit!.slice(0, 12)} -> ${targetCommit!.slice(0, 12)}).`,
        deployMethod,
      );
    } else if (deployMethod === 'ssh_release') {
      push(
        'upgrade',
        'eligible_online_node',
        `Online and eligible for SSH release upgrade (${currentVersion ?? 'unknown'} -> ${targetVersion}).`,
        'ssh_release',
      );
    } else if (profile) {
      push(
        'upgrade',
        'eligible_agent_node',
        `Online and eligible for Hub-managed federation upgrade (${currentVersion ?? 'unknown'} -> ${targetVersion}).`,
        'federation_agent',
      );
    } else {
      push(
        'upgrade',
        'eligible_default_managed_node',
        `Online and eligible for default Hub-managed federation upgrade (${currentVersion ?? 'unknown'} -> ${targetVersion}).`,
        'federation_agent',
      );
    }
  }

  return {
    generated_at: new Date().toISOString(),
    scope: params.scope,
    target_tag: targetTag,
    target_version: targetVersion,
    target_commit: targetCommit,
    current_hub_version: currentHubVersion,
    hub_update_needed: hubUpdateNeeded,
    release: params.release,
    nodes,
    eligible_node_count: nodes.filter((n) => n.action === 'upgrade').length,
    skipped_node_count: nodes.filter((n) => n.action === 'skip').length,
  };
}

export interface VerifiedReleaseArtifactSpec {
  releaseId: string;
  targetTag: string;
  targetVersion: string;
  tarballName: string;
  tarballUrl: string;
  expectedSha256: string;
}

export async function verifyAndCacheReleaseTarball(params: {
  spec: VerifiedReleaseArtifactSpec;
  cacheRootDir: string;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<{ cachedPath: string; sha256: string; fromCache: boolean }> {
  const { spec, cacheRootDir } = params;
  const expected = spec.expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) {
    throw new Error('Invalid expected SHA-256 digest for release tarball.');
  }
  const parsedUrl = new URL(spec.tarballUrl);
  if (parsedUrl.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsedUrl.hostname)) {
    throw new Error(`Disallowed release tarball download origin: '${parsedUrl.origin}'`);
  }
  const safeTag = path.basename(spec.targetTag.trim());
  const safeName = path.basename(spec.tarballName.trim());
  const hasSupportedExt = safeName.endsWith('.tgz') || safeName.endsWith('.tar.gz');
  if (!RELEASE_TAG_RE.test(safeTag) || !hasSupportedExt || safeName.includes('..')) {
    throw new Error(`Invalid release tarball cache key: '${spec.targetTag}/${spec.tarballName}'`);
  }

  const tagDir = path.join(cacheRootDir, safeTag);
  const cachedPath = path.join(tagDir, safeName);
  await fsp.mkdir(tagDir, { recursive: true });

  const hashFile = async (p: string): Promise<string> => {
    const buf = await fsp.readFile(p);
    return createHash('sha256').update(buf).digest('hex').toLowerCase();
  };

  if (fs.existsSync(cachedPath)) {
    const existingSha = await hashFile(cachedPath);
    if (existingSha === expected) {
      return { cachedPath, sha256: existingSha, fromCache: true };
    }
    await fsp.rm(cachedPath, { force: true }).catch(() => {});
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASSET_DOWNLOAD_TIMEOUT_MS);
  const tmpPath = `${cachedPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const buf = await fetchAllowedReleaseAsset(fetchFn, parsedUrl.toString(), {
      maxBytes: MAX_RELEASE_ARCHIVE_BYTES,
      signal: controller.signal,
    });
    const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (actualSha !== expected) {
      throw new Error(`Release tarball SHA-256 mismatch: expected ${expected}, got ${actualSha}`);
    }
    await fsp.writeFile(tmpPath, buf, { mode: 0o600 });
    await fsp.rename(tmpPath, cachedPath);
    return { cachedPath, sha256: actualSha, fromCache: false };
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function filterUpgradeDirtyStatus(status: string): string[] {
  return status.split(/\r?\n/).filter((line) => {
    if (!line.trim()) return false;
    const p = line.slice(3);
    return !p.startsWith('node-compile-cache/') && !p.startsWith('outputs/');
  });
}

export function resolveRuntimePackageRoot(moduleUrl: string = import.meta.url): string {
  const startDir = path.dirname(fileURLToPath(moduleUrl));
  let current = startDir;
  for (let i = 0; i < 8; i++) {
    try {
      const pkgPath = path.join(current, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown };
        if (parsed?.name === 'kestreldock') return current;
      }
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, '..', '..', '..');
}

export function resolveHubSelfUpdateTarget(hubRuntimeRoot: string): { mode: 'git' | 'archive'; rootDir: string } {
  const rootDir = fs.realpathSync(hubRuntimeRoot);
  return { mode: fs.existsSync(path.join(rootDir, '.git')) ? 'git' : 'archive', rootDir };
}

async function writeTextFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function installArchiveIntoPackageRoot(options: {
  cachedPath: string;
  targetDir: string;
  expectedVersion: string;
  expectedSha256: string;
}): Promise<{ previousDir: string | null }> {
  const targetDir = path.resolve(options.targetDir);
  if (!targetDir || targetDir === path.parse(targetDir).root) {
    throw new Error(`Refusing unsafe Hub package target directory: '${targetDir}'`);
  }
  const targetPkgPath = path.join(targetDir, 'package.json');
  const targetPkg = JSON.parse(await fsp.readFile(targetPkgPath, 'utf8')) as { name?: unknown };
  if (targetPkg.name !== 'kestreldock') {
    throw new Error(`Refusing to replace non-kestreldock package directory '${targetDir}' (name=${String(targetPkg.name)})`);
  }

  const archiveBytes = await fsp.readFile(options.cachedPath);
  const actualSha = createHash('sha256').update(archiveBytes).digest('hex');
  if (actualSha !== options.expectedSha256.trim().toLowerCase()) {
    throw new Error(`Release archive SHA-256 mismatch for ${path.basename(options.cachedPath)}: expected ${options.expectedSha256}, got ${actualSha}`);
  }

  const parentDir = path.dirname(targetDir);
  const stagingDir = await fsp.mkdtemp(path.join(parentDir, '.kdk-self-upgrade-'));
  let movedOld = false;
  let backupDir: string | null = null;
  try {
    await execFileAsync('tar', ['-xzf', options.cachedPath, '-C', stagingDir], { timeout: 120_000 });
    const stagedPkg = path.join(stagingDir, 'package');
    const stagedStat = await fsp.lstat(stagedPkg).catch(() => null);
    if (!stagedStat || !stagedStat.isDirectory() || stagedStat.isSymbolicLink()) {
      throw new Error('Extracted release archive is missing a regular package/ root directory');
    }
    const entrypoint = path.join(stagedPkg, 'dist', 'dispatcher', 'cli', 'index.js');
    const entryStat = await fsp.lstat(entrypoint).catch(() => null);
    if (!entryStat || !entryStat.isFile()) {
      throw new Error(`Extracted runtime entrypoint is missing: ${entrypoint}`);
    }
    const stagedPkgJson = JSON.parse(await fsp.readFile(path.join(stagedPkg, 'package.json'), 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    if (stagedPkgJson.name !== 'kestreldock' || stagedPkgJson.version !== options.expectedVersion) {
      throw new Error(
        `Extracted package metadata mismatch: expected kestreldock@${options.expectedVersion}, got ${String(stagedPkgJson.name)}@${String(stagedPkgJson.version)}`,
      );
    }
    if (process.platform !== 'win32') {
      await fsp.chmod(entrypoint, 0o755);
    }

    backupDir = path.join(parentDir, `${path.basename(targetDir)}.prev-${process.pid}-${Date.now()}`);
    await fsp.rename(targetDir, backupDir);
    movedOld = true;
    try {
      await fsp.rename(stagedPkg, targetDir);
    } catch (swapErr) {
      if (!fs.existsSync(targetDir)) {
        await fsp.rename(backupDir, targetDir).catch(() => {});
        movedOld = false;
      }
      throw swapErr;
    }
    return { previousDir: backupDir };
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function shouldSkipHubForNodeFailure(
  scope: 'nodes' | 'hub' | 'all',
  hadFailure: boolean,
  continueOnNodeFailure: boolean,
): boolean {
  return scope === 'all' && hadFailure && !continueOnNodeFailure;
}

export async function pruneReleaseCache(
  cacheRootDir: string,
  protectedTags: Iterable<string> = [],
  maxKeep = 3,
): Promise<string[]> {
  const keepLimit = Math.max(1, Math.floor(maxKeep));
  const protectedSet = new Set(Array.from(protectedTags).filter((t) => typeof t === 'string' && RELEASE_TAG_RE.test(t)));
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(cacheRootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !RELEASE_TAG_RE.test(entry.name)) continue;
    const fullPath = path.join(cacheRootDir, entry.name);
    try {
      const stat = await fsp.lstat(fullPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      candidates.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const kept = new Set<string>(protectedSet);
  for (const c of candidates) {
    if (kept.size >= keepLimit) break;
    kept.add(c.name);
  }
  const removed: string[] = [];
  for (const c of candidates) {
    if (kept.has(c.name)) continue;
    try {
      await fsp.rm(c.fullPath, { recursive: true, force: true });
      removed.push(c.name);
    } catch {
      // best-effort retention cleanup
    }
  }
  return removed;
}

export function getHubRestartCommand(platform: NodeJS.Platform = process.platform): { command: string; args: string[] } | null {
  if (platform === 'linux') {
    return {
      command: 'sh',
      args: ['-c', 'sleep 2 && systemctl --user restart kdk-serve.service && sleep 2 && systemctl --user restart kdk-web.service'],
    };
  }
  if (platform === 'darwin') {
    return { command: 'sh', args: ['-c', 'sleep 2 && launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve"'] };
  }
  return null;
}

export class ReleaseUpgradeManager {
  private cachedRelease: { result: GitHubReleaseCheckResult; expiresAt: number } | null = null;
  private starting = false;
  private status: UpgradeJobStatus = {
    job_id: null,
    state: 'idle',
    scope: null,
    target_tag: null,
    started_at: null,
    finished_at: null,
    current_step: null,
    hub_result: null,
    node_results: [],
    logs: [],
    error: null,
  };

  constructor(
    private readonly deps: {
      projectRoot: string;
      hubRuntimeRoot?: string;
      nodesFilePath: string;
      userDataDir: string;
      listRegisteredNodes: () => ComputeNodeConfig[];
      probeAllNodes: (opts: { forceRefresh: boolean; enabledOnly: boolean }) => Promise<NodeProbeResult[]>;
      createBackup: (outputDir: string) => Promise<{ backupDir: string }>;
      upgradeNodeViaFederation?: (params: {
        nodeId: string;
        targetTag: string;
        targetVersion: string;
        platform: UpgradeTargetPlatform;
        arch?: string;
        tarballUrl: string;
        expectedSha256: string;
        expectedCommit?: string;
        allowDowngrade?: boolean;
      }) => Promise<{ message: string }>;
      upgradeNodeViaDeploymentCore?: (params: {
        nodeId: string;
        targetTag: string;
        targetVersion: string;
        platform: UpgradeTargetPlatform;
        arch?: string;
        artifactRef: string;
        expectedSha256: string;
        expectedCommit: string;
        allowDowngrade?: boolean;
      }) => Promise<{ message: string }>;
      executeRolloutViaDeploymentCore?: (params: {
        nodes: Array<{
          nodeId: string;
          platform: UpgradeTargetPlatform;
          arch?: string;
          deployMethod: UpgradeDeployMethod;
        }>;
        targetTag: string;
        targetVersion: string;
        artifactRef: string;
        expectedSha256: string;
        expectedCommit: string;
        allowDowngrade?: boolean;
        canaryNodeId?: string;
        batchSize?: number;
      }) => Promise<RolloutExecutionReport>;
      releaseDownloadOrigin?: string | null;
      releaseDownloadConfigSource?: 'env' | 'gateway_yaml' | 'none';
      requireHubCache?: boolean;
      createHubDownloadUrl?: (params: {
        nodeId: string;
        releaseId: string;
        artifactName: string;
        sha256: string;
      }) => string;
      canUseDeploymentCoreForSsh?: (nodeId: string) => boolean;
      fetchImpl?: typeof globalThis.fetch;
      githubRepo?: string;
    },
  ) {}

  public async checkLatestRelease(options: { forceRefresh?: boolean } = {}): Promise<GitHubReleaseCheckResult> {
    const now = Date.now();
    if (!options.forceRefresh && this.cachedRelease && now < this.cachedRelease.expiresAt) {
      return this.cachedRelease.result;
    }
    const result = await checkLatestGitHubRelease({
      repo: this.deps.githubRepo,
      fetchImpl: this.deps.fetchImpl,
    });
    if (!result.error) {
      this.cachedRelease = { result, expiresAt: now + RELEASE_CACHE_TTL_MS };
    }
    return result;
  }

  private async checkTargetRelease(targetTag: string | undefined, options: { forceRefresh?: boolean }): Promise<GitHubReleaseCheckResult> {
    const normalized = targetTag?.trim();
    if (!normalized) return this.checkLatestRelease(options);
    return checkLatestGitHubRelease({
      repo: this.deps.githubRepo,
      fetchImpl: this.deps.fetchImpl,
      targetTag: normalized,
    });
  }

  public getStatus(): UpgradeJobStatus {
    return {
      ...this.status,
      node_results: this.status.node_results.map((r) => ({ ...r })),
      logs: [...this.status.logs],
      hub_result: this.status.hub_result ? { ...this.status.hub_result } : null,
    };
  }

  public async previewUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    targetCommit?: string;
    targetNodes?: string[];
    force?: boolean;
    forceRefresh?: boolean;
  } = {}): Promise<UpgradePlanPreview> {
    if (options.targetTag && !RELEASE_TAG_RE.test(options.targetTag.trim())) {
      throw new Error(`Invalid target release tag '${options.targetTag}' (expected vX.Y.Z)`);
    }
    const [release, probes] = await Promise.all([
      this.checkTargetRelease(options.targetTag, { forceRefresh: options.forceRefresh !== false }),
      this.deps.probeAllNodes({ forceRefresh: true, enabledOnly: false }),
    ]);
    if (release.error && options.targetTag) {
      throw new Error(`Cannot resolve target release: ${release.error}`);
    }
    const plan = buildOnlineUpgradePlan({
      scope: options.scope ?? 'all',
      targetTag: options.targetTag ?? release.latest_tag,
      targetCommit: options.targetCommit,
      targetNodes: options.targetNodes,
      force: options.force === true,
      release,
      registeredNodes: this.deps.listRegisteredNodes(),
      probes,
      nodesFilePath: this.deps.nodesFilePath,
    });
    return {
      ...plan,
      artifact_source: this.deps.createHubDownloadUrl ? 'hub_cache' : 'github_direct',
      release_download_origin: this.deps.releaseDownloadOrigin ?? null,
      release_download_config_source: this.deps.releaseDownloadConfigSource ?? 'none',
      require_hub_cache: this.deps.requireHubCache === true,
    };
  }

  private pushLog(line: string): void {
    const safe = `[${new Date().toISOString()}] ${redactSensitiveText(line)}`.slice(0, 600);
    this.status.logs.push(safe);
    if (this.status.logs.length > 200) {
      this.status.logs.splice(0, this.status.logs.length - 200);
    }
  }

  public async startUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    targetCommit?: string;
    targetNodes?: string[];
    force?: boolean;
    confirm?: boolean;
    restartHubServices?: boolean;
    continueOnNodeFailure?: boolean;
    canaryNodeId?: string;
    batchSize?: number;
    allowLegacySshPushScript?: boolean;
    requireHubCache?: boolean;
  }): Promise<UpgradeJobStatus> {
    if (options.confirm !== true) {
      throw new Error('Explicit confirm=true is required to start a manual upgrade');
    }
    if (this.starting || this.status.state === 'running') {
      throw new Error('An upgrade job is already running');
    }
    this.starting = true;
    try {
      const plan = await this.previewUpgrade({
        scope: options.scope ?? 'all',
        targetTag: options.targetTag,
        targetCommit: options.targetCommit,
        targetNodes: options.targetNodes,
        force: options.force,
        forceRefresh: true,
      });
      if (plan.release.error) {
        throw new Error(`Cannot resolve target release: ${plan.release.error}`);
      }
      const scope = plan.scope;
      const targetTag = plan.target_tag;
      if (!targetTag || !RELEASE_TAG_RE.test(targetTag)) {
        throw new Error(`Cannot start upgrade: invalid target release tag '${String(targetTag)}'`);
      }
      const effectiveRequireHubCache = options.requireHubCache ?? (this.deps.requireHubCache === true);
      const hasAgentUpgradeNodes = plan.nodes.some(
        (n) => n.action === 'upgrade' && n.deploy_method === 'federation_agent',
      );
      if (effectiveRequireHubCache && !this.deps.createHubDownloadUrl && hasAgentUpgradeNodes) {
        throw new Error(
          'Hub release cache is required (require_hub_cache=true), but no release_download_base_url is configured (set KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL or release_download_base_url in gateway.yaml).',
        );
      }

      const jobId = `upg_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
      this.status = {
        job_id: jobId,
        state: 'running',
        scope,
        target_tag: targetTag,
        started_at: new Date().toISOString(),
        finished_at: null,
        current_step: 'initializing',
        hub_result: scope === 'hub' || scope === 'all' ? { status: 'running', message: 'Queued for Hub upgrade' } : null,
        node_results: plan.nodes.map((n) => ({
          node_id: n.node_id,
          status: n.action === 'upgrade' ? 'pending' : 'skipped',
          message: n.reason,
          started_at: null,
          finished_at: null,
        })),
        logs: [],
        error: null,
      };
      this.pushLog(`Started manual upgrade job ${jobId} (scope=${scope}, target=${targetTag})`);
      if (this.deps.createHubDownloadUrl) {
        this.pushLog(
          `Artifact download source: hub_cache (origin=${this.deps.releaseDownloadOrigin ?? 'configured'}, config=${this.deps.releaseDownloadConfigSource ?? 'env'})`,
        );
      } else if (hasAgentUpgradeNodes) {
        this.pushLog(
          'WARNING: Artifact download source is github_direct (no release_download_base_url configured); nodes behind slow/restricted networks may time out.',
        );
      }

      void this.runUpgradeJob(plan, {
        force: options.force === true,
        restartHubServices: options.restartHubServices !== false,
        continueOnNodeFailure: options.continueOnNodeFailure === true,
        canaryNodeId: options.canaryNodeId,
        batchSize: options.batchSize,
        allowLegacySshPushScript: options.allowLegacySshPushScript === true,
      });
      return this.getStatus();
    } finally {
      this.starting = false;
    }
  }

  private async resolveTargetCommit(targetTag: string, cwd: string = this.deps.projectRoot): Promise<string> {
    await execFileAsync('git', ['fetch', '--tags', 'origin'], { cwd, timeout: 60_000 });
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', `refs/tags/${targetTag}^{commit}`],
      { cwd, timeout: 10_000 },
    );
    const commit = stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new Error(`Could not resolve an immutable commit for target release '${targetTag}'`);
    }
    return commit;
  }

  private async downloadReleaseAsset(url: string, destPath: string): Promise<void> {
    const fetchFn = this.deps.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASSET_DOWNLOAD_TIMEOUT_MS);
    try {
      const buf = await fetchAllowedReleaseAsset(fetchFn, url, {
        maxBytes: MAX_RELEASE_ARCHIVE_BYTES,
        signal: controller.signal,
      });
      await fsp.writeFile(destPath, buf, { mode: 0o600 });
    } finally {
      clearTimeout(timer);
    }
  }

  private async downloadReleaseText(url: string): Promise<string> {
    const fetchFn = this.deps.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASSET_DOWNLOAD_TIMEOUT_MS);
    try {
      const buf = await fetchAllowedReleaseAsset(fetchFn, url, {
        maxBytes: MAX_RELEASE_TEXT_BYTES,
        signal: controller.signal,
        customErrorPrefix: 'Release checksum download failed',
      });
      return buf.toString('utf8');
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveDeployArchiveForAgentUpgrade(
    plan: UpgradePlanPreview,
    targetTag: string,
    nodePlatform: UpgradeTargetPlatform,
    nodeArch: 'x64' | 'arm64',
    cache: Map<string, { tarballUrl: string; expectedSha256: string; expectedCommit: string; cachedPath: string }>,
  ): Promise<{ tarballUrl: string; expectedSha256: string; expectedCommit: string; cachedPath: string }> {
    const cacheKey = `${nodePlatform}-${nodeArch}`;
    const cachedHit = cache.get(cacheKey);
    if (cachedHit) return cachedHit;

    if (plan.release.latest_tag !== targetTag) {
      throw new Error(
        `Federation agent upgrade requires latest release metadata matching '${targetTag}' (latest='${plan.release.latest_tag ?? 'unknown'}').`,
      );
    }

    const archiveAsset =
      plan.release.assets.find(
        (a) => a.kind === 'deploy_archive' && a.platform === nodePlatform && a.arch === nodeArch,
      ) ??
      plan.release.assets.find(
        (a) => a.kind === 'deploy_archive' && a.platform === 'any' && a.arch === 'any',
      );
    if (!archiveAsset) {
      throw new Error(
        `Release '${targetTag}' does not publish a self-contained deploy archive (*-universal.tar.gz or ${nodePlatform}/${nodeArch}); refusing bare npm .tgz without bundled node_modules/.`,
      );
    }

    const manifestAsset = plan.release.assets.find((a) => a.name === `${archiveAsset.name}.manifest.json`);
    if (!manifestAsset) {
      throw new Error(
        `Release '${targetTag}' is missing manifest '${archiveAsset.name}.manifest.json'; refusing unverified agent upgrade.`,
      );
    }

    const checksumAsset = plan.release.assets.find((a) => a.kind === 'checksum');
    if (!checksumAsset) {
      throw new Error(`Release '${targetTag}' does not publish SHA256SUMS.txt; refusing unverified agent upgrade.`);
    }

    const [checksumText, manifestText] = await Promise.all([
      this.downloadReleaseText(checksumAsset.download_url),
      this.downloadReleaseText(manifestAsset.download_url),
    ]);

    const expectedSha256 = parseSha256SumsForAsset(checksumText, archiveAsset.name);
    if (!expectedSha256) {
      throw new Error(`Checksum for '${archiveAsset.name}' not found in ${checksumAsset.name}.`);
    }

    let manifest: Record<string, unknown>;
    try {
      const parsed = JSON.parse(manifestText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Manifest is not a JSON object');
      }
      manifest = parsed as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `Invalid manifest JSON for '${archiveAsset.name}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const targetVersion = plan.target_version ?? normalizeSemver(targetTag);
    if (manifest['package'] !== 'kestreldock') {
      throw new Error(`Unexpected manifest package '${String(manifest['package'])}' for '${archiveAsset.name}'.`);
    }
    if (manifest['version'] !== targetVersion) {
      throw new Error(
        `Manifest version mismatch for '${archiveAsset.name}': expected '${targetVersion}', got '${String(manifest['version'])}'.`,
      );
    }
    if (manifest['deployable'] === false) {
      throw new Error(`Release manifest for '${archiveAsset.name}' is marked deployable=false.`);
    }
    const manifestSha = typeof manifest['sha256'] === 'string' ? manifest['sha256'].trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(manifestSha) || manifestSha !== expectedSha256) {
      throw new Error(
        `Manifest SHA-256 mismatch against ${checksumAsset.name} for '${archiveAsset.name}'.`,
      );
    }
    const gitCommit = typeof manifest['gitCommit'] === 'string' ? manifest['gitCommit'].trim().toLowerCase() : '';
    if (!FULL_COMMIT_HEX_RE.test(gitCommit)) {
      throw new Error(`Invalid gitCommit '${gitCommit}' in manifest '${manifestAsset.name}': expected full 40-char hex commit.`);
    }

    const cacheRootDir = path.join(this.deps.userDataDir, 'release-cache');
    const cachedArtifact = await verifyAndCacheReleaseTarball({
      spec: {
        releaseId: targetTag,
        targetTag,
        targetVersion,
        tarballName: archiveAsset.name,
        tarballUrl: archiveAsset.download_url,
        expectedSha256,
      },
      cacheRootDir,
      fetchImpl: this.deps.fetchImpl,
    });
    await writeTextFileAtomic(`${cachedArtifact.cachedPath}.manifest.json`, manifestText);
    const pruned = await pruneReleaseCache(cacheRootDir, [targetTag], 3).catch(() => []);
    if (pruned.length > 0) {
      this.pushLog(`Pruned old cached release(s): ${pruned.join(', ')}`);
    }
    this.pushLog(
      `${cachedArtifact.fromCache ? 'Reused verified cached' : 'Downloaded and cached verified'} release archive ${archiveAsset.name} (commit=${gitCommit.slice(0, 12)})`,
    );

    const resolved = {
      tarballUrl: archiveAsset.download_url,
      expectedSha256,
      expectedCommit: gitCommit,
      cachedPath: cachedArtifact.cachedPath,
    };
    cache.set(cacheKey, resolved);
    if (archiveAsset.platform === 'any' && archiveAsset.arch === 'any') {
      cache.set('any-any', resolved);
    }
    return resolved;
  }

  private async resolveArtifactForTarget(
    plan: UpgradePlanPreview,
    targetTag: string,
    nodePlatform: 'linux' | 'macos',
    nodeArch: 'x64' | 'arm64',
    tempArtifactDir: string,
    cache: Map<string, { artifactPath: string; manifestPath: string }>,
  ): Promise<{ artifactPath: string; manifestPath: string }> {
    const key = `${nodePlatform}-${nodeArch}`;
    const cached = cache.get(key);
    if (cached) return cached;

    const targetDir = path.join(tempArtifactDir, key);
    await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });

    const archiveAsset = plan.release.latest_tag === targetTag
      ? (plan.release.assets.find(
          (a) => a.kind === 'deploy_archive' && a.platform === nodePlatform && a.arch === nodeArch,
        ) ??
        plan.release.assets.find(
          (a) => a.kind === 'deploy_archive' && a.platform === 'any' && a.arch === 'any',
        ))
      : undefined;
    const manifestAsset = archiveAsset
      ? plan.release.assets.find((a) => a.name === `${archiveAsset.name}.manifest.json`)
      : undefined;

    let artifactPath: string;
    let manifestPath: string;
    if (archiveAsset && manifestAsset) {
      this.pushLog(`Downloading official release asset ${archiveAsset.name} (${key}) from GitHub Releases...`);
      artifactPath = path.join(targetDir, archiveAsset.name);
      manifestPath = path.join(targetDir, manifestAsset.name);
      await this.downloadReleaseAsset(archiveAsset.download_url, artifactPath);
      await this.downloadReleaseAsset(manifestAsset.download_url, manifestPath);
    } else if (
      nodePlatform === normalizeAssetPlatform(process.platform) &&
      nodeArch === normalizeAssetArch(process.arch)
    ) {
      const targetCommit = await this.resolveTargetCommit(targetTag);
      const { stdout: headOutput } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: this.deps.projectRoot, timeout: 10_000 });
      if (headOutput.trim() !== targetCommit) {
        throw new Error(
          `Refusing local fallback build for '${targetTag}': current HEAD ${headOutput.trim()} does not match target commit ${targetCommit}`,
        );
      }
      this.pushLog(`Building local deploy artifact (${key}) from ${this.deps.projectRoot}...`);
      await execFileAsync(
        process.execPath,
        [path.join(this.deps.projectRoot, 'scripts/deploy/build-artifact.mjs'), '--out-dir', targetDir],
        { cwd: this.deps.projectRoot, timeout: 120_000 },
      );
      const built = (await fsp.readdir(targetDir)).find((f) => f.endsWith('.tar.gz'));
      if (!built) throw new Error(`Failed to locate built deployment archive for ${key}`);
      artifactPath = path.join(targetDir, built);
      manifestPath = `${artifactPath}.manifest.json`;
    } else {
      throw new Error(
        `No matching ${targetTag} release artifact found for ${nodePlatform}/${nodeArch}`,
      );
    }

    await execFileAsync(
      process.execPath,
      [path.join(this.deps.projectRoot, 'scripts/deploy/verify-artifact.mjs'), artifactPath, manifestPath],
      { cwd: this.deps.projectRoot, timeout: 30_000 },
    );
    this.pushLog(`Verified release artifact ${path.basename(artifactPath)} (${key})`);

    const resolved = { artifactPath, manifestPath };
    cache.set(key, resolved);
    return resolved;
  }

  private async runUpgradeJob(
    plan: UpgradePlanPreview,
    opts: {
      force: boolean;
      restartHubServices: boolean;
      continueOnNodeFailure: boolean;
      canaryNodeId?: string;
      batchSize?: number;
      allowLegacySshPushScript: boolean;
    },
  ): Promise<void> {
    const scope = plan.scope;
    const targetTag = plan.target_tag!;
    const targetVersion = plan.target_version ?? normalizeSemver(targetTag);
    let tempArtifactDir: string | null = null;
    let hadFailure = false;

    const applyRolloutReport = (report: RolloutExecutionReport): void => {
      for (const nodeReport of report.nodes as RolloutNodeReport[]) {
        const entry = this.status.node_results.find((r) => r.node_id === nodeReport.node_id);
        const finishedAt = new Date().toISOString();
        if (nodeReport.status === 'succeeded') {
          const msg = `Upgraded to ${targetTag} cleanly via DeploymentCore (phase=${nodeReport.phase}, channel=${nodeReport.channel}, commit=${(nodeReport.observed_commit ?? nodeReport.expected_commit).slice(0, 12)}).`;
          if (entry) {
            entry.status = 'succeeded';
            entry.finished_at = finishedAt;
            entry.message = msg;
          }
          this.pushLog(`Node '${nodeReport.node_id}' upgraded: ${msg}`.slice(0, 500));
        } else if (nodeReport.status === 'skipped_fail_stop') {
          hadFailure = true;
          const msg = `Skipped by rollout fail-stop (${nodeReport.error_code ?? 'halted_after_failure'}).`;
          if (entry) {
            entry.status = 'skipped';
            entry.finished_at = finishedAt;
            entry.message = msg;
          }
          this.pushLog(`Node '${nodeReport.node_id}' skipped: ${msg}`);
        } else {
          hadFailure = true;
          const msg = `DeploymentCore upgrade of '${nodeReport.node_id}' to ${targetTag} failed (phase=${nodeReport.phase}, error=${nodeReport.error_code ?? nodeReport.status}; rollback_attempted=${String(nodeReport.rollback_attempted ?? false)}, rollback_verified=${String(nodeReport.rollback_verified ?? false)}).`;
          if (entry) {
            entry.status = 'failed';
            entry.finished_at = finishedAt;
            entry.message = msg;
          }
          this.pushLog(`Node '${nodeReport.node_id}' failed: ${msg}`.slice(0, 500));
        }
      }
    };

    try {
      const eligibleNodes = plan.nodes.filter((n) => n.action === 'upgrade');
      if ((scope === 'nodes' || scope === 'all') && eligibleNodes.length > 0) {
        this.status.current_step = 'preparing_release_artifact';
        const artifactCache = new Map<string, { artifactPath: string; manifestPath: string }>();
        const agentArchiveCache = new Map<
          string,
          { tarballUrl: string; expectedSha256: string; expectedCommit: string; cachedPath: string }
        >();
        const profilesPath = path.join(path.dirname(this.deps.nodesFilePath), 'deployment-profiles.yaml');

        if (this.deps.executeRolloutViaDeploymentCore) {
          const coreGrouped = new Map<
            string,
            {
              tarballUrl: string;
              expectedSha256: string;
              expectedCommit: string;
              nodes: Array<{
                nodeId: string;
                platform: UpgradeTargetPlatform;
                arch?: string;
                deployMethod: UpgradeDeployMethod;
              }>;
            }
          >();
          const legacySshNodes: UpgradeNodePlanEntry[] = [];

          for (const node of eligibleNodes) {
            const entry = this.status.node_results.find((r) => r.node_id === node.node_id);
            const deployMethod: UpgradeDeployMethod = node.deploy_method ?? 'ssh_release';
            if (deployMethod === 'ssh_release') {
              const rawPlatform = normalizeAssetPlatform(node.platform);
              if (rawPlatform === 'windows') {
                hadFailure = true;
                const msg = `SSH release push does not support Windows node '${node.node_id}'; use federation_agent.`;
                if (entry) {
                  entry.status = 'failed';
                  entry.finished_at = new Date().toISOString();
                  entry.message = msg;
                }
                this.pushLog(`Node '${node.node_id}' failed: ${msg}`);
                continue;
              }
              if (this.deps.canUseDeploymentCoreForSsh?.(node.node_id) !== true) {
                if (opts.allowLegacySshPushScript) {
                  legacySshNodes.push(node);
                } else {
                  hadFailure = true;
                  const msg = `SSH DeploymentCore is disabled or missing ssh_host_key/ssh_identity secret_refs for '${node.node_id}'. Legacy push-release.mjs fallback is disabled by default; enable KESTRELDOCK_ENABLE_SSH_DEPLOY=1 with secret_refs or pass allowLegacySshPushScript=true for break-glass recovery.`;
                  if (entry) {
                    entry.status = 'failed';
                    entry.finished_at = new Date().toISOString();
                    entry.message = msg;
                  }
                  this.pushLog(`Node '${node.node_id}' failed: ${msg}`);
                }
                continue;
              }
            }

            const platform: UpgradeTargetPlatform = normalizeAssetPlatform(node.platform) ?? 'linux';
            const arch = normalizeAssetArch(node.arch) ?? 'x64';
            try {
              const resolved = await this.resolveDeployArchiveForAgentUpgrade(
                plan,
                targetTag,
                platform,
                arch,
                agentArchiveCache,
              );
              const groupKey = `${resolved.tarballUrl}|${resolved.expectedSha256}|${resolved.expectedCommit}`;
              let bucket = coreGrouped.get(groupKey);
              if (!bucket) {
                bucket = {
                  tarballUrl: resolved.tarballUrl,
                  expectedSha256: resolved.expectedSha256,
                  expectedCommit: resolved.expectedCommit,
                  nodes: [],
                };
                coreGrouped.set(groupKey, bucket);
              }
              bucket.nodes.push({ nodeId: node.node_id, platform, arch, deployMethod });
            } catch (err) {
              hadFailure = true;
              const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
              if (entry) {
                entry.status = 'failed';
                entry.finished_at = new Date().toISOString();
                entry.message = msg;
              }
              this.pushLog(`Node '${node.node_id}' failed preparing artifact: ${msg}`);
            }
          }

          let rolloutHalted = hadFailure;
          for (const bucket of coreGrouped.values()) {
            if (rolloutHalted) {
              for (const n of bucket.nodes) {
                const entry = this.status.node_results.find((r) => r.node_id === n.nodeId);
                if (entry) {
                  entry.status = 'skipped';
                  entry.finished_at = new Date().toISOString();
                  entry.message = 'Skipped by rollout fail-stop after earlier node failure.';
                }
                this.pushLog(`Node '${n.nodeId}' skipped by rollout fail-stop.`);
              }
              continue;
            }
            const executeNodes = async (
              nodes: typeof bucket.nodes,
              artifactRef: string,
              canaryNodeId?: string,
            ): Promise<void> => {
              for (const n of nodes) {
                const entry = this.status.node_results.find((r) => r.node_id === n.nodeId);
                if (entry) {
                  entry.status = 'running';
                  entry.started_at = new Date().toISOString();
                  entry.message = `Deploying ${targetTag} via DeploymentRolloutController...`;
                }
              }
              this.status.current_step = `rollout:${targetTag}`;
              try {
                const report = await this.deps.executeRolloutViaDeploymentCore!({
                  nodes,
                  targetTag,
                  targetVersion,
                  artifactRef,
                  expectedSha256: bucket.expectedSha256,
                  expectedCommit: bucket.expectedCommit,
                  allowDowngrade: opts.force,
                  canaryNodeId,
                  batchSize: opts.batchSize,
                });
                applyRolloutReport(report);
                if (!report.ok || report.halted_on_failure) {
                  hadFailure = true;
                  rolloutHalted = true;
                }
              } catch (err) {
                hadFailure = true;
                rolloutHalted = true;
                const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
                for (const n of nodes) {
                  const entry = this.status.node_results.find((r) => r.node_id === n.nodeId);
                  if (entry && entry.status === 'running') {
                    entry.status = 'failed';
                    entry.finished_at = new Date().toISOString();
                    entry.message = msg;
                  }
                }
                this.pushLog(`Rollout batch failed: ${msg}`);
              }
            };
            if (this.deps.createHubDownloadUrl) {
              for (const n of bucket.nodes) {
                if (rolloutHalted) {
                  const entry = this.status.node_results.find((r) => r.node_id === n.nodeId);
                  if (entry) {
                    entry.status = 'skipped';
                    entry.finished_at = new Date().toISOString();
                    entry.message = 'Skipped by rollout fail-stop after earlier node failure.';
                  }
                  continue;
                }
                try {
                  const artifactName = path.basename(new URL(bucket.tarballUrl).pathname);
                  const artifactRef = this.deps.createHubDownloadUrl({
                    nodeId: n.nodeId,
                    releaseId: targetTag,
                    artifactName,
                    sha256: bucket.expectedSha256,
                  });
                  await executeNodes(
                    [n],
                    artifactRef,
                    opts.canaryNodeId === n.nodeId ? opts.canaryNodeId : undefined,
                  );
                } catch (err) {
                  hadFailure = true;
                  rolloutHalted = true;
                  const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
                  const entry = this.status.node_results.find((r) => r.node_id === n.nodeId);
                  if (entry) {
                    entry.status = 'failed';
                    entry.finished_at = new Date().toISOString();
                    entry.message = msg;
                  }
                  this.pushLog(`Node '${n.nodeId}' failed minting Hub download grant: ${msg}`);
                }
              }
              continue;
            }
            await executeNodes(bucket.nodes, bucket.tarballUrl, opts.canaryNodeId);
          }

          for (const node of legacySshNodes) {
            const entry = this.status.node_results.find((r) => r.node_id === node.node_id);
            if (rolloutHalted) {
              if (entry) {
                entry.status = 'skipped';
                entry.finished_at = new Date().toISOString();
                entry.message = 'Skipped legacy break-glass SSH push after earlier failure.';
              }
              continue;
            }
            if (entry) {
              entry.status = 'running';
              entry.started_at = new Date().toISOString();
              entry.message = `Deploying ${targetTag} via explicit legacy SSH break-glass...`;
            }
            this.status.current_step = `upgrading_node:${node.node_id}`;
            try {
              const nodePlatform: 'linux' | 'macos' = normalizeAssetPlatform(node.platform) === 'macos' ? 'macos' : 'linux';
              const nodeArch = normalizeAssetArch(node.arch) ?? 'x64';
              if (!tempArtifactDir) {
                tempArtifactDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-upgrade-'));
                await fsp.chmod(tempArtifactDir, 0o700).catch(() => {});
              }
              const { artifactPath, manifestPath } = await this.resolveArtifactForTarget(
                plan,
                targetTag,
                nodePlatform,
                nodeArch,
                tempArtifactDir,
                artifactCache,
              );
              const { stdout } = await execFileAsync(
                process.execPath,
                [
                  path.join(this.deps.projectRoot, 'scripts/deploy/push-release.mjs'),
                  '--artifact', artifactPath,
                  '--manifest', manifestPath,
                  '--node', node.node_id,
                  '--registry', this.deps.nodesFilePath,
                  '--profiles', profilesPath,
                  ...(opts.force ? ['--force'] : []),
                ],
                { cwd: this.deps.projectRoot, timeout: 180_000 },
              );
              if (entry) {
                entry.status = 'succeeded';
                entry.finished_at = new Date().toISOString();
                entry.message = `Upgraded to ${targetTag} via explicit legacy SSH break-glass.`;
              }
              this.pushLog(`Node '${node.node_id}' upgraded via legacy SSH break-glass. ${stdout.trim().slice(-200)}`);
            } catch (err) {
              hadFailure = true;
              rolloutHalted = true;
              const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
              if (entry) {
                entry.status = 'failed';
                entry.finished_at = new Date().toISOString();
                entry.message = msg;
              }
              this.pushLog(`Node '${node.node_id}' failed: ${msg}`);
            }
          }
        } else {
          for (const node of eligibleNodes) {
            const entry = this.status.node_results.find((r) => r.node_id === node.node_id);
            if (entry) {
              entry.status = 'running';
              entry.started_at = new Date().toISOString();
              entry.message = `Deploying ${targetTag}...`;
            }
            this.status.current_step = `upgrading_node:${node.node_id}`;
            const deployMethod: UpgradeDeployMethod = node.deploy_method ?? 'ssh_release';
            this.pushLog(`Pushing ${targetTag} to online node '${node.node_id}' via ${deployMethod}...`);
            try {
              if (deployMethod === 'federation_agent') {
                if (!this.deps.upgradeNodeViaFederation) {
                  throw new Error('Federation agent upgrade handler is not configured on this Hub.');
                }
                const agentPlatform: UpgradeTargetPlatform = normalizeAssetPlatform(node.platform) ?? 'linux';
                const agentArch = normalizeAssetArch(node.arch) ?? 'x64';
                const { tarballUrl, expectedSha256, expectedCommit } = await this.resolveDeployArchiveForAgentUpgrade(
                  plan,
                  targetTag,
                  agentPlatform,
                  agentArch,
                  agentArchiveCache,
                );
                const res = await this.deps.upgradeNodeViaFederation({
                  nodeId: node.node_id,
                  targetTag,
                  targetVersion,
                  platform: agentPlatform,
                  arch: agentArch,
                  tarballUrl,
                  expectedSha256,
                  expectedCommit,
                  allowDowngrade: opts.force,
                });
                if (entry) {
                  entry.status = 'succeeded';
                  entry.finished_at = new Date().toISOString();
                  entry.message = res.message || `Upgraded to ${targetTag} cleanly via federation_agent.`;
                }
                this.pushLog(`Node '${node.node_id}' upgraded successfully via federation_agent. ${res.message}`.slice(0, 500));
                continue;
              }

              const rawPlatform = normalizeAssetPlatform(node.platform);
              if (rawPlatform === 'windows') {
                throw new Error(`SSH release push does not support Windows node '${node.node_id}'; use federation_agent.`);
              }
              const nodePlatform: 'linux' | 'macos' = rawPlatform ?? 'linux';
              const nodeArch = normalizeAssetArch(node.arch) ?? 'x64';
              if (this.deps.upgradeNodeViaDeploymentCore && this.deps.canUseDeploymentCoreForSsh?.(node.node_id) === true) {
                const { tarballUrl, expectedSha256, expectedCommit } = await this.resolveDeployArchiveForAgentUpgrade(
                  plan,
                  targetTag,
                  nodePlatform,
                  nodeArch,
                  agentArchiveCache,
                );
                const res = await this.deps.upgradeNodeViaDeploymentCore({
                  nodeId: node.node_id,
                  targetTag,
                  targetVersion,
                  platform: nodePlatform,
                  arch: nodeArch,
                  artifactRef: tarballUrl,
                  expectedSha256,
                  expectedCommit,
                  allowDowngrade: opts.force,
                });
                if (entry) {
                  entry.status = 'succeeded';
                  entry.finished_at = new Date().toISOString();
                  entry.message = res.message || `Upgraded to ${targetTag} cleanly via DeploymentCore.`;
                }
                this.pushLog(`Node '${node.node_id}' upgraded successfully via DeploymentCore. ${res.message}`.slice(0, 500));
                continue;
              }
              if (!opts.allowLegacySshPushScript) {
                throw new Error(
                  `SSH DeploymentCore is disabled or missing ssh_host_key/ssh_identity secret_refs for '${node.node_id}'. Legacy push-release.mjs fallback is disabled by default; enable KESTRELDOCK_ENABLE_SSH_DEPLOY=1 with secret_refs or pass allowLegacySshPushScript=true for break-glass recovery.`,
                );
              }
              if (!tempArtifactDir) {
                tempArtifactDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-upgrade-'));
                await fsp.chmod(tempArtifactDir, 0o700).catch(() => {});
              }
              const { artifactPath, manifestPath } = await this.resolveArtifactForTarget(
                plan,
                targetTag,
                nodePlatform,
                nodeArch,
                tempArtifactDir,
                artifactCache,
              );
              const { stdout } = await execFileAsync(
                process.execPath,
                [
                  path.join(this.deps.projectRoot, 'scripts/deploy/push-release.mjs'),
                  '--artifact', artifactPath,
                  '--manifest', manifestPath,
                  '--node', node.node_id,
                  '--registry', this.deps.nodesFilePath,
                  '--profiles', profilesPath,
                  ...(opts.force ? ['--force'] : []),
                ],
                { cwd: this.deps.projectRoot, timeout: 180_000 },
              );
              if (entry) {
                entry.status = 'succeeded';
                entry.finished_at = new Date().toISOString();
                entry.message = `Upgraded to ${targetTag} cleanly.`;
              }
              this.pushLog(`Node '${node.node_id}' upgraded successfully. ${stdout.trim().slice(-200)}`);
            } catch (err) {
              hadFailure = true;
              const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
              if (entry) {
                entry.status = 'failed';
                entry.finished_at = new Date().toISOString();
                entry.message = msg;
              }
              this.pushLog(`Node '${node.node_id}' failed: ${msg}`);
            }
          }
        }
      }

      if (shouldSkipHubForNodeFailure(scope, hadFailure, opts.continueOnNodeFailure)) {
        this.status.hub_result = {
          status: 'skipped',
          message: 'Hub upgrade skipped because at least one node failed (set continueOnNodeFailure=true to override).',
        };
        this.pushLog(this.status.hub_result.message);
      } else if (scope === 'hub' || scope === 'all') {
        if (!opts.force && !plan.hub_update_needed) {
          this.status.hub_result = {
            status: 'skipped',
            message: `Hub is already on v${plan.current_hub_version} (>= ${targetTag}).`,
          };
          this.pushLog(this.status.hub_result.message);
        } else {
          this.status.current_step = 'backing_up_hub';
          const backupDir = path.join(
            this.deps.userDataDir,
            'backups',
            `pre-upgrade-${targetTag}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
          );
          const backup = await this.deps.createBackup(backupDir);
          this.pushLog(`Created pre-upgrade Hub backup at ${backup.backupDir}`);

          const hubTarget = resolveHubSelfUpdateTarget(
            this.deps.hubRuntimeRoot ?? resolveRuntimePackageRoot(),
          );
          this.pushLog(`Hub runtime self-update target: mode=${hubTarget.mode}, dir=${hubTarget.rootDir}`);
          let hubSuccessMessage: string;
          if (hubTarget.mode === 'git') {
            const gitRoot = hubTarget.rootDir;
            this.status.current_step = 'updating_hub_source';
            const { stdout: dirty } = await execFileAsync('git', ['status', '--porcelain'], { cwd: gitRoot });
            const dirtyLines = filterUpgradeDirtyStatus(dirty);
            if (dirtyLines.length > 0) {
              throw new Error(`Refusing Hub git upgrade while working tree has uncommitted changes: ${dirtyLines.slice(0, 5).join(', ')}`);
            }
            const targetCommit = await this.resolveTargetCommit(targetTag, gitRoot);
            const { stdout: headBeforeCheckout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
              cwd: gitRoot,
              timeout: 10_000,
            });
            const previousCommit = headBeforeCheckout.trim();
            await execFileAsync('git', ['checkout', '--detach', targetCommit], { cwd: gitRoot, timeout: 30_000 });
            const nodeBinDir = path.dirname(process.execPath);
            const buildEnv = {
              ...process.env,
              PATH: `${nodeBinDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
            };
            const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
            const nodeModulesExists = fs.existsSync(path.join(gitRoot, 'node_modules'));
            let manifestChanged = true;
            if (nodeModulesExists && /^[0-9a-f]{40}$/i.test(previousCommit) && previousCommit !== targetCommit) {
              const { stdout: manifestDiff } = await execFileAsync(
                'git',
                ['diff', '--name-only', previousCommit, targetCommit, '--', 'package.json', 'package-lock.json'],
                { cwd: gitRoot, timeout: 10_000 },
              );
              manifestChanged = manifestDiff.split(/\r?\n/).some((line) => line.trim().length > 0);
            }
            if (!nodeModulesExists || manifestChanged) {
              this.status.current_step = 'installing_hub_dependencies';
              this.pushLog('Installing Hub dependencies via npm ci (--include=dev --no-audit --no-fund)...');
              await execFileAsync(npmBin, ['ci', '--include=dev', '--no-audit', '--no-fund'], {
                cwd: gitRoot,
                env: buildEnv,
                timeout: 300_000,
              });
              this.pushLog('Hub dependencies synchronized via npm ci.');
            }
            this.status.current_step = 'building_hub';
            await execFileAsync(npmBin, ['run', 'build'], {
              cwd: gitRoot,
              env: buildEnv,
              timeout: 120_000,
            });
            hubSuccessMessage = `Hub updated and built for ${targetTag}.`;
          } else {
            this.status.current_step = 'installing_hub_package';
            const hostPlatform: UpgradeTargetPlatform =
              process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
            const hostArch: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64';
            const archive = await this.resolveDeployArchiveForAgentUpgrade(
              plan,
              targetTag,
              hostPlatform,
              hostArch,
              new Map(),
            );
            const targetVersion = plan.target_version ?? normalizeSemver(targetTag);
            const { previousDir } = await installArchiveIntoPackageRoot({
              cachedPath: archive.cachedPath,
              targetDir: hubTarget.rootDir,
              expectedVersion: targetVersion,
              expectedSha256: archive.expectedSha256,
            });
            this.pushLog(
              `Installed verified ${targetTag} package archive into ${hubTarget.rootDir}` +
                (previousDir ? ` (previous version retained at ${previousDir})` : ''),
            );
            hubSuccessMessage = `Hub runtime package updated to ${targetTag} at ${hubTarget.rootDir}.`;
          }

          this.status.hub_result = {
            status: 'succeeded',
            message: hubSuccessMessage + (opts.restartHubServices
              ? getHubRestartCommand()
                ? ' Scheduling service restart...'
                : ' Automatic restart is unsupported on this platform; restart manually.'
              : ''),
            backup_dir: backup.backupDir,
          };
          this.pushLog(this.status.hub_result.message);

          if (opts.restartHubServices) {
            const restart = getHubRestartCommand();
            if (restart) {
              this.status.current_step = 'restarting_hub_services';
              const child = spawn(restart.command, restart.args, { detached: true, stdio: 'ignore' });
              child.unref();
            } else {
              this.pushLog(`Hub service restart is unsupported on '${process.platform}'; restart manually.`);
            }
          }
        }
      }

      this.status.state = hadFailure ? 'failed' : 'succeeded';
      this.status.current_step = hadFailure ? 'completed_with_errors' : 'completed';
      this.status.finished_at = new Date().toISOString();
    } catch (err) {
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400);
      this.status.state = 'failed';
      this.status.error = msg;
      this.status.current_step = 'failed';
      this.status.finished_at = new Date().toISOString();
      if (this.status.hub_result && this.status.hub_result.status === 'running') {
        this.status.hub_result.status = 'failed';
        this.status.hub_result.message = msg;
      }
      this.pushLog(`Upgrade job failed: ${msg}`);
    } finally {
      if (tempArtifactDir) {
        await fsp.rm(tempArtifactDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
