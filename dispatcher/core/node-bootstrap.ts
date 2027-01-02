import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KestrelDockDispatcher } from './dispatcher.js';
import { assertValidNodeId } from './node-federation.js';
import { PolicyViolationError } from './policy.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type { TaskAuditContext } from './types.js';

export type VpsBootstrapAuthMode = 'key' | 'password';

export interface BootstrapVpsNodeParams {
  nodeId: string;
  host: string;
  port?: number;
  username?: string;
  authMode: VpsBootstrapAuthMode;
  /** One-time password when authMode === 'password'. Never logged, stored, or passed in argv. */
  password?: string;
  /** Optional SSH private key path on Hub when authMode === 'key' (defaults to Hub ops_ssh key). */
  identityFile?: string;
  /** Optional Tailscale auth key (if omitted, falls back to Hub env/secrets file). */
  tailscaleAuthKey?: string;
  hubTailscaleIp?: string;
  allowWorkspace?: string;
  tags?: string[];
  disablePasswordAuth?: boolean;
  dryRun?: boolean;
  reason: string;
  readOnly?: boolean;
  auditContext?: TaskAuditContext | Partial<TaskAuditContext>;
  /** Optional seam for deterministic unit tests without spawning real SSH/bash. */
  scriptRunner?: (input: BootstrapScriptRunInput) => Promise<BootstrapScriptRunOutput>;
}

export interface BootstrapScriptRunInput {
  scriptPath: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}

