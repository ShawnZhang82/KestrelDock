import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DeploymentProfileV1 } from './deployment-profile.js';
import type {
  DeploymentTransportProvider,
  DeploymentTransportResult,
  TrustedDeploymentTransportBinding,
} from './deployment-transport.js';

export interface LegacyLayoutObservation {
  packagePath: string;
  packageVersion?: string;
  nodeExecutable: string;
  serviceUser: string;
  serviceManager: 'systemd' | 'launchd';
  unitPath: string;
  unitExists: boolean;
  unitActive: boolean;
  workingDirectory?: string;
  externalConfigPaths: string[];
  dropInPaths?: string[];
  listenerPids?: number[];
}

export interface LegacyMigrationPlan {
  schemaVersion: 1;
  nodeId: string;
  serviceName: string;
  serviceManager: 'systemd' | 'launchd';
  installRoot: string;
  packagePath: string;
  nodeExecutable: string;
  serviceUser: string;
  unitPath: string;
  externalConfigPaths: string[];
  excludedRuntimePaths: string[];
  actions: string[];
  blockers: string[];
  canApply: boolean;
  planSha256: string;
}

const SAFE_ABS_PATH_RE = /^[A-Za-z0-9_./:-]+$/;
const SAFE_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const PROTECTED_STATE_SEGMENTS = new Set([
  '.git',
  '.kestreldock',
  '.ssh',
  '.aws',
  '.kube',
  '.gnupg',
  '.env',
  '.npmrc',
  '.netrc',
  'logs',
  'models',
  'secrets',
  'credentials',
  'node-compile-cache',
]);

const PROTECTED_STATE_SUFFIXES = [
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.db',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.secret',
  '.token',
  '.local.yaml',
  '.local.yml',
  '.local.json',
];

/** Returns true if a relative path inside a legacy install must remain outside immutable Releases. */
export function isExcludedLegacyRuntimePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (PROTECTED_STATE_SEGMENTS.has(segment) || segment.startsWith('.env.')) return true;
    if (PROTECTED_STATE_SUFFIXES.some((suffix) => segment.toLowerCase().endsWith(suffix))) {
      return true;
    }
  }
  return false;
}

function validateSafeAbsolutePath(label: string, value: string): void {
  if (!value || !path.posix.isAbsolute(value) || !SAFE_ABS_PATH_RE.test(value) || value.includes('..')) {
    throw new Error(`Invalid legacy migration ${label}: must be a safe absolute path`);
  }
}

/**
 * Generic, node-agnostic Legacy npm/global migration planner & executor (P13.8.5).
 * Expresses legacy hosts (including npm-global Linux/macOS installs such as Google VPS)
 * purely via DeploymentProfile + observed layout metadata without node-ID special cases.
 */
