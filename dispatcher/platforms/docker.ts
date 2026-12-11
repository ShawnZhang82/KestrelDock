import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  SandboxProvider,
  SandboxWrapOptions,
  SandboxWrappedCommand,
} from '../core/types.js';
import { sanitizeWorkerEnv } from './generic.js';

const execFileAsync = promisify(execFile);

export interface DockerSandboxOptions {
  image?: string;
  dockerBin?: string;
}

export function buildDockerArgs(
  command: string,
  args: string[],
  options: SandboxWrapOptions,
  image: string,
): string[] {
  const workdir = path.resolve(options.workdir);
  const runDir = path.resolve(options.runDir);
  const readOnly = options.profile === 'readonly_local_only';

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--network',
    'none',
    '--mount',
    `type=bind,source=${workdir},target=/workspace${readOnly ? ',readonly' : ''}`,
    '--mount',
    `type=bind,source=${runDir},target=/run_dir`,
    '-w',
    '/workspace',
    '-e',
    'NO_COLOR=1',
    '-e',
    'CI=1',
    image,
    command,
    ...args,
  ];

  return dockerArgs;
}

/**
 * Cross-platform Docker container SandboxProvider (universal fallback for Windows / CI / Linux).
 */
export class DockerSandboxProvider implements SandboxProvider {
  public readonly name = 'docker';
  private readonly image: string;
  private readonly dockerBin: string;

  constructor(opts: DockerSandboxOptions = {}) {
    this.image = opts.image ?? process.env['KESTRELDOCK_DOCKER_IMAGE'] ?? 'node:22-slim';
    this.dockerBin = opts.dockerBin ?? 'docker';
  }

  public async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync(this.dockerBin, ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 4000,
      });
      return true;
    } catch {
      return false;
    }
  }

  public async wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand> {
    if (!(await this.isAvailable())) {
      throw new Error(
        `Docker daemon is unavailable via '${this.dockerBin}'; refusing to silently downgrade sandbox`,
      );
    }

    return {
      command: this.dockerBin,
      args: buildDockerArgs(command, args, options, this.image),
      env: sanitizeWorkerEnv(options.env),
      sandboxed: true,
      sandboxType: `docker:${options.profile}`,
    };
  }
}
