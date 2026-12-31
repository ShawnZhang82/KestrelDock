import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { PolicyViolationError } from './policy.js';
import { buildSafeSubprocessEnv, isSensitiveEnvKey } from './secret-hygiene.js';

const execFileAsync = promisify(execFile);

export type CustomToolRuntime = 'node' | 'python' | 'bash';

export const DEFAULT_MAX_CUSTOM_TOOL_TIMEOUT_SECONDS = 600;

function resolveCustomToolTimeoutCap(maxTimeoutSeconds?: number): number {
  if (typeof maxTimeoutSeconds === 'number' && Number.isFinite(maxTimeoutSeconds) && maxTimeoutSeconds > 0) {
    return Math.max(5, Math.round(maxTimeoutSeconds));
  }
  return DEFAULT_MAX_CUSTOM_TOOL_TIMEOUT_SECONDS;
}

export interface CustomToolManifest {
  name: string;
  description: string;
  runtime: CustomToolRuntime;
  entry: string;
  timeout_seconds: number;
  input_schema?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface CustomToolSummary {
  name: string;
  description: string;
  runtime: CustomToolRuntime;
  timeout_seconds: number;
  input_schema?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  script_path: string;
}

const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,47}$/;
const RESERVED_TOOL_NAMES = new Set([
  'repo_snapshot',
  'rg_search',
  'git_diff_bundle',
  'local_rag_retrieve',
  'office_extract',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
  'fs_list',
  'fs_read',
  'fs_find',
  'fs_write',
  'fs_edit',
  'fs_mkdir',
  'shell_exec',
  'sys_info',
  'custom_tool_create',
  'custom_tool_list',
  'custom_tool_get',
  'custom_tool_run',
  'custom_tool_delete',
]);

/** Canonical SHA-256 hex digest of a custom tool script (matches P13.7 tool.custom.<name>.sha256). */
export function computeCustomToolSha256(code: string | Buffer): string {
  return createHash('sha256').update(code).digest('hex');
}

const FORBIDDEN_SHELL_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(\s|$|\*)/i, reason: 'destructive root rm -rf /' },
  { re: /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(\s|$|\*)/i, reason: 'destructive root rm -fr /' },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: 'filesystem formatting command (mkfs)' },
  { re: /\bdd\s+[^\n]*\bof=\/dev\//i, reason: 'raw block device overwrite (dd of=/dev/)' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'fork bomb' },
  { re: /\b(shutdown|reboot|poweroff|halt|init\s+0|init\s+6)\b/i, reason: 'host shutdown/reboot command' },
  { re: /\/etc\/shadow\b/i, reason: 'access to /etc/shadow' },
  { re: /\.kestreldock\/gateway\.yaml\b/i, reason: 'direct access to KestrelDock gateway secrets' },
  { re: /\.ssh\/id_(rsa|ed25519|ecdsa|dsa)\b/i, reason: 'direct access to SSH private keys' },
];

const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'PYTHONPATH',
]);

export function assertSafeShellCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new PolicyViolationError('invalid_request', 'Shell command must be non-empty');
  }
  for (const rule of FORBIDDEN_SHELL_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new PolicyViolationError(
        'shell_command_blocked',
        `Refused dangerous shell command (${rule.reason})`,
      );
    }
  }
}

export function sanitizeUserEnv(
  customEnv?: Record<string, unknown>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!customEnv || typeof customEnv !== 'object') return safe;
  for (const [k, v] of Object.entries(customEnv)) {
    const key = k.trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (DANGEROUS_ENV_KEYS.has(key.toUpperCase()) || isSensitiveEnvKey(key)) continue;
    safe[key] = String(v ?? '');
  }
  return safe;
}

export interface ProcessRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

/**
 * Runs a subprocess in its own process group with strict timeout, output cap, and abort handling.
 */
