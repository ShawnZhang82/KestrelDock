import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { DeploymentTransportResult } from './deployment-transport.js';
import {
  getReleaseDirectoryPath,
  getReleaseEntrypointPath,
  isSafeReleaseDirName,
  readReleasePointer,
  stagePendingRelease,
  writeReleasePointerAtomic,
} from './release-pointer.js';
import { isLoopbackOrTailscaleHostname } from './release-download-grant.js';
import type { NodeDeploymentRuntimeInfo } from './types.js';

const execFileAsync = promisify(execFile);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FULL_COMMIT_HEX_RE = /^[a-f0-9]{40}$/i;
const SEMVER_PREFIX_RE = /^v([0-9]+)\.([0-9]+)\.([0-9]+)(?:-[A-Za-z0-9._-]+)?$/;
const MAX_IDEMPOTENCY_ENTRIES = 256;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 60_000;

export const DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

const DeploymentOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('preflight'),
    release_id: z.string().min(1).max(128),
    manifest_sha256: z.string().regex(SHA256_HEX_RE),
  }).strict(),
  z.object({
    kind: z.literal('stage'),
    release_id: z.string().min(1).max(128),
    artifact_ref: z.string().min(1).max(2048),
    expected_sha256: z.string().regex(SHA256_HEX_RE),
  }).strict(),
  z.object({
    kind: z.literal('stage_release'),
    release_id: z.string().min(1).max(128),
    artifact_ref: z.string().min(1).max(2048),
    manifest_sha256: z.string().regex(SHA256_HEX_RE),
  }).strict(),
  z.object({
    kind: z.literal('switch'),
    release_id: z.string().min(1).max(128),
    expected_commit: z.string().max(64).optional(),
    allow_downgrade: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  }).strict(),
  z.object({
    kind: z.literal('activate_release'),
    release_id: z.string().min(1).max(128),
    expected_commit: z.string().min(7).max(64),
    allow_downgrade: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('health_check'),
    release_id: z.string().min(1).max(128),
    expected_commit: z.string().min(7).max(64),
  }).strict(),
  z.object({
    kind: z.literal('rollback'),
    release_id: z.string().min(1).max(128),
    reason: z.string().max(200).optional(),
  }).strict(),
]);

export const AgentDeploymentRequestEnvelopeSchema = z.object({
  schema_version: z.literal(1),
  node_id: z.string().min(1).max(64),
  control_channel_id: z.string().min(1).max(128),
  idempotency_key: z.string().min(1).max(128).optional(),
  operation: DeploymentOperationSchema,
}).strict();

export type AgentDeploymentRequestEnvelope = z.infer<typeof AgentDeploymentRequestEnvelopeSchema>;

export interface AgentDeploymentHandlerResponse {
  statusCode: number;
  body: DeploymentTransportResult | { error: string; message: string; detail_code?: string };
}

export interface AgentDeploymentAuditEvent {
  timestamp: string;
  node_id: string;
  control_channel_id: string;
  operation_kind: string;
  release_id: string;
  outcome: 'accepted' | 'rejected' | 'replayed';
  detail_code: string;
  requested_by: string;
}

export interface AgentDeploymentHandlerOptions {
  nodeId: string;
  expectedControlChannelId?: string;
  installRoot?: string;
  currentVersion: string;
  currentCommit: string;
  allowedDownloadHosts?: ReadonlySet<string>;
  allowLocalArtifactDir?: string;
  fetchImpl?: typeof globalThis.fetch;
  extractArchive?: (tarballPath: string, destDir: string) => Promise<void>;
  scheduleRestart?: (meta: { reason: string; delayMs?: number }) => void;
  onAuditEvent?: (event: AgentDeploymentAuditEvent) => void;
}

function parseSemverTuple(releaseId: string): [number, number, number] | null {
  const m = SEMVER_PREFIX_RE.exec(releaseId.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverTuples(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function assertNoSymlinkPath(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(path.sep).filter(Boolean);
  let cursor = path.parse(resolved).root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) break;
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`symlink_rejected:${cursor}`);
    }
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const data = await fsp.readFile(filePath);
  hash.update(data);
  return hash.digest('hex').toLowerCase();
}

