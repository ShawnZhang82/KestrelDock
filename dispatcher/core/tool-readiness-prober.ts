import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { containsPath } from '../platforms/sandbox-paths.js';
import type {
  ReadinessVerificationSource,
  SandboxProvider,
  ToolReadinessLayerState,
} from './types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_TOOL_PROBE_TTL_MS = 120_000;
export const DEFAULT_TOOL_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_TOOL_FAILURE_COOLDOWN_MS = 60_000;
export const DEFAULT_TOOL_FAILURE_THRESHOLD = 2;

export interface ToolReadinessProbeSnapshot {
  ok: boolean;
  degraded: boolean;
  state: ToolReadinessLayerState;
  reason_code: string;
  sandbox_provider: string | null;
  verified_at: string | null;
  checked_at: string;
  source: ReadinessVerificationSource;
  latency_ms: number | null;
  consecutive_failures: number;
}

export interface ToolReadinessProberOptions {
  sandbox: SandboxProvider;
  getAllowedWorkspaces?: () => string[];
  tempBaseDir?: string;
  ttlMs?: number;
  timeoutMs?: number;
  failureCooldownMs?: number;
  failureThreshold?: number;
  now?: () => number;
  /** Optional custom command runner for deterministic unit testing. */
  execImpl?: (
    command: string,
    args: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

const HARD_ENV_FAILURE_CODES = new Set([
  'sandbox_unavailable',
  'tool_sandbox_unavailable',
  'tempdir_unwritable',
  'workspace_unreadable',
]);

/**
 * P29.2 Zero-token, TTL-cached deterministic Tool Worker self-test:
 * - Verifies writable temp directory and readable workspace roots.
 * - Executes a minimal bounded nonce echo through the active SandboxProvider
 *   to prove OS sandboxing (bwrap / Seatbelt / windows_restricted / etc.) works.
 * - Tracks passive real tool execution successes/failures so real traffic refreshes
 *   readiness cheaply while environmental failures trip a bounded circuit breaker.
 */
export class ToolReadinessProber {
  private readonly sandbox: SandboxProvider;
  private readonly getAllowedWorkspaces: () => string[];
  private readonly tempBaseDir: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly failureCooldownMs: number;
  private readonly failureThreshold: number;
  private readonly nowFn: () => number;
  private readonly execImpl: NonNullable<ToolReadinessProberOptions['execImpl']>;

  private cached: ToolReadinessProbeSnapshot | null = null;
  private cachedAtMs = 0;
  private verifiedAtMs = 0;
  private consecutiveEnvFailures = 0;
  private cooldownUntilMs = 0;
  private lastFailureReason: string | null = null;
  private inFlight: Promise<ToolReadinessProbeSnapshot> | null = null;

  constructor(options: ToolReadinessProberOptions) {
    this.sandbox = options.sandbox;
    this.getAllowedWorkspaces = options.getAllowedWorkspaces ?? (() => []);
    this.tempBaseDir = options.tempBaseDir ?? os.tmpdir();
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_TOOL_PROBE_TTL_MS);
    this.timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TOOL_PROBE_TIMEOUT_MS);
    this.failureCooldownMs = Math.max(1_000, options.failureCooldownMs ?? DEFAULT_TOOL_FAILURE_COOLDOWN_MS);
    this.failureThreshold = Math.max(1, options.failureThreshold ?? DEFAULT_TOOL_FAILURE_THRESHOLD);
    this.nowFn = options.now ?? (() => Date.now());
    this.execImpl = options.execImpl ?? (async (command, args, execOpts) => {
      const res = await execFileAsync(command, args, {
        cwd: execOpts.cwd,
        env: execOpts.env,
        timeout: execOpts.timeout,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      });
      return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
    });
  }

  public getCachedSnapshot(): ToolReadinessProbeSnapshot | null {
    return this.cached;
  }

