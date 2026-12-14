import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { resolveExecutable } from '../adapters/pi-worker.js';
import { interpolateEnvString } from './mcp-client-pool.js';
import { PolicyViolationError } from './policy.js';
import type {
  ExternalWorkerConfig,
  McpNetworkPolicy,
  RoleDefinition,
  WorkerOutputMode,
  WorkerPromptMode,
} from './types.js';

const execFileAsync = promisify(execFile);
const WORKER_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;

export const ExternalWorkerConfigSchema = z.object({
  id: z.string().regex(WORKER_ID_RE).optional(),
  title: z.string().min(1),
  enabled: z.boolean().default(true),
  description: z.string().default(''),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  prompt_mode: z.enum(['arg', 'stdin']).default('arg'),
  output_mode: z.enum(['text', 'claude_json', 'codex_jsonl']).default('text'),
  env: z.record(z.string()).optional(),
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
      'Moonshot AI Kimi Code CLI headless worker (`kimi --quiet -p`). Requires role data_policy=cloud_allowed.',
    config: {
      title: 'Kimi Code CLI',
      enabled: true,
      description: 'Moonshot AI Kimi Code CLI non-interactive worker',
      command: 'kimi',
      args: ['--quiet', '-p', '{prompt}'],
      prompt_mode: 'arg',
      output_mode: 'text',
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
      env: {
        HERMES_ACCEPT_HOOKS: '1',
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

export interface ExternalWorkerStatusView extends ExternalWorkerConfig {
  available: boolean;
  resolved_path: string | null;
}

export interface ExternalWorkerTestResult {
  ok: boolean;
  workerId: string;
  command: string;
  resolvedPath: string | null;
  versionOutput?: string;
  envOk: boolean;
  error?: string;
}

export interface SaveWorkerInput {
  id: string;
  title?: string;
  enabled?: boolean;
  description?: string;
  command: string;
  args?: string[];
  prompt_mode?: WorkerPromptMode;
  output_mode?: WorkerOutputMode;
  env?: Record<string, string>;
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
export class WorkerRegistry {
  public readonly configPath: string;

  constructor(configPath: string) {
    this.configPath = path.resolve(configPath);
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
      map.set(id, {
        id,
        title: entry.title,
        enabled: entry.enabled,
        description: entry.description,
        command: entry.command,
        args: entry.args,
        prompt_mode: entry.prompt_mode,
        output_mode: entry.output_mode,
        env: entry.env,
        network_policy: entry.network_policy,
        use_os_sandbox: entry.use_os_sandbox,
        fallback_to_builtin: entry.fallback_to_builtin,
        fallback_on_error: entry.fallback_on_error,
        timeout_seconds: entry.timeout_seconds,
      });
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
      if (w.env && Object.keys(w.env).length > 0) {
        item['env'] = w.env;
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

  public listWorkers(): ExternalWorkerStatusView[] {
    const map = this.loadFileSync();
    return Array.from(map.values())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((w) => {
        const resolved = resolveExecutable(w.command);
        return {
          ...w,
          available: resolved !== null,
          resolved_path: resolved,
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
      prompt_mode: input.prompt_mode ?? existing?.prompt_mode ?? 'arg',
      output_mode: input.output_mode ?? existing?.output_mode ?? 'text',
      env:
        input.env !== undefined
          ? Object.keys(input.env).length > 0
            ? input.env
            : undefined
          : existing?.env,
      network_policy: input.network_policy ?? existing?.network_policy ?? 'allow_egress',
      use_os_sandbox: input.use_os_sandbox ?? existing?.use_os_sandbox ?? false,
      fallback_to_builtin: input.fallback_to_builtin ?? existing?.fallback_to_builtin ?? true,
      fallback_on_error: input.fallback_on_error ?? existing?.fallback_on_error ?? false,
      timeout_seconds: input.timeout_seconds ?? existing?.timeout_seconds ?? 300,
    });

    const saved: ExternalWorkerConfig = {
      id: input.id,
      title: parsed.title,
      enabled: parsed.enabled,
      description: parsed.description,
      command: parsed.command,
      args: parsed.args,
      prompt_mode: parsed.prompt_mode,
      output_mode: parsed.output_mode,
      env: parsed.env,
      network_policy: parsed.network_policy,
      use_os_sandbox: parsed.use_os_sandbox,
      fallback_to_builtin: parsed.fallback_to_builtin,
      fallback_on_error: parsed.fallback_on_error,
      timeout_seconds: parsed.timeout_seconds,
    };

    workers.set(input.id, saved);
    await this.saveFile(workers);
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
    return { removed: true };
  }

  public assertRoleWorkerAllowed(role: RoleDefinition): void {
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
    if (role.data_policy === 'local_only' && worker.network_policy !== 'local_only') {
      throw new PolicyViolationError(
        'data_policy_violation',
        `Role '${role.id}' enforces data_policy='local_only' and cannot run external worker '${worker.id}' (network_policy='${worker.network_policy}'). Switch the role to data_policy='cloud_allowed' or configure a local_only worker.`,
      );
    }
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

    return {
      ok: true,
      workerId: id,
      command: worker.command,
      resolvedPath,
      versionOutput,
      envOk: true,
    };
  }
}
