/**
 * GitHub Latest Release Checker & Dynamic Online-Node Manual Upgrade Engine.
 *
 * Security & operational guarantees:
 * - Zero hardcoded hostnames, IPs, or SSH accounts — targets are discovered dynamically
 *   from ~/.kestreldock/nodes.yaml + ~/.kestreldock/deployment-profiles.yaml + live /health probes.
 * - Strictly non-shell subprocess execution (`execFile`) for artifact verification, push-release,
 *   git fetch/checkout, and build steps.
 * - Validates GitHub repo slug, release tag format, and HTTPS GitHub asset download origins.
 * - Single-flight concurrency lock + explicit `confirm: true` guard + pre-upgrade Hub backup.
 * - Development-only nodes (e.g. mac-m5 / purpose=development / deploy_enabled=false) remain excluded.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { redactSensitiveText } from './secret-hygiene.js';
import type { NodeProbeResult } from './node-federation.js';
import type { ComputeNodeConfig } from './types.js';
import { KESTRELDOCK_VERSION } from './version.js';

const execFileAsync = promisify(execFile);

const DEFAULT_GITHUB_REPO = 'ShawnZhang82/KestrelDock';
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RELEASE_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const RELEASE_CACHE_TTL_MS = 5 * 60_000;
const ASSET_DOWNLOAD_TIMEOUT_MS = 60_000;

function normalizeAssetPlatform(raw: string | null | undefined): 'linux' | 'macos' | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'linux') return 'linux';
  if (v === 'macos' || v === 'darwin') return 'macos';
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
}

export interface UpgradePlanPreview {
  generated_at: string;
  scope: 'nodes' | 'hub' | 'all';
  target_tag: string | null;
  target_version: string | null;
  current_hub_version: string;
  hub_update_needed: boolean;
  release: GitHubReleaseCheckResult;
  nodes: UpgradeNodePlanEntry[];
  eligible_node_count: number;
  skipped_node_count: number;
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
} = {}): Promise<GitHubReleaseCheckResult> {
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

    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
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
    if (!latestTag || !RELEASE_TAG_RE.test(latestTag)) {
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
        error: 'Latest GitHub release tag is missing or invalid',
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

export function buildOnlineUpgradePlan(params: {
  scope: 'nodes' | 'hub' | 'all';
  targetTag?: string | null;
  targetNodes?: string[];
  force?: boolean;
  release: GitHubReleaseCheckResult;
  registeredNodes: ComputeNodeConfig[];
  probes: NodeProbeResult[];
  nodesFilePath: string;
}): UpgradePlanPreview {
  const targetTag = params.targetTag?.trim() || params.release.latest_tag || `v${KESTRELDOCK_VERSION}`;
  const targetVersion = normalizeSemver(targetTag);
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
    const currentCommit = (probe?.info as unknown as { git_commit?: string | null } | undefined)?.git_commit ?? null;
    const nodePlatform = profile?.platform?.os ?? null;
    const nodeArch = profile?.platform?.architecture ?? null;

    const push = (action: 'upgrade' | 'skip', reasonCode: string, reason: string) => {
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
      });
    };

    if (filterSet && !filterSet.has(node.id)) {
      push('skip', 'filtered_out', 'Not in requested target_nodes filter.');
      continue;
    }
    if (!node.enabled) {
      push('skip', 'node_disabled', 'Node is disabled in nodes.yaml.');
      continue;
    }
    if (node.readonly_only) {
      push('skip', 'node_readonly', 'Node is marked readonly_only.');
      continue;
    }
    if (!profile) {
      push('skip', 'profile_missing', 'No deployment profile configured in deployment-profiles.yaml.');
      continue;
    }
    if (profile.purpose === 'development' || profile.deploy_enabled !== true) {
      push('skip', 'deployment_disabled', `Protected node (purpose=${profile.purpose ?? 'unknown'}, deploy_enabled=${String(profile.deploy_enabled)}).`);
      continue;
    }
    if (!node.deployment_transport || node.deployment_transport.provider !== 'ssh') {
      push('skip', 'transport_missing', 'No SSH deployment_transport configured in nodes.yaml.');
      continue;
    }
    if (!online) {
      push('skip', 'node_offline', `Node is currently offline (${probe?.error ?? 'unreachable'}).`);
      continue;
    }
    if (!params.force && currentVersion && compareSemver(targetVersion, currentVersion) <= 0) {
      push('skip', 'already_up_to_date', `Already on v${currentVersion} (>= v${targetVersion}).`);
      continue;
    }
    push('upgrade', 'eligible_online_node', `Online and eligible for upgrade (${currentVersion ?? 'unknown'} -> ${targetVersion}).`);
  }

  return {
    generated_at: new Date().toISOString(),
    scope: params.scope,
    target_tag: targetTag,
    target_version: targetVersion,
    current_hub_version: currentHubVersion,
    hub_update_needed: hubUpdateNeeded,
    release: params.release,
    nodes,
    eligible_node_count: nodes.filter((n) => n.action === 'upgrade').length,
    skipped_node_count: nodes.filter((n) => n.action === 'skip').length,
  };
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
      nodesFilePath: string;
      userDataDir: string;
      listRegisteredNodes: () => ComputeNodeConfig[];
      probeAllNodes: (opts: { forceRefresh: boolean; enabledOnly: boolean }) => Promise<NodeProbeResult[]>;
      createBackup: (outputDir: string) => Promise<{ backupDir: string }>;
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
    targetNodes?: string[];
    force?: boolean;
    forceRefresh?: boolean;
  } = {}): Promise<UpgradePlanPreview> {
    if (options.targetTag && !RELEASE_TAG_RE.test(options.targetTag.trim())) {
      throw new Error(`Invalid target release tag '${options.targetTag}' (expected vX.Y.Z)`);
    }
    const [release, probes] = await Promise.all([
      this.checkLatestRelease({ forceRefresh: options.forceRefresh !== false }),
      this.deps.probeAllNodes({ forceRefresh: true, enabledOnly: false }),
    ]);
    return buildOnlineUpgradePlan({
      scope: options.scope ?? 'all',
      targetTag: options.targetTag ?? release.latest_tag,
      targetNodes: options.targetNodes,
      force: options.force === true,
      release,
      registeredNodes: this.deps.listRegisteredNodes(),
      probes,
      nodesFilePath: this.deps.nodesFilePath,
    });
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
    targetNodes?: string[];
    force?: boolean;
    confirm?: boolean;
    restartHubServices?: boolean;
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
        targetNodes: options.targetNodes,
        force: options.force,
        forceRefresh: true,
      });
      const scope = plan.scope;
      const targetTag = plan.target_tag;
      if (!targetTag || !RELEASE_TAG_RE.test(targetTag)) {
        throw new Error(`Cannot start upgrade: invalid target release tag '${String(targetTag)}'`);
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

      void this.runUpgradeJob(plan, {
        force: options.force === true,
        restartHubServices: options.restartHubServices !== false,
      });
      return this.getStatus();
    } finally {
      this.starting = false;
    }
  }

  private async downloadReleaseAsset(url: string, destPath: string): Promise<void> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
      throw new Error(`Blocked untrusted release download URL: ${parsed.origin}`);
    }
    const fetchFn = this.deps.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASSET_DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetchFn(parsed.toString(), {
        headers: { 'User-Agent': `KestrelDock/${KESTRELDOCK_VERSION}` },
        signal: controller.signal,
      });
      if (res.url) {
        const finalUrl = new URL(res.url);
        if (finalUrl.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(finalUrl.hostname)) {
          throw new Error(`Blocked untrusted redirect destination: ${finalUrl.origin}`);
        }
      }
      if (!res.ok) throw new Error(`Failed to download ${path.basename(destPath)} (HTTP ${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(destPath, buf, { mode: 0o600 });
    } finally {
      clearTimeout(timer);
    }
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
    opts: { force: boolean; restartHubServices: boolean },
  ): Promise<void> {
    const scope = plan.scope;
    const targetTag = plan.target_tag!;
    let tempArtifactDir: string | null = null;
    let hadFailure = false;

    try {
      const eligibleNodes = plan.nodes.filter((n) => n.action === 'upgrade');
      if ((scope === 'nodes' || scope === 'all') && eligibleNodes.length > 0) {
        this.status.current_step = 'preparing_release_artifact';
        tempArtifactDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-upgrade-'));
        await fsp.chmod(tempArtifactDir, 0o700).catch(() => {});

        const artifactCache = new Map<string, { artifactPath: string; manifestPath: string }>();
        const profilesPath = path.join(path.dirname(this.deps.nodesFilePath), 'deployment-profiles.yaml');
        for (const node of eligibleNodes) {
          const entry = this.status.node_results.find((r) => r.node_id === node.node_id);
          if (entry) {
            entry.status = 'running';
            entry.started_at = new Date().toISOString();
            entry.message = `Deploying ${targetTag}...`;
          }
          this.status.current_step = `upgrading_node:${node.node_id}`;
          this.pushLog(`Pushing ${targetTag} to online node '${node.node_id}'...`);
          try {
            const nodePlatform = normalizeAssetPlatform(node.platform) ?? 'linux';
            const nodeArch = normalizeAssetArch(node.arch) ?? 'x64';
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

      if (scope === 'hub' || scope === 'all') {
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

          this.status.current_step = 'updating_hub_source';
          await execFileAsync('git', ['fetch', '--tags', 'origin'], { cwd: this.deps.projectRoot, timeout: 60_000 });
          const { stdout: dirty } = await execFileAsync('git', ['status', '--porcelain'], { cwd: this.deps.projectRoot });
          if (dirty.trim()) {
            throw new Error('Refusing Hub git upgrade while working tree has uncommitted changes');
          }
          await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: this.deps.projectRoot, timeout: 60_000 });
          this.status.current_step = 'building_hub';
          const nodeBinDir = path.dirname(process.execPath);
          const buildEnv = {
            ...process.env,
            PATH: `${nodeBinDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          };
          const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
          await execFileAsync(npmBin, ['run', 'build'], {
            cwd: this.deps.projectRoot,
            env: buildEnv,
            timeout: 120_000,
          });

          this.status.hub_result = {
            status: 'succeeded',
            message: `Hub updated and built for ${targetTag}.` + (opts.restartHubServices ? ' Scheduling service restart...' : ''),
            backup_dir: backup.backupDir,
          };
          this.pushLog(this.status.hub_result.message);

          if (opts.restartHubServices && process.platform === 'linux') {
            this.status.current_step = 'restarting_hub_services';
            const child = spawn(
              'sh',
              ['-c', 'sleep 2 && systemctl --user restart kdk-serve.service kdk-web.service'],
              { detached: true, stdio: 'ignore' },
            );
            child.unref();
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