export async function runBoundedSubprocess(params: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  windowsVerbatimArguments?: boolean;
}): Promise<ProcessRunResult> {
  const start = Date.now();
  const maxBytes = params.maxOutputBytes ?? 128 * 1024;
  if (params.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: 'Aborted before subprocess start',
      truncated: false,
      durationMs: Date.now() - start,
    });
  }
  return new Promise<ProcessRunResult>((resolve) => {
    const child = spawn(params.command, params.args, {
      cwd: params.cwd,
      env: buildSafeSubprocessEnv(params.env ?? {}),
      detached: process.platform !== 'win32',
      windowsHide: true,
      ...(params.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const killTree = () => {
      try {
        if (child.pid && process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
            // best-effort process-tree kill on Windows
          });
          child.kill();
        } else if (child.pid && process.platform !== 'win32') {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, params.timeoutMs);

    const onAbort = () => {
      killTree();
    };
    child.stdin?.on('error', () => {
      // Child may close stdin early (EPIPE); its exit code determines the run result.
    });
    params.signal?.addEventListener('abort', onAbort, { once: true });
    if (params.signal?.aborted) {
      onAbort();
    }

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.byteLength > remaining) truncated = true;
      totalBytes += slice.byteLength;
      const str = slice.toString('utf8');
      if (target === 'stdout') stdout += str;
      else stderr += str;
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk('stdout', c));
    child.stderr?.on('data', (c: Buffer) => appendChunk('stderr', c));

    try {
      if (params.stdin !== undefined && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(params.stdin, () => { /* write errors surface via stdin 'error' handler */ });
      }
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // EPIPE / stream teardown errors are reported through child exit status
    }

    const finish = (exitCode: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      if (errMsg && !stderr) stderr = errMsg;
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        stdout,
        stderr,
        truncated,
        durationMs: Date.now() - start,
      });
    };

    child.on('error', (err) => finish(-1, err.message));
    child.on('close', (code) => finish(code));
  });
}

function entryFileForRuntime(runtime: CustomToolRuntime): string {
  switch (runtime) {
    case 'node':
      return 'run.mjs';
    case 'python':
      return 'run.py';
    case 'bash':
      return 'run.sh';
  }
}

function interpreterForRuntime(runtime: CustomToolRuntime): { bin: string; prefixArgs: string[] } {
  switch (runtime) {
    case 'node':
      return { bin: process.execPath, prefixArgs: [] };
    case 'python':
      return { bin: process.platform === 'win32' ? 'python' : 'python3', prefixArgs: [] };
    case 'bash':
      return { bin: 'bash', prefixArgs: [] };
  }
}

async function syntaxCheckCustomTool(
  runtime: CustomToolRuntime,
  scriptPath: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (runtime === 'node') {
      await execFileAsync(process.execPath, ['--check', scriptPath], { timeout: 10000 });
    } else if (runtime === 'python') {
      const py = process.platform === 'win32' ? 'python' : 'python3';
      await execFileAsync(py, ['-m', 'py_compile', scriptPath], { timeout: 10000 });
    } else if (runtime === 'bash') {
      await execFileAsync('bash', ['-n', scriptPath], { timeout: 10000 });
    }
    return { ok: true };
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string };
    return {
      ok: false,
      error: (e.stderr || e.stdout || e.message || String(err)).trim().slice(0, 1500),
    };
  }
}

/**
 * Manages cloud-guided, locally-persisted reusable custom tools in `~/.kestreldock/tools/`.
 * Enables a steering cloud LLM (e.g. Gemini Web) to author, syntax-verify, persist,
 * discover, and execute bespoke Node.js / Python / Bash local tools without requiring
 * any local LLM inference server.
 */
export class CustomToolRegistry {
  public readonly toolsDir: string;

  constructor(toolsDir?: string) {
    this.toolsDir = path.resolve(
      toolsDir ??
        process.env['KESTRELDOCK_TOOLS_DIR'] ??
        path.join(os.homedir(), '.kestreldock', 'tools'),
    );
  }

  public assertValidName(name: string): string {
    const cleaned = name.trim().toLowerCase();
    if (!TOOL_NAME_RE.test(cleaned)) {
      throw new PolicyViolationError(
        'invalid_tool_name',
        `Invalid custom tool name '${name}': must match ${TOOL_NAME_RE.source}`,
      );
    }
    if (RESERVED_TOOL_NAMES.has(cleaned)) {
      throw new PolicyViolationError(
        'reserved_tool_name',
        `Custom tool name '${cleaned}' conflicts with a built-in deterministic tool`,
      );
    }
    return cleaned;
  }

