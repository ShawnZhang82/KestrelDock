import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { resolveExecutable } from '../adapters/pi-worker.js';
import { sanitizeWorkerEnv } from '../platforms/generic.js';
import { interpolateEnvString } from './mcp-client-pool.js';
import { extractAcpSessionUpdateText } from './acp-utils.js';
import { PolicyViolationError } from './policy.js';
import type { SelectedRoleWorker } from './worker-candidates.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { resolveExternalWorkerInference, validateExternalWorkerInferenceConfig } from './worker-inference.js';
import type {
  ExternalWorkerAcpProbeResult,
  ExternalWorkerAuthCheckConfig,
  ExternalWorkerCapability,
  EffectiveExternalWorkerInferenceMode,
  ExternalWorkerCircuitState,
  ExternalWorkerConfig,
  ExternalWorkerInferenceMode,
  ExternalWorkerProtocol,
  ExternalWorkerReadinessState,
  McpNetworkPolicy,
  ResolvedWorkerSelection,
  RoleDefinition,
  WorkerAdapterName,
  WorkerNetworkScope,
  WorkerOutputMode,
  WorkerPromptMode,
  WorkerSelectionReason,
} from './types.js';

const execFileAsync = promisify(execFile);
const WORKER_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
export const EXTERNAL_ANY_WORKER_REF = 'external:*';
export const EXTERNAL_WORKER_CAPABILITIES = ['code_edit', 'file_write', 'shell', 'acp', 'general'] as const;
export const WORKER_REF_RE =
  /^(?:external:\*|builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/;

export function workerSupportsFileWrite(
  worker: Pick<ExternalWorkerConfig, 'enabled' | 'capabilities'>,
): boolean {
  if (worker.enabled === false) return false;
  if (worker.capabilities === undefined) return true;
  return worker.capabilities.includes('file_write') || worker.capabilities.includes('code_edit');
}

const BUILTIN_WORKER_ADAPTER_MAP: Readonly<Record<string, WorkerAdapterName>> = {
  'builtin:pi': 'pi_worker',
  'builtin:pi_worker': 'pi_worker',
  'builtin:generic_agent': 'generic_agent',
  'builtin:tool_worker': 'tool_worker',
  'builtin:hybrid_two_stage': 'hybrid_two_stage',
};

export function normalizeWorkerRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed === 'builtin:pi') return 'builtin:pi_worker';
  return trimmed;
}

export function parseWorkerRef(
  ref: string,
):
  | { kind: 'builtin'; adapterName: WorkerAdapterName; canonicalRef: string }
  | { kind: 'external'; adapterName: 'cli_worker'; workerId: string; canonicalRef: string } {
  const canonical = normalizeWorkerRef(ref);
  const builtinAdapter = BUILTIN_WORKER_ADAPTER_MAP[canonical];
  if (builtinAdapter) {
    return {
      kind: 'builtin',
      adapterName: builtinAdapter,
      canonicalRef: `builtin:${builtinAdapter}`,
    };
  }
  if (WORKER_ID_RE.test(canonical)) {
    return {
      kind: 'external',
      adapterName: 'cli_worker',
      workerId: canonical,
      canonicalRef: canonical,
    };
  }
  throw new PolicyViolationError(
    'invalid_worker_ref',
    `Invalid worker reference '${ref}'. Expected 'builtin:<adapter>' or an external worker ID.`,
  );
}

export function getRoleAllowedWorkers(role: RoleDefinition): string[] {
  if (role.allowed_workers && role.allowed_workers.length > 0) {
    return Array.from(new Set(role.allowed_workers.map((w) => normalizeWorkerRef(w))));
  }
  if (role.adapter === 'cli_worker' && role.worker_id) {
    return [role.worker_id];
  }
  return [`builtin:${role.adapter}`];
}

export function getRoleDefaultWorkerRef(role: RoleDefinition): string {
  if (role.default_worker) {
    return normalizeWorkerRef(role.default_worker);
  }
  if (role.adapter === 'cli_worker' && role.worker_id) {
    return role.worker_id;
  }
  if (role.allowed_workers && role.allowed_workers.length > 0) {
    return normalizeWorkerRef(role.allowed_workers[0]!);
  }
  return `builtin:${role.adapter}`;
}

export function isWorkerRefAllowedForRole(role: RoleDefinition, workerRef: string): boolean {
  const parsed = parseWorkerRef(workerRef);
  const allowlist = getRoleAllowedWorkers(role);
  if (allowlist.includes(parsed.canonicalRef)) return true;
  return parsed.kind === 'external' && allowlist.includes(EXTERNAL_ANY_WORKER_REF);
}

export function expandRoleAllowedWorkers(
  role: RoleDefinition,
  registeredExternalWorkerIds: readonly string[],
): string[] {
  const allowlist = getRoleAllowedWorkers(role);
  if (!allowlist.includes(EXTERNAL_ANY_WORKER_REF)) return allowlist;
  const expanded: string[] = [];
  const seen = new Set<string>();
  const add = (ref: string) => {
    if (!seen.has(ref)) {
      seen.add(ref);
      expanded.push(ref);
    }
  };
  for (const ref of allowlist) {
    if (ref === EXTERNAL_ANY_WORKER_REF) {
      for (const id of [...registeredExternalWorkerIds].sort((a, b) => a.localeCompare(b))) {
        add(id);
      }
    } else {
      add(ref);
    }
  }
  return expanded;
}

export const ExternalWorkerAuthCheckSchema = z.object({
  acp_args: z.array(z.string().min(1).max(1024)).max(16).optional(),
  acp_timeout_ms: z.number().int().min(500).max(15000).optional(),
  env_any: z.array(z.string().min(1).max(128)).max(16).optional(),
  files_any: z.array(z.string().min(1).max(1024)).max(16).optional(),
  status_command: z.array(z.string().min(1).max(1024)).max(16).optional(),
  cache_ttl_ms: z.number().int().min(1000).max(900000).optional(),
  auth_hint: z.string().min(1).max(200).optional(),
});

export const ExternalWorkerConfigSchema = z.object({
  id: z.string().regex(WORKER_ID_RE).optional(),
  title: z.string().min(1),
  enabled: z.boolean().default(true),
  description: z.string().default(''),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  protocol: z.enum(['cli', 'acp']).default('cli'),
  prompt_mode: z.enum(['arg', 'stdin']).default('arg'),
  output_mode: z.enum(['text', 'claude_json', 'codex_jsonl']).default('text'),
  capabilities: z.array(z.enum(EXTERNAL_WORKER_CAPABILITIES)).max(16).optional(),
  env: z.record(z.string(), z.string()).optional(),
  auth_check: ExternalWorkerAuthCheckSchema.optional(),
  inference_mode: z.enum(['kdk_backend', 'local_backend', 'self_managed_cloud']).optional(),
  backend: z.string().trim().min(1).max(128).optional(),
  model_id: z.string().trim().min(1).max(256).optional(),
  use_node_backend_proxy: z.boolean().default(false),
  network_policy: z.enum(['local_only', 'allow_egress']).default('allow_egress'),
  use_os_sandbox: z.boolean().default(false),
  fallback_to_builtin: z.boolean().default(true),
  fallback_on_error: z.boolean().default(false),
  timeout_seconds: z.number().int().min(10).max(3600).default(300),
});

const WorkersFileSchema = z.object({
  version: z.literal(1).default(1),
  workers: z.record(z.string(), ExternalWorkerConfigSchema).default({}),
});

export interface ExternalWorkerPreset {
  id: string;
  title: string;
  description: string;
  config: Omit<ExternalWorkerConfig, 'id'>;
  envHints?: string[];
}

