import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { promisify } from 'node:util';
import { pruneManagedReleases } from '../core/agent-deployment-handler.js';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import {
  assertSafeOpsHubUrl,
  loadOpsHubConfig,
  resolveOpsHubToken,
  type OpsHubConfig,
} from '../core/ops-hub-config.js';
import { readReleasePointer, stagePendingRelease } from '../core/release-pointer.js';
import {
  checkLatestGitHubRelease,
  compareSemver,
  fetchAllowedReleaseAsset,
  filterUpgradeDirtyStatus,
  getHubRestartCommand,
  installArchiveIntoPackageRoot,
  normalizeSemver,
  parseSha256SumsForAsset,
  prunePreviousHubPackageDirs,
  pruneReleaseCache,
  resolveGitHubRepoSlug,
  resolveHubSelfUpdateTarget,
  resolveRuntimePackageRoot,
  stageVerifiedPackageDir,
  verifyAndCacheReleaseTarball,
  type GitHubReleaseCheckResult,
  type ReleaseAssetInfo,
  type UpgradeJobStatus,
  type UpgradeTargetPlatform,
} from '../core/release-updater.js';
import { redactSensitiveText, registerSecretForRedaction } from '../core/secret-hygiene.js';
import { KESTRELDOCK_VERSION } from '../core/version.js';

const execFileAsync = promisify(execFile);

export type NodeUpdateRole = 'hub' | 'member' | 'standalone';
export type UpdateSourceChoice = 'hub' | 'github';
export type UpdateSourceOption = 'auto' | UpdateSourceChoice;
export type UpdateScopeOption = 'self' | 'hub' | 'nodes' | 'all';

export interface NodeUpdateIdentity {
  nodeId: string;
  role: NodeUpdateRole;
  isHubControlNode: boolean;
  recommendedSource: UpdateSourceChoice;
  hubConfig: OpsHubConfig | null;
  hubConfigError: string | null;
  currentVersion: string;
  runtimeTarget: {
    mode: 'git' | 'archive' | 'pointer';
    rootDir: string;
    installRoot?: string;
  };
  platform: UpgradeTargetPlatform;
  arch: 'x64' | 'arm64';
}

export interface KdkUpdateOptions {
  source?: UpdateSourceOption;
  scope?: UpdateScopeOption;
  targetTag?: string;
  targetNodes?: string[];
  repo?: string;
  hubUrl?: string;
  hubToken?: string;
  checkOnly?: boolean;
  force?: boolean;
  restartServices?: boolean;
  yes?: boolean;
  json?: boolean;
  /** Test / programmatic injection hooks */
  fetchImpl?: typeof globalThis.fetch;
  runtimeRoot?: string;
  currentVersion?: string;
  promptImpl?: (question: string) => Promise<string>;
  logImpl?: (line: string) => void;
  isInteractive?: boolean;
  pollIntervalMs?: number;
}

export interface KdkUpdateResult {
  ok: boolean;
  action: 'check' | 'up_to_date' | 'updated' | 'cancelled' | 'failed';
  identity: {
    nodeId: string;
    role: NodeUpdateRole;
    recommendedSource: UpdateSourceChoice;
    hubUrl: string | null;
    runtimeMode: 'git' | 'archive' | 'pointer';
    runtimeRoot: string;
  };
  source: UpdateSourceChoice;
  scope: UpdateScopeOption;
  currentVersion: string;
  targetVersion: string | null;
  targetTag: string | null;
  updateAvailable: boolean;
  message: string;
  backupDir?: string | null;
  restarted?: boolean;
  hubJob?: UpgradeJobStatus | null;
  plan?: Record<string, unknown> | null;
}

const RELEASE_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/;

function detectHostPlatformAndArch(): { platform: UpgradeTargetPlatform; arch: 'x64' | 'arm64' } {
  const platform: UpgradeTargetPlatform =
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
  const arch: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64';
  return { platform, arch };
}

/**
 * Inspects local federation role, `ops-hub.yaml`, and runtime install layout to
 * classify this machine as `hub`, `member` (Hub-managed), or `standalone`.
 */
export function detectNodeUpdateIdentity(
  dispatcher: KestrelDockDispatcher,
  options: { runtimeRoot?: string; currentVersion?: string } = {},
): NodeUpdateIdentity {
  const nodeId = dispatcher.nodeFederation.localNodeId;
  const isHubControlNode = dispatcher.isHubControlNode();
  let hubConfig: OpsHubConfig | null = null;
  let hubConfigError: string | null = null;
  try {
    hubConfig = loadOpsHubConfig(dispatcher.config.paths.userDataDir);
  } catch (err) {
    hubConfigError = err instanceof Error ? err.message : String(err);
  }

  let role: NodeUpdateRole;
  let recommendedSource: UpdateSourceChoice;
  if (isHubControlNode) {
    role = 'hub';
    recommendedSource = 'github';
  } else if (hubConfig) {
    role = 'member';
    recommendedSource = 'hub';
  } else {
    role = 'standalone';
    recommendedSource = 'github';
  }

  const runtimeRoot = options.runtimeRoot ?? resolveRuntimePackageRoot();
  const runtimeTarget = resolveHubSelfUpdateTarget(runtimeRoot);
  const { platform, arch } = detectHostPlatformAndArch();

  return {
    nodeId,
    role,
    isHubControlNode,
    recommendedSource,
    hubConfig,
    hubConfigError,
    currentVersion: options.currentVersion ?? KESTRELDOCK_VERSION,
    runtimeTarget,
    platform,
    arch,
  };
}

