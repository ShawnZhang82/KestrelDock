import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeShellCommand } from './custom-tools.js';
import type { KestrelDockDispatcher } from './dispatcher.js';
import type { NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';
import { assertShellCommandPermission, PolicyViolationError } from './policy.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type { ComputeNodeConfig, NodeOpsSshConfig, TaskAuditContext } from './types.js';

export type NodeOpsShellChannel = 'agent' | 'ssh' | 'auto';

export interface NodeOpsShellSshExecInput {
  ssh: NodeOpsSshConfig;
  identityFile: string;
  knownHostsFile?: string;
  command: string;
  timeoutSeconds: number;
  stdin?: string;
}

export interface NodeOpsShellSshExecOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  truncated: boolean;
}

export interface ExecuteNodeOpsShellParams {
  targetNode: string;
  command: string;
  reason: string;
  channel?: NodeOpsShellChannel;
  timeoutSeconds?: number;
  waitSeconds?: number;
  subdir?: string;
  stdin?: string;
  readOnly?: boolean;
  requireReadOnlyCommand?: boolean;
  allowedWorkspaces?: string[];
  auditContext?: TaskAuditContext | Partial<TaskAuditContext>;
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
  auditEventType?: string;
  /** Optional seam for deterministic tests without spawning a real ssh binary. */
  sshExec?: (input: NodeOpsShellSshExecInput) => Promise<NodeOpsShellSshExecOutput>;
}

export interface NodeOpsShellResult {
  run_id: string;
  node_id: string;
  channel: 'agent' | 'ssh';
  status: string;
  reason: string;
  exit_code?: number | null;
  timed_out?: boolean;
  duration_ms?: number;
  cwd?: string;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  summary: string;
  error?: unknown;
  poll_after_ms?: number;
  artifacts?: unknown[];
}

const SUDO_STDIN_FLAG_RE = /\bsudo\b[^;&|\n]*(?:-[A-Za-z]*S\b|--stdin\b)/i;
const PIPE_TO_SUDO_RE = /\b(?:echo|printf)\b[^\n|]*\|\s*(?:env\s+[^\s]+\s+)*sudo\b/i;
const HERESTRING_SUDO_RE = /(?:<<<[^\n]*\bsudo\b|\bsudo\b[^\n]*<<<)/i;
const HAS_SUDO_RE = /\bsudo\b/i;

/**
 * Hard guardrail against sending plaintext sudo passwords through cloud AI or MCP.
 * Operators should instead configure Hub-owned `ops_ssh` key allowlists or narrow
 * node-local `NOPASSWD` sudoers scripts.
 */
export function assertNoPlaintextSudoPassword(command: string, stdin?: string): void {
  const trimmed = command.trim();
  if (
    SUDO_STDIN_FLAG_RE.test(trimmed) ||
    PIPE_TO_SUDO_RE.test(trimmed) ||
    HERESTRING_SUDO_RE.test(trimmed) ||
    (typeof stdin === 'string' && stdin.length > 0 && HAS_SUDO_RE.test(trimmed))
  ) {
    throw new PolicyViolationError(
      'plaintext_sudo_password_forbidden',
      'Passing plaintext sudo passwords via `sudo -S`, pipes, or stdin is forbidden. ' +
        'Use channel="ssh" with a Hub-owned ops_ssh key allowlist or configure a narrow NOPASSWD sudoers script on the node.',
    );
  }
}