export const WORKER_PRESETS: ExternalWorkerPreset[] = [
  {
    id: 'claude_code',
    title: 'Claude Code',
    description:
      'Anthropic Claude Code CLI in headless print mode (`claude -p --output-format json`). Requires role data_policy=cloud_allowed.',
    config: {
      title: 'Claude Code',
      enabled: true,
      description: 'Anthropic Claude Code CLI headless worker',
      command: 'claude',
      args: [
        '-p',
        '--output-format',
        'json',
        '--append-system-prompt',
        '{system_prompt}',
        '{prompt}',
      ],
      prompt_mode: 'arg',
      output_mode: 'claude_json',
      capabilities: ['code_edit', 'file_write', 'general'],
      auth_check: {
        env_any: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
        files_any: ['~/.claude/.credentials.json', '~/.claude.json'],
        auth_hint: "Run 'claude login' or set ANTHROPIC_API_KEY",
      },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 300,
    },
    envHints: ['ANTHROPIC_API_KEY (or existing `claude` OAuth login)'],
  },
  {
    id: 'codex',
    title: 'OpenAI Codex CLI',
    description:
      'OpenAI Codex CLI non-interactive worker (`codex exec --ephemeral --output-last-message`). Requires role data_policy=cloud_allowed.',
    config: {
      title: 'OpenAI Codex CLI',
      enabled: true,
      description: 'OpenAI Codex CLI headless worker',
      command: 'codex',
      args: ['exec', '--ephemeral', '--output-last-message', '{output_file}', '-'],
      prompt_mode: 'stdin',
      output_mode: 'text',
      capabilities: ['code_edit', 'file_write', 'general'],
      auth_check: {
        env_any: ['OPENAI_API_KEY'],
        files_any: ['~/.codex/auth.json', '~/.codex/config.toml'],
        auth_hint: "Run 'codex login' or set OPENAI_API_KEY",
      },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 300,
    },
    envHints: ['OPENAI_API_KEY (or existing `codex` login)'],
  },
  {
    id: 'kimi_code',
    title: 'Kimi Code CLI',
    description:
      'Moonshot AI Kimi Code CLI headless worker (`kimi -p --output-format text`, supports ACP). Requires role data_policy=cloud_allowed.',
    config: {
      title: 'Kimi Code CLI',
      enabled: true,
      description: 'Moonshot AI Kimi Code CLI non-interactive worker',
      command: 'kimi',
      args: ['-p', '{prompt}', '--output-format', 'text'],
      prompt_mode: 'arg',
      output_mode: 'text',
      capabilities: ['code_edit', 'file_write', 'acp', 'general'],
      auth_check: {
        acp_args: ['acp'],
        env_any: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
        files_any: ['~/.kimi-code/config.toml', '~/.kimi/config.toml'],
        auth_hint: "Run 'kimi login' or set KIMI_API_KEY",
      },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 300,
    },
    envHints: ['KIMI_API_KEY (or existing `kimi` login)'],
  },
  {
    id: 'hermes',
    title: 'Hermes Agent',
    description:
      'Nous Research Hermes Agent CLI headless worker (`hermes chat -Q -q`). Set network_policy=local_only if pointed at a local model server.',
    config: {
      title: 'Hermes Agent',
      enabled: true,
      description: 'Nous Research Hermes Agent CLI non-interactive worker',
      command: 'hermes',
      args: ['chat', '-Q', '-q', '{prompt}'],
      prompt_mode: 'arg',
      output_mode: 'text',
      capabilities: ['code_edit', 'file_write', 'general'],
      env: {
        HERMES_ACCEPT_HOOKS: '1',
      },
      auth_check: {
        env_any: ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY'],
        files_any: ['~/.hermes/config.yaml', '~/.hermes/.env'],
        auth_hint: 'Configure ~/.hermes/config.yaml or set model API key env',
      },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 300,
    },
  },
  {
    id: 'gemini_cli',
    title: 'Gemini CLI',
    description:
      'Google Gemini CLI headless worker (`gemini -p`). Requires role data_policy=cloud_allowed.',
    config: {
      title: 'Gemini CLI',
      enabled: true,
      description: 'Google Gemini CLI non-interactive worker',
      command: 'gemini',
      args: ['-p', '{prompt}'],
      prompt_mode: 'arg',
      output_mode: 'text',
      capabilities: ['code_edit', 'file_write', 'general'],
      auth_check: {
        env_any: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
        files_any: ['~/.gemini/oauth_creds.json', '~/.gemini/settings.json'],
        auth_hint: "Run 'gemini' to sign in or set GEMINI_API_KEY",
      },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: true,
      fallback_on_error: false,
      timeout_seconds: 300,
    },
  },
];

export function assertValidWorkerId(id: string): void {
  if (!WORKER_ID_RE.test(id)) {
    throw new Error(
      `Invalid worker id '${id}': must start with a lowercase letter and contain only [a-z0-9_-] (max 48 chars)`,
    );
  }
}

export interface ExternalWorkerStatusView extends Omit<ExternalWorkerConfig, 'inference_mode' | 'backend' | 'model_id'> {
  inference_mode?: EffectiveExternalWorkerInferenceMode;
  backend?: string | null;
  model_id?: string | null;
  requires_backend: boolean;
  available: boolean;
  resolved_path: string | null;
  state: ExternalWorkerReadinessState;
  auth_hint?: string;
  circuit_expires_at?: string;
  execution_verified_at?: string;
  execution_verification_source?: 'active_probe' | 'passive_traffic';
  execution_verification_state?: 'verified' | 'reachable_unverified' | 'unavailable';
  acp_default_model?: string;
}

export interface ExternalWorkerExecutionVerification {
  verifiedAt: string;
  source: 'active_probe' | 'passive_traffic';
  expiresAtMs: number;
}

export interface ExternalWorkerTestResult {
  ok: boolean;
  workerId: string;
  command: string;
  resolvedPath: string | null;
  versionOutput?: string;
  envOk: boolean;
  authOk?: boolean;
  state?: ExternalWorkerReadinessState;
  authHint?: string;
  acp?: ExternalWorkerAcpProbeResult;
  liveOk?: boolean;
  liveOutputPreview?: string;
  liveLatencyMs?: number;
  circuitExpiresAt?: string;
  error?: string;
}

export interface SaveWorkerInput {
  id: string;
  title?: string;
  enabled?: boolean;
  description?: string;
  command: string;
  args?: string[];
  protocol?: ExternalWorkerProtocol;
  prompt_mode?: WorkerPromptMode;
  output_mode?: WorkerOutputMode;
  capabilities?: ExternalWorkerCapability[] | null;
  env?: Record<string, string>;
  auth_check?: ExternalWorkerAuthCheckConfig | null;
  inference_mode?: ExternalWorkerInferenceMode;
  backend?: string | null;
  model_id?: string | null;
  use_node_backend_proxy?: boolean;
  network_policy?: McpNetworkPolicy;
  use_os_sandbox?: boolean;
  fallback_to_builtin?: boolean;
  fallback_on_error?: boolean;
  timeout_seconds?: number;
}

/**
 * Global registry of user-configurable external CLI agent workers
 * (`~/.kestreldock/workers.yaml`), e.g. Claude Code, Codex, Kimi Code, Hermes Agent,
 * Gemini CLI, or any custom CLI agent.
 */
interface CachedAuthCheckEntry {
  ok: boolean;
  expiresAtMs: number;
  hint?: string;
  acp?: ExternalWorkerAcpProbeResult;
}

