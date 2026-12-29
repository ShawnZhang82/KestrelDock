import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { readReleasePointer, writeReleasePointerAtomic } from './release-pointer.js';
import { prunePreviousHubPackageDirs } from './release-updater.js';

const execFileAsync = promisify(execFile);

export interface HubSelfUpdateHealthCheck {
  url: string;
  require_commit?: boolean;
}

export type HubSelfUpdateRollbackSpec =
  | { kind: 'none' }
  | { kind: 'directory'; target_dir: string; previous_dir: string }
  | { kind: 'git'; root_dir: string; previous_commit: string; previous_build_info: string | null }
  | { kind: 'pointer'; install_root: string; previous_active: string };

export interface HubSelfUpdateVerifySpec {
  job_id: string;
  job_file: string;
  lease_file: string;
  target_version: string;
  expected_commit: string | null;
  previous_version: string | null;
  base_had_failure: boolean;
  restart: { command: string; args: string[] } | null;
  health_checks: HubSelfUpdateHealthCheck[];
  rollback: HubSelfUpdateRollbackSpec;
  timeout_ms?: number;
  poll_interval_ms?: number;
}

export interface HubSelfUpdateVerifyDeps {
  fetchImpl?: typeof globalThis.fetch;
  runRestart?: (cmd: { command: string; args: string[] }) => Promise<void>;
  now?: () => number;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function checkHubHealthChecks(
  checks: HubSelfUpdateHealthCheck[],
  expectedVersion: string | null,
  expectedCommit: string | null,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ ok: boolean; detail: string }> {
  if (!checks || checks.length === 0) {
    return { ok: false, detail: 'No health check URLs configured for Hub verification' };
  }
  const details: string[] = [];
  for (const check of checks) {
    try {
      const res = await fetchImpl(check.url, {
        signal: AbortSignal.timeout(3000),
        cache: 'no-store',
        headers: { 'User-Agent': 'KDK-Hub-SelfUpdate-Verifier' },
      } as RequestInit);
      if (!res.ok) {
        details.push(`${check.url} -> HTTP ${res.status}`);
        continue;
      }
      const body = (await res.json()) as Record<string, unknown>;
      if ('ok' in body && body['ok'] !== true) {
        details.push(`${check.url} -> ok=${String(body['ok'])}`);
        continue;
      }
      if (expectedVersion && body['version'] !== expectedVersion) {
        details.push(`${check.url} -> version=${String(body['version'])} (expected ${expectedVersion})`);
        continue;
      }
      if (check.require_commit && expectedCommit) {
        const observed = typeof body['git_commit'] === 'string' ? body['git_commit'].trim().toLowerCase() : '';
        if (observed !== expectedCommit.trim().toLowerCase()) {
          details.push(`${check.url} -> git_commit=${observed || 'null'} (expected ${expectedCommit.slice(0, 12)})`);
          continue;
        }
      }
      details.push(`${check.url} -> ok`);
    } catch (err) {
      details.push(`${check.url} -> ${err instanceof Error ? err.message : String(err)}`.slice(0, 160));
    }
  }
  const failed = details.filter((d) => !d.endsWith('-> ok'));
  return { ok: failed.length === 0, detail: details.join('; ') };
}

export async function rollbackGitCheckout(options: {
  rootDir: string;
  previousCommit: string;
  previousBuildInfo: string | null;
  runExec?: (cmd: string, args: string[], cwd: string) => Promise<void>;
}): Promise<{ ok: boolean; message: string }> {
  const runExec =
    options.runExec ??
    (async (cmd: string, args: string[], cwd: string) => {
      await execFileAsync(cmd, args, {
        cwd,
        timeout: 180_000,
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env['PATH'] ?? ''}` },
      });
    });
  try {
    await runExec('git', ['checkout', '--detach', options.previousCommit], options.rootDir);
    if (options.previousBuildInfo !== null) {
      fs.writeFileSync(path.join(options.rootDir, 'build-info.json'), options.previousBuildInfo, { encoding: 'utf8', mode: 0o600 });
    } else {
      await fsp.rm(path.join(options.rootDir, 'build-info.json'), { force: true }).catch(() => {});
    }
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    await runExec(npmBin, ['run', 'build'], options.rootDir);
    return { ok: true, message: `Restored git checkout to ${options.previousCommit.slice(0, 12)} and rebuilt.` };
  } catch (err) {
    return { ok: false, message: `Git rollback failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
  }
}

export async function performHubSelfUpdateRollback(
  spec: HubSelfUpdateRollbackSpec,
  deps: { runExec?: (cmd: string, args: string[], cwd: string) => Promise<void> } = {},
): Promise<{ ok: boolean; message: string }> {
  try {
    if (spec.kind === 'none') {
      return { ok: true, message: 'No filesystem rollback action defined for this layout.' };
    }
    if (spec.kind === 'directory') {
      const targetDir = path.resolve(spec.target_dir);
      const prevDir = path.resolve(spec.previous_dir);
      if (!fs.existsSync(path.join(prevDir, 'package.json'))) {
        throw new Error(`Previous package rollback directory missing: ${prevDir}`);
      }
      const failedDir = path.join(path.dirname(targetDir), `${path.basename(targetDir)}.failed-${process.pid}-${Date.now()}`);
      const hadTarget = fs.existsSync(targetDir);
      if (hadTarget) fs.renameSync(targetDir, failedDir);
      try {
        fs.renameSync(prevDir, targetDir);
      } catch (err) {
        if (hadTarget && !fs.existsSync(targetDir)) fs.renameSync(failedDir, targetDir);
        throw err;
      }
      return { ok: true, message: `Restored previous package directory from ${path.basename(prevDir)} into ${targetDir}.` };
    }
    if (spec.kind === 'git') {
      return rollbackGitCheckout({
        rootDir: path.resolve(spec.root_dir),
        previousCommit: spec.previous_commit,
        previousBuildInfo: spec.previous_build_info,
        ...(deps.runExec ? { runExec: deps.runExec } : {}),
      });
    }
    if (spec.kind === 'pointer') {
      const installRoot = path.resolve(spec.install_root);
      const existing = readReleasePointer(installRoot);
      if (!existing) throw new Error(`Missing active-release.json in ${installRoot} for rollback`);
      const now = new Date().toISOString();
      writeReleasePointerAtomic(installRoot, {
        ...existing,
        active: spec.previous_active,
        pending: null,
        pending_attempts: 0,
        updated_at: now,
        last_switch_status: 'rolled_back',
        last_switch_reason: 'hub_post_restart_health_failed'.slice(0, 256),
        last_switch_at: now,
      });
      return { ok: true, message: `Reset active-release.json pointer to previous release ${spec.previous_active}.` };
    }
    return { ok: false, message: 'Unknown rollback kind' };
  } catch (err) {
    return { ok: false, message: `Rollback error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
  }
}

export async function runHubSelfUpdateVerification(
  spec: HubSelfUpdateVerifySpec,
  deps: HubSelfUpdateVerifyDeps = {},
): Promise<{ ok: boolean; rolledBack?: boolean; message: string }> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowMs = deps.now ?? (() => Date.now());
  const runRestart =
    deps.runRestart ??
    (async (cmd: { command: string; args: string[] }) => {
      await execFileAsync(cmd.command, cmd.args, { timeout: 90_000 });
    });
  const timeoutMs = spec.timeout_ms ?? 120_000;
  const pollIntervalMs = spec.poll_interval_ms ?? 2000;
  let terminalWritten = false;

  const mutateJob = async (fn: (job: Record<string, any>) => void) => {
    try {
      const raw = JSON.parse(await fsp.readFile(spec.job_file, 'utf8')) as Record<string, any>;
      fn(raw);
      raw.updated_at = new Date().toISOString();
      if (Array.isArray(raw.logs) && raw.logs.length > 200) raw.logs.splice(0, raw.logs.length - 200);
      await writeJsonAtomic(spec.job_file, raw);
    } catch (err) {
      console.error(`[kdk-verify] failed to update job file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const appendLog = (job: Record<string, any>, line: string) => {
    if (!Array.isArray(job.logs)) job.logs = [];
    job.logs.push(`[${new Date().toISOString()}] ${line}`.slice(0, 600));
  };
  const refreshLease = async () => {
    try {
      fs.utimesSync(spec.lease_file, new Date(), new Date());
    } catch {
      // ignore
    }
  };

  try {
    await writeJsonAtomic(spec.lease_file, { ...spec, pid: process.pid, verifier_started_at: new Date().toISOString() });
    await mutateJob((job) => {
      job.current_step = 'restarting_hub_services';
      job.hub_result = {
        ...(job.hub_result ?? {}),
        status: 'restarting',
        message: `Restarting Hub services to verify ${spec.target_version}...`,
      };
      appendLog(job, `External verifier started (pid ${process.pid}); restarting Hub services for ${spec.target_version}.`);
    });

    if (spec.restart) {
      try {
        await runRestart(spec.restart);
      } catch (err) {
        await mutateJob((job) => {
          appendLog(job, `Restart command returned error (will still poll health until deadline): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }

    const startedAt = nowMs();
    let lastDetail = 'pending';
    let heartbeatCount = 0;
    while (nowMs() - startedAt < timeoutMs) {
      const health = await checkHubHealthChecks(spec.health_checks, spec.target_version, spec.expected_commit, fetchImpl);
      if (health.ok) {
        terminalWritten = true;
        if (spec.rollback.kind === 'directory') {
          const targetDir = path.resolve(spec.rollback.target_dir);
          await prunePreviousHubPackageDirs(path.dirname(targetDir), path.basename(targetDir), 2).catch(() => {});
        }
        const message = `Hub services restarted and verified healthy (version ${spec.target_version}${spec.expected_commit ? `, commit ${spec.expected_commit.slice(0, 12)}` : ''}).`;
        await mutateJob((job) => {
          job.state = spec.base_had_failure ? 'failed' : 'succeeded';
          job.current_step = spec.base_had_failure ? 'completed_with_errors' : 'completed';
          job.finished_at = new Date().toISOString();
          job.hub_result = { ...(job.hub_result ?? {}), status: 'succeeded', message };
          appendLog(job, message);
        });
        await fsp.rm(spec.lease_file, { force: true }).catch(() => {});
        return { ok: true, message };
      }
      lastDetail = health.detail;
      await mutateJob((job) => {
        job.current_step = 'verifying_hub_health';
        job.hub_result = {
          ...(job.hub_result ?? {}),
          status: 'restarting',
          message: `Verifying Hub health (${Math.round((nowMs() - startedAt) / 1000)}s): ${health.detail}`.slice(0, 280),
        };
        if (heartbeatCount++ % 5 === 0) appendLog(job, `Health check pending: ${health.detail}`);
      });
      await refreshLease();
      await sleep(pollIntervalMs);
    }

    const timeoutMsg = `Hub post-restart health verification timed out after ${Math.round(timeoutMs / 1000)}s (${lastDetail}). Starting automatic rollback.`;
    await mutateJob((job) => {
      appendLog(job, timeoutMsg);
      job.current_step = 'rolling_back_hub';
    });
    const rb = await performHubSelfUpdateRollback(spec.rollback);
    if (spec.restart) {
      try { await runRestart(spec.restart); } catch { /* best-effort restart after rollback */ }
    }

    let rollbackHealthy = false;
    if (rb.ok && spec.previous_version) {
      const rbDeadline = nowMs() + Math.min(45_000, Math.max(5_000, timeoutMs));
      while (nowMs() < rbDeadline) {
        const h = await checkHubHealthChecks(spec.health_checks, spec.previous_version, null, fetchImpl);
        if (h.ok) {
          rollbackHealthy = true;
          break;
        }
        await sleep(Math.min(pollIntervalMs, 2000));
      }
    }

    terminalWritten = true;
    const finalMsg =
      `Hub health verification failed and rolled back to previous release (rollback=${rb.ok ? 'ok' : 'FAILED'}, rollback_health=${rollbackHealthy ? 'healthy' : 'unverified'}). ` +
      `${rb.message} Original check: ${lastDetail}`;
    await mutateJob((job) => {
      job.state = 'failed';
      job.current_step = 'hub_self_update_rolled_back';
      job.error = finalMsg.slice(0, 380);
      job.finished_at = new Date().toISOString();
      job.hub_result = { ...(job.hub_result ?? {}), status: 'failed', message: finalMsg };
      appendLog(job, finalMsg);
    });
    await fsp.rm(spec.lease_file, { force: true }).catch(() => {});
    return { ok: false, rolledBack: rb.ok, message: finalMsg };
  } catch (err) {
    if (!terminalWritten) {
      try {
        const rb = await performHubSelfUpdateRollback(spec.rollback);
        await mutateJob((job) => {
          const msg = `External verifier crashed (${err instanceof Error ? err.message : String(err)}); rollback attempted: ok=${rb.ok}.`;
          job.state = 'failed';
          job.current_step = 'hub_self_update_rolled_back';
          job.error = msg.slice(0, 380);
          job.finished_at = new Date().toISOString();
          job.hub_result = { ...(job.hub_result ?? {}), status: 'failed', message: msg };
          appendLog(job, msg);
        });
      } catch {
        // ignore secondary failure
      }
    }
    await fsp.rm(spec.lease_file, { force: true }).catch(() => {});
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function runHubSelfUpdateVerificationFromFile(
  specPath: string,
): Promise<{ ok: boolean; rolledBack?: boolean; message: string }> {
  const raw = JSON.parse(await fsp.readFile(specPath, 'utf8')) as HubSelfUpdateVerifySpec;
  return runHubSelfUpdateVerification(raw);
}