export function normalizeUpdateSourceOption(raw?: string): UpdateSourceOption {
  const v = (raw ?? 'auto').trim().toLowerCase();
  if (!v || v === 'auto') return 'auto';
  if (v === 'hub') return 'hub';
  if (v === 'github' || v === 'gh' || v === 'direct') return 'github';
  throw new Error(`Invalid --source '${raw}'. Expected one of: auto, hub, github.`);
}

export function normalizeUpdateScopeOption(raw?: string): UpdateScopeOption {
  const v = (raw ?? 'self').trim().toLowerCase();
  if (!v || v === 'self') return 'self';
  if (v === 'hub' || v === 'nodes' || v === 'all') return v;
  throw new Error(`Invalid --scope '${raw}'. Expected one of: self, hub, nodes, all.`);
}

export function selectReleaseTarballAsset(
  assets: readonly ReleaseAssetInfo[],
  platform: UpgradeTargetPlatform,
  arch: 'x64' | 'arm64',
): ReleaseAssetInfo | null {
  const archives = assets.filter((a) => a.kind === 'deploy_archive');
  const exact = archives.find((a) => a.platform === platform && a.arch === arch);
  if (exact) return exact;
  const platformOnly = archives.find((a) => a.platform === platform && (!a.arch || a.arch === 'any'));
  if (platformOnly) return platformOnly;
  const universalArchive = archives.find(
    (a) => (!a.platform || a.platform === 'any') && (!a.arch || a.arch === 'any'),
  );
  if (universalArchive) return universalArchive;
  const npmTarball = assets.find((a) => a.kind === 'npm_tarball');
  if (npmTarball) return npmTarball;
  return archives[0] ?? null;
}

function formatRoleLabel(role: NodeUpdateRole): string {
  if (role === 'hub') return 'Hub 控制节点 (hub)';
  if (role === 'member') return 'Hub 纳管成员节点 (member)';
  return '独立单机节点 (standalone)';
}

function createInteractivePrompter(): {
  ask: (question: string) => Promise<string>;
  close: () => void;
} {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask: async (question: string) => {
      try {
        return (await rl.question(question)).trim();
      } catch {
        return '';
      }
    },
    close: () => rl.close(),
  };
}

/**
 * Resolves the effective update source (`hub` vs `github`), letting interactive
 * TTY users manually choose or confirm when `--source` is omitted/auto.
 */
export async function resolveUpdateSource(
  identity: NodeUpdateIdentity,
  options: KdkUpdateOptions,
  ask: ((q: string) => Promise<string>) | null,
  log: (line: string) => void,
): Promise<UpdateSourceChoice> {
  const requested = options.source ?? 'auto';
  if (requested === 'hub') return 'hub';
  if (requested === 'github') return 'github';

  const hasHubConnection = Boolean(options.hubUrl?.trim() || identity.hubConfig);
  const canPrompt = Boolean(ask && !options.yes && !options.json && !options.checkOnly);
  if (!canPrompt) {
    return identity.recommendedSource;
  }

  log('');
  log(`节点身份识别: ${formatRoleLabel(identity.role)} · node=${identity.nodeId} · 当前版本 v${identity.currentVersion}`);
  if (identity.hubConfig) {
    log(`已检测到 Hub 连接配置: ${identity.hubConfig.hub_url} (${identity.hubConfig.hub_node_id})`);
  } else if (identity.hubConfigError) {
    log(`提示: ops-hub.yaml 配置异常 (${identity.hubConfigError})`);
  }
  log('');
  log('请选择升级来源（回车使用推荐选项）:');
  if (identity.recommendedSource === 'hub') {
    log(`  [1] 从 Hub 托管升级 (推荐 — 经由 ${options.hubUrl || identity.hubConfig?.hub_url || 'Hub'} 缓存分发与校验)`);
    log(`  [2] 直接从 GitHub 仓库获取升级 (${resolveGitHubRepoSlug(options.repo)})`);
    const ans = (await ask!('选择 [1/2] (默认 1): ')).toLowerCase();
    if (ans === '2' || ans === 'github' || ans === 'gh') return 'github';
    return 'hub';
  }

  log(`  [1] 直接从 GitHub 仓库获取升级 (推荐 — ${resolveGitHubRepoSlug(options.repo)})`);
  log(
    hasHubConnection
      ? `  [2] 从 Hub 托管升级 (${options.hubUrl || identity.hubConfig?.hub_url})`
      : '  [2] 从 Hub 托管升级 (需通过 ops-hub.yaml 或 --hub-url/--hub-token 指定 Hub)',
  );
  const ans = (await ask!('选择 [1/2] (默认 1): ')).toLowerCase();
  if (ans === '2' || ans === 'hub') return 'hub';
  return 'github';
}

function hasInstalledBackgroundService(platform: NodeJS.Platform = process.platform, homeDir = os.homedir()): boolean {
  if (platform === 'linux') {
    return (
      fs.existsSync(path.join(homeDir, '.config', 'systemd', 'user', 'kdk-serve.service')) ||
      fs.existsSync(path.join(homeDir, '.config', 'systemd', 'user', 'kdk-web.service'))
    );
  }
  if (platform === 'darwin') {
    return fs.existsSync(path.join(homeDir, 'Library', 'LaunchAgents', 'com.kestreldock.serve.plist'));
  }
  return false;
}

