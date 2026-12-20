import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ArtifactEntry, ComputeNodeConfig } from '../core/types.js';
import type { StateStore } from '../core/state-store.js';
import { assertDeploymentTargetsEligibleV1, DeploymentProfileStore, type DeploymentProfileOwner } from '../core/deployment-profile.js';

const execFileAsync = promisify(execFile);
const NODE_IDS = ['shanghai-vps', 'nanjing-vps', 'tokyo-vps', 'google-vps'] as const;
type NodeId = typeof NODE_IDS[number];

export interface OpsDeploymentAuthorization {
  profileStorePath: string;
  requester: DeploymentProfileOwner;
  listNodes: () => ComputeNodeConfig[];
  probeNode: (nodeId: string) => Promise<{ online: boolean; checkedAt: string }>;
}

async function assertOpsDeploymentAuthorized(
  nodeIds: readonly string[],
  authorization: OpsDeploymentAuthorization | undefined,
): Promise<void> {
  if (!authorization) throw new Error('Deployment blocked: runtime authorization context unavailable');
  await assertDeploymentTargetsEligibleV1({
    store: new DeploymentProfileStore(authorization.profileStorePath),
    nodeIds,
    registeredNodes: authorization.listNodes(),
    requester: authorization.requester,
    probeNode: authorization.probeNode,
  });
}

interface NodeTarget {
  id: NodeId;
  target: string;
  healthUrl: string;
  root: string;
  service: string;
  sshOptions?: string[];
}

function targets(): Record<NodeId, NodeTarget> {
  const home = os.homedir();
  return {
    'shanghai-vps': { id: 'shanghai-vps', target: 'ubuntu@100.106.33.87', healthUrl: 'http://100.106.33.87:8790/health', root: '/opt/kestreldock', service: 'kdk.service' },
    'nanjing-vps': { id: 'nanjing-vps', target: 'ubuntu@100.67.30.12', healthUrl: 'http://100.67.30.12:8790/health', root: '/opt/kestreldock', service: 'kdk-nanjing.service' },
    'tokyo-vps': { id: 'tokyo-vps', target: 'ubuntu@100.93.230.97', healthUrl: 'http://100.93.230.97:8790/health', root: '/opt/kestreldock', service: 'kdk-tokyo.service' },
    'google-vps': {
      id: 'google-vps', target: 'xiaotianzh82_gmail_com@100.87.44.91',
      healthUrl: 'http://100.87.44.91:8790/health', root: '/opt/kestreldock', service: 'kdk-google-vps.service',
      sshOptions: ['-o', 'CheckHostIP=no', '-o', 'HostKeyAlias=compute.6587492782905508561',
        '-o', 'UserKnownHostsFile=' + path.join(home, '.ssh', 'google_compute_known_hosts'),
        '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'IdentitiesOnly=yes',
        '-i', path.join(home, '.ssh', 'google_compute_engine')],
    },
  };
}

function selectNodeIds(value: unknown, defaults: boolean): NodeId[] {
  if (value === undefined && defaults) return [...NODE_IDS];
  if (!Array.isArray(value) || value.length < 1 || value.length > NODE_IDS.length) {
    throw new Error('node_ids must be a non-empty array of registered Linux node IDs');
  }
  const selected: NodeId[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !NODE_IDS.includes(item as NodeId)) throw new Error('Unregistered node ID: ' + String(item));
    if (selected.includes(item as NodeId)) throw new Error('Duplicate node ID: ' + item);
    selected.push(item as NodeId);
  }
  return selected;
}

function sshArgs(target: NodeTarget): string[] {
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=10', ...(target.sshOptions || [])];
}

function findRepo(workdir: string): string {
  let dir = path.resolve(workdir);
  while (true) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg) && fs.existsSync(path.join(dir, 'scripts/deploy/push-release.mjs'))) {
      if (JSON.parse(fs.readFileSync(pkg, 'utf8')).name === 'kestreldock') return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('KestrelDock repository not found in role workspace');
}

