import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ArtifactEntry, ComputeNodeConfig } from '../core/types.js';
import type { StateStore } from '../core/state-store.js';
import {
  assertDeploymentTargetsEligibleV1,
  DeploymentProfileStore,
  type DeploymentProfileOwner,
  type DeploymentProfileV1,
} from '../core/deployment-profile.js';
import {
  resolveTrustedDeploymentTransportBinding,
  selectDeploymentTransportProvider,
  type DeploymentTransportProvider,
  type TrustedDeploymentTransportBinding,
} from '../core/deployment-transport.js';
import { DeploymentCore, type DeploymentAuditRecord } from '../core/deployment-core.js';
import { DeploymentLockManager } from '../core/deployment-rollout.js';
import { formatReleaseId } from '../core/release-download-grant.js';

export interface OpsDeploymentAuthorization {
  profileStorePath: string;
  requester: DeploymentProfileOwner;
  listNodes: () => ComputeNodeConfig[];
  probeNode: (nodeId: string) => Promise<{ online: boolean; checkedAt: string }>;
  /** Production remains fail-closed until audited transport drivers are wired. */
  providers: readonly DeploymentTransportProvider[];
  locksDir?: string;
  onAudit?: (record: DeploymentAuditRecord) => void;
}

export interface AuthorizedDeploymentTarget {
  node: ComputeNodeConfig;
  profile: DeploymentProfileV1;
  binding: TrustedDeploymentTransportBinding;
  provider: DeploymentTransportProvider;
}

/**
 * Authorization order is intentional and security-sensitive:
 * owner/tenant + deploy_enabled + fresh-online gate first; only then resolve
 * Hub registry transport metadata and select an injected provider.
 */
export async function prepareAuthorizedDeploymentTargets(
  nodeIds: readonly string[],
  authorization: OpsDeploymentAuthorization | undefined,
): Promise<AuthorizedDeploymentTarget[]> {
  if (!authorization) throw new Error('Deployment blocked: runtime authorization context unavailable');
  if (!Array.isArray(authorization.providers)) throw new Error('Deployment blocked: transport providers unavailable');
  const registeredNodes = authorization.listNodes();
  await assertDeploymentTargetsEligibleV1({
    store: new DeploymentProfileStore(authorization.profileStorePath),
    nodeIds,
    registeredNodes,
    requester: authorization.requester,
    probeNode: authorization.probeNode,
  });

  const store = new DeploymentProfileStore(authorization.profileStorePath);
  return nodeIds.map((nodeId) => {
    const node = registeredNodes.find((item) => item.id === nodeId);
    const profile = store.getProfile(nodeId, registeredNodes);
    if (!node || !profile) throw new Error(`Deployment blocked for '${nodeId}': registry or profile unavailable`);
    const binding = resolveTrustedDeploymentTransportBinding(node, profile);
    const provider = selectDeploymentTransportProvider(profile, binding, authorization.providers);
    return { node, profile, binding, provider };
  });
}

interface ResolvedArtifact {
  artifact: string;
  version: string;
  platform: 'linux' | 'macos' | 'windows' | 'any';
  arch: string;
  artifactSha256: string;
  manifestSha256: string;
  expectedCommit: string;
}

function findRepo(workdir: string): string {
  let dir = path.resolve(workdir);
  while (true) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, 'utf8')).name === 'kestreldock') return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('KestrelDock repository not found in role workspace');
}