  public recordToolExecutionSuccess(latencyMs?: number): void {
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    this.consecutiveEnvFailures = 0;
    this.cooldownUntilMs = 0;
    this.lastFailureReason = null;
    this.verifiedAtMs = now;
    this.cachedAtMs = now;
    this.cached = {
      ok: true,
      degraded: false,
      state: 'verified',
      reason_code: 'tool_passive_verified',
      sandbox_provider: this.sandbox.name,
      verified_at: nowIso,
      checked_at: nowIso,
      source: 'passive_traffic',
      latency_ms: typeof latencyMs === 'number' && Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : (this.cached?.latency_ms ?? null),
      consecutive_failures: 0,
    };
  }

  public recordToolExecutionFailure(reasonCode = 'tool_env_failure'): void {
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    const safeReason = /^[a-z0-9_]{1,100}$/.test(reasonCode) ? reasonCode : 'tool_env_failure';
    this.consecutiveEnvFailures += 1;
    this.lastFailureReason = safeReason;

    const tripped =
      HARD_ENV_FAILURE_CODES.has(safeReason) || this.consecutiveEnvFailures >= this.failureThreshold;
    if (tripped) {
      this.cooldownUntilMs = now + this.failureCooldownMs;
      this.cachedAtMs = now;
      this.cached = {
        ok: false,
        degraded: false,
        state: 'unavailable',
        reason_code: safeReason,
        sandbox_provider: this.sandbox.name,
        verified_at: this.verifiedAtMs > 0 ? new Date(this.verifiedAtMs).toISOString() : null,
        checked_at: nowIso,
        source: 'passive_traffic',
        latency_ms: null,
        consecutive_failures: this.consecutiveEnvFailures,
      };
    } else if (this.cached?.ok) {
      this.cached = {
        ...this.cached,
        degraded: true,
        state: 'degraded',
        reason_code: safeReason,
        checked_at: nowIso,
        consecutive_failures: this.consecutiveEnvFailures,
      };
    }
  }

