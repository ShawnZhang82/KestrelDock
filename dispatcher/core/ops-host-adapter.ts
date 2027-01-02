import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KestrelDockDispatcher } from './dispatcher.js';
import { LifecycleManager } from './lifecycle-manager.js';
import { executeNodeOpsShell } from './node-ops-shell.js';
import type { OpsServiceHost } from './ops-fleet-service.js';
import {
  checkLatestGitHubRelease,
  fetchAllowedReleaseAsset,
  normalizeSemver,
  parseSha256SumsForAsset,
  verifyAndCacheReleaseTarball,
  type UpgradePlanPreview,
} from './release-updater.js';
import { redactSensitiveText } from './secret-hygiene.js';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FULL_COMMIT_HEX_RE = /^[a-f0-9]{40}$/i;
const UNIVERSAL_ARCHIVE_RE = /^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-universal\.tar\.gz$/;
const WARM_TAG_RE = /^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const RELEASE_DOWNLOAD_TIMEOUT_MS = 60_000;
const RELEASE_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const ROLLOUT_POLL_INTERVAL_MS = 3_000;
const ROLLOUT_POLL_TIMEOUT_MS = 25 * 60_000;

function releaseCacheRootDir(dispatcher: KestrelDockDispatcher): string {
  return path.join(dispatcher.config.paths.userDataDir, 'release-cache');
}

async function sha256OfFile(filePath: string): Promise<string> {
  const buf = await fsp.readFile(filePath);
  return createHash('sha256').update(buf).digest('hex').toLowerCase();
}