function resolveArtifact(repo: string, args: Record<string, unknown>): ResolvedArtifact {
  const relative = typeof args.artifact === 'string' ? args.artifact : '';
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
    throw new Error('artifact must be a repository-relative path under artifacts/deploy');
  }
  const base = path.join(repo, 'artifacts/deploy');
  const file = path.resolve(repo, relative);
  if (!file.startsWith(base + path.sep)
    || !/^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-(?:universal|linux-x64|linux-arm64|macos-arm64)\.tar\.gz$/.test(path.basename(file))) {
    throw new Error('Only official universal or platform KestrelDock release artifacts under artifacts/deploy are accepted');
  }
  const stat = fs.lstatSync(file);
  const manifestPath = file + '.manifest.json';
  const manifestStat = fs.lstatSync(manifestPath);
  if (!stat.isFile() || stat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error('Artifact and manifest must be regular non-symlink files');
  }
  const artifactBytes = fs.readFileSync(file);
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, any>;
  const artifactSha256 = createHash('sha256').update(artifactBytes).digest('hex');
  const version = typeof manifest.version === 'string' ? manifest.version : '';
  const validVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/.test(version);
  const isUniversal = manifest.target?.platform === 'any' && manifest.target?.arch === 'any';
  const expectedFileName = isUniversal
    ? `kestreldock-v${version}-universal.tar.gz`
    : `kestreldock-v${version}-${manifest.target?.platform === 'darwin' ? 'macos' : String(manifest.target?.platform ?? '')}-${String(manifest.target?.arch ?? '')}.tar.gz`;
  const resolvedPlatform: ResolvedArtifact['platform'] = isUniversal
    ? 'any'
    : manifest.target?.platform === 'darwin' || manifest.target?.platform === 'macos'
      ? 'macos'
      : manifest.target?.platform === 'windows'
        ? 'windows'
        : 'linux';
  const validTarget = isUniversal || (
    ['linux', 'darwin', 'macos'].includes(String(manifest.target?.platform ?? ''))
    && ['x64', 'arm64'].includes(String(manifest.target?.arch ?? ''))
  );
  if (manifest.schemaVersion !== 1 || manifest.package !== 'kestreldock' || !validVersion
    || !validTarget
    || path.basename(file) !== expectedFileName
    || manifest.deployable !== true || manifest.dirty !== false
    || !Array.isArray(manifest.dirtyPaths) || manifest.dirtyPaths.length !== 0
    || typeof manifest.gitCommit !== 'string' || !/^[a-f0-9]{40}$/.test(manifest.gitCommit)
    || manifest.sha256 !== artifactSha256) {
    throw new Error('Manifest must identify a clean, deployable universal or platform artifact with a matching SHA-256 and commit');
  }
  return {
    artifact: file,
    version: String(manifest.version),
    platform: resolvedPlatform,
    arch: String(manifest.target.arch),
    artifactSha256,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    expectedCommit: manifest.gitCommit,
  };
}

function selectNodeIds(value: unknown, registeredNodes: readonly ComputeNodeConfig[]): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new Error('node_ids must be a non-empty array of Hub-registered node IDs');
  }
  const selected: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !registeredNodes.some((node) => node.id === item)) {
      throw new Error('Unregistered node ID: ' + String(item));
    }
    if (selected.includes(item)) throw new Error('Duplicate node ID: ' + item);
    selected.push(item);
  }
  return selected;
}

async function output(
  state: StateStore,
  runId: string,
  tool: string,
  summary: string,
  markdown: string,
  stats: Record<string, unknown>,
  ok = true,
) {
  const artifact = await state.writeArtifact(runId, tool + '.md', markdown, 'text/markdown; charset=utf-8');
  return { tool, ok, summary, contextMarkdown: markdown, stats, artifacts: [artifact as ArtifactEntry] };
}