export async function probeAcpHandshake(
  resolvedPath: string,
  acpArgs: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
    fallbackHint?: string;
  } = {},
): Promise<ExternalWorkerAcpProbeResult> {
  const start = Date.now();
  const timeoutMs = Math.min(15_000, Math.max(500, options.timeoutMs ?? 5000));
  const cwd = options.cwd ?? os.tmpdir();
  const env = options.env ?? process.env;

  return new Promise<ExternalWorkerAcpProbeResult>((resolve) => {
    let settled = false;
    let buf = "";
    let stderrBuf = "";
    let protocolVersion: number | undefined;
    let agentName: string | undefined;
    let agentVersion: string | undefined;
    let discoveredAuthHint: string | undefined;

    const finish = (result: Omit<ExternalWorkerAcpProbeResult, 'latencyMs'>, child?: ReturnType<typeof spawn>) => {
      if (settled) return;
      settled = true;
      if (child && !child.killed) {
        try { child.stdin?.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
      }
      const sanitized: Omit<ExternalWorkerAcpProbeResult, 'latencyMs'> = {
        ...result,
        ...(result.authHint ? { authHint: redactSensitiveText(result.authHint).slice(0, 200) } : {}),
        ...(result.error ? { error: redactSensitiveText(result.error).slice(0, 300) } : {}),
      };
      resolve({ ...sanitized, latencyMs: Date.now() - start });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolvedPath, acpArgs, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(options.fallbackHint ? { authHint: options.fallbackHint } : {}),
      });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({
        ok: false,
        error: `ACP handshake timed out after ${timeoutMs}ms`,
        ...(discoveredAuthHint ?? options.fallbackHint ? { authHint: discoveredAuthHint ?? options.fallbackHint } : {}),
      }, child);
    }, timeoutMs);
    timer.unref?.();

    const cleanupAndFinish = (result: Omit<ExternalWorkerAcpProbeResult, 'latencyMs'>) => {
      clearTimeout(timer);
      finish(result, child);
    };

    child.on('error', (err) => {
      cleanupAndFinish({
        ok: false,
        error: err.message,
        ...(options.fallbackHint ? { authHint: options.fallbackHint } : {}),
      });
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8');
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (msg['id'] === 1) {
          if (msg['error'] && typeof msg['error'] === 'object') {
            const errObj = msg['error'] as Record<string, unknown>;
            const errMsg = typeof errObj['message'] === 'string' ? errObj['message'] : 'ACP initialize failed';
            const authRequired = errObj['code'] === -32000 || /auth|login|unauth|token|key/i.test(errMsg);
            cleanupAndFinish({
              ok: false,
              authRequired,
              error: errMsg,
              ...(options.fallbackHint ? { authHint: options.fallbackHint } : {}),
            });
            return;
          }
          const res = (msg['result'] && typeof msg['result'] === 'object' ? msg['result'] : {}) as Record<string, unknown>;
          if (typeof res['protocolVersion'] === 'number') protocolVersion = res['protocolVersion'];
          const info = (res['agentInfo'] && typeof res['agentInfo'] === 'object' ? res['agentInfo'] : {}) as Record<string, unknown>;
          if (typeof info['name'] === 'string') agentName = info['name'];
          if (typeof info['version'] === 'string') agentVersion = info['version'];
          if (Array.isArray(res['authMethods'])) {
            for (const m of res['authMethods']) {
              if (!m || typeof m !== 'object') continue;
              const rec = m as Record<string, unknown>;
              const meta = rec['_meta'] as Record<string, unknown> | undefined;
              const term = meta?.['terminal-auth'] as Record<string, unknown> | undefined;
              if (term && typeof term['command'] === 'string') {
                const argsStr = Array.isArray(term['args']) ? term['args'].map(String).join(' ') : '';
                discoveredAuthHint = `Run '${term['command']}${argsStr ? ' ' + argsStr : ''}'`;
                break;
              }
              if (typeof rec['name'] === 'string') {
                discoveredAuthHint = rec['name'];
                break;
              }
            }
          }
          try {
            child.stdin?.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'session/new',
                params: { cwd, mcpServers: [] },
              }) + '\n',
            );
          } catch (err) {
            cleanupAndFinish({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        } else if (msg['id'] === 2) {
          if (msg['error'] && typeof msg['error'] === 'object') {
            const errObj = msg['error'] as Record<string, unknown>;
            const errMsg = typeof errObj['message'] === 'string' ? errObj['message'] : 'ACP session/new failed';
            const authRequired = errObj['code'] === -32000 || /auth|login|unauth|token|key/i.test(errMsg);
            const hint = discoveredAuthHint ?? options.fallbackHint;
            cleanupAndFinish({
              ok: false,
              ...(protocolVersion !== undefined ? { protocolVersion } : {}),
              ...(agentName ? { agentName } : {}),
              ...(agentVersion ? { agentVersion } : {}),
              authRequired,
              ...(hint ? { authHint: hint } : {}),
              error: errMsg,
            });
            return;
          }
          const res = (msg['result'] && typeof msg['result'] === 'object' ? msg['result'] : {}) as Record<string, unknown>;
          let defaultModel: string | undefined;
          let availableModels: string[] | undefined;
          if (Array.isArray(res['configOptions'])) {
            const modelOpt = res['configOptions'].find(
              (c): c is Record<string, unknown> =>
                Boolean(c) && typeof c === 'object' && ((c as Record<string, unknown>)['id'] === 'model' || (c as Record<string, unknown>)['category'] === 'model'),
            );
            if (modelOpt) {
              if (typeof modelOpt['currentValue'] === 'string') defaultModel = modelOpt['currentValue'];
              if (Array.isArray(modelOpt['options'])) {
                availableModels = modelOpt['options']
                  .map((o) => (o && typeof o === 'object' && typeof (o as Record<string, unknown>)['value'] === 'string' ? String((o as Record<string, unknown>)['value']) : null))
                  .filter((v): v is string => v !== null)
                  .slice(0, 32);
              }
            }
          }
          cleanupAndFinish({
            ok: true,
            ...(protocolVersion !== undefined ? { protocolVersion } : {}),
            ...(agentName ? { agentName } : {}),
            ...(agentVersion ? { agentVersion } : {}),
            ...(defaultModel ? { defaultModel } : {}),
            ...(availableModels && availableModels.length > 0 ? { availableModels } : {}),
            authRequired: false,
          });
          return;
        }
      }
    });

    child.on('exit', (code) => {
      cleanupAndFinish({
        ok: false,
        error: `ACP process exited prematurely (code ${code ?? 'null'})${stderrBuf.trim() ? ': ' + stderrBuf.trim().slice(0, 160) : ''}`,
        ...(discoveredAuthHint ?? options.fallbackHint ? { authHint: discoveredAuthHint ?? options.fallbackHint } : {}),
      });
    });

    try {
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + '\n',
      );
    } catch (err) {
      cleanupAndFinish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

const DEFAULT_AUTH_CHECK_TTL_MS = 300_000;
const MAX_AUTH_CHECK_TTL_MS = 900_000;
const DEFAULT_AUTH_FAILED_COOLDOWN_MS = 300_000;
const DEFAULT_QUOTA_EXCEEDED_COOLDOWN_MS = 120_000;
const MAX_CIRCUIT_COOLDOWN_MS = 1_800_000;

const AUTH_FAILURE_RE =
  /\b(?:401|403)\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication\s+(?:required|failed)|invalid\s+(?:token|credentials)|token\s+(?:expired|invalid|revoked)|expired\s+token|not\s+logged\s+in|please\s+(?:log\s*in|authenticate)|-32000\b/i;
const QUOTA_FAILURE_RE =
  /\b429\b|insufficient[_\s-]?quota|quota\s+(?:exceeded|exhausted|limit)|rate[\s_-]?limit(?:ed|\s+exceeded)?|insufficient\s+balance|credit\s+balance\s+(?:is\s+too\s+low|exhausted)|out\s+of\s+credits|billing\s+(?:hard\s+limit|required)/i;

export function classifyExternalWorkerFailure(
  text: string,
): { state: 'auth_failed' | 'quota_exceeded'; reason: string } | null {
  const sample = text.trim();
  if (!sample) return null;
  if (AUTH_FAILURE_RE.test(sample)) {
    return {
      state: 'auth_failed',
      reason: 'Runtime authentication failure detected (401/403 or expired credentials); re-authenticate or update API key',
    };
  }
  if (QUOTA_FAILURE_RE.test(sample)) {
    return {
      state: 'quota_exceeded',
      reason: 'Runtime quota or rate limit exceeded (429/insufficient quota); cooling down before retry',
    };
  }
  return null;
}

export interface EvaluateWorkerAuthOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  nowMs?: number;
  bypassCache?: boolean;
}

export class WorkerRegistry {
  public readonly configPath: string;
  private readonly authCache = new Map<string, CachedAuthCheckEntry>();
  private readonly circuitBreakers = new Map<string, ExternalWorkerCircuitState>();
  private readonly executionVerification = new Map<string, ExternalWorkerExecutionVerification & { verifiedAtMs: number }>();

  constructor(configPath: string) {
    this.configPath = path.resolve(configPath);
  }

