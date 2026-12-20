/**
 * P19 Track A — Lightweight, SHA-256-verified backup & restore for KestrelDock state.
 *
 * Uses SQLite `VACUUM INTO` for atomic online snapshots (safe under WAL mode without
 * shutting down the Hub/Worker), bundles core YAML configs, verifies integrity via
 * SHA-256 + `PRAGMA integrity_check`, and creates `.pre-restore-*.bak` safety copies
 * before applying any restore.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StateStore } from './state-store.js';
import { KESTRELDOCK_VERSION } from './version.js';

export const BACKUP_MANIFEST_SCHEMA_VERSION = 1 as const;

export type BackupFileKind =
  | 'sqlite_db'
  | 'agents_yaml'
  | 'backends_yaml'
  | 'gateway_yaml'
  | 'nodes_yaml'
  | 'projects_yaml'
  | 'mcp_servers_yaml'
  | 'workers_yaml'
  | 'deployment_profiles_yaml';

export interface BackupFileEntry {
  kind: BackupFileKind;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  secretSensitive?: boolean;
}

export interface BackupManifestV1 {
  schemaVersion: typeof BACKUP_MANIFEST_SCHEMA_VERSION;
  createdAt: string;
  kdkVersion: string;
  nodeId: string;
  includeSecrets: boolean;
  files: BackupFileEntry[];
}

export interface BackupTargetPaths {
  sqliteDb: string;
  userDataDir: string;
  gatewayFile: string;
  nodesFile: string;
  projectsFile: string;
  mcpServersFile: string;
  workersFile: string;
  agentsFile?: string;
  backendsFile?: string;
  deploymentProfilesFile?: string;
}

export interface BackupVerificationResult {
  ok: boolean;
  backupDir: string;
  manifest: BackupManifestV1 | null;
  verifiedFiles: number;
  sqliteIntegrityOk: boolean;
  counts: {
    tasks: number;
    workflowVersions: number;
    workflowRuns: number;
    workflowArtifacts: number;
  } | null;
  issues: string[];
}

export interface BackupRestoreResult {
  ok: boolean;
  dryRun: boolean;
  backupDir: string;
  restored: Array<{
    kind: BackupFileKind;
    targetPath: string;
    previousBackupPath: string | null;
  }>;
  issues: string[];
}

async function sha256File(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const buf = await fsp.readFile(filePath);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { sha256, sizeBytes: buf.byteLength };
}

function isSafeRelativeBackupPath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  return (
    normalized !== '.'
    && normalized !== '..'
    && !normalized.startsWith('../')
    && !normalized.includes('/../')
  );
}

function resolveKindTargetPath(kind: BackupFileKind, paths: BackupTargetPaths): string {
  switch (kind) {
    case 'sqlite_db':
      return paths.sqliteDb;
    case 'agents_yaml':
      return paths.agentsFile ?? path.join(paths.userDataDir, 'agents.yaml');
    case 'backends_yaml':
      return paths.backendsFile ?? path.join(paths.userDataDir, 'backends.yaml');
    case 'gateway_yaml':
      return paths.gatewayFile;
    case 'nodes_yaml':
      return paths.nodesFile;
    case 'projects_yaml':
      return paths.projectsFile;
    case 'mcp_servers_yaml':
      return paths.mcpServersFile;
    case 'workers_yaml':
      return paths.workersFile;
    case 'deployment_profiles_yaml':
      return paths.deploymentProfilesFile ?? path.join(path.dirname(paths.nodesFile), 'deployment-profiles.yaml');
  }
}

export async function createStateBackup(options: {
  stateStore: StateStore;
  paths: BackupTargetPaths;
  outputDir: string;
  nodeId: string;
  includeSecrets?: boolean;
}): Promise<{ backupDir: string; manifest: BackupManifestV1 }> {
  const includeSecrets = options.includeSecrets !== false;
  const outputDir = path.resolve(options.outputDir);
  await fsp.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const filesDir = path.join(outputDir, 'files');
  await fsp.mkdir(filesDir, { recursive: true, mode: 0o700 });

  const entries: BackupFileEntry[] = [];

  // 1. Atomic online SQLite snapshot via VACUUM INTO
  const sqliteDest = path.join(filesDir, 'state.sqlite');
  if (fs.existsSync(sqliteDest)) {
    await fsp.rm(sqliteDest, { force: true });
  }
  options.stateStore.backupDatabaseTo(sqliteDest);
  await fsp.chmod(sqliteDest, 0o600).catch(() => {});
  const dbHash = await sha256File(sqliteDest);
  entries.push({
    kind: 'sqlite_db',
    relativePath: 'files/state.sqlite',
    sizeBytes: dbHash.sizeBytes,
    sha256: dbHash.sha256,
  });

  // 2. Copy key YAML configuration files when present
  const yamlConfigs: Array<{ kind: BackupFileKind; fileName: string; secretSensitive?: boolean }> = [
    { kind: 'agents_yaml', fileName: 'agents.yaml' },
    { kind: 'nodes_yaml', fileName: 'nodes.yaml', secretSensitive: true },
    { kind: 'projects_yaml', fileName: 'projects.yaml' },
    { kind: 'mcp_servers_yaml', fileName: 'mcp_servers.yaml', secretSensitive: true },
    { kind: 'workers_yaml', fileName: 'workers.yaml' },
    { kind: 'deployment_profiles_yaml', fileName: 'deployment-profiles.yaml' },
    ...(includeSecrets
      ? [
          { kind: 'backends_yaml' as const, fileName: 'backends.yaml', secretSensitive: true },
          { kind: 'gateway_yaml' as const, fileName: 'gateway.yaml', secretSensitive: true },
        ]
      : []),
  ];

  for (const cfg of yamlConfigs) {
    const src = resolveKindTargetPath(cfg.kind, options.paths);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(filesDir, cfg.fileName);
    await fsp.copyFile(src, dest);
    if (cfg.secretSensitive) {
      await fsp.chmod(dest, 0o600).catch(() => {});
    }
    const digest = await sha256File(dest);
    entries.push({
      kind: cfg.kind,
      relativePath: `files/${cfg.fileName}`,
      sizeBytes: digest.sizeBytes,
      sha256: digest.sha256,
      ...(cfg.secretSensitive ? { secretSensitive: true } : {}),
    });
  }

  const manifest: BackupManifestV1 = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    kdkVersion: KESTRELDOCK_VERSION,
    nodeId: options.nodeId,
    includeSecrets,
    files: entries,
  };
  await fsp.writeFile(
    path.join(outputDir, 'backup-manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { mode: 0o600 },
  );

  return { backupDir: outputDir, manifest };
}

export async function verifyStateBackup(backupDirRaw: string): Promise<BackupVerificationResult> {
  const backupDir = path.resolve(backupDirRaw);
  const issues: string[] = [];
  const manifestPath = path.join(backupDir, 'backup-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      backupDir,
      manifest: null,
      verifiedFiles: 0,
      sqliteIntegrityOk: false,
      counts: null,
      issues: ['backup-manifest.json is missing'],
    };
  }

  let manifest: BackupManifestV1;
  try {
    const parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as BackupManifestV1;
    if (!parsed || parsed.schemaVersion !== BACKUP_MANIFEST_SCHEMA_VERSION || !Array.isArray(parsed.files)) {
      throw new Error('Invalid manifest schemaVersion or files array');
    }
    manifest = parsed;
  } catch (err) {
    return {
      ok: false,
      backupDir,
      manifest: null,
      verifiedFiles: 0,
      sqliteIntegrityOk: false,
      counts: null,
      issues: [`Malformed backup-manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  let verifiedFiles = 0;
  let sqlitePath: string | null = null;
  for (const entry of manifest.files) {
    if (!isSafeRelativeBackupPath(entry.relativePath)) {
      issues.push(`Unsafe relativePath in manifest: '${entry.relativePath}'`);
      continue;
    }
    const fullPath = path.resolve(backupDir, entry.relativePath);
    if (!fullPath.startsWith(`${backupDir}${path.sep}`)) {
      issues.push(`Path escape detected in manifest: '${entry.relativePath}'`);
      continue;
    }
    if (!fs.existsSync(fullPath)) {
      issues.push(`Missing backup file: '${entry.relativePath}'`);
      continue;
    }
    const actual = await sha256File(fullPath);
    if (actual.sizeBytes !== entry.sizeBytes) {
      issues.push(`Size mismatch for '${entry.relativePath}': expected ${entry.sizeBytes}, got ${actual.sizeBytes}`);
      continue;
    }
    if (actual.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
      issues.push(`SHA-256 mismatch for '${entry.relativePath}'`);
      continue;
    }
    verifiedFiles += 1;
    if (entry.kind === 'sqlite_db') {
      sqlitePath = fullPath;
    }
  }

  let sqliteIntegrityOk = false;
  let counts: BackupVerificationResult['counts'] = null;
  if (!sqlitePath) {
    issues.push('Backup manifest does not contain a valid sqlite_db entry');
  } else {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const checkRow = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
      sqliteIntegrityOk = checkRow?.integrity_check === 'ok';
      if (!sqliteIntegrityOk) {
        issues.push(`SQLite integrity_check failed: ${String(checkRow?.integrity_check ?? 'unknown')}`);
      }
      const safeCount = (table: string): number => {
        try {
          const r = db!.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number } | undefined;
          return Number(r?.c ?? 0);
        } catch {
          return 0;
        }
      };
      counts = {
        tasks: safeCount('tasks'),
        workflowVersions: safeCount('workflow_catalog_versions'),
        workflowRuns: safeCount('workflow_runs'),
        workflowArtifacts: safeCount('workflow_artifacts'),
      };
    } catch (err) {
      issues.push(`Failed to inspect SQLite backup: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  return {
    ok: issues.length === 0 && sqliteIntegrityOk,
    backupDir,
    manifest,
    verifiedFiles,
    sqliteIntegrityOk,
    counts,
    issues,
  };
}

export async function restoreStateBackup(options: {
  backupDir: string;
  targetPaths: BackupTargetPaths;
  dryRun?: boolean;
}): Promise<BackupRestoreResult> {
  const dryRun = options.dryRun === true;
  const verification = await verifyStateBackup(options.backupDir);
  if (!verification.ok || !verification.manifest) {
    return {
      ok: false,
      dryRun,
      backupDir: verification.backupDir,
      restored: [],
      issues: verification.issues.length > 0 ? verification.issues : ['Backup verification failed'],
    };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const restored: BackupRestoreResult['restored'] = [];

  for (const entry of verification.manifest.files) {
    const src = path.resolve(verification.backupDir, entry.relativePath);
    const targetPath = resolveKindTargetPath(entry.kind, options.targetPaths);
    const exists = fs.existsSync(targetPath);
    const prevBackup = exists ? `${targetPath}.pre-restore-${stamp}.bak` : null;

    if (!dryRun) {
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });
      if (exists && prevBackup) {
        await fsp.copyFile(targetPath, prevBackup);
      }
      if (entry.kind === 'sqlite_db') {
        // Remove stale WAL/SHM sidecars before replacing canonical SQLite database
        await fsp.rm(`${targetPath}-wal`, { force: true }).catch(() => {});
        await fsp.rm(`${targetPath}-shm`, { force: true }).catch(() => {});
      }
      await fsp.copyFile(src, targetPath);
      if (entry.secretSensitive || entry.kind === 'sqlite_db') {
        await fsp.chmod(targetPath, 0o600).catch(() => {});
      }
    }

    restored.push({
      kind: entry.kind,
      targetPath,
      previousBackupPath: prevBackup,
    });
  }

  return {
    ok: true,
    dryRun,
    backupDir: verification.backupDir,
    restored,
    issues: [],
  };
}