  public async probe(options: { force?: boolean } = {}): Promise<ToolReadinessProbeSnapshot> {
    const now = this.nowFn();
    if (!options.force && this.cached) {
      if (this.cooldownUntilMs > now) {
        return this.cached;
      }
      if (this.cached.ok && now - this.cachedAtMs < this.ttlMs) {
        return this.cached;
      }
    }
    if (this.inFlight) return this.inFlight;

    const promise = this.runProbe().finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    });
    this.inFlight = promise;
    return promise;
  }

  private async runProbe(): Promise<ToolReadinessProbeSnapshot> {
    const started = this.nowFn();
    const checkedAt = new Date(started).toISOString();
    const fail = (reasonCode: string): ToolReadinessProbeSnapshot => {
      const now = this.nowFn();
      this.consecutiveEnvFailures += 1;
      this.lastFailureReason = reasonCode;
      this.cooldownUntilMs = now + this.failureCooldownMs;
      this.cachedAtMs = now;
      const snap: ToolReadinessProbeSnapshot = {
        ok: false,
        degraded: false,
        state: 'unavailable',
        reason_code: reasonCode,
        sandbox_provider: this.sandbox.name,
        verified_at: this.verifiedAtMs > 0 ? new Date(this.verifiedAtMs).toISOString() : null,
        checked_at: new Date(now).toISOString(),
        source: 'active_probe',
        latency_ms: Math.max(0, now - started),
        consecutive_failures: this.consecutiveEnvFailures,
      };
      this.cached = snap;
      return snap;
    };

    // 1. Verify temp directory is writable
    let probeDir: string | null = null;
    try {
      const rawProbeDir = await fsp.mkdtemp(path.join(this.tempBaseDir, 'kdk-tool-probe-'));
      probeDir = await fsp.realpath(rawProbeDir);
      const touchFile = path.join(probeDir, 'probe.tmp');
      await fsp.writeFile(touchFile, 'ok', 'utf8');
      await fsp.unlink(touchFile);
    } catch {
      if (probeDir) {
        await fsp.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return fail('tempdir_unwritable');
    }

    try {
      // Create disjoint work/run subdirectories so strict sandboxes that reject
      // overlapping workdir/runDir (e.g. macOS Seatbelt / Linux bwrap) succeed
      // even when allowedWorkspaces is empty or contains tempBaseDir.
      const probeRunDir = path.join(probeDir, 'run');
      const probeFallbackWorkdir = path.join(probeDir, 'work');
      await Promise.all([
        fsp.mkdir(probeRunDir, { mode: 0o700 }),
        fsp.mkdir(probeFallbackWorkdir, { mode: 0o700 }),
      ]);

      // 2. Verify allowed workspace readability (if configured)
      const workspaces = this.getAllowedWorkspaces().filter((w) => typeof w === 'string' && w.trim().length > 0);
      let readableWorkspace: string | null = null;
      if (workspaces.length > 0) {
        for (const ws of workspaces) {
          try {
            await fsp.access(ws, fs.constants.R_OK);
            const stat = await fsp.stat(ws);
            if (stat.isDirectory()) {
              readableWorkspace = await fsp.realpath(ws);
              break;
            }
          } catch {
            // try next configured workspace
          }
        }
        if (!readableWorkspace) {
          return fail('workspace_unreadable');
        }
      }

      // 3. Verify SandboxProvider availability
      let sandboxAvailable = false;
      try {
        sandboxAvailable = await this.sandbox.isAvailable();
      } catch {
        sandboxAvailable = false;
      }
      if (!sandboxAvailable) {
        return fail('tool_sandbox_unavailable');
      }

      // 4. Execute minimal bounded nonce echo through active SandboxProvider
      const nonce = randomBytes(4).toString('hex');
      const expectedToken = `KDK_TOOL_OK:${nonce}`;
      const useWorkspace =
        readableWorkspace !== null &&
        !containsPath(readableWorkspace, probeRunDir) &&
        !containsPath(probeRunDir, readableWorkspace);
      const execWorkdir = useWorkspace ? readableWorkspace! : probeFallbackWorkdir;
      let wrapped: Awaited<ReturnType<SandboxProvider['wrapCommand']>>;
      try {
        wrapped = await this.sandbox.wrapCommand(
          process.execPath,
          ['-e', 'process.stdout.write("KDK_TOOL_OK:" + process.argv[1])', nonce],
          {
            profile: 'readonly_local_only',
            workdir: execWorkdir,
            runDir: probeRunDir,
          },
        );
      } catch {
        return fail('tool_sandbox_exec_failed');
      }
      try {
        const res = await this.execImpl(wrapped.command, wrapped.args, {
          cwd: execWorkdir,
          env: wrapped.env,
          timeout: this.timeoutMs,
        });
        if (!res.stdout.includes(expectedToken)) {
          return fail('tool_sandbox_output_mismatch');
        }
      } catch {
        return fail('tool_sandbox_exec_failed');
      } finally {
        if (wrapped.cleanup) {
          await wrapped.cleanup().catch(() => undefined);
        }
      }

      const finished = this.nowFn();
      const verifiedIso = new Date(finished).toISOString();
      this.consecutiveEnvFailures = 0;
      this.cooldownUntilMs = 0;
      this.lastFailureReason = null;
      this.verifiedAtMs = finished;
      this.cachedAtMs = finished;
      const okSnap: ToolReadinessProbeSnapshot = {
        ok: true,
        degraded: false,
        state: 'verified',
        reason_code: 'tool_self_test_verified',
        sandbox_provider: this.sandbox.name,
        verified_at: verifiedIso,
        checked_at: checkedAt,
        source: 'active_probe',
        latency_ms: Math.max(0, finished - started),
        consecutive_failures: 0,
      };
      this.cached = okSnap;
      return okSnap;
    } finally {
      if (probeDir) {
        await fsp.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