  public recordRuntimeFailure(
    workerId: string,
    state: 'auth_failed' | 'quota_exceeded',
    reason: string,
    options: { cooldownMs?: number; nowMs?: number } = {},
  ): ExternalWorkerCircuitState {
    const nowMs = options.nowMs ?? Date.now();
    this.executionVerification.delete(workerId);
    const defaultCooldown =
      state === 'auth_failed' ? DEFAULT_AUTH_FAILED_COOLDOWN_MS : DEFAULT_QUOTA_EXCEEDED_COOLDOWN_MS;
    const cooldownMs = Math.min(MAX_CIRCUIT_COOLDOWN_MS, Math.max(1000, options.cooldownMs ?? defaultCooldown));
    const entry: ExternalWorkerCircuitState = {
      state,
      reason: redactSensitiveText(reason.trim()).slice(0, 200),
      trippedAtMs: nowMs,
      expiresAtMs: nowMs + cooldownMs,
    };
    this.circuitBreakers.set(workerId, entry);
    return entry;
  }

  public recordRuntimeSuccess(
    workerId: string,
    options: { nowMs?: number; ttlMs?: number } = {},
  ): void {
    this.circuitBreakers.delete(workerId);
    this.recordExecutionVerification(workerId, 'passive_traffic', options);
  }