const READONLY_FORBIDDEN_MUTATION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?<![<>])>(?!&[12](?:[\s;&|)]|$)|\s*\/dev\/null(?:[\s;&|)]|$))/i, reason: 'output file redirection (>)' },
  { re: />>/i, reason: 'append redirection (>>)' },
  { re: /\btee\b/i, reason: 'tee file writer' },
  { re: /\bdd\b[^;&|\n]*\bof\s*=/i, reason: 'dd output file writer' },
  { re: /\bsed\b[^;&|\n]*\s-i\b/i, reason: 'in-place sed edit (-i)' },
  { re: /\bperl\b[^;&|\n]*\s-[a-z]*i/i, reason: 'in-place perl edit (-i)' },
  { re: /\bfind\b[^;&|\n]*(?:-delete\b|-exec(?:dir)?\b|-ok(?:dir)?\b)/i, reason: 'mutating find action' },
  { re: /\bxargs\b/i, reason: 'xargs command execution' },
  { re: /\beval\b/i, reason: 'shell eval execution' },
  { re: /\b(?:sh|bash|zsh|dash|ksh)\b[^;&|\n]*\s-[a-z]*c\b/i, reason: 'nested shell invocation (-c)' },
  { re: /\b(?:python|python3|perl|ruby|node|php)\b[^;&|\n]*\s-(?:[a-z]*[ce]\b|-eval\b)/i, reason: 'inline script execution' },
  { re: /\b(?:rm|mv|cp|chmod|chown|chgrp|mkdir|rmdir|touch|truncate|install|ln|unlink|patch)\b/i, reason: 'filesystem mutation command' },
  { re: /\bsystemctl\b[^;&|\n]*\b(?:start|stop|restart|reload|enable|disable|mask|unmask|daemon-reload|edit|set-property)\b/i, reason: 'mutating systemctl command' },
  { re: /\bservice\b[^;&|\n]*\b(?:start|stop|restart|reload)\b/i, reason: 'mutating service command' },
  { re: /\bsysctl\b[^;&|\n]*(?:-w\b|--write\b)/i, reason: 'kernel sysctl mutation' },
  { re: /\b(?:crontab|mount|umount|mkfs|fdisk|parted|wipefs|iptables-restore)\b/i, reason: 'system/storage/cron mutation' },
  { re: /\b(?:apt|apt-get|yum|dnf|apk|pacman|brew|pip|pip3|npm|pnpm)\b[^;&|\n]*\b(?:install|remove|purge|upgrade|full-upgrade|uninstall|update)\b/i, reason: 'package manager mutation' },
  { re: /\b(?:ufw|iptables|ip6tables|nft)\b[^;&|\n]*\b(?:allow|deny|delete|insert|append|flush|reset|enable|disable|add|replace|-f)\b/i, reason: 'firewall mutation' },
  { re: /\b(?:kill|pkill|killall|reboot|shutdown|poweroff|halt)\b/i, reason: 'process or host termination' },
  { re: /\b(?:useradd|usermod|userdel|passwd|groupadd|groupdel|visudo)\b/i, reason: 'account or sudoers mutation' },
  { re: /\b(?:curl|wget)\b[^;&|\n]*(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b/i, reason: 'mutating HTTP request' },
];

/**
 * Ensures `ops_host_shell(mode="inspect")` executes only read-only host inspection commands.
 */
export function assertReadOnlyInspectCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new PolicyViolationError('invalid_request', 'Inspect command must be non-empty');
  }
  assertSafeShellCommand(trimmed);
  assertNoPlaintextSudoPassword(trimmed);
  for (const rule of READONLY_FORBIDDEN_MUTATION_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new PolicyViolationError(
        'readonly_inspect_violation',
        `Inspect mode refuses mutating shell pattern (${rule.reason}); put system changes in apply_command behind approval.`,
      );
    }
  }
}

const PRIVILEGED_HINT_RE =
  /\b(?:sudo|systemctl\s+(?!--user\b)|\/etc\/|ufw|iptables|nft|apt|apt-get|hysteria|nginx)\b/i;

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