  /**
   * BUG-133: Resolve a custom tool's entry script strictly inside its tool directory,
   * rejecting path traversal, absolute paths, and symlink escapes.
   */
  private resolveSafeToolScriptPath(dir: string, rawEntry: unknown): string {
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) {
      throw new PolicyViolationError('invalid_tool_entry', 'Custom tool manifest entry must be a non-empty filename');
    }
    const entry = rawEntry.trim();
    const base = path.basename(entry);
    if (!base || base !== entry || base === '.' || base === '..' || entry.includes('\\') || entry.includes('\0')) {
      throw new PolicyViolationError('invalid_tool_entry', `Custom tool entry escapes tool directory: '${entry}'`);
    }
    const dirLstat = fs.lstatSync(dir);
    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
      throw new PolicyViolationError('invalid_tool_entry', 'Custom tool directory must be a regular directory');
    }
    const realRoot = fs.realpathSync(this.toolsDir);
    const realDir = fs.realpathSync(dir);
    if (!realDir.startsWith(realRoot + path.sep)) {
      throw new PolicyViolationError('invalid_tool_entry', 'Custom tool directory escapes tools root');
    }
    const candidate = path.resolve(realDir, base);
    if (fs.existsSync(candidate)) {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PolicyViolationError('invalid_tool_entry', `Custom tool entry '${base}' must be a regular file`);
      }
      const realScript = fs.realpathSync(candidate);
      if (path.dirname(realScript) !== realDir) {
        throw new PolicyViolationError('invalid_tool_entry', `Custom tool entry '${base}' escapes tool directory`);
      }
      return realScript;
    }
    return candidate;
  }

  public listTools(): CustomToolSummary[] {
    if (!fs.existsSync(this.toolsDir)) return [];
    const entries = fs.readdirSync(this.toolsDir, { withFileTypes: true });
    const out: CustomToolSummary[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const dir = path.join(this.toolsDir, ent.name);
      const manifestPath = path.join(dir, 'tool.yaml');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const mStat = fs.lstatSync(manifestPath);
        if (mStat.isSymbolicLink() || !mStat.isFile()) continue;
        const raw = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as Partial<CustomToolManifest>;
        if (!raw || typeof raw.name !== 'string' || typeof raw.runtime !== 'string') continue;
        const entry = typeof raw.entry === 'string' ? raw.entry : entryFileForRuntime(raw.runtime as CustomToolRuntime);
        const safeScriptPath = this.resolveSafeToolScriptPath(dir, entry);
        out.push({
          name: raw.name,
          description: typeof raw.description === 'string' ? raw.description : '',
          runtime: raw.runtime as CustomToolRuntime,
          timeout_seconds: typeof raw.timeout_seconds === 'number' ? raw.timeout_seconds : 60,
          ...(raw.input_schema ? { input_schema: raw.input_schema } : {}),
          created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
          updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
          script_path: safeScriptPath,
        });
      } catch {
        // skip malformed or unsafe manifest
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  public getTool(name: string): (CustomToolSummary & { code: string }) | null {
    const clean = this.assertValidName(name);
    const dir = path.join(this.toolsDir, clean);
    const manifestPath = path.join(dir, 'tool.yaml');
    if (!fs.existsSync(manifestPath)) return null;
    const mStat = fs.lstatSync(manifestPath);
    if (mStat.isSymbolicLink() || !mStat.isFile()) {
      throw new PolicyViolationError('invalid_tool_entry', `Custom tool manifest '${clean}/tool.yaml' must be a regular file`);
    }
    const raw = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as CustomToolManifest;
    const scriptPath = this.resolveSafeToolScriptPath(dir, raw.entry);
    const code = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : '';
    return {
      name: raw.name,
      description: raw.description,
      runtime: raw.runtime,
      timeout_seconds: raw.timeout_seconds,
      ...(raw.input_schema ? { input_schema: raw.input_schema } : {}),
      created_at: raw.created_at,
      updated_at: raw.updated_at,
      script_path: scriptPath,
      code,
    };
  }

  public async createTool(params: {
    name: string;
    description: string;
    runtime: CustomToolRuntime;
    code: string;
    input_schema?: Record<string, unknown>;
    timeout_seconds?: number;
    max_timeout_seconds?: number;
    overwrite?: boolean;
  }): Promise<CustomToolSummary> {
    const clean = this.assertValidName(params.name);
    if (!['node', 'python', 'bash'].includes(params.runtime)) {
      throw new PolicyViolationError(
        'invalid_request',
        `Unsupported custom tool runtime '${params.runtime}': expected 'node', 'python', or 'bash'`,
      );
    }
    if (typeof params.code !== 'string' || !params.code.trim()) {
      throw new PolicyViolationError('invalid_request', 'Custom tool "code" must be non-empty');
    }
    assertSafeShellCommand(params.code);

    const dir = path.join(this.toolsDir, clean);
    const manifestPath = path.join(dir, 'tool.yaml');
    const existed = fs.existsSync(manifestPath);
    if (existed && params.overwrite === false) {
      throw new PolicyViolationError(
        'tool_already_exists',
        `Custom tool '${clean}' already exists (pass overwrite=true to update)`,
      );
    }

    const entry = entryFileForRuntime(params.runtime);
    const scriptPath = path.join(dir, entry);
    await fsp.mkdir(dir, { recursive: true });
    // BUG-133: Stage and syntax-check in a temp file first so invalid code never overwrites an existing working tool.
    const ext = path.extname(entry);
    const tmpScriptPath = path.join(dir, `.stage-${process.pid}-${Date.now()}${ext}`);
    await fsp.writeFile(tmpScriptPath, params.code, { encoding: 'utf8', mode: 0o700 });
    try {
      const check = await syntaxCheckCustomTool(params.runtime, tmpScriptPath);
      if (!check.ok) {
        await fsp.unlink(tmpScriptPath).catch(() => {});
        if (!existed) {
          await fsp.rm(dir, { recursive: true, force: true });
        }
        throw new Error(`Syntax check failed for ${params.runtime} tool '${clean}': ${check.error}`);
      }
      await fsp.rename(tmpScriptPath, scriptPath);
    } catch (err) {
      await fsp.unlink(tmpScriptPath).catch(() => {});
      throw err;
    }

    const now = new Date().toISOString();
    let createdAt = now;
    if (existed) {
      try {
        const prev = parseYaml(fs.readFileSync(manifestPath, 'utf8')) as Partial<CustomToolManifest>;
        if (typeof prev?.created_at === 'string' && prev.created_at) {
          createdAt = prev.created_at;
        }
      } catch {
        // ignore
      }
    }

    const maxTimeoutSec = resolveCustomToolTimeoutCap(params.max_timeout_seconds);
    const timeoutSeconds = Math.min(Math.max(Math.round(params.timeout_seconds ?? 60), 5), maxTimeoutSec);
    const manifest: CustomToolManifest = {
      name: clean,
      description: params.description.trim() || `Custom ${params.runtime} tool '${clean}'`,
      runtime: params.runtime,
      entry,
      timeout_seconds: timeoutSeconds,
      ...(params.input_schema ? { input_schema: params.input_schema } : {}),
      created_at: createdAt,
      updated_at: now,
    };
    await fsp.writeFile(manifestPath, stringifyYaml(manifest), { encoding: 'utf8', mode: 0o600 });

    return {
      ...manifest,
      script_path: scriptPath,
    };
  }

  public async deleteTool(name: string): Promise<boolean> {
    const clean = this.assertValidName(name);
    const dir = path.join(this.toolsDir, clean);
    if (!fs.existsSync(dir)) return false;
    await fsp.rm(dir, { recursive: true, force: true });
    return true;
  }

  public async runTool(
    name: string,
    options: {
      workdir: string;
      artifactsDir: string;
      args?: Record<string, unknown>;
      timeoutSeconds?: number;
      maxTimeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    tool: CustomToolSummary;
    exec: ProcessRunResult;
    createdArtifactFiles: string[];
  }> {
    const found = this.getTool(name);
    if (!found) {
      throw new Error(`Custom tool '${name}' not found in ${this.toolsDir}`);
    }
    await fsp.mkdir(options.artifactsDir, { recursive: true });
    const beforeFiles = new Set(await fsp.readdir(options.artifactsDir));

    const { bin, prefixArgs } = interpreterForRuntime(found.runtime);
    const argsJson = JSON.stringify(options.args ?? {});
    const maxTimeoutSec = resolveCustomToolTimeoutCap(options.maxTimeoutSeconds);
    const timeoutSec = Math.min(
      Math.max(Math.round(options.timeoutSeconds ?? found.timeout_seconds), 5),
      maxTimeoutSec,
    );

    const exec = await runBoundedSubprocess({
      command: bin,
      args: [...prefixArgs, found.script_path],
      cwd: options.workdir,
      env: {
        KDK_TOOL_NAME: found.name,
        KDK_WORKSPACE: options.workdir,
        KDK_ARTIFACTS_DIR: options.artifactsDir,
        KDK_TOOL_ARGS: argsJson,
      },
      stdin: argsJson,
      timeoutMs: timeoutSec * 1000,
      signal: options.signal,
    });

    const afterFiles = await fsp.readdir(options.artifactsDir);
    const createdArtifactFiles = afterFiles
      .filter((f) => !beforeFiles.has(f))
      .sort();

    return {
      tool: found,
      exec,
      createdArtifactFiles,
    };
  }
}