function resolveHubEndpointAndToken(
  identity: NodeUpdateIdentity,
  options: KdkUpdateOptions,
): { hubUrl: string; token: string } {
  const explicitUrl = options.hubUrl?.trim();
  const explicitToken = options.hubToken?.trim();
  if (explicitToken) {
    registerSecretForRedaction(explicitToken);
  }
  if (explicitUrl) {
    const parsed = assertSafeOpsHubUrl(explicitUrl);
    const token = explicitToken || (identity.hubConfig ? resolveOpsHubToken(identity.hubConfig) : '');
    if (!token) {
      throw new Error('Hub token is required when using --hub-url (pass --hub-token or configure ops-hub.yaml).');
    }
    return { hubUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`, token };
  }
  if (identity.hubConfigError) {
    throw new Error(`Cannot read Hub configuration (ops-hub.yaml): ${identity.hubConfigError}`);
  }
  if (!identity.hubConfig) {
    throw new Error(
      'No Hub connection configured on this node (missing ~/.kestreldock/ops-hub.yaml). ' +
      'Use `--source github` to upgrade directly from GitHub, or pass `--hub-url <url> --hub-token <token>`.',
    );
  }
  const parsed = assertSafeOpsHubUrl(identity.hubConfig.hub_url);
  const token = explicitToken || resolveOpsHubToken(identity.hubConfig);
  return { hubUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`, token };
}

async function callHubUpgradeApi(params: {
  hubUrl: string;
  token: string;
  method: 'GET' | 'POST';
  pathname: string;
  body?: Record<string, unknown>;
  fetchImpl: typeof globalThis.fetch;
}): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const base = new URL(params.hubUrl);
  const target = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${params.pathname}`);
  if (target.origin !== base.origin) {
    throw new Error('Hub API target origin mismatch');
  }
  const res = await params.fetchImpl(target.toString(), {
    method: params.method,
    headers: {
      Authorization: `Bearer ${params.token}`,
      Accept: 'application/json',
      ...(params.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(params.body ? { body: JSON.stringify(params.body) } : {}),
    signal: AbortSignal.timeout(params.method === 'GET' ? 15_000 : 90_000),
    redirect: 'manual',
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Hub upgrade API returned unexpected redirect HTTP ${res.status}`);
  }
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { code: 'invalid_json', message: text.slice(0, 300) || `HTTP ${res.status}` } };
  }
  const json = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : { data: parsed };
  return { statusCode: res.status, json };
}