export class GenericLegacyMigrationManager {
  public planMigration(
    profile: DeploymentProfileV1,
    observed: LegacyLayoutObservation,
  ): LegacyMigrationPlan {
    if (profile.purpose === 'development' || !profile.deploy_enabled) {
      throw new Error(`Migration blocked for '${profile.node_id}': deployment_not_enabled`);
    }
    if (profile.install.service_manager !== observed.serviceManager) {
      throw new Error(
        `Migration service manager mismatch for '${profile.node_id}': profile=${profile.install.service_manager}, observed=${observed.serviceManager}`,
      );
    }
    validateSafeAbsolutePath('install_root', profile.install.install_root);
    validateSafeAbsolutePath('packagePath', observed.packagePath);
    validateSafeAbsolutePath('nodeExecutable', observed.nodeExecutable);
    validateSafeAbsolutePath('unitPath', observed.unitPath);
    if (!SAFE_USER_RE.test(observed.serviceUser)) {
      throw new Error('Invalid legacy migration serviceUser');
    }
    for (const extPath of observed.externalConfigPaths) {
      validateSafeAbsolutePath('externalConfigPath', extPath);
    }

    const blockers: string[] = [];
    if (!observed.unitExists) {
      blockers.push(`Existing ${observed.serviceManager} unit not found at ${observed.unitPath}; explicit bootstrap review required.`);
    }
    if ((observed.dropInPaths?.length ?? 0) > 0) {
      blockers.push(`Existing service drop-ins require manual review: ${observed.dropInPaths!.join(', ')}`);
    }
    if (!observed.unitActive && (observed.listenerPids?.length ?? 0) > 0) {
      blockers.push('Service unit is inactive while its port is occupied; identify listener PID before activation.');
    }

    const actions = [
      `Seed sanitized immutable baseline release under ${profile.install.install_root}/releases from ${observed.packagePath} while excluding runtime state/secrets.`,
      `Keep external config, identity, credentials, SQLite state, logs, and model caches outside ${profile.install.install_root}/releases.`,
      `Back up existing ${observed.serviceManager} unit (${observed.unitPath}) and migration metadata with 0600 permissions.`,
      `Atomically install versioned ${observed.serviceManager} unit pointing to ${profile.install.install_root}/current/dist/dispatcher/cli/index.js.`,
      'Reload service manager metadata without interrupting the live process until verified release activation.',
    ];

    const excludedRuntimePaths = [
      '.kestreldock',
      '.env',
      '.ssh',
      '*.sqlite',
      'logs',
      'models',
      ...observed.externalConfigPaths,
    ];

    const payloadForHash = {
      schemaVersion: 1 as const,
      nodeId: profile.node_id,
      serviceName: profile.install.service_name,
      serviceManager: observed.serviceManager,
      installRoot: profile.install.install_root,
      packagePath: observed.packagePath,
      nodeExecutable: observed.nodeExecutable,
      serviceUser: observed.serviceUser,
      unitPath: observed.unitPath,
      externalConfigPaths: [...observed.externalConfigPaths].sort(),
      blockers,
    };
    const planSha256 = createHash('sha256')
      .update(JSON.stringify(payloadForHash), 'utf8')
      .digest('hex');

    return {
      schemaVersion: 1,
      nodeId: profile.node_id,
      serviceName: profile.install.service_name,
      serviceManager: observed.serviceManager,
      installRoot: profile.install.install_root,
      packagePath: observed.packagePath,
      nodeExecutable: observed.nodeExecutable,
      serviceUser: observed.serviceUser,
      unitPath: observed.unitPath,
      externalConfigPaths: [...observed.externalConfigPaths].sort(),
      excludedRuntimePaths,
      actions,
      blockers,
      canApply: blockers.length === 0,
      planSha256,
    };
  }

  public async executeMigration(
    target: {
      profile: DeploymentProfileV1;
      binding: TrustedDeploymentTransportBinding;
      provider: DeploymentTransportProvider;
    },
    request: {
      mode: 'inspect' | 'plan' | 'apply' | 'rollback';
      plan?: LegacyMigrationPlan;
      confirmation?: string;
      backupDir?: string;
    },
  ): Promise<DeploymentTransportResult> {
    if (request.mode === 'apply') {
      if (!request.plan) {
        throw new Error('Migration apply requires a validated LegacyMigrationPlan');
      }
      if (!request.plan.canApply) {
        throw new Error(`Migration plan has unresolved blockers: ${request.plan.blockers.join('; ')}`);
      }
      if (request.plan.nodeId !== target.profile.node_id) {
        throw new Error('Migration plan nodeId does not match target profile');
      }
      const expectedConfirm = `MIGRATE ${target.profile.node_id} ${request.plan.planSha256.slice(0, 12)}`;
      if (request.confirmation !== expectedConfirm) {
        throw new Error(`Migration apply requires exact confirmation: ${expectedConfirm}`);
      }
    }

    if (request.mode === 'rollback') {
      const expectedConfirm = `ROLLBACK ${target.profile.node_id}`;
      if (request.confirmation !== expectedConfirm) {
        throw new Error(`Migration rollback requires exact confirmation: ${expectedConfirm}`);
      }
      if (!request.backupDir || !path.posix.isAbsolute(request.backupDir)) {
        throw new Error('Migration rollback requires an absolute backupDir');
      }
    }

    const releaseId = `migration-${target.profile.node_id}-${request.plan?.planSha256.slice(0, 12) ?? request.mode}`;
    const result = await target.provider.execute(target.binding, target.profile, {
      kind: 'migrate_legacy',
      release_id: releaseId,
      mode: request.mode,
      ...(request.plan ? { plan_sha256: request.plan.planSha256 } : {}),
      ...(request.backupDir ? { backup_dir: request.backupDir } : {}),
    });
    if (!result.accepted || result.release_id !== releaseId) {
      throw new Error(`Migration ${request.mode} was not accepted for '${target.profile.node_id}'`);
    }
    return result;
  }
}