export async function runOpsNodeHealth(
  _workdir: string,
  runId: string,
  state: StateStore,
  args: Record<string, unknown>,
  _signal?: AbortSignal,
  authorization?: OpsDeploymentAuthorization,
) {
  if (!authorization) throw new Error('Node health check unavailable: Hub registry context missing');
  const allNodes = authorization.listNodes();
  const requestedIds = Array.isArray(args.node_ids) && args.node_ids.length > 0
    ? selectNodeIds(args.node_ids, allNodes)
    : allNodes.map((n) => n.id);
  const selectedNodes = requestedIds
    .map((id) => allNodes.find((n) => n.id === id))
    .filter((n): n is ComputeNodeConfig => Boolean(n));

  const results = await Promise.all(
    selectedNodes.map(async (node) => {
      if (!node.enabled) {
        return {
          node_id: node.id,
          enabled: false,
          online: false,
          checked_at: new Date().toISOString(),
          readonly_only: node.readonly_only,
          deployment_transport: node.deployment_transport?.provider ?? null,
        };
      }
      try {
        const probe = await authorization.probeNode(node.id);
        return {
          node_id: node.id,
          enabled: true,
          online: probe.online,
          checked_at: probe.checkedAt,
          readonly_only: node.readonly_only,
          deployment_transport: node.deployment_transport?.provider ?? null,
        };
      } catch {
        return {
          node_id: node.id,
          enabled: true,
          online: false,
          checked_at: new Date().toISOString(),
          readonly_only: node.readonly_only,
          deployment_transport: node.deployment_transport?.provider ?? null,
        };
      }
    }),
  );

  const onlineCount = results.filter((r) => r.online).length;
  const lines = [
    '# KDK Hub Node Health Probe',
    '',
    `- Checked at: ${new Date().toISOString()}`,
    `- Online: ${onlineCount}/${results.length}`,
    '',
  ];
  for (const r of results) {
    lines.push(
      `## ${r.node_id}`,
      '',
      `- Online: ${r.online}`,
      `- Enabled: ${r.enabled}`,
      `- Read-only: ${r.readonly_only}`,
      `- Deployment transport: ${r.deployment_transport ?? 'not configured'}`,
      `- Checked at: ${r.checked_at}`,
      '',
    );
  }
  return output(
    state,
    runId,
    'ops_node_health',
    `Probed ${results.length} registered node(s): ${onlineCount} online.`,
    lines.join('\n'),
    { nodes: results, online_count: onlineCount, total_count: results.length },
  );
}

export async function runOpsNodeInventory(
  _workdir: string,
  runId: string,
  state: StateStore,
  _args: Record<string, unknown>,
  _signal?: AbortSignal,
  authorization?: OpsDeploymentAuthorization,
) {
  if (!authorization) throw new Error('Node inventory unavailable: Hub registry context missing');
  const nodes = authorization.listNodes();
  const lines = ['# KDK Hub Node Registry Inventory', '', '- Checked at: ' + new Date().toISOString(), ''];
  const entries = nodes.map((node) => ({
    node_id: node.id,
    enabled: node.enabled,
    readonly_only: node.readonly_only,
    deployment_transport: node.deployment_transport?.provider ?? null,
  }));
  for (const node of entries) {
    lines.push(`## ${node.node_id}`, '', `- Enabled: ${node.enabled}`, `- Read-only: ${node.readonly_only}`,
      `- Deployment transport: ${node.deployment_transport ?? 'not configured'}`, '');
  }
  return output(state, runId, 'ops_node_inventory', `Listed ${entries.length} Hub-registered compute nodes.`,
    lines.join('\n'), { nodes: entries, remote_probe_performed: false });
}

export async function runOpsDeployPreflight(
  workdir: string,
  runId: string,
  state: StateStore,
  args: Record<string, unknown>,
  _signal?: AbortSignal,
  authorization?: OpsDeploymentAuthorization,
) {
  const repo = findRepo(workdir);
  const artifact = resolveArtifact(repo, args);
  if (!authorization) throw new Error('Deployment blocked: runtime authorization context unavailable');
  const ids = selectNodeIds(args.node_ids, authorization.listNodes());
  const targets = await prepareAuthorizedDeploymentTargets(ids, authorization);
  const releaseId = formatReleaseId(artifact.version, artifact.manifestSha256);
  const core = new DeploymentCore({ onAudit: authorization.onAudit });
  const releaseSpec = {
    releaseId,
    artifactRef: pathToFileURL(artifact.artifact).href,
    manifestSha256: artifact.manifestSha256,
    artifact: {
      version: artifact.version,
      gitCommit: artifact.expectedCommit,
      platform: artifact.platform,
      arch: artifact.arch,
      sha256: artifact.artifactSha256,
    },
  };
  const lines = ['# KDK Deployment Preflight', '', `- Version: ${artifact.version}`, `- Release: ${releaseId}`, `- Nodes: ${ids.join(', ')}`, ''];
  for (const target of targets) {
    await core.preflight(target, releaseSpec);
    lines.push(`## ${target.node.id}`, '', '- Preflight: accepted by authorized transport provider', '');
  }
  return output(state, runId, 'ops_deploy_preflight', `Preflight accepted for ${ids.length} node(s) at ${artifact.version}.`,
    lines.join('\n'), { version: artifact.version, release_id: releaseId, nodes: ids, preflight: 'accepted' });
}