async function defaultExtractTarGz(tarballPath: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', tarballPath, '-C', destDir], {
    timeout: DEFAULT_EXTRACT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    shell: false,
  });

  // npm pack tarballs extract into a top-level `package/` directory.
  // Flatten single `package/` wrapper so `<releaseDir>/dist/dispatcher/cli/index.js` is canonical.
  const entries = await fsp.readdir(destDir);
  if (entries.length === 1 && entries[0] === 'package') {
    const pkgDir = path.join(destDir, 'package');
    const stat = await fsp.lstat(pkgDir);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const innerEntries = await fsp.readdir(pkgDir);
      for (const name of innerEntries) {
        await fsp.rename(path.join(pkgDir, name), path.join(destDir, name));
      }
      await fsp.rmdir(pkgDir);
    }
  }
}

async function assertNoSymlinksInsideTree(rootDir: string): Promise<void> {
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`symlink_in_release_rejected:${entry.name}`);
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

export function readNodeDeploymentRuntimeInfo(installRoot?: string): NodeDeploymentRuntimeInfo {
  const root = (installRoot ?? process.env['KDK_INSTALL_ROOT'] ?? '').trim();
  if (!root) {
    return { managed: false };
  }
  try {
    const pointer = readReleasePointer(root);
    if (!pointer) {
      return { managed: false, install_root: root };
    }
    return {
      managed: true,
      install_root: root,
      active_release: pointer.active,
      pending_release: pointer.pending,
      previous_release: pointer.previous,
      last_switch_status: pointer.last_switch_status,
      last_switch_reason: pointer.last_switch_reason ?? null,
      last_switch_at: pointer.last_switch_at ?? null,
    };
  } catch {
    return { managed: false, install_root: root };
  }
}

