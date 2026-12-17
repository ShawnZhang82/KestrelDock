import fs from 'node:fs';
import path from 'node:path';

export type SandboxPathErrorCode =
  | 'missing'
  | 'not_directory'
  | 'final_symlink'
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

function containsPath(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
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