async function runUpdateViaHub(
  identity: NodeUpdateIdentity,
  options: KdkUpdateOptions,
  ask: ((q: string) => Promise<string>) | null,
  log: (line: string) => void,
): Promise<KdkUpdateResult> {
  if (identity.role === 'hub' && !options.hubUrl?.trim()) {
    throw new Error(
      'This machine is the Hub control node itself. Use `--source github` (default for Hub) to update from GitHub, ' +
      'or add `--scope all` / `--scope nodes` to orchestrate fleet upgrades from this Hub.',
    );
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { hubUrl, token } = resolveHubEndpointAndToken(identity, options);
  const targetNodes = options.targetNodes?.length ? options.targetNodes : [identity.nodeId];
  const scope: UpdateScopeOption = options.scope && options.scope !== 'self' ? options.scope : 'nodes';
  const apiScope = scope === 'nodes' || scope === 'hub' || scope === 'all' ? scope : 'nodes';

  const baseIdentity = {
    nodeId: identity.nodeId,
    role: identity.role,
    recommendedSource: identity.recommendedSource,
    hubUrl,
    runtimeMode: identity.runtimeTarget.mode,
    runtimeRoot: identity.runtimeTarget.rootDir,
  };

  log(`正在向 Hub (${hubUrl}) 查询升级计划 (target_nodes=${targetNodes.join(',')})...`);
  const previewRes = await callHubUpgradeApi({
    hubUrl,
    token,
    method: 'POST',
    pathname: '/api/system/upgrade',
    body: {
      scope: apiScope,
      target_nodes: targetNodes,
      ...(options.targetTag ? { target_tag: options.targetTag } : {}),
      ...(options.force ? { force: true } : {}),
      dry_run: true,
    },
    fetchImpl,
  });

  if (previewRes.statusCode >= 400) {
    const errObj = previewRes.json['error'] as { message?: string } | undefined;
    throw new Error(errObj?.message || `Hub dry-run upgrade failed (HTTP ${previewRes.statusCode})`);
  }

  const plan = (previewRes.json['plan'] ?? {}) as Record<string, unknown>;
  const release = (plan['release'] ?? {}) as Record<string, unknown>;
  if (typeof release['error'] === 'string' && release['error']) {
    throw new Error(`Hub cannot resolve release: ${release['error']}`);
  }
  const latestTag = typeof release['latest_tag'] === 'string' ? release['latest_tag'] : null;
  const latestVersion = typeof release['latest_version'] === 'string'
    ? release['latest_version']
    : (latestTag ? normalizeSemver(latestTag) : null);
  const nodeEntries = Array.isArray(plan['nodes']) ? (plan['nodes'] as Array<Record<string, unknown>>) : [];
  const selfEntry = nodeEntries.find((n) => n['node_id'] === identity.nodeId) ?? nodeEntries[0];
  const eligibleCount = Number(plan['eligible_node_count'] ?? 0);
  const updateAvailable = latestVersion
    ? compareSemver(latestVersion, identity.currentVersion) > 0 || eligibleCount > 0
    : eligibleCount > 0;
  const artifactSource = typeof plan['artifact_source'] === 'string' ? plan['artifact_source'] : 'hub_cache';

  if (options.checkOnly) {
    return {
      ok: true,
      action: 'check',
      identity: baseIdentity,
      source: 'hub',
      scope,
      currentVersion: identity.currentVersion,
      targetVersion: latestVersion,
      targetTag: latestTag,
      updateAvailable,
      message: updateAvailable
        ? `Hub 发现可升级版本 ${latestTag ?? latestVersion ?? ''}（分发渠道: ${artifactSource}，节点状态: ${String(selfEntry?.['reason'] ?? 'ready')}）`
        : `当前节点 v${identity.currentVersion} 已与 Hub 目标版本 ${latestTag ?? ''} 一致，无需升级。`,
      plan,
    };
  }

  if (!options.force && eligibleCount === 0) {
    const reason = typeof selfEntry?.['reason'] === 'string' ? selfEntry['reason'] : 'Already up to date';
    return {
      ok: true,
      action: 'up_to_date',
      identity: baseIdentity,
      source: 'hub',
      scope,
      currentVersion: identity.currentVersion,
      targetVersion: latestVersion,
      targetTag: latestTag,
      updateAvailable: false,
      message: `节点 ${identity.nodeId} 当前为 v${identity.currentVersion}，Hub 判定无需升级（${reason}）。使用 --force 可强制重装。`,
      plan,
    };
  }

  if (ask && !options.yes && !options.json) {
    const confirmAns = (
      await ask(`确认通过 Hub (${hubUrl}, ${artifactSource}) 将节点 ${targetNodes.join(',')} 升级到 ${latestTag ?? latestVersion ?? 'latest'}？[Y/n]: `)
    ).toLowerCase();
    if (confirmAns === 'n' || confirmAns === 'no') {
      return {
        ok: true,
        action: 'cancelled',
        identity: baseIdentity,
        source: 'hub',
        scope,
        currentVersion: identity.currentVersion,
        targetVersion: latestVersion,
        targetTag: latestTag,
        updateAvailable,
        message: '已取消升级。',
        plan,
      };
    }
  }

  log(`正在向 Hub 提交托管升级任务 (${latestTag ?? 'latest'})...`);
  const startRes = await callHubUpgradeApi({
    hubUrl,
    token,
    method: 'POST',
    pathname: '/api/system/upgrade',
    body: {
      scope: apiScope,
      target_nodes: targetNodes,
      ...(options.targetTag ? { target_tag: options.targetTag } : {}),
      ...(options.force ? { force: true } : {}),
      dry_run: false,
      confirm: true,
      restart_hub_services: apiScope === 'hub' || apiScope === 'all' ? options.restartServices !== false : false,
    },
    fetchImpl,
  });

  if (startRes.statusCode >= 400) {
    const errObj = startRes.json['error'] as { message?: string } | undefined;
    throw new Error(errObj?.message || `Hub failed to start upgrade job (HTTP ${startRes.statusCode})`);
  }

  let job = (startRes.json['job'] ?? null) as UpgradeJobStatus | null;
  const jobId = job?.job_id ?? null;
  let seenLogs = 0;
  const pollMs = Math.max(50, options.pollIntervalMs ?? 2000);
  const deadline = Date.now() + 10 * 60_000;

  while (job && job.state === 'running' && jobId && Date.now() < deadline) {
    if (Array.isArray(job.logs) && job.logs.length > seenLogs) {
      for (const line of job.logs.slice(seenLogs)) log(`  [hub] ${line}`);
      seenLogs = job.logs.length;
    }
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      const statusRes = await callHubUpgradeApi({
        hubUrl,
        token,
        method: 'GET',
        pathname: `/api/system/upgrade/status?job_id=${encodeURIComponent(jobId)}`,
        fetchImpl,
      });
      if (statusRes.statusCode === 200 && statusRes.json['job']) {
        job = statusRes.json['job'] as UpgradeJobStatus;
      }
    } catch {
      // Transient poll failure while node or hub restarts; keep waiting until deadline
    }
  }

  if (job && Array.isArray(job.logs) && job.logs.length > seenLogs) {
    for (const line of job.logs.slice(seenLogs)) log(`  [hub] ${line}`);
  }

  const succeeded = job?.state === 'succeeded';
  return {
    ok: succeeded,
    action: succeeded ? 'updated' : 'failed',
    identity: baseIdentity,
    source: 'hub',
    scope,
    currentVersion: identity.currentVersion,
    targetVersion: job?.target_tag ? normalizeSemver(job.target_tag) : latestVersion,
    targetTag: job?.target_tag ?? latestTag,
    updateAvailable,
    message: succeeded
      ? `已通过 Hub 完成升级：${job?.target_tag ?? latestTag ?? ''}（job=${jobId}）。`
      : `Hub 升级未完成（state=${job?.state ?? 'unknown'}，error=${job?.error ?? 'timeout'}）。`,
    hubJob: job,
    plan,
  };
}