export async function runOpsNodeMigration(
  _workdir: string,
  _runId: string,
  _state: StateStore,
  _args: Record<string, unknown>,
  _signal?: AbortSignal,
  _authorization?: OpsDeploymentAuthorization,
): Promise<never> {
  throw new Error('Node layout migration is unsupported by the typed DeploymentTransport contract; legacy SSH/SCP migration is disabled');
}

export async function runOpsDeployRelease(
  workdir: string,
  runId: string,
  state: StateStore,
  args: Record<string, unknown>,
  _signal?: AbortSignal,
  authorization?: OpsDeploymentAuthorization,
) {
  const repo = findRepo(workdir);
  const artifact = resolveArtifact(repo, args);
  if (!authorization) throw new Error('Deployment blocked: runtime authorization context unavailable');
  const ids = selectNodeIds(args.node_ids, authorization.listNodes());
  if (ids.length !== 1) throw new Error('Deploy one node at a time; verify the canary before starting another node');
  const confirm = `DEPLOY ${artifact.version} TO ${ids.join(',')}`;
  if (args.confirmation !== confirm) throw new Error('Deployment requires exact confirmation: ' + confirm);
  const targets = await prepareAuthorizedDeploymentTargets(ids, authorization);
  const target = targets[0];
  if (!target) throw new Error('Deployment blocked: authorized target resolution failed');
  const releaseId = formatReleaseId(artifact.version, artifact.manifestSha256);
  const core = new DeploymentCore({
    lockManager: authorization.locksDir ? new DeploymentLockManager(authorization.locksDir) : undefined,
    onAudit: authorization.onAudit,
  });
  const outcome = await core.deployRelease(
    target,
    {
      releaseId,
      artifactRef: pathToFileURL(artifact.artifact).href,
      manifestSha256: artifact.manifestSha256,
      artifact: {
        version: artifact.version,
        gitCommit: artifact.expectedCommit,
        platform: artifact.platform,
        arch: artifact.arch,
        sha256: artifact.artifactSha256,
      },
    },
    { runId, skipPreflight: true },
  );
  if (!outcome.ok) {
    const rollbackNote = outcome.rollback_verified
      ? ' (rollback accepted)'
      : outcome.rollback_attempted
        ? ' (rollback attempted)'
        : '';
    throw new Error(
      `Deployment lifecycle failed for '${target.node.id}': ${outcome.error_code ?? 'unknown transport failure'}${rollbackNote}`,
    );
  }
  const lines = [
    '# KDK Release Deployment',
    '',
    `- Version: ${artifact.version}`,
    `- Release: ${releaseId}`,
    `- Node: ${target.node.id}`,
    `- Adapter: ${outcome.adapter}`,
    '- Transport: injected trusted provider',
    '- Stage: accepted',
    '- Activation: accepted',
    '- Health: healthy',
    `- Commit: ${artifact.expectedCommit}`,
  ];
  return output(state, runId, 'ops_deploy_release', `Deployed KestrelDock ${artifact.version} to ${target.node.id} with healthy commit evidence.`,
    lines.join('\n'), { version: artifact.version, release_id: releaseId, nodes: ids, health: 'healthy', commit: artifact.expectedCommit, audit_count: outcome.audit.length });
}
