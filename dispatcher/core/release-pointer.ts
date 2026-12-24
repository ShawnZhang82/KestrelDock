import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

export const ACTIVE_RELEASE_POINTER_SCHEMA_VERSION = 1 as const;
export const ACTIVE_RELEASE_POINTER_FILE = 'active-release.json';
export const DEFAULT_MAX_PENDING_ATTEMPTS = 2;

const SAFE_RELEASE_DIR_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/;

export function isSafeReleaseDirName(value: string): boolean {
  return typeof value === 'string' && SAFE_RELEASE_DIR_RE.test(value) && !value.includes('..');
}

export function assertSafeReleaseDirName(label: string, value: string): void {
  if (!isSafeReleaseDirName(value)) {
    throw new Error(`Invalid ${label} release directory name: '${value}'`);
  }
}

export const ReleaseSwitchStatusSchema = z.enum([
  'none',
  'pending',
  'promoted',
  'rolled_back',
]);
export type ReleaseSwitchStatus = z.infer<typeof ReleaseSwitchStatusSchema>;

export const ActiveReleasePointerV1Schema = z.object({
  schema_version: z.literal(ACTIVE_RELEASE_POINTER_SCHEMA_VERSION),
  active: z.string().refine(isSafeReleaseDirName, 'Invalid active release directory name'),
  pending: z.string().refine(isSafeReleaseDirName, 'Invalid pending release directory name').nullable(),
  pending_attempts: z.number().int().min(0).max(20),
  max_pending_attempts: z.number().int().min(1).max(5).default(DEFAULT_MAX_PENDING_ATTEMPTS),
  previous: z.string().refine(isSafeReleaseDirName, 'Invalid previous release directory name').nullable(),
  updated_at: z.string().min(1),
  last_switch_status: ReleaseSwitchStatusSchema,
  last_switch_reason: z.string().max(256).nullable().optional(),
  last_switch_at: z.string().nullable().optional(),
}).strict();

export type ActiveReleasePointerV1 = z.infer<typeof ActiveReleasePointerV1Schema>;

export function getReleasePointerPath(installRoot: string): string {
  return path.join(installRoot, ACTIVE_RELEASE_POINTER_FILE);
}

export function getReleaseDirectoryPath(installRoot: string, releaseDirName: string): string {
  assertSafeReleaseDirName('target', releaseDirName);
  return path.join(installRoot, 'releases', releaseDirName);
}

export function getReleaseEntrypointPath(installRoot: string, releaseDirName: string): string {
  return path.join(
    getReleaseDirectoryPath(installRoot, releaseDirName),
    'dist',
    'dispatcher',
    'cli',
    'index.js',
  );
}

export function readReleasePointer(installRoot: string): ActiveReleasePointerV1 | null {
  const pointerPath = getReleasePointerPath(installRoot);
  if (!fs.existsSync(pointerPath)) return null;
  const raw = fs.readFileSync(pointerPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw) as unknown;
  return ActiveReleasePointerV1Schema.parse(parsed);
}