async function resolveVerifiedGitHubArchive(params: {
  release: GitHubReleaseCheckResult;
  platform: UpgradeTargetPlatform;
  arch: 'x64' | 'arm64';
  cacheRootDir: string;
  fetchImpl: typeof globalThis.fetch;
}): Promise<{ cachedPath: string; sha256: string; assetName: string; fromCache: boolean }> {
  const { release, platform, arch, cacheRootDir, fetchImpl } = params;
  const targetTag = release.latest_tag!;
  const targetVersion = release.latest_version!;

  const tarball = selectReleaseTarballAsset(release.assets, platform, arch);
  if (!tarball) {
    throw new Error(`Release ${targetTag} has no compatible tarball asset for ${platform}/${arch}.`);
  }
  const checksumAsset = release.assets.find((a) => a.kind === 'checksum');
  if (!checksumAsset) {
    throw new Error(`Release ${targetTag} is missing SHA256SUMS; refusing unverified download.`);
  }

  const checksumBuf = await fetchAllowedReleaseAsset(fetchImpl, checksumAsset.download_url, {
    maxBytes: 1024 * 1024,
  });
  const expectedSha256 = parseSha256SumsForAsset(checksumBuf.toString('utf8'), tarball.name);
  if (!expectedSha256) {
    throw new Error(`SHA256SUMS for ${targetTag} does not contain an entry for '${tarball.name}'.`);
  }

  const cached = await verifyAndCacheReleaseTarball({
    spec: {
      releaseId: `${targetTag}-${expectedSha256.slice(0, 12)}`,
      targetTag,
      targetVersion,
      tarballName: tarball.name,
      tarballUrl: tarball.download_url,
      expectedSha256,
    },
    cacheRootDir,
    fetchImpl,
  });
  await pruneReleaseCache(cacheRootDir, [targetTag], 3).catch(() => {});
  return { ...cached, assetName: tarball.name };
}