function resolveArtifact(repo: string, args: Record<string, unknown>): { artifact: string; version: string } {
  const relative = typeof args.artifact === 'string' ? args.artifact : '';
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new Error('artifact must be a repository-relative path under artifacts/deploy');
  const base = path.join(repo, 'artifacts/deploy');
  const file = path.resolve(repo, relative);
  if (!file.startsWith(base + path.sep) || !/^kestreldock-v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?-linux-x64\.tar\.gz$/.test(path.basename(file))) {
    throw new Error('Only official Linux x64 KestrelDock release artifacts under artifacts/deploy are accepted');
  }
  const stat = fs.lstatSync(file);
  const manifestPath = file + '.manifest.json';
  const manifestStat = fs.lstatSync(manifestPath);
  if (!stat.isFile() || stat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('Artifact and manifest must be regular non-symlink files');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.version || manifest.target?.platform !== 'linux' || manifest.target?.arch !== 'x64') throw new Error('Manifest must identify a versioned Linux x64 artifact');
  return { artifact: file, version: manifest.version };
}

async function run(command: string, args: string[], cwd: string, timeout: number, signal?: AbortSignal) {
  const result = await execFileAsync(command, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, signal });
  return { stdout: result.stdout || '', stderr: result.stderr || '' };
}

async function output(state: StateStore, runId: string, tool: string, summary: string, markdown: string, stats: Record<string, unknown>, ok = true) {
  const artifact = await state.writeArtifact(runId, tool + '.md', markdown, 'text/markdown; charset=utf-8');
  return { tool, ok, summary, contextMarkdown: markdown, stats, artifacts: [artifact as ArtifactEntry] };
}

export async function runOpsNodeInventory(workdir: string, runId: string, state: StateStore, args: Record<string, unknown>, signal?: AbortSignal) {
  const ids = selectNodeIds(args.node_ids, true);
  const lines = ['# KDK Linux Node Inventory', '', '- Checked at: ' + new Date().toISOString(), ''];
  const results: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const node = targets()[id];
    const cmd = 'set -eu; echo hostname=$(hostname); echo service_state=$(sudo -n systemctl show ' + node.service +
      ' -p ActiveState --value); echo working_directory=$(sudo -n systemctl show ' + node.service +
      ' -p WorkingDirectory --value); echo current_release=$(readlink ' + node.root + '/current 2>/dev/null || true); echo health=$(curl -fsS --max-time 5 ' +
      node.healthUrl + '); df -P / | tail -n 1';
    try {
      const result = await run('ssh', [...sshArgs(node), node.target, cmd], workdir, 25_000, signal);
      lines.push('## ' + id, '', '~~~text', result.stdout.trim(), '~~~', '');
      results.push({ node_id: id, ssh: 'ok', output: result.stdout.trim() });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lines.push('## ' + id, '', '- SSH/status check failed: ' + message.slice(0, 500), '');
      results.push({ node_id: id, ssh: 'failed', error: message.slice(0, 500) });
    }
  }
  const allReachable = results.every((item) => item.ssh === 'ok');
  return output(state, runId, 'ops_node_inventory', 'Collected status for ' + ids.length + ' registered Linux nodes.', lines.join('\n'), { nodes: results, all_reachable: allReachable }, allReachable);
}