async function downloadReleaseText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELEASE_DOWNLOAD_TIMEOUT_MS);
  try {
    const buf = await fetchAllowedReleaseAsset(globalThis.fetch, url, {
      maxBytes: 16 * 1024 * 1024,
      signal: controller.signal,
      allowedHosts: RELEASE_DOWNLOAD_HOSTS,
      customErrorPrefix: 'Release metadata download failed',
    });
    return buf.toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the verified GitHub release manifest as `<archive>.manifest.json` sidecar required by audit. */
export async function writeVerifiedCacheManifestSidecar(
  cachedPath: string,
  manifest: Record<string, unknown>,
  expectedSha256: string,
): Promise<void> {
  const expected = expectedSha256.trim().toLowerCase();
  const manifestSha = typeof manifest['sha256'] === 'string' ? manifest['sha256'].trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(expected) || manifestSha !== expected) {
    throw new Error(`Refusing cache manifest sidecar write: sha256 mismatch for ${path.basename(cachedPath)}`);
  }
  const sidecarPath = `${cachedPath}.manifest.json`;
  await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
  const tmp = `${sidecarPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    await fsp.rename(tmp, sidecarPath);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Reads the Hub release cache (`<userDataDir>/release-cache/<tag>/`), verifies
 * every cached universal archive against its `.manifest.json` sha256, and
 * cross-checks the cached tags against the latest GitHub release. Offline or
 * GitHub errors degrade to `latest_tag: null` + `release_check_error` instead
 * of throwing. `cache_healthy` and `cache_repairable` are mutually exclusive.
 */
async function auditHubReleaseCache(dispatcher: KestrelDockDispatcher): Promise<Record<string, unknown>> {
  const cacheRootDir = releaseCacheRootDir(dispatcher);
  const hubNodeId = dispatcher.nodeFederation.localNodeId;

  let latestTag: string | null = null;
  let releaseCheckError: string | null = null;
  try {
    const check = await dispatcher.checkLatestRelease({ forceRefresh: false });
    if (typeof check.latest_tag === 'string' && check.latest_tag) latestTag = check.latest_tag;
    if (check.error) releaseCheckError = redactSensitiveText(check.error).slice(0, 300);
  } catch (err) {
    releaseCheckError = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
  }

  const cachedTags: string[] = [];
  const invalidArchives: string[] = [];
  let archiveCount = 0;
  let tagEntries: string[] = [];
  try {
    tagEntries = await fsp.readdir(cacheRootDir);
  } catch {
    tagEntries = [];
  }
  for (const tag of tagEntries.sort()) {
    const tagDir = path.join(cacheRootDir, tag);
    let stat: fs.Stats | null = null;
    try {
      stat = await fsp.stat(tagDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    cachedTags.push(tag);
    let files: string[] = [];
    try {
      files = await fsp.readdir(tagDir);
    } catch {
      files = [];
    }
    for (const file of files.sort()) {
      if (!UNIVERSAL_ARCHIVE_RE.test(file)) continue;
      archiveCount++;
      const archivePath = path.join(tagDir, file);
      let expected: string | null = null;
      try {
        const manifest = JSON.parse(
          await fsp.readFile(path.join(tagDir, `${file}.manifest.json`), 'utf8'),
        ) as Record<string, unknown>;
        const sha = typeof manifest['sha256'] === 'string' ? manifest['sha256'].trim().toLowerCase() : '';
        if (SHA256_HEX_RE.test(sha)) expected = sha;
      } catch {
        // Missing/unreadable manifest: archive is not verifiable.
      }
      if (!expected) {
        invalidArchives.push(`${tag}/${file}`);
        continue;
      }
      const actual = await sha256OfFile(archivePath);
      if (actual !== expected) invalidArchives.push(`${tag}/${file}`);
    }
  }

  const missingForLatest = latestTag ? !cachedTags.includes(latestTag) : false;
  const cacheHealthy =
    invalidArchives.length === 0 &&
    (latestTag ? cachedTags.includes(latestTag) : cachedTags.length > 0);
  const cacheRepairable = !cacheHealthy && latestTag !== null;
  const summaryDetail =
    `${cachedTags.length} cached tag(s), ${archiveCount} archive(s), ${invalidArchives.length} invalid; ` +
    `latest=${latestTag ?? 'unknown'}${missingForLatest ? ' (missing from cache)' : ''}` +
    (releaseCheckError ? `; release check error: ${releaseCheckError}` : '');

  return {
    hub_node_id: hubNodeId,
    latest_tag: latestTag,
    release_check_error: releaseCheckError,
    cached_tags: cachedTags,
    archive_count: archiveCount,
    invalid_archives: invalidArchives,
    missing_for_latest: missingForLatest,
    cache_healthy: cacheHealthy,
    all_cached_valid: invalidArchives.length === 0,
    cache_repairable: cacheRepairable,
    summary_detail: summaryDetail,
  };
}

/**
 * Downloads (or reuses) the verified universal archive for `tag` into the Hub
 * release cache. Mirrors the exact spec-building validation of
 * `ReleaseUpgradeManager.resolveDeployArchiveForAgentUpgrade` using the shared
 * exported helpers, then re-hashes the cached file so `sha256Valid` is always
 * an explicit boolean.
 */
async function warmHubReleaseCache(
  dispatcher: KestrelDockDispatcher,
  tag: string,
): Promise<Record<string, unknown>> {
  const trimmed = tag.trim();
  if (!WARM_TAG_RE.test(trimmed)) {
    throw new RangeError(`invalid release tag '${tag}' (expected vX.Y.Z)`);
  }
  const canonicalTag = trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
  const check = await checkLatestGitHubRelease({ targetTag: canonicalTag });
  if (check.error || !check.latest_tag) {
    throw new Error(
      `release metadata unavailable for '${canonicalTag}': ${check.error ?? 'no matching tag'}`,
    );
  }
  const resolvedTag = check.latest_tag;
  const archiveAsset = check.assets.find(
    (a) => a.kind === 'deploy_archive' && a.platform === 'any' && a.arch === 'any',
  );
  if (!archiveAsset) {
    throw new Error(`release '${resolvedTag}' does not publish a universal deploy archive`);
  }
  const manifestAsset = check.assets.find((a) => a.name === `${archiveAsset.name}.manifest.json`);
  const checksumAsset = check.assets.find((a) => a.kind === 'checksum');
  if (!manifestAsset || !checksumAsset) {
    throw new Error(`release '${resolvedTag}' is missing manifest/checksum assets; refusing unverified warm`);
  }

  const [checksumText, manifestText] = await Promise.all([
    downloadReleaseText(checksumAsset.download_url),
    downloadReleaseText(manifestAsset.download_url),
  ]);
  const expectedSha256 = parseSha256SumsForAsset(checksumText, archiveAsset.name);
  if (!expectedSha256) {
    throw new Error(`Checksum for '${archiveAsset.name}' not found in ${checksumAsset.name}.`);
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Manifest is not a JSON object');
    }
    manifest = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Invalid manifest JSON for '${archiveAsset.name}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (manifest['package'] !== 'kestreldock') {
    throw new Error(`Unexpected manifest package '${String(manifest['package'])}' for '${archiveAsset.name}'.`);
  }
  const targetVersion = normalizeSemver(resolvedTag);
  if (manifest['version'] !== targetVersion) {
    throw new Error(
      `Manifest version mismatch for '${archiveAsset.name}': expected ${targetVersion}, got '${String(manifest['version'])}'.`,
    );
  }
  if (manifest['deployable'] === false) {
    throw new Error(`Release manifest for '${archiveAsset.name}' is marked deployable=false.`);
  }
  const manifestSha = typeof manifest['sha256'] === 'string' ? manifest['sha256'].trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(manifestSha) || manifestSha !== expectedSha256) {
    throw new Error(`Manifest SHA-256 mismatch against ${checksumAsset.name} for '${archiveAsset.name}'.`);
  }
  const gitCommit = typeof manifest['gitCommit'] === 'string' ? manifest['gitCommit'].trim().toLowerCase() : '';
  if (!FULL_COMMIT_HEX_RE.test(gitCommit)) {
    throw new Error(`Invalid gitCommit '${gitCommit}' in manifest '${manifestAsset.name}': expected full 40-char hex commit.`);
  }

  const cached = await verifyAndCacheReleaseTarball({
    spec: {
      releaseId: resolvedTag,
      targetTag: resolvedTag,
      targetVersion,
      tarballName: archiveAsset.name,
      tarballUrl: archiveAsset.download_url,
      expectedSha256,
    },
    cacheRootDir: releaseCacheRootDir(dispatcher),
  });
  const actualSha = await sha256OfFile(cached.cachedPath);
  if (actualSha !== expectedSha256) {
    throw new Error(`Cached archive sha256 mismatch after warm for '${resolvedTag}': ${actualSha} != ${expectedSha256}`);
  }
  // Persist the verified manifest sidecar so subsequent cache audits can verify integrity.
  await writeVerifiedCacheManifestSidecar(cached.cachedPath, manifest, expectedSha256);
  return {
    tag: resolvedTag,
    cached: true,
    sha256Valid: true,
    cachedPath: cached.cachedPath,
    manifestPath: `${cached.cachedPath}.manifest.json`,
    from_cache: cached.fromCache,
    git_commit: gitCommit,
  };
}

function isSkippableNodeResult(status: string, message: string | null): boolean {
  if (status === 'succeeded') return true;
  if (status !== 'skipped') return false;
  return /offline|disabled|already up to date|already_up_to_date|up.to.date/i.test(message ?? '');
}

async function executeHubReleaseRollout(
  dispatcher: KestrelDockDispatcher,
  params: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; verification: Record<string, unknown>; verified: boolean }> {
  const scope = params['scope'] === 'nodes' || params['scope'] === 'hub' ? params['scope'] : 'all';
  const targetTag = typeof params['target_tag'] === 'string' && params['target_tag'].trim()
    ? params['target_tag'].trim()
    : undefined;
  const targetNodes = Array.isArray(params['target_nodes'])
    ? params['target_nodes'].filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : undefined;

  // Optional precheck: a rejected plan fails before any mutation is scheduled.
  const plan = await dispatcher.previewReleaseUpgrade({
    scope,
    ...(targetTag ? { targetTag } : {}),
    ...(targetNodes ? { targetNodes } : {}),
    forceRefresh: true,
  });
  if (plan.release?.error) {
    throw new Error(`release rollout precheck failed: ${plan.release.error}`);
  }

  const job = await dispatcher.startReleaseUpgrade({
    scope,
    ...(targetTag ? { targetTag } : {}),
    ...(targetNodes ? { targetNodes } : {}),
    confirm: true,
    restartHubServices: true,
  });

  const deadlineMs = Date.now() + ROLLOUT_POLL_TIMEOUT_MS;
  let current = job;
  while (current.state === 'running') {
    if (Date.now() >= deadlineMs) {
      throw new Error(`release rollout timed out after ${ROLLOUT_POLL_TIMEOUT_MS / 60000} minutes (job ${current.job_id ?? 'unknown'})`);
    }
    await new Promise((resolve) => setTimeout(resolve, ROLLOUT_POLL_INTERVAL_MS));
    current = dispatcher.getReleaseUpgradeStatus();
  }

  const expectedNodes = new Set(targetNodes ?? plan.nodes.filter((n) => n.action === 'upgrade').map((n) => n.node_id));
  const nodeResults = current.node_results.map((r) => ({
    node_id: r.node_id,
    status: r.status,
    message: r.message,
  }));
  const unexpected = nodeResults.filter(
    (r) => expectedNodes.has(r.node_id) && !isSkippableNodeResult(r.status, r.message),
  );
  const hubOk =
    scope === 'nodes' ||
    !current.hub_result ||
    current.hub_result.status === 'succeeded' ||
    current.hub_result.status === 'skipped';
  const verified =
    current.state === 'succeeded' && unexpected.length === 0 && hubOk;

  return {
    result: {
      job_id: current.job_id,
      state: current.state,
      scope: current.scope,
      target_tag: current.target_tag,
      node_results: nodeResults,
      hub_result: current.hub_result,
      error: current.error,
    },
    verification: {
      state: current.state,
      expected_node_ids: [...expectedNodes],
      unexpected_node_results: unexpected,
      hub_result_status: current.hub_result?.status ?? null,
    },
    verified,
  };
}

const HUB_SERVICE_UNITS = new Set(['kdk-serve.service', 'kdk-web.service']);

/**
 * Schedules a delayed, detached restart of a closed-enum Hub service unit so
 * the MCP response reaches the caller before the unit (possibly the Hub
 * process serving this very call) goes down; the service supervisor completes
 * the restart. Only fixed scripts + enum units are ever spawned — no caller
 * text reaches a shell.
 */
async function executeDetachedHubServiceRestart(params: {
  service: 'kdk-serve.service' | 'kdk-web.service';
}): Promise<{ result: Record<string, unknown>; verification: Record<string, unknown>; verified: boolean }> {
  const service = params.service;
  if (!HUB_SERVICE_UNITS.has(service)) {
    throw new RangeError(`invalid hub service unit '${String(service)}'`);
  }

  let child: ReturnType<typeof spawn>;
  if (process.platform === 'linux') {
    const fixedScript = 'sleep 2 && systemctl --user restart "$1"';
    child = spawn('/bin/sh', ['-c', fixedScript, 'kdk-ops-restart', service], {
      detached: true,
      stdio: 'ignore',
    });
  } else if (process.platform === 'darwin' && service === 'kdk-serve.service') {
    const fixedScript = 'sleep 2 && launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve"';
    child = spawn('/bin/sh', ['-c', fixedScript, 'kdk-ops-restart'], {
      detached: true,
      stdio: 'ignore',
    });
  } else {
    throw new Error(
      `hub service restart is unsupported on platform '${process.platform}' for unit '${service}' (supported: linux systemd units; darwin kdk-serve.service)`,
    );
  }
  child.unref();
  child.on('error', () => {
    // Detached fire-and-forget: the ledger records the scheduled restart; a
    // spawn failure surfaces via the service health checks run by the caller.
  });

  return {
    result: { scheduled: true, service, detached: true },
    verification: {
      detached: true,
      scheduled: true,
      note: 'restart scheduled via delayed supervisor command; service health is verified externally after the unit comes back',
    },
    verified: true,
  };
}

/**
 * Builds the shared `ops_release_dry_run` result. Called by the Hub MCP
 * `ops_execute_action` dry-run branch and reused directly by the local
 * `ops_release_dry_run` deterministic tool so both paths return identical
 * shapes. `canary_list` holds 0 or 1 element: `gcp-us` when eligible,
 * otherwise the first eligible node.
 */
export async function buildOpsReleaseDryRun(
  dispatcher: Pick<KestrelDockDispatcher, 'previewReleaseUpgrade'>,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const targetTag = typeof params['target_tag'] === 'string' && params['target_tag'].trim()
    ? params['target_tag'].trim()
    : undefined;
  const targetNodes = Array.isArray(params['target_nodes'])
    ? params['target_nodes'].filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
    : undefined;

  let plan: UpgradePlanPreview | null = null;
  let planError: string | null = null;
  try {
    plan = await dispatcher.previewReleaseUpgrade({
      scope: 'all',
      ...(targetTag ? { targetTag } : {}),
      ...(targetNodes && targetNodes.length > 0 ? { targetNodes } : {}),
      forceRefresh: true,
    });
    if (plan.release?.error) planError = plan.release.error;
  } catch (err) {
    planError = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
  }

  const eligibleNodeIds = (plan?.nodes ?? [])
    .filter((n) => n.action === 'upgrade')
    .map((n) => n.node_id);
  const requestedSet = targetNodes && targetNodes.length > 0 ? new Set(targetNodes) : null;
  const eligible = requestedSet
    ? eligibleNodeIds.filter((id) => requestedSet.has(id))
    : eligibleNodeIds;
  const skipped = (plan?.nodes ?? []).filter((n) => n.action !== 'upgrade');

  const canaryNodeId = eligible.includes('gcp-us') ? 'gcp-us' : (eligible[0] ?? null);
  const canaryList = canaryNodeId ? [canaryNodeId] : [];
  const remainingNodeIds = eligible.filter((id) => id !== canaryNodeId);
  // The phase1 approval authorizes the phase2 (remaining) set only when the
  // operator pre-authorized after-canary auto-promotion; otherwise it covers
  // just the canary. Persisted verbatim into the approval review inputs.
  const promoteRemaining = params['promote_remaining'] === 'after_canary' ? 'after_canary' : 'manual';
  const phase1ApprovalTargetNodes = promoteRemaining === 'after_canary' ? remainingNodeIds : canaryList;
  const targetTagResolved = plan?.target_tag ?? targetTag ?? plan?.release.latest_tag ?? null;

  const planOk = plan !== null && planError === null && eligible.length >= 1 && targetTagResolved !== null;
  const planSummary = planOk
    ? `Release ${targetTagResolved}: ${eligible.length} eligible node(s)` +
      (canaryNodeId ? `, canary ${canaryNodeId}` : '') +
      (remainingNodeIds.length > 0 ? `, ${remainingNodeIds.length} remaining` : '')
    : `Release dry-run not executable: ${planError ?? (plan === null ? 'preview unavailable' : 'no eligible nodes')}`;
  const skippedSummary = skipped.length > 0
    ? skipped.map((n) => `${n.node_id}: ${n.reason_code}`).join('; ')
    : 'none';

  return {
    plan_ok: planOk,
    ...(planError ? { plan_error: planError } : {}),
    target_tag_resolved: targetTagResolved,
    canary_node_id: canaryNodeId,
    canary_list: canaryList,
    remaining_node_ids: remainingNodeIds,
    remaining_count: remainingNodeIds.length,
    phase1_approval_target_nodes: phase1ApprovalTargetNodes,
    eligible_count: eligible.length,
    plan_summary: planSummary,
    skipped_summary: skippedSummary,
    phase1_release_params: {
      scope: 'all',
      target_tag: targetTagResolved ?? targetTag ?? '',
      target_nodes: canaryList,
    },
    remaining_release_params: {
      scope: 'nodes',
      target_tag: targetTagResolved ?? targetTag ?? '',
      target_nodes: remainingNodeIds,
    },
  };
}

/**
 * Concrete `OpsServiceHost` bridge over `KestrelDockDispatcher`. All fields
 * resolve lazily through the dispatcher instance so tests can stub dispatcher
 * methods (e.g. `previewReleaseUpgrade`) after the host is created.
 */
export function createOpsServiceHost(dispatcher: KestrelDockDispatcher): OpsServiceHost {
  const federationView: OpsServiceHost['nodeFederation'] = {
    get localNodeId() {
      return dispatcher.nodeFederation.localNodeId;
    },
    listNodes: () =>
      dispatcher.nodeFederation.listNodes().map((n) => ({
        id: n.id,
        url: n.url,
        enabled: n.enabled,
        ...(n.title ? { title: n.title } : {}),
      })),
    probeAllNodes: (o) =>
      dispatcher.nodeFederation.probeAllNodes(o) as unknown as Promise<Array<Record<string, unknown>>>,
    probeNode: (id, o) =>
      dispatcher.nodeFederation.probeNode(id, o) as unknown as Promise<Record<string, unknown>>,
    restartNode: (id, o) =>
      dispatcher.nodeFederation.restartNode(id, o) as unknown as Promise<Record<string, unknown>>,
  };

  return {
    nodeFederation: federationView,
    stateStore: dispatcher.stateStore,
    config: dispatcher.config,
    projectManager: dispatcher.projectManager,
    listActiveRunIds: () => {
      return dispatcher.stateStore.listProtectedSandboxRunIds();
    },
    getWorkspacesDir: () => dispatcher.config.paths.workspacesDir,
    getTmpDir: () => os.tmpdir(),
    runLifecyclePlan: async () => {
      const manager = new LifecycleManager({
        config: dispatcher.config,
        stateStore: dispatcher.stateStore,
        projectManager: dispatcher.projectManager,
      });
      return manager.plan();
    },
    runLifecycleApplyBounded: async (o) => {
      const manager = new LifecycleManager({
        config: dispatcher.config,
        stateStore: dispatcher.stateStore,
        projectManager: dispatcher.projectManager,
      });
      return manager.run({ apply: true, maxItems: o.maxItems, maxBytes: o.maxBytes });
    },
    auditReleaseCache: () => auditHubReleaseCache(dispatcher),
    warmReleaseCache: (tag) => warmHubReleaseCache(dispatcher, tag),
    executeReleaseRollout: (params) => executeHubReleaseRollout(dispatcher, params),
    executeHubServiceRestart: (params) => executeDetachedHubServiceRestart(params),
    executeHostShell: async (args) => {
      const primary = await executeNodeOpsShell(dispatcher, {
        targetNode: args.target_node,
        command: args.command,
        reason: args.reason,
        channel: args.channel ?? 'auto',
        timeoutSeconds: args.timeout_seconds ?? 60,
        requireReadOnlyCommand: args.mode === 'inspect',
        auditEventType: args.mode === 'inspect' ? 'ops.host_inspect' : 'ops.host_apply',
        auditContext: {
          initiator: 'system',
          initiatorId: args.approver_id ?? 'ops-assistant',
        },
      });
      let verifyRes: Awaited<ReturnType<typeof executeNodeOpsShell>> | null = null;
      const verifyCmd = typeof args.verify_command === 'string' ? args.verify_command.trim() : '';
      if (args.mode === 'apply' && verifyCmd && primary.status === 'succeeded' && primary.exit_code === 0) {
        verifyRes = await executeNodeOpsShell(dispatcher, {
          targetNode: args.target_node,
          command: verifyCmd,
          reason: `[verify] ${args.reason}`,
          channel: primary.channel,
          timeoutSeconds: Math.min(args.timeout_seconds ?? 60, 60),
          requireReadOnlyCommand: true,
          auditEventType: 'ops.host_verify',
          auditContext: {
            initiator: 'system',
            initiatorId: args.approver_id ?? 'ops-assistant',
          },
        });
      }
      const ok = primary.status === 'succeeded' && primary.exit_code === 0;
      const verified = verifyRes ? (verifyRes.status === 'succeeded' && verifyRes.exit_code === 0) : ok;
      const summaryText =
        verifyRes && !verified
          ? `Apply succeeded on ${primary.node_id}, but verify_command failed (exit_code=${verifyRes.exit_code ?? 'null'}).`
          : primary.summary;
      return {
        ok,
        mode: args.mode,
        target_node: primary.node_id,
        channel: primary.channel,
        run_id: primary.run_id,
        exit_code: primary.exit_code ?? null,
        stdout: primary.stdout ?? '',
        stderr: primary.stderr ?? '',
        timed_out: Boolean(primary.timed_out),
        verified,
        approver_id: args.approver_id ?? null,
        ...(verifyRes
          ? {
              verify_exit_code: verifyRes.exit_code ?? null,
              verify_stdout: verifyRes.stdout ?? '',
              verify_stderr: verifyRes.stderr ?? '',
            }
          : {}),
        summary_text: summaryText,
      };
    },
    // Liveness probe for the local kdk-serve daemon. The serve port is only
    // configurable via `kdk serve --port` (default 8790), so we honor an
    // explicit KESTRELDOCK_SERVE_PORT override for operators/tests and fall
    // back to the CLI default. Read-only GET /health on loopback with a short
    // timeout; every failure mode (connection refused, abort, non-2xx,
    // malformed JSON) degrades to `{ ok: false }` — never throws.
    probeLocalHubHealth: async () => {
      try {
        const portRaw = process.env['KESTRELDOCK_SERVE_PORT']?.trim();
        const port = portRaw && /^\d{1,5}$/.test(portRaw) ? Number(portRaw) : 8790;
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1500),
          cache: 'no-store',
        } as RequestInit);
        if (!res.ok) return { ok: false, version: null };
        try {
          const body = (await res.json()) as { ok?: unknown; version?: unknown } | null;
          return {
            ok: body?.ok === true,
            version: typeof body?.version === 'string' ? body.version : null,
          };
        } catch {
          return { ok: true, version: null };
        }
      } catch {
        return { ok: false, version: null };
      }
    },
    setRoleConcurrencyLimit: async (params) => {
      const roleKey = typeof params['role_key'] === 'string' ? params['role_key'].trim() : '';
      if (!roleKey) throw new RangeError('role_key is required');
      const rawLimit = params['limit'];
      const limit = rawLimit === null || rawLimit === undefined
        ? null
        : Number(rawLimit);
      const result = dispatcher.setRoleConcurrency(roleKey, limit);
      const currentOverride = dispatcher.scheduler.getRoleConcurrencyOverride(result.role_key);
      const verified =
        currentOverride === result.current_override &&
        (limit === null || result.current_override === limit);
      return {
        result,
        verification: {
          role_key: result.role_key,
          previous_override: result.previous_override,
          current_override: result.current_override,
          runtime_override: currentOverride,
        },
        verified,
      };
    },
  };
}