async function runBoundedSshCommand(input: NodeOpsShellSshExecInput): Promise<NodeOpsShellSshExecOutput> {
  const args = [
    '-i',
    input.identityFile,
    '-p',
    String(input.ssh.port),
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    ...(input.knownHostsFile ? ['-o', `UserKnownHostsFile=${input.knownHostsFile}`] : []),
    `${input.ssh.username}@${input.ssh.host}`,
    '--',
    input.command,
  ];

  const MAX_CAPTURE_BYTES = 16 * 1024;
  const startedAt = Date.now();
  return new Promise<NodeOpsShellSshExecOutput>((resolve, reject) => {
    const child = spawn('ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        HOME: os.homedir(),
        PATH: process.env['PATH'] ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        LANG: 'C.UTF-8',
      },
    });

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 2000).unref();
    }, input.timeoutSeconds * 1000);

    child.stdout?.on('data', (chunk: Buffer) => {
      const next = chunk.toString('utf8');
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += next.slice(0, MAX_CAPTURE_BYTES - stdout.length);
      }
      if (stdout.length >= MAX_CAPTURE_BYTES) truncated = true;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const next = chunk.toString('utf8');
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += next.slice(0, MAX_CAPTURE_BYTES - stderr.length);
      }
      if (stderr.length >= MAX_CAPTURE_BYTES) truncated = true;
    });

    child.stdin?.on('error', () => { /* ignore EPIPE if ssh closes stdin early */ });
    if (input.stdin !== undefined) {
      try { child.stdin?.write(input.stdin); } catch { /* ignore */ }
    }
    try { child.stdin?.end(); } catch { /* ignore */ }

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
        truncated,
      });
    });
  });
}

function recordShellAudit(
  dispatcher: KestrelDockDispatcher,
  eventType: string,
  targetNode: string,
  details: Record<string, unknown>,
): void {
  try {
    dispatcher.stateStore?.recordOperationsEvent?.({
      sourceEventType: eventType,
      nodeId: dispatcher.nodeFederation?.localNodeId ?? 'local',
      resource: { kind: 'node', id: targetNode },
      details,
    });
  } catch {
    // Never block execution if optional telemetry store is unavailable in minimal mocks
  }
}