export function writeReleasePointerAtomic(
  installRoot: string,
  pointer: ActiveReleasePointerV1,
): ActiveReleasePointerV1 {
  const validated = ActiveReleasePointerV1Schema.parse(pointer);
  fs.mkdirSync(installRoot, { recursive: true });
  const pointerPath = getReleasePointerPath(installRoot);
  const tmpName = `${ACTIVE_RELEASE_POINTER_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(installRoot, tmpName);
  const payload = JSON.stringify(validated, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, pointerPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
  return validated;
}

export function initReleasePointer(
  installRoot: string,
  activeRelease: string,
  now: () => string = () => new Date().toISOString(),
): ActiveReleasePointerV1 {
  assertSafeReleaseDirName('active', activeRelease);
  const ts = now();
  return writeReleasePointerAtomic(installRoot, {
    schema_version: ACTIVE_RELEASE_POINTER_SCHEMA_VERSION,
    active: activeRelease,
    pending: null,
    pending_attempts: 0,
    max_pending_attempts: DEFAULT_MAX_PENDING_ATTEMPTS,
    previous: null,
    updated_at: ts,
    last_switch_status: 'none',
    last_switch_reason: null,
    last_switch_at: null,
  });
}

export function stagePendingRelease(
  installRoot: string,
  pendingRelease: string,
  options: {
    maxAttempts?: number;
    reason?: string;
    now?: () => string;
  } = {},
): ActiveReleasePointerV1 {
  assertSafeReleaseDirName('pending', pendingRelease);
  const existing = readReleasePointer(installRoot);
  if (!existing) {
    throw new Error(`Cannot stage pending release '${pendingRelease}': ${ACTIVE_RELEASE_POINTER_FILE} does not exist`);
  }
  const ts = (options.now ?? (() => new Date().toISOString()))();
  const maxAttempts = options.maxAttempts ?? existing.max_pending_attempts ?? DEFAULT_MAX_PENDING_ATTEMPTS;
  return writeReleasePointerAtomic(installRoot, {
    ...existing,
    pending: pendingRelease,
    pending_attempts: 0,
    max_pending_attempts: maxAttempts,
    updated_at: ts,
    last_switch_status: 'pending',
    last_switch_reason: options.reason ?? null,
    last_switch_at: ts,
  });
}

export interface SelectLaunchReleaseResult {
  targetRelease: string;
  isPending: boolean;
  rolledBackFrom?: string;
  pointer: ActiveReleasePointerV1;
}

/**
 * Watchdog launch decision:
 * - If no `pending` release is set, launch `active`.
 * - If `pending` is set and attempts < max_pending_attempts (and entrypoint exists if checked),
 *   increment `pending_attempts` atomically and launch `pending`.
 * - Otherwise autonomously roll back by clearing `pending`, recording `rolled_back`,
 *   and launching `active` without requiring Hub intervention.
 */
export function selectLaunchRelease(
  installRoot: string,
  options: {
    verifyEntrypointExists?: boolean;
    now?: () => string;
  } = {},
): SelectLaunchReleaseResult {
  const existing = readReleasePointer(installRoot);
  if (!existing) {
    throw new Error(`Missing ${ACTIVE_RELEASE_POINTER_FILE} in '${installRoot}'`);
  }
  if (!existing.pending) {
    return {
      targetRelease: existing.active,
      isPending: false,
      pointer: existing,
    };
  }

  const ts = (options.now ?? (() => new Date().toISOString()))();
  const pendingEntrypointMissing =
    options.verifyEntrypointExists === true &&
    !fs.existsSync(getReleaseEntrypointPath(installRoot, existing.pending));

  if (existing.pending_attempts >= existing.max_pending_attempts || pendingEntrypointMissing) {
    const failedPending = existing.pending;
    const reason = pendingEntrypointMissing
      ? `pending_entrypoint_missing:${failedPending}`
      : `pending_startup_failed_after_${existing.pending_attempts}_attempts:${failedPending}`;
    const rolledBack = writeReleasePointerAtomic(installRoot, {
      ...existing,
      pending: null,
      pending_attempts: 0,
      updated_at: ts,
      last_switch_status: 'rolled_back',
      last_switch_reason: reason.slice(0, 256),
      last_switch_at: ts,
    });
    return {
      targetRelease: rolledBack.active,
      isPending: false,
      rolledBackFrom: failedPending,
      pointer: rolledBack,
    };
  }

  const incremented = writeReleasePointerAtomic(installRoot, {
    ...existing,
    pending_attempts: existing.pending_attempts + 1,
    updated_at: ts,
  });
  return {
    targetRelease: incremented.pending!,
    isPending: true,
    pointer: incremented,
  };
}

export interface PromotePendingReleaseResult {
  promoted: boolean;
  previousActive?: string;
  pointer: ActiveReleasePointerV1 | null;
}

/**
 * Called by `kdk serve` immediately after the gateway binds and passes startup
 * initialization. Promotes `pending` -> `active` atomically.
 */
export function promotePendingRelease(
  installRoot: string,
  runningReleaseDirName?: string,
  options: { now?: () => string } = {},
): PromotePendingReleaseResult {
  const existing = readReleasePointer(installRoot);
  if (!existing || !existing.pending) {
    return { promoted: false, pointer: existing };
  }
  if (runningReleaseDirName && existing.pending !== runningReleaseDirName) {
    return { promoted: false, pointer: existing };
  }
  const ts = (options.now ?? (() => new Date().toISOString()))();
  const previousActive = existing.active;
  const promoted = writeReleasePointerAtomic(installRoot, {
    ...existing,
    previous: previousActive,
    active: existing.pending,
    pending: null,
    pending_attempts: 0,
    updated_at: ts,
    last_switch_status: 'promoted',
    last_switch_reason: `promoted:${existing.pending}`,
    last_switch_at: ts,
  });
  return {
    promoted: true,
    previousActive,
    pointer: promoted,
  };
}

export interface UnmanagedAgentNodeGuidance {
  platform: 'windows' | 'macos' | 'linux';
  warning: string;
  commands: string[];
}

/**
 * Formats actionable remediation commands when `kdk node add` probes an online
 * `kdk_agent` node whose `/federation/info` reports `deployment_runtime.managed === false`.
 */
export function formatUnmanagedAgentNodeGuidance(
  nodeId: string,
  rawPlatform?: string | null,
): UnmanagedAgentNodeGuidance {
  const normalized = (rawPlatform ?? '').trim().toLowerCase();
  const platform: 'windows' | 'macos' | 'linux' =
    normalized === 'win32' || normalized === 'windows'
      ? 'windows'
      : normalized === 'darwin' || normalized === 'macos'
        ? 'macos'
        : 'linux';

  const commands =
    platform === 'windows'
      ? [
          '.\\scripts\\windows\\install-service.ps1 -Action migrate-managed',
          '& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1))) -InstallService',
        ]
      : [
          'bash scripts/linux/install-service.sh migrate-managed',
          'curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash -s -- --install-service',
        ];

  const warning = [
    `[kestreldock] WARN: Node '${nodeId}' (${platform}) is online with kdk_agent transport but reports deployment_runtime.managed=false.`,
    `  Hub DeploymentCore upgrades require a managed release layout (active-release.json + Watchdog).`,
    `  Run one of the following on '${nodeId}' to convert it:`,
    ...commands.map((cmd) => `    ${cmd}`),
  ].join('\n');

  return { platform, warning, commands };
}