  public recordExecutionVerification(
    workerId: string,
    source: 'active_probe' | 'passive_traffic',
    options: { nowMs?: number; ttlMs?: number } = {},
  ): ExternalWorkerExecutionVerification {
    const verifiedAtMs = options.nowMs ?? Date.now();
    const ttlMs = Math.min(MAX_AUTH_CHECK_TTL_MS, Math.max(1000, options.ttlMs ?? DEFAULT_AUTH_CHECK_TTL_MS));
    const entry = {
      verifiedAt: new Date(verifiedAtMs).toISOString(),
      verifiedAtMs,
      source,
      expiresAtMs: verifiedAtMs + ttlMs,
    };
    this.executionVerification.set(workerId, entry);
    return {
      verifiedAt: entry.verifiedAt,
      source: entry.source,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  public getExecutionVerification(workerId: string, nowMs = Date.now()): ExternalWorkerExecutionVerification | null {
    const entry = this.executionVerification.get(workerId);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      this.executionVerification.delete(workerId);
      return null;
    }
    return {
      verifiedAt: entry.verifiedAt,
      source: entry.source,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  public clearExecutionVerification(workerId?: string): void {
    if (!workerId) {
      this.executionVerification.clear();
      return;
    }
    this.executionVerification.delete(workerId);
  }

  public clearCircuitState(workerId?: string): void {
    if (!workerId) {
      this.circuitBreakers.clear();
      return;
    }
    this.circuitBreakers.delete(workerId);
  }

  public getCircuitState(workerId: string, nowMs = Date.now()): ExternalWorkerCircuitState | null {
    const entry = this.circuitBreakers.get(workerId);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      this.circuitBreakers.delete(workerId);
      return null;
    }
    return entry;
  }

  public clearAuthCache(workerId?: string): void {
    if (!workerId) {
      this.authCache.clear();
      return;
    }
    for (const key of this.authCache.keys()) {
      if (key.startsWith(`${workerId}:`)) this.authCache.delete(key);
    }
  }

  private getEffectiveAuthCheck(worker: ExternalWorkerConfig): ExternalWorkerAuthCheckConfig | undefined {
    if (worker.auth_check) return worker.auth_check;
    const preset = WORKER_PRESETS.find((p) => p.id === worker.id);
    return preset?.config.auth_check;
  }

  public async probeWorkerAcp(
    worker: ExternalWorkerConfig,
    resolvedPath: string | null,
    options: EvaluateWorkerAuthOptions = {},
  ): Promise<ExternalWorkerAcpProbeResult | null> {
    const authCheck = this.getEffectiveAuthCheck(worker);
    if (!authCheck?.acp_args || authCheck.acp_args.length === 0 || !resolvedPath) {
      return null;
    }
    // Only apply preset-inherited acp_args when the worker's command matches the preset binary;
    // explicit worker.auth_check.acp_args always runs as configured.
    if (!worker.auth_check?.acp_args) {
      const preset = WORKER_PRESETS.find((p) => p.id === worker.id);
      const cmdBase = path.basename(worker.command).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      if (preset && cmdBase !== preset.config.command.toLowerCase()) {
        return null;
      }
    }
    const nowMs = options.nowMs ?? Date.now();
    const cacheKey = `${worker.id}:${resolvedPath}`;
    if (!options.bypassCache) {
      const hit = this.authCache.get(cacheKey);
      if (hit && hit.expiresAtMs > nowMs && hit.acp) {
        return hit.acp;
      }
    }
    const envSource = options.env ?? process.env;
    const probeEnv: NodeJS.ProcessEnv = { ...envSource };
    if (options.homeDir) {
      probeEnv['HOME'] = options.homeDir;
      probeEnv['USERPROFILE'] = options.homeDir;
    }
    if (worker.env) {
      for (const [k, v] of Object.entries(worker.env)) {
        try {
          probeEnv[k] = interpolateEnvString(v, envSource);
        } catch {
          // leave unset
        }
      }
    }
    const acp = await probeAcpHandshake(resolvedPath, authCheck.acp_args, {
      env: probeEnv,
      timeoutMs: authCheck.acp_timeout_ms,
      fallbackHint: authCheck.auth_hint,
    });
    const ttlMs = Math.min(
      MAX_AUTH_CHECK_TTL_MS,
      Math.max(1000, authCheck.cache_ttl_ms ?? DEFAULT_AUTH_CHECK_TTL_MS),
    );
    const hint = !acp.ok ? (acp.authHint ?? authCheck.auth_hint) : undefined;
    this.authCache.set(cacheKey, {
      ok: acp.ok,
      expiresAtMs: nowMs + ttlMs,
      ...(hint ? { hint } : {}),
      acp,
    });
    return acp;
  }

  public async refreshWorkerAuth(options: EvaluateWorkerAuthOptions = {}): Promise<void> {
    const workers = Array.from(this.loadFileSync().values()).filter((w) => w.enabled);
    await Promise.all(
      workers.map(async (w) => {
        const resolved = resolveExecutable(w.command);
        if (!resolved) return;
        const authCheck = this.getEffectiveAuthCheck(w);
        if (authCheck?.acp_args && authCheck.acp_args.length > 0) {
          await this.probeWorkerAcp(w, resolved, options).catch(() => undefined);
        }
      }),
    );
  }

  public evaluateWorkerAuth(
    worker: ExternalWorkerConfig,
    resolvedPath: string | null,
    options: EvaluateWorkerAuthOptions = {},
  ): { ok: boolean; hint?: string; cached: boolean } {
    const authCheck = this.getEffectiveAuthCheck(worker);
    if (!authCheck) return { ok: true, cached: false };
    const hasSyncRules =
      (authCheck.env_any && authCheck.env_any.length > 0) ||
      (authCheck.files_any && authCheck.files_any.length > 0) ||
      (authCheck.status_command && authCheck.status_command.length > 0);
    const hasAcpRule = Boolean(authCheck.acp_args && authCheck.acp_args.length > 0);
    if (!hasSyncRules && !hasAcpRule) return { ok: true, cached: false };

    const nowMs = options.nowMs ?? Date.now();
    const cacheKey = `${worker.id}:${resolvedPath ?? ""}`;
    if (!options.bypassCache) {
      const hit = this.authCache.get(cacheKey);
      if (hit && hit.expiresAtMs > nowMs) {
        return { ok: hit.ok, ...(hit.hint ? { hint: hit.hint } : {}), cached: true };
      }
    }
    if (!hasSyncRules) {
      // ACP-only worker whose async probe has not yet populated cache: do not poison cache synchronously.
      return { ok: true, cached: false };
    }

    const envSource = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    let ok = false;

    // 1. Check declared env_any against process/injected env and worker.env
    if (authCheck.env_any && authCheck.env_any.length > 0) {
      for (const varName of authCheck.env_any) {
        const direct = envSource[varName];
        if (typeof direct === 'string' && direct.trim().length > 0) {
          ok = true;
          break;
        }
        const workerVal = worker.env?.[varName];
        if (typeof workerVal === 'string' && workerVal.trim().length > 0) {
          try {
            const resolvedVal = interpolateEnvString(workerVal, envSource);
            if (resolvedVal.trim().length > 0) {
              ok = true;
              break;
            }
          } catch {
            // unresolved env ref
          }
        }
      }
    }

    // 2. Check declared files_any (supporting leading ~/ expansion)
    if (!ok && authCheck.files_any && authCheck.files_any.length > 0) {
      for (const rawFile of authCheck.files_any) {
        const expanded = rawFile.startsWith('~/')
          ? path.join(homeDir, rawFile.slice(2))
          : path.resolve(rawFile);
        try {
          const st = fs.statSync(expanded);
          if (st.isFile() && st.size > 0) {
            ok = true;
            break;
          }
        } catch {
          // file missing or unreadable
        }
      }
    }

    // 3. Optional read-only status_command probe (bounded 3s timeout, zero token cost)
    if (!ok && resolvedPath && authCheck.status_command && authCheck.status_command.length > 0) {
      try {
        execFileSync(resolvedPath, authCheck.status_command, {
          timeout: 3000,
          stdio: 'ignore',
          env: envSource,
        });
        ok = true;
      } catch {
        ok = false;
      }
    }

    const ttlMs = Math.min(
      MAX_AUTH_CHECK_TTL_MS,
      Math.max(1000, authCheck.cache_ttl_ms ?? DEFAULT_AUTH_CHECK_TTL_MS),
    );
    const rawHint = !ok ? authCheck.auth_hint : undefined;
    const hint = rawHint ? redactSensitiveText(rawHint).slice(0, 200) : undefined;
    this.authCache.set(cacheKey, {
      ok,
      expiresAtMs: nowMs + ttlMs,
      ...(hint ? { hint } : {}),
    });
    return { ok, ...(hint ? { hint } : {}), cached: false };
  }

  private loadFileSync(): Map<string, ExternalWorkerConfig> {
    const map = new Map<string, ExternalWorkerConfig>();
    if (!fs.existsSync(this.configPath)) {
      return map;
    }
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsed = WorkersFileSchema.parse(parseYaml(raw) ?? {});
    for (const [id, entry] of Object.entries(parsed.workers)) {
      assertValidWorkerId(id);
      const config: ExternalWorkerConfig = {
        id,
        title: entry.title,
        enabled: entry.enabled,
        description: entry.description,
        command: entry.command,
        args: entry.args,
        ...(entry.protocol && entry.protocol !== 'cli' ? { protocol: entry.protocol } : {}),
        prompt_mode: entry.prompt_mode,
        output_mode: entry.output_mode,
        ...(entry.capabilities !== undefined ? { capabilities: [...entry.capabilities] } : {}),
        env: entry.env,
        ...(entry.auth_check ? { auth_check: entry.auth_check } : {}),
        inference_mode: entry.inference_mode,
        backend: entry.backend,
        model_id: entry.model_id,
        ...(entry.use_node_backend_proxy ? { use_node_backend_proxy: true } : {}),
        network_policy: entry.network_policy,
        use_os_sandbox: entry.use_os_sandbox,
        fallback_to_builtin: entry.fallback_to_builtin,
        fallback_on_error: entry.fallback_on_error,
        timeout_seconds: entry.timeout_seconds,
      };
      validateExternalWorkerInferenceConfig(config);
      map.set(id, config);
    }
    return map;
  }

  private async saveFile(workers: Map<string, ExternalWorkerConfig>): Promise<void> {
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
    const serialized: Record<string, Record<string, unknown>> = {};
    for (const id of Array.from(workers.keys()).sort((a, b) => a.localeCompare(b))) {
      const w = workers.get(id)!;
      const item: Record<string, unknown> = {
        title: w.title,
        enabled: w.enabled,
        description: w.description ?? '',
        command: w.command,
        args: w.args,
        prompt_mode: w.prompt_mode,
        output_mode: w.output_mode,
        network_policy: w.network_policy,
        use_os_sandbox: w.use_os_sandbox,
        fallback_to_builtin: w.fallback_to_builtin,
        fallback_on_error: w.fallback_on_error,
        timeout_seconds: w.timeout_seconds,
      };
      if (w.protocol && w.protocol !== 'cli') {
        item['protocol'] = w.protocol;
      }
      if (w.capabilities !== undefined) {
        item['capabilities'] = w.capabilities;
      }
      if (w.env && Object.keys(w.env).length > 0) {
        item['env'] = w.env;
      }
      if (w.auth_check) {
        item['auth_check'] = w.auth_check;
      }
      if (w.inference_mode) {
        item['inference_mode'] = w.inference_mode;
      }
      if (w.backend !== undefined) {
        item['backend'] = w.backend;
      }
      if (w.model_id !== undefined) {
        item['model_id'] = w.model_id;
      }
      if (w.use_node_backend_proxy) {
        item['use_node_backend_proxy'] = true;
      }
      serialized[id] = item;
    }
    await fsp.writeFile(
      this.configPath,
      stringifyYaml({ version: 1, workers: serialized }),
      'utf8',
    );
  }

  public listPresets(): ExternalWorkerPreset[] {
    return WORKER_PRESETS;
  }

  public listWorkers(options: EvaluateWorkerAuthOptions = {}): ExternalWorkerStatusView[] {
    const map = this.loadFileSync();
    const envSource = options.env ?? process.env;
    return Array.from(map.values())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((w) => {
        const resolved = resolveExecutable(w.command);
        if (!w.enabled) {
          return {
            ...w,
            available: false,
            resolved_path: resolved,
            state: 'disabled' as const,
          };
        }
        if (!resolved) {
          return {
            ...w,
            available: false,
            resolved_path: null,
            state: 'binary_missing' as const,
            auth_hint: `Install executable '${w.command}' on PATH`,
          };
        }
        if (w.env) {
          for (const v of Object.values(w.env)) {
            try {
              interpolateEnvString(v, envSource);
            } catch (err) {
              return {
                ...w,
                available: false,
                resolved_path: resolved,
                state: 'env_missing' as const,
                auth_hint: err instanceof Error ? redactSensitiveText(err.message).slice(0, 200) : 'Missing required environment variable',
              };
            }
          }
        }
        const circuit = this.getCircuitState(w.id, options.nowMs ?? Date.now());
        if (circuit) {
          return {
            ...w,
            available: false,
            resolved_path: resolved,
            state: circuit.state,
            auth_hint: circuit.reason,
            circuit_expires_at: new Date(circuit.expiresAtMs).toISOString(),
          };
        }
        const auth = this.evaluateWorkerAuth(w, resolved, options);
        if (!auth.ok) {
          return {
            ...w,
            available: false,
            resolved_path: resolved,
            state: 'auth_missing' as const,
            ...(auth.hint ? { auth_hint: auth.hint } : {}),
          };
        }
        return {
          ...w,
          available: true,
          resolved_path: resolved,
          state: 'ready' as const,
        };
      })
      .map((w) => {
        const nowMs = options.nowMs ?? Date.now();
        const verification = this.getExecutionVerification(w.id, nowMs);
        const inference = resolveExternalWorkerInference(w);
        const cachedAcp = this.authCache.get(`${w.id}:${w.resolved_path ?? ''}`);
        const acpDefaultModel = cachedAcp && cachedAcp.expiresAtMs > nowMs && cachedAcp.acp?.ok
          ? cachedAcp.acp.defaultModel
          : undefined;
        return {
          ...w,
          ...(acpDefaultModel ? { acp_default_model: acpDefaultModel } : {}),
          inference_mode: inference.mode,
          backend: inference.backend,
          model_id: inference.model_id,
          requires_backend: inference.requires_backend,
          execution_verification_state: !w.available
            ? 'unavailable' as const
            : verification
              ? 'verified' as const
              : 'reachable_unverified' as const,
          ...(verification ? {
            execution_verified_at: verification.verifiedAt,
            execution_verification_source: verification.source,
          } : {}),
        };
      });
  }

  public getWorker(id: string): ExternalWorkerConfig | undefined {
    return this.loadFileSync().get(id);
  }

  public async saveWorker(input: SaveWorkerInput): Promise<ExternalWorkerConfig> {
    assertValidWorkerId(input.id);
    const workers = this.loadFileSync();
    const existing = workers.get(input.id);

    const parsed = ExternalWorkerConfigSchema.parse({
      id: input.id,
      title: (input.title ?? existing?.title ?? input.id).trim(),
      enabled: input.enabled ?? existing?.enabled ?? true,
      description: (input.description ?? existing?.description ?? '').trim(),
      command: input.command.trim(),
      args: input.args ?? existing?.args ?? [],
      protocol: input.protocol ?? existing?.protocol ?? 'cli',
      prompt_mode: input.prompt_mode ?? existing?.prompt_mode ?? 'arg',
      output_mode: input.output_mode ?? existing?.output_mode ?? 'text',
      capabilities:
        input.capabilities === null
          ? undefined
          : input.capabilities !== undefined
            ? Array.from(new Set(input.capabilities))
            : existing?.capabilities,
      env:
        input.env !== undefined
          ? Object.keys(input.env).length > 0
            ? input.env
            : undefined
          : existing?.env,
      auth_check:
        input.auth_check === null
          ? undefined
          : input.auth_check !== undefined
            ? Object.keys(input.auth_check).length > 0
              ? input.auth_check
              : undefined
            : existing?.auth_check,
      inference_mode: input.inference_mode ?? existing?.inference_mode,
      backend: input.backend === null ? undefined : input.backend ?? existing?.backend,
      model_id: input.model_id === null ? undefined : input.model_id ?? existing?.model_id,
      use_node_backend_proxy: input.use_node_backend_proxy ?? existing?.use_node_backend_proxy ?? false,
      network_policy: input.network_policy ?? existing?.network_policy ?? 'allow_egress',
      use_os_sandbox: input.use_os_sandbox ?? existing?.use_os_sandbox ?? false,
      fallback_to_builtin: input.fallback_to_builtin ?? existing?.fallback_to_builtin ?? true,
      fallback_on_error: input.fallback_on_error ?? existing?.fallback_on_error ?? false,
      timeout_seconds: input.timeout_seconds ?? existing?.timeout_seconds ?? 300,
    });
    validateExternalWorkerInferenceConfig(parsed);

    const saved: ExternalWorkerConfig = {
      id: input.id,
      title: parsed.title,
      enabled: parsed.enabled,
      description: parsed.description,
      command: parsed.command,
      args: parsed.args,
      ...(parsed.protocol !== 'cli' ? { protocol: parsed.protocol } : {}),
      prompt_mode: parsed.prompt_mode,
      output_mode: parsed.output_mode,
      ...(parsed.capabilities !== undefined ? { capabilities: [...parsed.capabilities] } : {}),
      env: parsed.env,
      ...(parsed.auth_check ? { auth_check: parsed.auth_check } : {}),
      inference_mode: parsed.inference_mode,
      backend: parsed.backend,
      model_id: parsed.model_id,
      ...(parsed.use_node_backend_proxy ? { use_node_backend_proxy: true } : {}),
      network_policy: parsed.network_policy,
      use_os_sandbox: parsed.use_os_sandbox,
      fallback_to_builtin: parsed.fallback_to_builtin,
      fallback_on_error: parsed.fallback_on_error,
      timeout_seconds: parsed.timeout_seconds,
    };

    workers.set(input.id, saved);
    await this.saveFile(workers);
    // Invalidate stale L2 auth cache & runtime circuit breaker whenever worker config changes.
    this.clearAuthCache(input.id);
    this.clearCircuitState(input.id);
    this.clearExecutionVerification(input.id);
    return saved;
  }

  public async setWorkerEnabled(id: string, enabled: boolean): Promise<ExternalWorkerConfig> {
    assertValidWorkerId(id);
    const workers = this.loadFileSync();
    const existing = workers.get(id);
    if (!existing) {
      throw new Error(`Unknown external worker '${id}'`);
    }
    existing.enabled = enabled;
    workers.set(id, existing);
    await this.saveFile(workers);
    this.clearAuthCache(id);
    this.clearCircuitState(id);
    this.clearExecutionVerification(id);
    return existing;
  }

  public async deleteWorker(id: string): Promise<{ removed: boolean }> {
    assertValidWorkerId(id);
    const workers = this.loadFileSync();
    if (!workers.has(id)) {
      return { removed: false };
    }
    workers.delete(id);
    await this.saveFile(workers);
    this.clearAuthCache(id);
    this.clearCircuitState(id);
    this.clearExecutionVerification(id);
    return { removed: true };
  }

  public assertRoleWorkerAllowed(
    role: RoleDefinition,
    options?: {
      workerRef?: string;
      networkScope?: WorkerNetworkScope;
      backendIsLocal?: boolean;
    },
  ): void {
    const mustBeLocalOnly =
      role.data_policy === 'local_only' || options?.networkScope === 'local_only';

    if (options?.workerRef !== undefined) {
      if (normalizeWorkerRef(options.workerRef) === EXTERNAL_ANY_WORKER_REF) {
        throw new PolicyViolationError(
          'worker_not_found',
          `Role '${role.id}' requires an enabled external worker, but none is configured on this node.`,
        );
      }
      const parsed = parseWorkerRef(options.workerRef);
      const allowlist = getRoleAllowedWorkers(role);
      if (!isWorkerRefAllowedForRole(role, parsed.canonicalRef)) {
        throw new PolicyViolationError(
          'worker_not_allowed',
          `Worker '${parsed.canonicalRef}' is not in role '${role.id}' allowed_workers (${allowlist.join(', ')}).`,
          ['constraints.worker'],
        );
      }
      if (parsed.kind === 'builtin') {
        if (mustBeLocalOnly && options.backendIsLocal === false) {
          throw new PolicyViolationError(
            'data_policy_violation',
            `Role '${role.id}' requires local_only execution and cannot use non-local backend with '${parsed.canonicalRef}'.`,
          );
        }
        return;
      }
      const worker = this.getWorker(parsed.workerId);
      if (!worker) {
        throw new PolicyViolationError(
          'worker_not_found',
          `Role '${role.id}' references unknown external worker '${parsed.workerId}'. Configure it via \`kdk worker add ${parsed.workerId}\` or the Web Dashboard.`,
        );
      }
      if (!worker.enabled) {
        throw new PolicyViolationError(
          'worker_disabled',
          `Role '${role.id}' references disabled external worker '${parsed.workerId}'. Enable it via \`kdk worker enable ${parsed.workerId}\`.`,
        );
      }
      if (mustBeLocalOnly && worker.network_policy !== 'local_only') {
        throw new PolicyViolationError(
          'data_policy_violation',
          `Role '${role.id}' enforces local_only execution and cannot run external worker '${worker.id}' (network_policy='${worker.network_policy}').`,
        );
      }
      return;
    }

    if (role.adapter !== 'cli_worker') return;
    if (!role.worker_id) {
      throw new PolicyViolationError(
        'missing_worker_id',
        `Role '${role.id}' uses adapter='cli_worker' and must specify a valid "worker_id".`,
      );
    }
    const worker = this.getWorker(role.worker_id);
    if (!worker) {
      throw new PolicyViolationError(
        'worker_not_found',
        `Role '${role.id}' references unknown external worker '${role.worker_id}'. Configure it via \`kdk worker add ${role.worker_id}\` or the Web Dashboard.`,
      );
    }
    if (!worker.enabled) {
      throw new PolicyViolationError(
        'worker_disabled',
        `Role '${role.id}' references disabled external worker '${role.worker_id}'. Enable it via \`kdk worker enable ${role.worker_id}\`.`,
      );
    }
    if (mustBeLocalOnly && worker.network_policy !== 'local_only') {
      throw new PolicyViolationError(
        'data_policy_violation',
        `Role '${role.id}' enforces data_policy='local_only' and cannot run external worker '${worker.id}' (network_policy='${worker.network_policy}'). Switch the role to data_policy='cloud_allowed' or configure a local_only worker.`,
      );
    }
  }

  public getWorkerEffectiveNetworkPolicy(
    workerRef: string,
    backendIsLocal?: boolean,
  ): McpNetworkPolicy | null {
    const parsed = parseWorkerRef(workerRef);
    if (parsed.kind === 'builtin') {
      return backendIsLocal === false ? 'allow_egress' : 'local_only';
    }
    const worker = this.getWorker(parsed.workerId);
    if (!worker || !worker.enabled) return null;
    return worker.network_policy;
  }

  public resolveWorkerForRole(params: {
    role: RoleDefinition;
    plannedWorker?: SelectedRoleWorker;
    taskWorker?: string;
    taskNetworkScope?: WorkerNetworkScope;
    agentPreferredWorker?: string;
    agentNetworkScope?: WorkerNetworkScope;
    backendIsLocal?: boolean;
  }): ResolvedWorkerSelection {
    const {
      role,
      plannedWorker,
      taskWorker,
      taskNetworkScope,
      agentPreferredWorker,
      agentNetworkScope,
      backendIsLocal,
    } = params;

    // Tighten-only network scope: role=local_only can never be loosened by task or agent.
    const effectiveNetworkScope: WorkerNetworkScope =
      role.data_policy === 'local_only' ||
      agentNetworkScope === 'local_only' ||
      taskNetworkScope === 'local_only'
        ? 'local_only'
        : 'any';

    let candidateRef: string;
    let selectionReason: WorkerSelectionReason;
    let explicitPin = false;

    if (plannedWorker !== undefined) {
      candidateRef = normalizeWorkerRef(plannedWorker.workerRef);
      selectionReason = plannedWorker.selectionReason;
      explicitPin = true;
    } else if (taskWorker !== undefined) {
      candidateRef = normalizeWorkerRef(taskWorker);
      selectionReason = 'task_constraint';
      explicitPin = true;
    } else if (agentPreferredWorker !== undefined) {
      candidateRef = normalizeWorkerRef(agentPreferredWorker);
      selectionReason = 'agent_preference';
      explicitPin = true;
    } else if (role.default_worker !== undefined) {
      candidateRef = normalizeWorkerRef(role.default_worker);
      selectionReason = 'role_default';
    } else {
      candidateRef = getRoleDefaultWorkerRef(role);
      selectionReason = 'role_legacy';
    }

    // Legacy single-worker check when role uses cli_worker without worker_id or allowed_workers
    if (
      !explicitPin &&
      !role.allowed_workers?.length &&
      role.adapter === 'cli_worker' &&
      !role.worker_id
    ) {
      this.assertRoleWorkerAllowed(role);
    }

    // P62.1: Dynamically resolve 'external:*' wildcard to the first enabled compliant external worker
    if (candidateRef === EXTERNAL_ANY_WORKER_REF) {
      const registered = Array.from(this.loadFileSync().values())
        .sort((a, b) => a.id.localeCompare(b.id))
        .filter((w) => w.enabled !== false)
        .filter((w) => effectiveNetworkScope !== 'local_only' || w.network_policy === 'local_only');
      if (registered.length === 0) {
        throw new PolicyViolationError(
          'worker_not_found',
          `Role '${role.id}' allows any enabled external worker ('external:*'), but no compliant enabled external worker is configured on this node. Add one via \`kdk worker add\` or Models & Settings -> Workers.`,
        );
      }
      candidateRef = registered[0]!.id;
    }

    // If caller/agent tightened network_scope to local_only without pinning a specific worker,
    // and the role's default worker is allow_egress, auto-select the first compliant local_only
    // worker from role.allowed_workers.
    if (!explicitPin && effectiveNetworkScope === 'local_only') {
      const defaultNet = this.getWorkerEffectiveNetworkPolicy(candidateRef, backendIsLocal);
      if (defaultNet !== 'local_only') {
        const allowlist = expandRoleAllowedWorkers(
          role,
          Array.from(this.loadFileSync().keys()),
        );
        const compliant = allowlist.find(
          (ref) => this.getWorkerEffectiveNetworkPolicy(ref, backendIsLocal) === 'local_only',
        );
        if (compliant) {
          candidateRef = compliant;
          selectionReason = 'network_scope_fallback';
        }
      }
    }

    this.assertRoleWorkerAllowed(role, {
      workerRef: candidateRef,
      networkScope: effectiveNetworkScope,
      backendIsLocal,
    });

    const parsed = parseWorkerRef(candidateRef);
    const effectiveNetworkPolicy: McpNetworkPolicy =
      parsed.kind === 'builtin'
        ? backendIsLocal === false
          ? 'allow_egress'
          : 'local_only'
        : this.getWorker(parsed.workerId)!.network_policy;

    return {
      workerRef: parsed.canonicalRef,
      adapterName: parsed.adapterName,
      ...(parsed.kind === 'external' ? { workerId: parsed.workerId } : {}),
      effectiveNetworkPolicy,
      selectionReason,
    };
  }

  public async testWorker(id: string): Promise<ExternalWorkerTestResult> {
    assertValidWorkerId(id);
    const worker = this.getWorker(id);
    if (!worker) {
      throw new Error(`Unknown external worker '${id}'`);
    }

    // Check ${ENV_VAR} references first
    let envOk = true;
    let envError: string | undefined;
    if (worker.env) {
      try {
        for (const v of Object.values(worker.env)) {
          interpolateEnvString(v);
        }
      } catch (err) {
        envOk = false;
        envError = err instanceof Error ? err.message : String(err);
      }
    }

    const resolvedPath = resolveExecutable(worker.command);
    if (!resolvedPath) {
      return {
        ok: false,
        workerId: id,
        command: worker.command,
        resolvedPath: null,
        envOk,
        error:
          `Executable '${worker.command}' not found on PATH.` +
          (worker.fallback_to_builtin
            ? ' Tasks using this worker will auto-fallback to built-in generic_agent.'
            : '') +
          (envError ? ` (${envError})` : ''),
      };
    }

    if (!envOk) {
      return {
        ok: false,
        workerId: id,
        command: worker.command,
        resolvedPath,
        envOk: false,
        error: envError,
      };
    }

    // Probe --version non-fatally (bounded 5s timeout)
    let versionOutput: string | undefined;
    try {
      const { stdout, stderr } = await execFileAsync(resolvedPath, ['--version'], {
        timeout: 5000,
        maxBuffer: 64 * 1024,
      });
      versionOutput = (stdout || stderr).trim().split('\n')[0]?.slice(0, 160);
    } catch {
      versionOutput = '(executable found; --version not supported)';
    }

    const acp = await this.probeWorkerAcp(worker, resolvedPath, { bypassCache: true });
    if (acp) {
      if (!acp.ok) {
        return {
          ok: false,
          workerId: id,
          command: worker.command,
          resolvedPath,
          versionOutput,
          envOk: true,
          authOk: !acp.authRequired,
          state: 'auth_missing',
          ...(acp.authHint ? { authHint: acp.authHint } : {}),
          acp,
          error: acp.error ?? acp.authHint ?? `Worker '${id}' failed ACP handshake.`,
        };
      }
      this.clearCircuitState(id);
      return {
        ok: true,
        workerId: id,
        command: worker.command,
        resolvedPath,
        versionOutput: versionOutput || (acp.agentName && acp.agentVersion ? `${acp.agentName} ${acp.agentVersion}` : undefined),
        envOk: true,
        authOk: true,
        state: 'ready',
        acp,
      };
    }

    const auth = this.evaluateWorkerAuth(worker, resolvedPath, { bypassCache: true });
    if (!auth.ok) {
      return {
        ok: false,
        workerId: id,
        command: worker.command,
        resolvedPath,
        versionOutput,
        envOk: true,
        authOk: false,
        state: 'auth_missing',
        ...(auth.hint ? { authHint: auth.hint } : {}),
        error: auth.hint ?? `Worker '${id}' failed L2 credential/login check.`,
      };
    }

    this.clearCircuitState(id);
    return {
      ok: true,
      workerId: id,
      command: worker.command,
      resolvedPath,
      versionOutput,
      envOk: true,
      authOk: true,
      state: 'ready',
    };
  }

  /**
   * P25.4: On-demand L3 live smoke test (never run in background polling).
   * Runs L1/L2 testWorker() first; only invokes a short single-turn prompt if L1/L2 passes.
   */
  public async liveSmokeTestWorker(
    id: string,
    options: { timeoutMs?: number; prompt?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<ExternalWorkerTestResult> {
    const base = await this.testWorker(id);
    if (!base.ok || !base.resolvedPath) {
      this.clearExecutionVerification(id);
      return { ...base, liveOk: false };
    }
    const worker = this.getWorker(id);
    if (!worker) {
      this.clearExecutionVerification(id);
      return { ...base, ok: false, liveOk: false, error: `Unknown external worker '${id}'` };
    }

    const smokePrompt = (options.prompt ?? 'Reply with exactly: OK').trim();
    const timeoutMs = Math.min(60_000, Math.max(2_000, options.timeoutMs ?? 20_000));
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-worker-live-'));
    const outputFilePath = path.join(tmpDir, 'output.txt');
    const usesOutputFile = worker.args.some((a) => a.includes('{output_file}'));
    const expandedArgs = worker.args.map((arg) =>
      arg
        .replaceAll('{system_prompt}', 'Respond concisely.')
        .replaceAll('{prompt}', smokePrompt)
        .replaceAll('{workdir}', tmpDir)
        .replaceAll('{model}', '')
        .replaceAll('{output_file}', outputFilePath),
    );

    const envSource = options.env ?? process.env;
    const customEnv: Record<string, string> = {};
    if (worker.env) {
      for (const [k, v] of Object.entries(worker.env)) {
        customEnv[k] = interpolateEnvString(v, envSource);
      }
    }
    const spawnEnv = sanitizeWorkerEnv(customEnv);
    const start = Date.now();
    let liveSucceeded = false;

    try {
      if (worker.protocol === 'acp') {
        const authCheck = this.getEffectiveAuthCheck(worker);
        const acpArgs = authCheck?.acp_args && authCheck.acp_args.length > 0 ? authCheck.acp_args : ['acp'];
        const acpOutcome = await new Promise<{ ok: boolean; text: string; error?: string; timedOut?: boolean }>((resolve) => {
          let settled = false;
          let buf = '';
          let stderr = '';
          let streamed = '';
          let sessionId = '';
          const child = spawn(base.resolvedPath!, acpArgs, {
            cwd: tmpDir,
            env: spawnEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          const finish = (res: { ok: boolean; text: string; error?: string; timedOut?: boolean }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { child.stdin?.end(); } catch {}
            try { child.kill('SIGTERM'); } catch {}
            resolve(res);
          };
          const timer = setTimeout(() => {
            if (sessionId) {
              try {
                child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n');
              } catch {}
            }
            try { child.kill('SIGKILL'); } catch {}
            finish({ ok: false, text: streamed, timedOut: true, error: `ACP live smoke test timed out after ${timeoutMs}ms` });
          }, timeoutMs);
          timer.unref?.();

          child.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < 4096) stderr += chunk.toString('utf8');
          });
          child.on('error', (err) => finish({ ok: false, text: '', error: err.message }));
          child.on('exit', (code) => finish({ ok: false, text: streamed, error: `ACP process exited (code ${code ?? 'null'}): ${stderr.trim()}` }));
          child.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line.startsWith('{')) continue;
              let msg: Record<string, unknown>;
              try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
              if (msg['method'] === 'session/update' && msg['params'] && typeof msg['params'] === 'object') {
                const upd = (msg['params'] as Record<string, unknown>)['update'] as Record<string, unknown> | undefined;
                if (upd) streamed += extractAcpSessionUpdateText(upd);
                continue;
              }
              if (msg['id'] === 1) {
                if (msg['error']) {
                  const errMsg = String((msg['error'] as Record<string, unknown>)['message'] ?? 'ACP initialize failed');
                  finish({ ok: false, text: '', error: errMsg });
                  return;
                }
                child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: tmpDir, mcpServers: [] } }) + '\n');
              } else if (msg['id'] === 2) {
                if (msg['error']) {
                  const errObj = msg['error'] as Record<string, unknown>;
                  finish({ ok: false, text: '', error: `${errObj['code'] ?? ''} ${String(errObj['message'] ?? 'ACP session/new failed')}`.trim() });
                  return;
                }
                const res = (msg['result'] ?? {}) as Record<string, unknown>;
                sessionId = typeof res['sessionId'] === 'string' ? res['sessionId'] : 'sess_live';
                child.stdin?.write(JSON.stringify({
                  jsonrpc: '2.0',
                  id: 3,
                  method: 'session/prompt',
                  params: { sessionId, prompt: [{ type: 'text', text: smokePrompt }] },
                }) + '\n');
              } else if (msg['id'] === 3) {
                if (msg['error']) {
                  const errObj = msg['error'] as Record<string, unknown>;
                  finish({ ok: false, text: streamed, error: `${errObj['code'] ?? ''} ${String(errObj['message'] ?? 'ACP session/prompt failed')}`.trim() });
                  return;
                }
                const res = (msg['result'] ?? {}) as Record<string, unknown>;
                const fallbackText =
                  typeof res['text'] === 'string' ? res['text']
                    : typeof res['output'] === 'string' ? res['output'] : '';
                finish({ ok: true, text: (streamed || fallbackText).trim() });
                return;
              }
            }
          });
          child.stdin?.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {} },
          }) + '\n');
        });

        const liveLatencyMs = Date.now() - start;
        if (acpOutcome.timedOut) {
          return { ...base, ok: false, liveOk: false, liveLatencyMs, error: acpOutcome.error };
        }
        if (!acpOutcome.ok || !acpOutcome.text) {
          const errText = redactSensitiveText(acpOutcome.error || 'empty ACP output');
          const classified = classifyExternalWorkerFailure(errText);
          if (classified) {
            const tripped = this.recordRuntimeFailure(id, classified.state, classified.reason);
            return {
              ...base,
              ok: false,
              liveOk: false,
              liveLatencyMs,
              state: tripped.state,
              authOk: classified.state !== 'auth_failed',
              authHint: tripped.reason,
              circuitExpiresAt: new Date(tripped.expiresAtMs).toISOString(),
              error: errText.slice(0, 300),
            };
          }
          return { ...base, ok: false, liveOk: false, liveLatencyMs, error: errText.slice(0, 300) };
        }
        this.recordRuntimeSuccess(id);
        this.recordExecutionVerification(id, 'active_probe');
        liveSucceeded = true;
        return {
          ...base,
          ok: true,
          state: 'ready',
          liveOk: true,
          liveLatencyMs,
          liveOutputPreview: redactSensitiveText(acpOutcome.text).slice(0, 200),
        };
      }

      const outcome = await new Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn(base.resolvedPath!, expandedArgs, {
          cwd: tmpDir,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const MAX_BUF = 256 * 1024;
        const timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch {}
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < MAX_BUF) stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < MAX_BUF) stderr += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ exitCode: 1, stdout, stderr: err.message, timedOut });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
        });

        if (worker.prompt_mode === 'stdin') {
          child.stdin?.write(smokePrompt, 'utf8');
        }
        child.stdin?.end();
      });

      const liveLatencyMs = Date.now() - start;
      let outputText = outcome.stdout.trim();
      if (usesOutputFile && fs.existsSync(outputFilePath)) {
        outputText = (await fsp.readFile(outputFilePath, 'utf8')).trim() || outputText;
      }

      if (outcome.timedOut) {
        return {
          ...base,
          ok: false,
          liveOk: false,
          liveLatencyMs,
          error: `Live smoke test timed out after ${timeoutMs}ms`,
        };
      }

      if (outcome.exitCode !== 0 || !outputText) {
        const combined = `${outcome.stderr}\n${outcome.stdout}`;
        const classified = classifyExternalWorkerFailure(combined);
        if (classified) {
          const tripped = this.recordRuntimeFailure(id, classified.state, classified.reason);
          return {
            ...base,
            ok: false,
            liveOk: false,
            liveLatencyMs,
            state: tripped.state,
            authOk: classified.state !== 'auth_failed',
            authHint: tripped.reason,
            circuitExpiresAt: new Date(tripped.expiresAtMs).toISOString(),
            error: redactSensitiveText(outcome.stderr.trim()).slice(0, 300) || classified.reason,
          };
        }
        return {
          ...base,
          ok: false,
          liveOk: false,
          liveLatencyMs,
          error: `Live smoke test failed (exit=${outcome.exitCode}): ${redactSensitiveText(outcome.stderr.trim() || outcome.stdout.trim() || 'empty output').slice(0, 300)}`,
        };
      }

      this.recordRuntimeSuccess(id);
      this.recordExecutionVerification(id, 'active_probe');
      liveSucceeded = true;
      return {
        ...base,
        ok: true,
        state: 'ready',
        liveOk: true,
        liveLatencyMs,
        liveOutputPreview: redactSensitiveText(outputText).slice(0, 200),
      };
    } finally {
      if (!liveSucceeded) this.clearExecutionVerification(id);
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