export async function pruneManagedReleases(
  releasesDir: string,
  protectedIds: Iterable<string>,
  maxKeep = 3,
): Promise<string[]> {
  const keepLimit = Math.max(2, Math.floor(maxKeep));
  const protectedSet = new Set(Array.from(protectedIds).filter((id) => typeof id === 'string' && isSafeReleaseDirName(id)));
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(releasesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isSafeReleaseDirName(entry.name)) continue;
    const fullPath = path.join(releasesDir, entry.name);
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

export class AgentDeploymentHandler {
  private readonly nodeId: string;
  private readonly expectedControlChannelId: string;
  private readonly installRoot: string | null;
  private readonly currentVersion: string;
  private readonly currentCommit: string;
  private readonly allowedDownloadHosts: ReadonlySet<string>;
  private readonly allowLocalArtifactDir: string | null;
  public getCurrentVersion(): string {
    return this.currentVersion;
  }

  public getCurrentCommit(): string {
    return this.currentCommit;
  }

  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly extractArchive: (tarballPath: string, destDir: string) => Promise<void>;
  private readonly scheduleRestart?: (meta: { reason: string; delayMs?: number }) => void;
  private readonly onAuditEvent?: (event: AgentDeploymentAuditEvent) => void;
  private readonly idempotencyCache = new Map<string, { fingerprint: string; response: AgentDeploymentHandlerResponse }>();

  constructor(options: AgentDeploymentHandlerOptions) {
    this.nodeId = options.nodeId;
    this.expectedControlChannelId = options.expectedControlChannelId ?? `federation:${options.nodeId}`;
    const resolvedRoot = (options.installRoot ?? process.env['KDK_INSTALL_ROOT'] ?? '').trim();
    this.installRoot = resolvedRoot ? path.resolve(resolvedRoot) : null;
    this.currentVersion = options.currentVersion;
    this.currentCommit = options.currentCommit;
    this.allowedDownloadHosts = options.allowedDownloadHosts ?? DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS;
    this.allowLocalArtifactDir = options.allowLocalArtifactDir ? path.resolve(options.allowLocalArtifactDir) : null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.extractArchive = options.extractArchive ?? defaultExtractTarGz;
    this.scheduleRestart = options.scheduleRestart;
    this.onAuditEvent = options.onAuditEvent;
  }

  public getRuntimeInfo(): NodeDeploymentRuntimeInfo {
    return readNodeDeploymentRuntimeInfo(this.installRoot ?? undefined);
  }

  private emitAudit(event: Omit<AgentDeploymentAuditEvent, 'timestamp'>): void {
    this.onAuditEvent?.({
      timestamp: new Date().toISOString(),
      ...event,
    });
  }

  private recordIdempotency(
    key: string,
    fingerprint: string,
    response: AgentDeploymentHandlerResponse,
  ): void {
    if (this.idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldestKey = this.idempotencyCache.keys().next().value;
      if (oldestKey !== undefined) this.idempotencyCache.delete(oldestKey);
    }
    this.idempotencyCache.set(key, { fingerprint, response });
  }

  public async handle(params: {
    rawBody: unknown;
    headerTargetNode?: string;
    headerControlChannel?: string;
    headerIdempotencyKey?: string;
    requestedBy: string;
  }): Promise<AgentDeploymentHandlerResponse> {
    const parsed = AgentDeploymentRequestEnvelopeSchema.safeParse(params.rawBody);
    if (!parsed.success) {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_deployment_request',
          message: 'Deployment request failed strict schema validation.',
          detail_code: 'schema_validation_failed',
        },
      };
    }

    const req = parsed.data;
    const op = req.operation;

    // 1. Target-node & control-channel binding checks (fail closed)
    if (req.node_id !== this.nodeId || (params.headerTargetNode && params.headerTargetNode !== this.nodeId)) {
      this.emitAudit({
        node_id: this.nodeId,
        control_channel_id: req.control_channel_id,
        operation_kind: op.kind,
        release_id: op.release_id,
        outcome: 'rejected',
        detail_code: 'target_node_mismatch',
        requested_by: params.requestedBy,
      });
      return {
        statusCode: 403,
        body: {
          error: 'target_node_mismatch',
          message: `Deployment target '${req.node_id}' does not match local node '${this.nodeId}'.`,
          detail_code: 'target_node_mismatch',
        },
      };
    }

    if (
      req.control_channel_id !== this.expectedControlChannelId ||
      (params.headerControlChannel && params.headerControlChannel !== this.expectedControlChannelId)
    ) {
      this.emitAudit({
        node_id: this.nodeId,
        control_channel_id: req.control_channel_id,
        operation_kind: op.kind,
        release_id: op.release_id,
        outcome: 'rejected',
        detail_code: 'control_channel_mismatch',
        requested_by: params.requestedBy,
      });
      return {
        statusCode: 403,
        body: {
          error: 'control_channel_mismatch',
          message: 'Deployment control_channel_id does not match registered channel for this node.',
          detail_code: 'control_channel_mismatch',
        },
      };
    }

    if (!isSafeReleaseDirName(op.release_id)) {
      this.emitAudit({
        node_id: this.nodeId,
        control_channel_id: req.control_channel_id,
        operation_kind: op.kind,
        release_id: op.release_id,
        outcome: 'rejected',
        detail_code: 'invalid_release_id',
        requested_by: params.requestedBy,
      });
      return {
        statusCode: 400,
        body: {
          error: 'invalid_release_id',
          message: 'Release identifier failed strict path-safety validation.',
          detail_code: 'invalid_release_id',
        },
      };
    }

    // 2. Idempotency / replay protection
    const idemKey = (params.headerIdempotencyKey ?? req.idempotency_key)?.trim();
    const fingerprint = createHash('sha256').update(JSON.stringify(op)).digest('hex');
    if (idemKey) {
      const cached = this.idempotencyCache.get(idemKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          this.emitAudit({
            node_id: this.nodeId,
            control_channel_id: req.control_channel_id,
            operation_kind: op.kind,
            release_id: op.release_id,
            outcome: 'rejected',
            detail_code: 'idempotency_conflict',
            requested_by: params.requestedBy,
          });
          return {
            statusCode: 409,
            body: {
              error: 'idempotency_conflict',
              message: 'Idempotency key was already used for a different deployment operation.',
              detail_code: 'idempotency_conflict',
            },
          };
        }
        this.emitAudit({
          node_id: this.nodeId,
          control_channel_id: req.control_channel_id,
          operation_kind: op.kind,
          release_id: op.release_id,
          outcome: 'replayed',
          detail_code: 'idempotent_replay',
          requested_by: params.requestedBy,
        });
        return cached.response;
      }
    }

    // 3. Require managed installRoot with symlink/junction rejection
    if (!this.installRoot) {
      return {
        statusCode: 409,
        body: {
          error: 'unmanaged_node',
          message: 'Node is not running under a managed KDK_INSTALL_ROOT release layout.',
          detail_code: 'install_root_unconfigured',
        },
      };
    }

    try {
      assertNoSymlinkPath(this.installRoot);
    } catch {
      return {
        statusCode: 400,
        body: {
          error: 'unsafe_install_root',
          message: 'Managed install_root contains a symbolic link or junction.',
          detail_code: 'symlink_rejected',
        },
      };
    }

    let response: AgentDeploymentHandlerResponse;
    switch (op.kind) {
      case 'preflight':
        response = await this.handlePreflight(op.release_id);
        break;
      case 'stage':
        response = await this.handleStage(op.release_id, op.artifact_ref, op.expected_sha256);
        break;
      case 'stage_release':
        response = await this.handleStage(op.release_id, op.artifact_ref, op.manifest_sha256);
        break;
      case 'switch':
        response = await this.handleSwitch(op.release_id, {
          expectedCommit: op.expected_commit,
          allowDowngrade: op.allow_downgrade === true,
          reason: op.reason,
        });
        break;
      case 'activate_release':
        response = await this.handleSwitch(op.release_id, {
          expectedCommit: op.expected_commit,
          allowDowngrade: op.allow_downgrade === true,
          reason: `activate_release:${op.release_id}`,
        });
        break;
      case 'health_check':
        response = this.handleHealthCheck(op.release_id, op.expected_commit);
        break;
      case 'rollback':
        response = await this.handleRollback(op.release_id, op.reason);
        break;
    }

    const accepted = response.statusCode >= 200 && response.statusCode < 300;
    const detailCode =
      'evidence' in response.body
        ? response.body.evidence?.detail_code ?? (accepted ? 'ok' : 'failed')
        : 'detail_code' in response.body && response.body.detail_code
          ? response.body.detail_code
          : 'rejected';

    this.emitAudit({
      node_id: this.nodeId,
      control_channel_id: req.control_channel_id,
      operation_kind: op.kind,
      release_id: op.release_id,
      outcome: accepted ? 'accepted' : 'rejected',
      detail_code: detailCode,
      requested_by: params.requestedBy,
    });

    if (idemKey && accepted) {
      this.recordIdempotency(idemKey, fingerprint, response);
    }
    return response;
  }

  private async handlePreflight(releaseId: string): Promise<AgentDeploymentHandlerResponse> {
    const root = this.installRoot!;
    try {
      await fsp.mkdir(path.join(root, 'releases'), { recursive: true });
      assertNoSymlinkPath(path.join(root, 'releases'));
      await fsp.access(root, fs.constants.W_OK);
    } catch {
      return {
        statusCode: 500,
        body: {
          error: 'preflight_failed',
          message: 'Managed install_root is not writable or failed path safety checks.',
          detail_code: 'install_root_not_writable',
        },
      };
    }

    return {
      statusCode: 200,
      body: {
        accepted: true,
        operation_id: `op_${randomUUID()}`,
        release_id: releaseId,
        evidence: {
          observed_commit: this.currentCommit,
          health: 'healthy',
          detail_code: 'preflight_ok',
        },
      },
    };
  }

  private async resolveAndVerifyArtifact(
    artifactRef: string,
    expectedSha256: string,
    stagingFile: string,
  ): Promise<{ ok: true } | { ok: false; statusCode: number; detailCode: string; message: string }> {
    const normalizedExpected = expectedSha256.trim().toLowerCase();

    if (/^https?:\/\//i.test(artifactRef)) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(artifactRef);
      } catch {
        return { ok: false, statusCode: 400, detailCode: 'invalid_artifact_url', message: 'Invalid artifact URL.' };
      }
      const allowedHost = this.allowedDownloadHosts.has(parsedUrl.hostname);
      const allowedPrivateHttp = parsedUrl.protocol === 'http:'
        && allowedHost && isLoopbackOrTailscaleHostname(parsedUrl.hostname);
      if ((!allowedHost || (parsedUrl.protocol !== 'https:' && !allowedPrivateHttp))) {
        return {
          ok: false,
          statusCode: 403,
          detailCode: 'artifact_origin_disallowed',
          message: `Artifact download origin '${parsedUrl.origin}' is not allowlisted.`,
        };
      }
      const customHubHost = !DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS.has(parsedUrl.hostname);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_DOWNLOAD_TIMEOUT_MS);
      try {
        const res = await this.fetchImpl(parsedUrl.toString(), {
          signal: controller.signal,
          redirect: customHubHost ? 'manual' : 'follow',
        });
        if (customHubHost && res.status >= 300 && res.status < 400) {
          return {
            ok: false,
            statusCode: 403,
            detailCode: 'artifact_redirect_disallowed',
            message: 'Hub Release cache downloads must not redirect.',
          };
        }
        if (res.url) {
          const finalUrl = new URL(res.url);
          const finalHostAllowed = this.allowedDownloadHosts.has(finalUrl.hostname);
          const finalPrivateHttp = finalUrl.protocol === 'http:'
            && finalHostAllowed && isLoopbackOrTailscaleHostname(finalUrl.hostname);
          if (!finalHostAllowed || (finalUrl.protocol !== 'https:' && !finalPrivateHttp)) {
            return {
              ok: false,
              statusCode: 403,
              detailCode: 'artifact_redirect_disallowed',
              message: `Artifact redirect origin '${finalUrl.origin}' is not allowlisted.`,
            };
          }
        }
        if (!res.ok) {
          return {
            ok: false,
            statusCode: 502,
            detailCode: 'artifact_download_failed',
            message: `Artifact download failed with HTTP ${res.status}.`,
          };
        }
        const buf = Buffer.from(await res.arrayBuffer());
        await fsp.writeFile(stagingFile, buf, { mode: 0o600 });
      } catch {
        return {
          ok: false,
          statusCode: 502,
          detailCode: 'artifact_download_failed',
          message: 'Artifact download failed or timed out.',
        };
      } finally {
        clearTimeout(timer);
      }
    } else if (this.allowLocalArtifactDir) {
      const candidate = path.resolve(this.allowLocalArtifactDir, artifactRef);
      const rel = path.relative(this.allowLocalArtifactDir, candidate);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return {
          ok: false,
          statusCode: 403,
          detailCode: 'artifact_path_traversal',
          message: 'Local artifact reference escapes allowlisted artifact directory.',
        };
      }
      try {
        assertNoSymlinkPath(candidate);
        await fsp.copyFile(candidate, stagingFile);
      } catch {
        return {
          ok: false,
          statusCode: 404,
          detailCode: 'artifact_not_found',
          message: 'Local artifact file not found or rejected.',
        };
      }
    } else {
      return {
        ok: false,
        statusCode: 403,
        detailCode: 'artifact_origin_disallowed',
        message: 'Only allowlisted HTTPS release artifact URLs are permitted.',
      };
    }

    const actualSha = await computeFileSha256(stagingFile);
    if (actualSha !== normalizedExpected) {
      return {
        ok: false,
        statusCode: 422,
        detailCode: 'sha256_mismatch',
        message: 'Artifact SHA-256 checksum does not match expected digest.',
      };
    }

    return { ok: true };
  }

  private async handleStage(
    releaseId: string,
    artifactRef: string,
    expectedSha256: string,
  ): Promise<AgentDeploymentHandlerResponse> {
    const root = this.installRoot!;
    const releasesDir = path.join(root, 'releases');
    const targetDir = getReleaseDirectoryPath(root, releaseId);
    const targetEntry = getReleaseEntrypointPath(root, releaseId);

    // Idempotent if already staged cleanly
    if (fs.existsSync(targetEntry)) {
      try {
        assertNoSymlinkPath(targetDir);
        return {
          statusCode: 200,
          body: {
            accepted: true,
            operation_id: `op_${randomUUID()}`,
            release_id: releaseId,
            evidence: { detail_code: 'already_staged' },
          },
        };
      } catch {
        return {
          statusCode: 400,
          body: {
            error: 'unsafe_release_path',
            message: 'Existing release directory failed symlink safety verification.',
            detail_code: 'symlink_rejected',
          },
        };
      }
    }

    const stagingRoot = path.join(root, '.staging');
    const nonce = randomBytes(4).toString('hex');
    const archiveExt = artifactRef.toLowerCase().endsWith('.tar.gz') ? '.tar.gz' : '.tgz';
    const stagingArchive = path.join(stagingRoot, `${releaseId}.${nonce}${archiveExt}`);
    const stagingExtractDir = path.join(stagingRoot, `${releaseId}.${nonce}.extract`);

    try {
      await fsp.mkdir(releasesDir, { recursive: true });
      await fsp.mkdir(stagingRoot, { recursive: true });
      assertNoSymlinkPath(releasesDir);
      assertNoSymlinkPath(stagingRoot);

      const resolved = await this.resolveAndVerifyArtifact(artifactRef, expectedSha256, stagingArchive);
      if (!resolved.ok) {
        return {
          statusCode: resolved.statusCode,
          body: {
            error: resolved.detailCode,
            message: resolved.message,
            detail_code: resolved.detailCode,
          },
        };
      }

      await this.extractArchive(stagingArchive, stagingExtractDir);
      await assertNoSymlinksInsideTree(stagingExtractDir);

      const stagedEntry = path.join(stagingExtractDir, 'dist', 'dispatcher', 'cli', 'index.js');
      if (!fs.existsSync(stagedEntry)) {
        return {
          statusCode: 422,
          body: {
            error: 'invalid_release_artifact',
            message: 'Extracted release artifact is missing dist/dispatcher/cli/index.js.',
            detail_code: 'missing_entrypoint',
          },
        };
      }

      const stagedNodeModules = path.join(stagingExtractDir, 'node_modules');
      let hasNodeModules = false;
      try {
        hasNodeModules = fs.statSync(stagedNodeModules).isDirectory();
      } catch {
        hasNodeModules = false;
      }
      if (!hasNodeModules) {
        return {
          statusCode: 422,
          body: {
            error: 'invalid_release_artifact',
            message: 'Extracted release artifact is missing bundled node_modules/. Publish and deploy *-universal.tar.gz instead of a bare npm .tgz.',
            detail_code: 'missing_dependencies',
          },
        };
      }

      await fsp.rename(stagingExtractDir, targetDir);
      return {
        statusCode: 200,
        body: {
          accepted: true,
          operation_id: `op_${randomUUID()}`,
          release_id: releaseId,
          evidence: { detail_code: 'staged' },
        },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isSymlink = msg.includes('symlink');
      return {
        statusCode: isSymlink ? 422 : 500,
        body: {
          error: isSymlink ? 'symlink_rejected' : 'stage_failed',
          message: isSymlink ? 'Release artifact contained a disallowed symbolic link.' : 'Failed to stage release artifact.',
          detail_code: isSymlink ? 'symlink_rejected' : 'stage_failed',
        },
      };
    } finally {
      await fsp.rm(stagingArchive, { force: true }).catch(() => {});
      await fsp.rm(stagingExtractDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async handleSwitch(
    releaseId: string,
    options: { expectedCommit?: string; allowDowngrade: boolean; reason?: string },
  ): Promise<AgentDeploymentHandlerResponse> {
    const root = this.installRoot!;
    const targetDir = getReleaseDirectoryPath(root, releaseId);
    const targetEntry = getReleaseEntrypointPath(root, releaseId);

    if (!fs.existsSync(targetEntry)) {
      return {
        statusCode: 404,
        body: {
          error: 'release_not_staged',
          message: `Release '${releaseId}' is not staged under managed install_root.`,
          detail_code: 'release_not_staged',
        },
      };
    }

    try {
      assertNoSymlinkPath(targetDir);
    } catch {
      return {
        statusCode: 400,
        body: {
          error: 'unsafe_release_path',
          message: 'Staged release directory failed symlink safety verification.',
          detail_code: 'symlink_rejected',
        },
      };
    }

    const pointer = readReleasePointer(root);
    if (!pointer) {
      return {
        statusCode: 409,
        body: {
          error: 'pointer_not_initialized',
          message: 'active-release.json is not initialized in managed install_root.',
          detail_code: 'pointer_not_initialized',
        },
      };
    }

    // Prevent same-version or downgrade switch unless explicitly requested
    if (!options.allowDowngrade) {
      if (pointer.active === releaseId) {
        return {
          statusCode: 409,
          body: {
            error: 'same_version_rejected',
            message: `Release '${releaseId}' is already active.`,
            detail_code: 'same_version_rejected',
          },
        };
      }
      const activeSemver = parseSemverTuple(pointer.active);
      const targetSemver = parseSemverTuple(releaseId);
      if (activeSemver && targetSemver && compareSemverTuples(targetSemver, activeSemver) <= 0) {
        return {
          statusCode: 409,
          body: {
            error: 'downgrade_rejected',
            message: `Refusing same-version or downgrade switch from '${pointer.active}' to '${releaseId}' without explicit allow_downgrade.`,
            detail_code: 'downgrade_rejected',
          },
        };
      }
    }

    stagePendingRelease(root, releaseId, {
      reason: options.reason ?? `hub_switch:${releaseId}`,
    });

    this.scheduleRestart?.({
      reason: `deployment_switch:${releaseId}`,
      delayMs: 500,
    });

    return {
      statusCode: 200,
      body: {
        accepted: true,
        operation_id: `op_${randomUUID()}`,
        release_id: releaseId,
        evidence: {
          observed_commit: this.currentCommit,
          health: 'unknown',
          detail_code: 'switch_scheduled',
        },
      },
    };
  }

  private handleHealthCheck(releaseId: string, expectedCommit: string): AgentDeploymentHandlerResponse {
    const pointer = this.installRoot ? readReleasePointer(this.installRoot) : null;
    if (pointer?.last_switch_status === 'rolled_back') {
      return {
        statusCode: 200,
        body: {
          accepted: false,
          operation_id: `op_${randomUUID()}`,
          release_id: releaseId,
          evidence: {
            observed_commit: this.currentCommit,
            health: 'unhealthy',
            detail_code: 'watchdog_rolled_back',
          },
        },
      };
    }

    if (pointer?.pending) {
      return {
        statusCode: 200,
        body: {
          accepted: false,
          operation_id: `op_${randomUUID()}`,
          release_id: releaseId,
          evidence: {
            observed_commit: this.currentCommit,
            health: 'unhealthy',
            detail_code: 'switch_pending',
          },
        },
      };
    }

    const activeMatches = pointer?.active === releaseId;
    const expectedNorm = expectedCommit.trim().toLowerCase();
    const currentNorm = this.currentCommit.trim().toLowerCase();
    const commitMatches =
      FULL_COMMIT_HEX_RE.test(expectedNorm) &&
      FULL_COMMIT_HEX_RE.test(currentNorm) &&
      currentNorm === expectedNorm;

    const healthy = activeMatches && commitMatches;
    if (healthy && this.installRoot && pointer) {
      const protectedIds = [releaseId, pointer.active, pointer.pending, pointer.previous].filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      );
      void pruneManagedReleases(path.join(this.installRoot, 'releases'), protectedIds, 3).catch(() => []);
    }
    const detailCode = healthy
      ? 'healthy'
      : !activeMatches && !commitMatches
        ? 'version_mismatch'
        : !activeMatches
          ? 'release_mismatch'
          : 'commit_mismatch';
    return {
      statusCode: 200,
      body: {
        accepted: healthy,
        operation_id: `op_${randomUUID()}`,
        release_id: releaseId,
        evidence: {
          observed_commit: this.currentCommit,
          health: healthy ? 'healthy' : 'unhealthy',
          detail_code: detailCode,
        },
      },
    };
  }

  private async handleRollback(releaseId: string, reason?: string): Promise<AgentDeploymentHandlerResponse> {
    const root = this.installRoot!;
    const pointer = readReleasePointer(root);
    if (!pointer) {
      return {
        statusCode: 409,
        body: {
          error: 'pointer_not_initialized',
          message: 'active-release.json is not initialized in managed install_root.',
          detail_code: 'pointer_not_initialized',
        },
      };
    }

    // Never roll back onto the failed releaseId itself; prefer the previous known-good release
    // when active already points at releaseId, or keep active when the failed release never took over.
    const candidates: string[] = [];
    if (pointer.active === releaseId) {
      if (pointer.previous && pointer.previous !== releaseId) {
        candidates.push(pointer.previous);
      }
    } else {
      if (pointer.active && pointer.active !== releaseId) {
        candidates.push(pointer.active);
      }
      if (pointer.previous && pointer.previous !== releaseId && !candidates.includes(pointer.previous)) {
        candidates.push(pointer.previous);
      }
    }

    let rollbackTarget: string | null = null;
    let sawUnsafeCandidate = false;
    for (const candidate of candidates) {
      if (!isSafeReleaseDirName(candidate)) continue;
      const entry = getReleaseEntrypointPath(root, candidate);
      if (!fs.existsSync(entry)) continue;
      try {
        assertNoSymlinkPath(getReleaseDirectoryPath(root, candidate));
        rollbackTarget = candidate;
        break;
      } catch {
        sawUnsafeCandidate = true;
      }
    }

    if (!rollbackTarget) {
      return {
        statusCode: sawUnsafeCandidate ? 400 : 404,
        body: {
          error: sawUnsafeCandidate ? 'unsafe_release_path' : 'rollback_target_missing',
          message: sawUnsafeCandidate
            ? 'Rollback release directory failed symlink safety verification.'
            : `No safe previous rollback release found excluding failed '${releaseId}'.`,
          detail_code: sawUnsafeCandidate ? 'symlink_rejected' : 'rollback_target_missing',
        },
      };
    }

    const needsRestart = pointer.active !== rollbackTarget || pointer.pending !== null;
    const ts = new Date().toISOString();
    writeReleasePointerAtomic(root, {
      ...pointer,
      active: rollbackTarget,
      pending: null,
      pending_attempts: 0,
      updated_at: ts,
      last_switch_status: 'rolled_back',
      last_switch_reason: (reason ?? `hub_rollback:${rollbackTarget}`).slice(0, 256),
      last_switch_at: ts,
    });

    if (needsRestart) {
      this.scheduleRestart?.({
        reason: `deployment_rollback:${rollbackTarget}`,
        delayMs: 500,
      });
    }

    return {
      statusCode: 200,
      body: {
        accepted: true,
        operation_id: `op_${randomUUID()}`,
        release_id: releaseId,
        evidence: {
          observed_commit: this.currentCommit,
          health: needsRestart ? 'unknown' : 'healthy',
          detail_code: needsRestart ? 'rollback_scheduled' : 'rollback_already_active',
        },
      },
    };
  }
}