async function applyGitSelfUpdate(params: {
  gitRoot: string;
  targetTag: string;
  targetVersion: string;
  log: (line: string) => void;
}): Promise<{ commit: string }> {
  const { gitRoot, targetTag, targetVersion, log } = params;
  const { stdout: dirty } = await execFileAsync('git', ['status', '--porcelain'], { cwd: gitRoot });
  const dirtyLines = filterUpgradeDirtyStatus(dirty);
  if (dirtyLines.length > 0) {
    throw new Error(`Refusing git update while working tree has uncommitted changes: ${dirtyLines.slice(0, 5).join(', ')}`);
  }

  log(`正在从 git origin 拉取标签 ${targetTag}...`);
  await execFileAsync('git', ['fetch', '--tags', '--force', 'origin', `refs/tags/${targetTag}:refs/tags/${targetTag}`], {
    cwd: gitRoot,
    timeout: 60_000,
  });
  const { stdout: targetCommitOut } = await execFileAsync('git', ['rev-list', '-n', '1', targetTag], {
    cwd: gitRoot,
    timeout: 10_000,
  });
  const targetCommit = targetCommitOut.trim();
  if (!/^[0-9a-f]{40}$/i.test(targetCommit)) {
    throw new Error(`Could not resolve commit SHA for tag '${targetTag}'`);
  }

  const { stdout: prevHeadOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: gitRoot, timeout: 10_000 });
  const previousCommit = prevHeadOut.trim();
  const buildInfoPath = path.join(gitRoot, 'build-info.json');
  const previousBuildInfo = fs.existsSync(buildInfoPath) ? await fsp.readFile(buildInfoPath, 'utf8') : null;

  try {
    await execFileAsync('git', ['checkout', '--detach', targetCommit], { cwd: gitRoot, timeout: 30_000 });
    const nodeBinDir = path.dirname(process.execPath);
    const buildEnv = { ...process.env, PATH: `${nodeBinDir}${path.delimiter}${process.env['PATH'] ?? ''}` };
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
      log('正在同步依赖 (npm ci --include=dev)...');
      await execFileAsync(npmBin, ['ci', '--include=dev', '--no-audit', '--no-fund'], {
        cwd: gitRoot,
        env: buildEnv,
        timeout: 300_000,
      });
    }
    log('正在构建新版本 (npm run build)...');
    await execFileAsync(npmBin, ['run', 'build'], { cwd: gitRoot, env: buildEnv, timeout: 180_000 });

    const tmpInfo = `${buildInfoPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fsp.writeFile(
      tmpInfo,
      JSON.stringify({ schemaVersion: 1, package: 'kestreldock', version: targetVersion, gitCommit: targetCommit }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    await fsp.rename(tmpInfo, buildInfoPath);
    return { commit: targetCommit };
  } catch (err) {
    log('构建失败，正在自动回滚 git 检出至升级前提交...');
    await execFileAsync('git', ['checkout', '--detach', previousCommit], { cwd: gitRoot, timeout: 30_000 }).catch(() => {});
    if (previousBuildInfo !== null) {
      await fsp.writeFile(buildInfoPath, previousBuildInfo, 'utf8').catch(() => {});
    }
    throw err;
  }
}

async function runHubOrchestratedFleetUpgrade(
  dispatcher: KestrelDockDispatcher,
  identity: NodeUpdateIdentity,
  options: KdkUpdateOptions,
  ask: ((q: string) => Promise<string>) | null,
  log: (line: string) => void,
): Promise<KdkUpdateResult> {
  const scope = options.scope === 'nodes' || options.scope === 'all' || options.scope === 'hub' ? options.scope : 'all';
  const baseIdentity = {
    nodeId: identity.nodeId,
    role: identity.role,
    recommendedSource: identity.recommendedSource,
    hubUrl: identity.hubConfig?.hub_url ?? null,
    runtimeMode: identity.runtimeTarget.mode,
    runtimeRoot: identity.runtimeTarget.rootDir,
  };

  log(`正在从 GitHub 检查发布并生成 Hub 集群升级计划 (scope=${scope})...`);
  const plan = await dispatcher.previewReleaseUpgrade({
    scope,
    targetTag: options.targetTag,
    targetNodes: options.targetNodes,
    force: options.force,
    forceRefresh: true,
  });
  if (plan.release.error) {
    throw new Error(`Cannot resolve GitHub release: ${plan.release.error}`);
  }
  const latestTag = plan.release.latest_tag;
  const latestVersion = plan.release.latest_version;
  const updateAvailable = plan.hub_update_needed || plan.eligible_node_count > 0;

  if (options.checkOnly) {
    return {
      ok: true,
      action: 'check',
      identity: baseIdentity,
      source: 'github',
      scope,
      currentVersion: identity.currentVersion,
      targetVersion: latestVersion,
      targetTag: latestTag,
      updateAvailable,
      message: updateAvailable
        ? `发现可升级版本 ${latestTag ?? ''}（Hub 需升级: ${plan.hub_update_needed ? '是' : '否'}，待升级节点: ${plan.eligible_node_count} 台）。`
        : `Hub 与目标节点均已是最新版本 ${latestTag ?? ''}。`,
      plan: plan as unknown as Record<string, unknown>,
    };
  }

  if (!options.force && !updateAvailable) {
    return {
      ok: true,
      action: 'up_to_date',
      identity: baseIdentity,
      source: 'github',
      scope,
      currentVersion: identity.currentVersion,
      targetVersion: latestVersion,
      targetTag: latestTag,
      updateAvailable: false,
      message: `Hub 与目标节点均已处于最新版本 ${latestTag ?? `v${identity.currentVersion}`}。使用 --force 可强制重装。`,
      plan: plan as unknown as Record<string, unknown>,
    };
  }

  if (ask && !options.yes && !options.json) {
    const confirmAns = (
      await ask(`确认执行 Hub 托管升级到 ${latestTag ?? 'latest'} (scope=${scope}, 待升级节点=${plan.eligible_node_count})？[Y/n]: `)
    ).toLowerCase();
    if (confirmAns === 'n' || confirmAns === 'no') {
      return {
        ok: true,
        action: 'cancelled',
        identity: baseIdentity,
        source: 'github',
        scope,
        currentVersion: identity.currentVersion,
        targetVersion: latestVersion,
        targetTag: latestTag,
        updateAvailable,
        message: '已取消升级。',
        plan: plan as unknown as Record<string, unknown>,
      };
    }
  }

  let job = await dispatcher.startReleaseUpgrade({
    scope,
    targetTag: options.targetTag,
    targetNodes: options.targetNodes,
    force: options.force,
    confirm: true,
    restartHubServices: options.restartServices !== false,
  });
  let seenLogs = 0;
  const pollMs = Math.max(50, options.pollIntervalMs ?? 1500);
  const deadline = Date.now() + 10 * 60_000;

  while (job.state === 'running' && job.job_id && Date.now() < deadline) {
    if (job.logs.length > seenLogs) {
      for (const line of job.logs.slice(seenLogs)) log(`  ${line}`);
      seenLogs = job.logs.length;
    }
    await new Promise((r) => setTimeout(r, pollMs));
    const latest = dispatcher.getReleaseUpgradeJob(job.job_id);
    if (latest) job = latest;
  }
  if (job.logs.length > seenLogs) {
    for (const line of job.logs.slice(seenLogs)) log(`  ${line}`);
  }

  const succeeded = job.state === 'succeeded';
  return {
    ok: succeeded,
    action: succeeded ? 'updated' : 'failed',
    identity: baseIdentity,
    source: 'github',
    scope,
    currentVersion: identity.currentVersion,
    targetVersion: job.target_tag ? normalizeSemver(job.target_tag) : latestVersion,
    targetTag: job.target_tag ?? latestTag,
    updateAvailable,
    message: succeeded
      ? `Hub 升级任务已完成：${job.target_tag ?? latestTag ?? ''}（job=${job.job_id}）。`
      : `Hub 升级任务未成功（state=${job.state}，error=${job.error ?? 'unknown'}）。`,
    hubJob: job,
    plan: plan as unknown as Record<string, unknown>,
  };
}

async function runDirectGitHubSelfUpdate(
  dispatcher: KestrelDockDispatcher,
  identity: NodeUpdateIdentity,
  options: KdkUpdateOptions,
  ask: ((q: string) => Promise<string>) | null,
  log: (line: string) => void,
): Promise<KdkUpdateResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const repo = resolveGitHubRepoSlug(options.repo);
  const baseIdentity = {
    nodeId: identity.nodeId,
    role: identity.role,
    recommendedSource: identity.recommendedSource,
    hubUrl: identity.hubConfig?.hub_url ?? null,
    runtimeMode: identity.runtimeTarget.mode,
    runtimeRoot: identity.runtimeTarget.rootDir,
  };

  log(`正在连接 GitHub (${repo}) 检查版本...`);
  const release = await checkLatestGitHubRelease({
    repo,
    currentVersion: identity.currentVersion,
    fetchImpl,
    targetTag: options.targetTag,
  });
  if (release.error || !release.latest_tag || !release.latest_version) {
    throw new Error(`无法从 GitHub 获取版本信息: ${release.error || 'unknown error'}`);
  }

  const targetTag = release.latest_tag;
  const targetVersion = release.latest_version;
  const updateAvailable = compareSemver(targetVersion, identity.currentVersion) > 0;
  const matchedAsset = selectReleaseTarballAsset(release.assets, identity.platform, identity.arch);

  const planSummary: Record<string, unknown> = {
    repo,
    current_version: identity.currentVersion,
    latest_tag: targetTag,
    latest_version: targetVersion,
    release_url: release.release_url,
    published_at: release.published_at,
    runtime_mode: identity.runtimeTarget.mode,
    runtime_root: identity.runtimeTarget.rootDir,
    matched_asset: matchedAsset?.name ?? null,
  };

  if (options.checkOnly) {
    return {
      ok: true,
      action: 'check',
      identity: baseIdentity,
      source: 'github',
      scope: 'self',
      currentVersion: identity.currentVersion,
      targetVersion,
      targetTag,
      updateAvailable,
      message: updateAvailable
        ? `发现新版本 ${targetTag}（当前 v${identity.currentVersion}，安装模式: ${identity.runtimeTarget.mode}，来源: GitHub ${repo}）。`
        : `当前版本 v${identity.currentVersion} 已是最新（GitHub 最新: ${targetTag}）。`,
      plan: planSummary,
    };
  }

  if (!options.force && !updateAvailable) {
    return {
      ok: true,
      action: 'up_to_date',
      identity: baseIdentity,
      source: 'github',
      scope: 'self',
      currentVersion: identity.currentVersion,
      targetVersion,
      targetTag,
      updateAvailable: false,
      message: `当前已是最新版本 v${identity.currentVersion}（GitHub 最新: ${targetTag}）。使用 --force 可强制重新安装。`,
      plan: planSummary,
    };
  }

  if (ask && !options.yes && !options.json) {
    const confirmAns = (
      await ask(`确认直接从 GitHub (${repo}) 升级本机：v${identity.currentVersion} → ${targetTag} (模式: ${identity.runtimeTarget.mode})？[Y/n]: `)
    ).toLowerCase();
    if (confirmAns === 'n' || confirmAns === 'no') {
      return {
        ok: true,
        action: 'cancelled',
        identity: baseIdentity,
        source: 'github',
        scope: 'self',
        currentVersion: identity.currentVersion,
        targetVersion,
        targetTag,
        updateAvailable,
        message: '已取消升级。',
        plan: planSummary,
      };
    }
  }

  // Create pre-upgrade backup before modifying runtime files
  const backupDir = path.join(
    dispatcher.config.paths.userDataDir,
    'backups',
    `pre-update-${targetTag}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  const backup = await dispatcher.createBackup(backupDir);
  log(`已创建升级前配置备份: ${backup.backupDir}`);

  const cacheRootDir = path.join(dispatcher.config.paths.userDataDir, 'release-cache');
  const mode = identity.runtimeTarget.mode;
  let detailMsg = '';

  if (mode === 'git') {
    const { commit } = await applyGitSelfUpdate({
      gitRoot: identity.runtimeTarget.rootDir,
      targetTag,
      targetVersion,
      log,
    });
    detailMsg = `已从 GitHub git 检出并构建 ${targetTag} (${commit.slice(0, 12)}) 到 ${identity.runtimeTarget.rootDir}`;
  } else if (mode === 'archive') {
    log(`正在从 GitHub 下载并校验 ${targetTag} 安装包 (SHA-256)...`);
    const archive = await resolveVerifiedGitHubArchive({
      release,
      platform: identity.platform,
      arch: identity.arch,
      cacheRootDir,
      fetchImpl,
    });
    const { previousDir } = await installArchiveIntoPackageRoot({
      cachedPath: archive.cachedPath,
      targetDir: identity.runtimeTarget.rootDir,
      expectedVersion: targetVersion,
      expectedSha256: archive.sha256,
    });
    await prunePreviousHubPackageDirs(
      path.dirname(identity.runtimeTarget.rootDir),
      path.basename(identity.runtimeTarget.rootDir),
      2,
    ).catch(() => {});
    detailMsg = `已校验并替换本机运行时至 ${targetTag} (${archive.assetName})` +
      (previousDir ? `，旧版本备份在 ${previousDir}` : '');
  } else {
    const installRoot = identity.runtimeTarget.installRoot!;
    log(`正在从 GitHub 下载并校验 ${targetTag} 托管发布包 (SHA-256)...`);
    const archive = await resolveVerifiedGitHubArchive({
      release,
      platform: identity.platform,
      arch: identity.arch,
      cacheRootDir,
      fetchImpl,
    });
    const releaseDirName = `v${targetVersion}-${archive.sha256.slice(0, 12)}`;
    const releasesDir = path.join(installRoot, 'releases');
    const destDir = path.join(releasesDir, releaseDirName);
    const destEntrypoint = path.join(destDir, 'dist', 'dispatcher', 'cli', 'index.js');
    await fsp.mkdir(releasesDir, { recursive: true });
    if (!fs.existsSync(destEntrypoint)) {
      if (fs.existsSync(destDir)) {
        await fsp.rm(destDir, { recursive: true, force: true });
      }
      const stagingDir = await fsp.mkdtemp(path.join(releasesDir, '.kdk-cli-update-'));
      try {
        const stagedPkg = await stageVerifiedPackageDir(
          archive.cachedPath,
          stagingDir,
          targetVersion,
          archive.sha256,
        );
        await fsp.rename(stagedPkg, destDir);
      } finally {
        await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    const prevPointer = readReleasePointer(installRoot);
    if (!prevPointer) {
      throw new Error(`Missing active-release.json pointer in ${installRoot}`);
    }
    stagePendingRelease(installRoot, releaseDirName, { reason: `cli_kdk_update:${targetTag}` });
    const protectedReleases = [prevPointer.active, releaseDirName, ...(prevPointer.previous ? [prevPointer.previous] : [])];
    await pruneManagedReleases(releasesDir, protectedReleases, 3).catch(() => {});
    detailMsg = `已在 ${installRoot} 暂存托管版本 ${releaseDirName} 并更新 pending 指针（Watchdog 保护）`;
  }

  let restarted = false;
  if (options.restartServices !== false && hasInstalledBackgroundService()) {
    const restartCmd = getHubRestartCommand();
    if (restartCmd) {
      try {
        const child = spawn(restartCmd.command, restartCmd.args, {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        restarted = true;
      } catch {
        restarted = false;
      }
    }
  }

  const restartNote = restarted
    ? '已调度后台服务重启以激活新版本。'
    : '（未自动重启后台服务；如有运行中的 kdk serve / kdk web 请手动重启以生效）';

  return {
    ok: true,
    action: 'updated',
    identity: baseIdentity,
    source: 'github',
    scope: 'self',
    currentVersion: identity.currentVersion,
    targetVersion,
    targetTag,
    updateAvailable,
    message: `${detailMsg}。${restartNote}`,
    backupDir: backup.backupDir,
    restarted,
    plan: planSummary,
  };
}

export async function runKdkUpdateCommand(
  dispatcher: KestrelDockDispatcher,
  options: KdkUpdateOptions = {},
): Promise<KdkUpdateResult> {
  if (options.targetTag && !RELEASE_TAG_RE.test(options.targetTag.trim())) {
    throw new Error(`Invalid target version/tag '${options.targetTag}'. Expected format: vX.Y.Z (e.g. v0.16.2).`);
  }

  const log = options.logImpl ?? ((line: string) => { if (!options.json) console.log(line); });
  const identity = detectNodeUpdateIdentity(dispatcher, {
    runtimeRoot: options.runtimeRoot,
    currentVersion: options.currentVersion,
  });

  const interactive = options.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const prompter = !options.promptImpl && interactive && !options.yes && !options.json
    ? createInteractivePrompter()
    : null;
  const ask = options.promptImpl ?? prompter?.ask ?? null;

  try {
    const source = await resolveUpdateSource(identity, options, ask, log);
    const scope = options.scope ?? 'self';

    if (source === 'hub') {
      return await runUpdateViaHub(identity, { ...options, source, scope }, ask, log);
    }

    if (identity.role === 'hub' && (scope === 'nodes' || scope === 'all' || scope === 'hub')) {
      return await runHubOrchestratedFleetUpgrade(dispatcher, identity, { ...options, source, scope }, ask, log);
    }

    return await runDirectGitHubSelfUpdate(dispatcher, identity, { ...options, source, scope: 'self' }, ask, log);
  } catch (err) {
    const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      action: 'failed',
      identity: {
        nodeId: identity.nodeId,
        role: identity.role,
        recommendedSource: identity.recommendedSource,
        hubUrl: options.hubUrl?.trim() || identity.hubConfig?.hub_url || null,
        runtimeMode: identity.runtimeTarget.mode,
        runtimeRoot: identity.runtimeTarget.rootDir,
      },
      source: options.source === 'hub' ? 'hub' : (options.source === 'github' ? 'github' : identity.recommendedSource),
      scope: options.scope ?? 'self',
      currentVersion: identity.currentVersion,
      targetVersion: null,
      targetTag: options.targetTag ?? null,
      updateAvailable: false,
      message,
    };
  } finally {
    prompter?.close();
  }
}

export function formatKdkUpdateSummary(res: KdkUpdateResult): string {
  const lines = [
    '',
    `KestrelDock Update (${res.action})`,
    `  节点 / 身份 : ${res.identity.nodeId} · ${formatRoleLabel(res.identity.role)}`,
    `  升级来源    : ${res.source === 'hub' ? `Hub (${res.identity.hubUrl ?? 'ops-hub.yaml'})` : 'GitHub 仓库直连'}${res.source === res.identity.recommendedSource ? ' [推荐]' : ' [手动选择]'}`,
    `  运行布局    : ${res.identity.runtimeMode} (${res.identity.runtimeRoot})`,
    `  版本状态    : v${res.currentVersion}${res.targetTag ? ` → ${res.targetTag}` : ''}`,
    `  结果说明    : ${res.message}`,
  ];
  if (res.backupDir) {
    lines.push(`  升级前备份  : ${res.backupDir}`);
  }
  return lines.join('\n');
}