export async function runOpsDeployPreflight(workdir: string, runId: string, state: StateStore, args: Record<string, unknown>, signal?: AbortSignal, authorization?: OpsDeploymentAuthorization) {
  const repo = findRepo(workdir);
  const artifact = resolveArtifact(repo, args);
  const ids = selectNodeIds(args.node_ids, false);
  await assertOpsDeploymentAuthorized(ids, authorization);
  const script = path.join(repo, 'scripts/deploy/push-release.mjs');
  const lines = ['# KDK Deployment Preflight', '', '- Version: ' + artifact.version, '- Nodes: ' + ids.join(', '), ''];
  for (const id of ids) {
    const result = await run(process.execPath, [script, '--artifact', artifact.artifact, '--node', id, '--preflight-only'], repo, 90_000, signal);
    lines.push('## ' + id, '', result.stdout.trim(), result.stderr.trim(), '');
  }
  return output(state, runId, 'ops_deploy_preflight', 'Preflight passed for ' + ids.length + ' node(s) at ' + artifact.version + '.', lines.join('\n'), { version: artifact.version, nodes: ids, preflight: 'passed' });
}

export async function runOpsNodeMigration(workdir: string, runId: string, state: StateStore, args: Record<string, unknown>, signal?: AbortSignal, authorization?: OpsDeploymentAuthorization) {
  if (args.node_id !== 'google-vps') throw new Error('Only google-vps has a supported legacy layout migration');
  const mode = args.mode === 'apply' ? 'apply' : 'plan';
  if (mode === 'apply' && args.confirmation !== 'MIGRATE google-vps') throw new Error('Migration requires exact confirmation: MIGRATE google-vps');
  await assertOpsDeploymentAuthorized(['google-vps'], authorization);
  const repo = findRepo(workdir);
  const node = targets()['google-vps'];
  const helper = path.join(repo, 'scripts/deploy/service-migration.mjs');
  const stage = '/tmp/kdk-service-migration-' + runId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) + '.mjs';
  await run('scp', [...sshArgs(node), helper, node.target + ':' + stage], repo, 60_000, signal);
  const nodeExecutable = '/home/xiaotianzh82_gmail_com/.local/bin/node';
  const action = mode === 'apply'
    ? 'sudo -n ' + nodeExecutable + ' ' + stage + ' --node google-vps --mode apply --confirm "MIGRATE google-vps"'
    : nodeExecutable + ' ' + stage + ' --node google-vps --mode plan';
  const remote = 'set -eu; trap "rm -f -- ' + stage + '" EXIT; ' + action;
  const result = await run('ssh', [...sshArgs(node), node.target, remote], repo, 180_000, signal);
  return output(state, runId, 'ops_node_migrate_layout', 'Google VPS layout migration ' + mode + ' completed.', result.stdout.trim(), { node_id: 'google-vps', mode });
}

export async function runOpsDeployRelease(workdir: string, runId: string, state: StateStore, args: Record<string, unknown>, signal?: AbortSignal, authorization?: OpsDeploymentAuthorization) {
  const ids = selectNodeIds(args.node_ids, false);
  const repo = findRepo(workdir);
  const artifact = resolveArtifact(repo, args);
  if (ids.length !== 1) throw new Error('Deploy one node at a time; verify the canary before starting another node');
  const confirm = 'DEPLOY ' + artifact.version + ' TO ' + ids.join(',');
  if (args.confirmation !== confirm) throw new Error('Deployment requires exact confirmation: ' + confirm);
  await assertOpsDeploymentAuthorized(ids, authorization);
  const script = path.join(repo, 'scripts/deploy/push-release.mjs');
  const cliArgs = [script, '--artifact', artifact.artifact];
  for (const id of ids) cliArgs.push('--node', id);
  const result = await run(process.execPath, cliArgs, repo, 20 * 60_000, signal);
  const markdown = ['# KDK Release Deployment', '', '- Version: ' + artifact.version, '- Nodes: ' + ids.join(', '),
    '- Installer: verified immutable release artifact', '- Rollback: automatic on restart or exact-version health-check failure', '',
    result.stdout.trim(), result.stderr.trim()].join('\n');
  return output(state, runId, 'ops_deploy_release', 'Deployed KestrelDock ' + artifact.version + ' to ' + ids.length + ' Linux node(s).', markdown, { version: artifact.version, nodes: ids });
}