export async function executeNodeOpsShell(
  dispatcher: KestrelDockDispatcher,
  params: ExecuteNodeOpsShellParams,
): Promise<NodeOpsShellResult> {
  if (params.readOnly && !params.requireReadOnlyCommand) {
    throw new PolicyViolationError(
      'read_only_forbidden',
      'run_node_shell is disabled on read-only MCP gateway (/mcp/ro)',
    );
  }

  const targetNode = params.targetNode.trim();
  const command = params.command.trim();
  const reason = params.reason.trim();
  if (!targetNode) {
    throw new PolicyViolationError('invalid_request', 'target_node is required (use "local" or an explicit node ID from list_nodes)');
  }
  if (targetNode === 'auto') {
    throw new PolicyViolationError('invalid_request', 'run_node_shell requires an explicit target_node ("local" or a node ID from list_nodes), not "auto"');
  }
  if (!command) {
    throw new PolicyViolationError('invalid_request', 'command must be a non-empty string');
  }
  if (!reason) {
    throw new PolicyViolationError('invalid_request', 'reason must be a non-empty string for audit logging');
  }

  assertSafeShellCommand(command);
  assertNoPlaintextSudoPassword(command, params.stdin);
  if (params.requireReadOnlyCommand) {
    assertReadOnlyInspectCommand(command);
  }

  const localNodeId = dispatcher.nodeFederation.localNodeId;
  const isLocalTarget = targetNode === 'local' || targetNode === localNodeId;
  let remoteNode: ComputeNodeConfig | undefined;
  if (!isLocalTarget) {
    remoteNode = dispatcher.nodeFederation.getNode(targetNode);
    if (!remoteNode) {
      throw new PolicyViolationError('unknown_node', `Unknown compute node '${targetNode}'. Call list_nodes to inspect registered nodes.`);
    }
    if (!remoteNode.enabled) {
      throw new PolicyViolationError('node_disabled', `Compute node '${targetNode}' is disabled.`);
    }
    if (!params.requireReadOnlyCommand) {
      if (remoteNode.readonly_only) {
        throw new PolicyViolationError('readonly_node_violation', `Compute node '${targetNode}' is configured as readonly_only and cannot run mutating shell commands.`);
      }
      if (remoteNode.allow_remote_shell === false) {
        throw new PolicyViolationError(
          'remote_shell_disabled',
          `Compute node '${targetNode}' has allow_remote_shell=false; enable it in nodes.yaml or Node Settings to permit remote shell execution.`,
        );
      }
    }
  }

  const requestedChannel: NodeOpsShellChannel = params.channel ?? 'agent';
  let resolvedChannel: 'agent' | 'ssh' = 'agent';
  if (requestedChannel === 'ssh') {
    if (isLocalTarget) {
      throw new PolicyViolationError('ops_ssh_not_applicable_local', 'channel="ssh" is only for remote federated nodes; use channel="agent" for the local Hub.');
    }
    if (!remoteNode?.ops_ssh?.enabled) {
      throw new PolicyViolationError(
        'ops_ssh_not_configured',
        `Node '${targetNode}' does not have ops_ssh enabled in nodes.yaml. Configure ops_ssh (Hub SSH key allowlist) or use channel="agent".`,
      );
    }
    resolvedChannel = 'ssh';
  } else if (requestedChannel === 'auto') {
    if (!isLocalTarget && remoteNode?.ops_ssh?.enabled && PRIVILEGED_HINT_RE.test(command)) {
      resolvedChannel = 'ssh';
    } else {
      resolvedChannel = 'agent';
    }
  }

  const timeoutSeconds =
    typeof params.timeoutSeconds === 'number' && Number.isFinite(params.timeoutSeconds)
      ? Math.min(300, Math.max(5, Math.round(params.timeoutSeconds)))
      : 60;
  const waitSeconds =
    typeof params.waitSeconds === 'number' && Number.isFinite(params.waitSeconds)
      ? Math.min(25, Math.max(0, params.waitSeconds))
      : 25;
  const auditContext = params.auditContext ?? { initiator: 'mcp_client' };
  const auditEventType = params.auditEventType ?? 'mcp.run_node_shell';

  recordShellAudit(dispatcher, auditEventType, targetNode, {
    targetNode,
    channel: resolvedChannel,
    readOnlyInspect: Boolean(params.requireReadOnlyCommand),
    reason: reason.slice(0, 300),
    commandPreview: redactSensitiveText(command).slice(0, 240),
    timeoutSeconds,
    initiator: auditContext.initiator ?? 'mcp_client',
    initiatorId: auditContext.initiatorId ?? null,
  });

  if (resolvedChannel === 'ssh') {
    const sshCfg = remoteNode!.ops_ssh!;
    const shellPolicy = {
      trustMode: dispatcher.config?.security?.trustMode ?? 'personal',
      extraAllowPatterns: dispatcher.config?.security?.shellExtraAllowPatterns,
      extraDenyPatterns: dispatcher.config?.security?.shellExtraDenyPatterns,
    };
    assertShellCommandPermission(command, 'execute', 'execution', shellPolicy);

    const identityFile = expandHomePath(sshCfg.identity_file);
    const knownHostsFile = sshCfg.known_hosts_file ? expandHomePath(sshCfg.known_hosts_file) : undefined;
    if (!params.sshExec && !fs.existsSync(identityFile)) {
      throw new PolicyViolationError(
        'ops_ssh_identity_missing',
        `Hub ops_ssh identity_file not found for node '${targetNode}': ${sshCfg.identity_file}`,
      );
    }

    const runner = params.sshExec ?? runBoundedSshCommand;
    const exec = await runner({
      ssh: sshCfg,
      identityFile,
      knownHostsFile,
      command,
      timeoutSeconds,
      stdin: params.stdin,
    });
    const safeStdout = redactSensitiveText(exec.stdout).slice(0, 4000);
    const safeStderr = redactSensitiveText(exec.stderr).slice(0, 2000);
    const ok = !exec.timedOut && exec.exitCode === 0;
    return {
      run_id: `ssh:${targetNode}:${Date.now()}`,
      node_id: targetNode,
      channel: 'ssh',
      status: ok ? 'succeeded' : 'failed',
      reason,
      exit_code: exec.exitCode,
      timed_out: exec.timedOut,
      duration_ms: exec.durationMs,
      stdout: safeStdout,
      stderr: safeStderr,
      truncated: exec.truncated,
      summary: exec.timedOut
        ? `SSH command timed out after ${timeoutSeconds}s on ${targetNode}.`
        : `SSH command exited with code ${exec.exitCode} in ${exec.durationMs}ms on ${targetNode}.`,
      ...(ok ? {} : { error: safeStderr || `exit_code=${exec.exitCode}` }),
    };
  }

  // Zero-model agent execution channel (`general/tool_runner` + `shell_exec`):
  // Works on any online node even when the node has NO LLM backend (`backends_ok=false`).
  const toolArgs: Record<string, unknown> = {
    command,
    timeout_seconds: timeoutSeconds,
    ...(params.subdir ? { subdir: params.subdir } : {}),
    ...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
  };
  const view = await dispatcher.dispatchTask(
    {
      role: 'general/tool_runner',
      ...(isLocalTarget ? {} : { target_node: targetNode }),
      task: `[run_node_shell] ${reason}`,
      inputs: {
        tool: 'shell_exec',
        tool_args: toolArgs,
      },
      wait_seconds: waitSeconds,
    },
    {
      readOnlyMode: false,
      allowReadOnlyShell: Boolean(params.requireReadOnlyCommand),
      allowedWorkspaces: params.allowedWorkspaces,
      auditContext,
      inheritedCapabilityRequirements: params.inheritedCapabilityRequirements,
    },
  );

  const rawView = view as unknown as Record<string, unknown>;
  const resultObj =
    rawView['result'] && typeof rawView['result'] === 'object'
      ? (rawView['result'] as Record<string, unknown>)
      : undefined;
  const statsObj =
    resultObj?.['stats'] && typeof resultObj['stats'] === 'object'
      ? (resultObj['stats'] as Record<string, unknown>)
      : undefined;

  return {
    run_id: String(rawView['run_id'] ?? ''),
    node_id: String(rawView['node_id'] ?? (isLocalTarget ? localNodeId : targetNode)),
    channel: 'agent',
    status: String(rawView['status'] ?? 'unknown'),
    reason,
    ...(statsObj?.['exit_code'] !== undefined ? { exit_code: statsObj['exit_code'] as number | null } : {}),
    ...(statsObj?.['timed_out'] !== undefined ? { timed_out: Boolean(statsObj['timed_out']) } : {}),
    ...(statsObj?.['duration_ms'] !== undefined ? { duration_ms: Number(statsObj['duration_ms']) } : {}),
    ...(statsObj?.['cwd'] !== undefined ? { cwd: String(statsObj['cwd']) } : {}),
    ...(statsObj?.['stdout_preview'] !== undefined ? { stdout: String(statsObj['stdout_preview']) } : {}),
    ...(statsObj?.['stderr_preview'] !== undefined ? { stderr: String(statsObj['stderr_preview']) } : {}),
    ...(statsObj?.['truncated'] !== undefined ? { truncated: Boolean(statsObj['truncated']) } : {}),
    summary: String(rawView['summary'] ?? ''),
    ...(rawView['error'] != null ? { error: rawView['error'] } : {}),
    ...(rawView['poll_after_ms'] != null ? { poll_after_ms: Number(rawView['poll_after_ms']) } : {}),
    ...(Array.isArray(rawView['artifacts']) && rawView['artifacts'].length > 0
      ? { artifacts: rawView['artifacts'] as unknown[] }
      : {}),
  };
}