export interface BootstrapScriptRunOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const SAFE_HOST_RE = /^[A-Za-z0-9._:-]{1,255}$/;
const SAFE_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._-]{1,48}$/;
const SAFE_WORKSPACE_RE = /^\/[A-Za-z0-9._/@+-]{1,256}$/;
const SAFE_IDENTITY_FILE_RE = /^[^-\r\n\0][^\r\n\0]{0,511}$/;

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function resolveBootstrapScriptPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'scripts/linux/bootstrap-new-node.sh'),
    path.resolve(os.homedir(), '.local/lib/node_modules/kestreldock/scripts/linux/bootstrap-new-node.sh'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

async function runBootstrapScript(input: BootstrapScriptRunInput): Promise<BootstrapScriptRunOutput> {
  return new Promise<BootstrapScriptRunOutput>((resolve, reject) => {
    const child = spawn('bash', [input.scriptPath, ...input.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: input.env,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const MAX_CAPTURE = 32 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }, input.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE - stdout.length);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE - stderr.length);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = redactSensitiveText(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export async function bootstrapVpsNode(
  dispatcher: KestrelDockDispatcher,
  params: BootstrapVpsNodeParams,
): Promise<Record<string, unknown>> {
  if (params.readOnly) {
    throw new PolicyViolationError(
      'read_only_forbidden',
      'bootstrap_vps_node is disabled on read-only MCP gateway (/mcp/ro)',
    );
  }

  const nodeId = params.nodeId.trim();
  try {
    assertValidNodeId(nodeId);
  } catch (err) {
    throw new PolicyViolationError('invalid_request', err instanceof Error ? err.message : String(err));
  }

  const host = params.host.trim();
  if (!host || host.startsWith('-') || !SAFE_HOST_RE.test(host)) {
    throw new PolicyViolationError('invalid_request', `Invalid host '${host}'`);
  }

  const port =
    typeof params.port === 'number' && Number.isInteger(params.port)
      ? params.port
      : 22;
  if (port < 1 || port > 65535) {
    throw new PolicyViolationError('invalid_request', `Invalid port '${port}' (must be 1..65535)`);
  }

  const username = (params.username?.trim() || 'root');
  if (!SAFE_USER_RE.test(username)) {
    throw new PolicyViolationError('invalid_request', `Invalid username '${username}'`);
  }

  const authMode = params.authMode;
  if (authMode !== 'key' && authMode !== 'password') {
    throw new PolicyViolationError('invalid_request', `auth_mode must be "key" or "password"`);
  }

  const password = typeof params.password === 'string' ? params.password : '';
  if (authMode === 'password' && !params.dryRun && !password) {
    throw new PolicyViolationError('invalid_request', 'password is required when auth_mode="password"');
  }

  const reason = params.reason.trim();
  if (!reason) {
    throw new PolicyViolationError('invalid_request', 'reason must be a non-empty string for audit logging');
  }

  const allowWorkspace = params.allowWorkspace?.trim();
  if (allowWorkspace && !SAFE_WORKSPACE_RE.test(allowWorkspace)) {
    throw new PolicyViolationError('invalid_request', `Invalid allow_workspace path '${allowWorkspace}'`);
  }

  const tags = Array.isArray(params.tags)
    ? params.tags.map((t) => String(t).trim()).filter((t) => SAFE_TAG_RE.test(t))
    : ['linux', 'vps', 'tailscale'];

  const hubTailscaleIp = params.hubTailscaleIp?.trim();
  if (hubTailscaleIp && (!SAFE_HOST_RE.test(hubTailscaleIp) || hubTailscaleIp.startsWith('-'))) {
    throw new PolicyViolationError('invalid_request', `Invalid hub_tailscale_ip '${hubTailscaleIp}'`);
  }

  const scriptPath = resolveBootstrapScriptPath();
  if (!params.scriptRunner && !fs.existsSync(scriptPath)) {
    throw new PolicyViolationError(
      'bootstrap_script_missing',
      `Bootstrap script not found at ${scriptPath}`,
    );
  }

  const args: string[] = [
    '--node-id', nodeId,
    '--host', host,
    '--port', String(port),
    '--user', username,
    '--auth-mode', authMode,
    '--nodes-file', dispatcher.config?.paths?.nodesFile ?? path.join(os.homedir(), '.kestreldock/nodes.yaml'),
    '--tags', tags.join(',') || 'linux,vps,tailscale',
  ];
  if (params.identityFile?.trim()) {
    const rawIdentity = params.identityFile.trim();
    if (!SAFE_IDENTITY_FILE_RE.test(rawIdentity)) {
      throw new PolicyViolationError('invalid_request', `Invalid identity_file path '${rawIdentity}'`);
    }
    args.push('--identity-file', expandHomePath(rawIdentity));
  }
  if (hubTailscaleIp) {
    args.push('--hub-ip', hubTailscaleIp);
  }
  if (allowWorkspace) {
    args.push('--allow-workspace', allowWorkspace);
  }
  if (params.disablePasswordAuth === true) {
    args.push('--disable-password-auth');
  }
  if (params.dryRun === true) {
    args.push('--dry-run');
  }

  // Audit strictly WITHOUT any secret fields (never password, never tailscaleAuthKey)
  const auditContext = params.auditContext ?? { initiator: 'mcp_client' };
  try {
    dispatcher.stateStore?.recordOperationsEvent?.({
      sourceEventType: 'mcp.bootstrap_vps_node',
      nodeId: dispatcher.nodeFederation?.localNodeId ?? 'local',
      resource: { kind: 'node', id: nodeId },
      details: {
        nodeId,
        host,
        port,
        username,
        authMode,
        disablePasswordAuth: Boolean(params.disablePasswordAuth),
        dryRun: Boolean(params.dryRun),
        reason: reason.slice(0, 300),
        initiator: auditContext.initiator ?? 'mcp_client',
        initiatorId: auditContext.initiatorId ?? null,
      },
    });
  } catch {
    // Never fail bootstrap when optional audit store is mocked
  }

  const tailscaleAuthKey =
    params.tailscaleAuthKey?.trim() ||
    process.env['KESTRELDOCK_TAILSCALE_AUTH_KEY']?.trim() ||
    '';

  const env: Record<string, string> = {
    HOME: os.homedir(),
    PATH: process.env['PATH'] ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C.UTF-8',
    ...(password ? { KDK_BOOTSTRAP_PASSWORD: password } : {}),
    ...(tailscaleAuthKey ? { KDK_TAILSCALE_AUTH_KEY: tailscaleAuthKey } : {}),
  };

  const runner = params.scriptRunner ?? runBootstrapScript;
  const runRes = await runner({
    scriptPath,
    args,
    env,
    timeoutMs: params.dryRun ? 30_000 : 300_000,
  });

  const secretsToScrub = [password, tailscaleAuthKey];
  const safeStdout = scrubSecrets(runRes.stdout.trim(), secretsToScrub);
  const safeStderr = scrubSecrets(runRes.stderr.trim(), secretsToScrub);

  if (runRes.timedOut) {
    throw new PolicyViolationError(
      'bootstrap_timeout',
      `bootstrap_vps_node timed out for '${nodeId}' (${host}:${port}). Logs: ${safeStderr.slice(-1200)}`,
    );
  }
  if (runRes.exitCode !== 0) {
    throw new PolicyViolationError(
      'bootstrap_failed',
      `bootstrap_vps_node failed for '${nodeId}' (exit_code=${runRes.exitCode}): ${safeStderr.slice(-1500) || safeStdout.slice(-800)}`,
    );
  }

  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(safeStdout) as Record<string, unknown>;
  } catch {
    parsed = { ok: true, raw_output: safeStdout.slice(0, 2000) };
  }

  if (parsed['ok'] === false) {
    parsed['completed'] = false;
    if (parsed['status'] === 'awaiting_tailscale_auth') {
      parsed['next_action_required'] = 'provide_tailscale_auth_key';
    }
  } else if (parsed['ok'] === true && !params.dryRun) {
    parsed['completed'] = true;
  }

  // Refresh Hub federation probe cache after successful non-dry-run bootstrap so
  // subsequent `list_nodes` / `run_node_shell` calls immediately observe the node.
  if (
    !params.dryRun &&
    parsed['ok'] !== false &&
    parsed['status'] !== 'awaiting_tailscale_auth' &&
    typeof dispatcher.nodeFederation?.probeNode === 'function'
  ) {
    try {
      const probe = await dispatcher.nodeFederation.probeNode(nodeId, {
        forceRefresh: true,
        timeoutMs: 5000,
      });
      parsed['federation_probe_online'] = Boolean(probe?.online);
    } catch {
      // Best-effort cache refresh; never mask successful bootstrap output
    }
  }

  return {
    ...parsed,
    ...(safeStderr ? { logs_tail: safeStderr.slice(-2000) } : {}),
  };
}
