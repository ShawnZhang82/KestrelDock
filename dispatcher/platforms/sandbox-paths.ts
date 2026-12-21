import fs from 'node:fs';
import path from 'node:path';

export type SandboxPathErrorCode =
  | 'missing'
  | 'not_directory'
  | 'final_symlink'
  | 'ancestor_symlink'
  | 'overlap';

export class SandboxPathValidationError extends Error {
  public readonly code: SandboxPathErrorCode;

  constructor(code: SandboxPathErrorCode, message: string) {
    super(message);
    this.name = 'SandboxPathValidationError';
    this.code = code;
  }
}

export interface CanonicalSandboxPaths {
  workdir: string;
  runDir: string;
}

const MACOS_SYSTEM_ROOT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function isAllowedSystemAncestorSymlink(
  ancestorPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin' && MACOS_SYSTEM_ROOT_SYMLINKS.has(ancestorPath);
}

/**
 * Normalizes a path for containment/overlap comparison.
 * On Windows, normalizes separators, strips extended-length `\\?\` prefixes,
 * trims trailing slashes (preserving drive roots like `c:\`), and folds drive
 * letters and path segments case-insensitively.
 */
export function normalizePathForComparison(
  input: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    let cleaned = input.replace(/\//g, '\\');
    if (cleaned.startsWith('\\\\?\\UNC\\') || cleaned.startsWith('\\\\?\\unc\\')) {
      cleaned = `\\\\${cleaned.slice(8)}`;
    } else if (cleaned.startsWith('\\\\?\\')) {
      cleaned = cleaned.slice(4);
    }
    let normalized = path.win32.normalize(cleaned);
    while (
      normalized.length > 3 &&
      normalized.endsWith('\\') &&
      !/^\\\\[^\\]+\\[^\\]+\\$/.test(normalized)
    ) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }
  let normalized = path.posix.normalize(input);
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function assertNoAncestorSymlinks(
  absolute: string,
  label: 'workdir' | 'runDir',
): void {
  let cursor = path.dirname(absolute);
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    if (!isAllowedSystemAncestorSymlink(cursor)) {
      let ancestorStat: fs.Stats;
      try {
        ancestorStat = fs.lstatSync(cursor);
      } catch {
        throw new SandboxPathValidationError(
          'missing',
          `Sandbox ${label} ancestor does not exist`,
        );
      }
      if (ancestorStat.isSymbolicLink()) {
        throw new SandboxPathValidationError(
          'ancestor_symlink',
          `Sandbox ${label} must not traverse a symbolic link or junction`,
        );
      }
    }
    cursor = parent;
  }
}

function canonicalizeDirectory(input: string, label: 'workdir' | 'runDir'): string {
  const absolute = path.resolve(input);
  let linkStat: fs.Stats;

  try {
    linkStat = fs.lstatSync(absolute);
  } catch {
    throw new SandboxPathValidationError('missing', `Sandbox ${label} does not exist`);
  }

  if (linkStat.isSymbolicLink()) {
    throw new SandboxPathValidationError(
      'final_symlink',
      `Sandbox ${label} must not be a symbolic link`,
    );
  }

  assertNoAncestorSymlinks(absolute, label);

  let canonical: string;
  try {
    canonical = fs.realpathSync(absolute);
  } catch {
    throw new SandboxPathValidationError('missing', `Sandbox ${label} cannot be resolved`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(canonical);
  } catch {
    throw new SandboxPathValidationError('missing', `Sandbox ${label} cannot be inspected`);
  }

  if (!stat.isDirectory()) {
    throw new SandboxPathValidationError('not_directory', `Sandbox ${label} must be a directory`);
  }

  return canonical;
}

export function containsPath(
  parent: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normParent = normalizePathForComparison(parent, platform);
  const normCandidate = normalizePathForComparison(candidate, platform);
  if (platform === 'win32') {
    const relative = path.win32.relative(normParent, normCandidate);
    return (
      relative === '' ||
      (relative !== '..' &&
        !relative.startsWith('..\\') &&
        !path.win32.isAbsolute(relative))
    );
  }
  const relative = path.posix.relative(normParent, normCandidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith('../') &&
      !path.posix.isAbsolute(relative))
  );
}

/**
 * Resolve sandbox bind-mount roots to canonical existing directories.
 * The two writable/readable roots must be disjoint so a bind mount cannot
 * accidentally expose one sandbox root through the other.
 */
export function canonicalizeSandboxPaths(
  workdirInput: string,
  runDirInput: string,
): CanonicalSandboxPaths {
  const workdir = canonicalizeDirectory(workdirInput, 'workdir');
  const runDir = canonicalizeDirectory(runDirInput, 'runDir');

  if (containsPath(workdir, runDir) || containsPath(runDir, workdir)) {
    throw new SandboxPathValidationError(
      'overlap',
      'Sandbox workdir and runDir must be disjoint directories',
    );
  }

  return { workdir, runDir };
}
