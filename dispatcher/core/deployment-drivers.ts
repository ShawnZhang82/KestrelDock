import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeploymentSecretReference } from './deployment-profile.js';
import {
  DeploymentTransportError,
  type DeploymentSecretReferenceResolver,
  type DeploymentTransportOperation,
  type DeploymentTransportResult,
  type KdkAgentDeploymentChannel,
  type SshDeploymentDriver,
} from './deployment-transport.js';
import { registerSecretForRedaction } from './secret-hygiene.js';

const execFileAsync = promisify(execFile);
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

export interface SecretProviderBackend {
  resolve(key: string): Promise<string | undefined>;
}

/**
 * Callback-scoped secret resolver for deployment references.
 * Resolves `env://VAR`, plus injected `keychain://` and `vault://` backends.
 * Fails closed when a reference is missing or unsupported and never returns raw
 * secret material outside the callback or includes it in thrown errors.
 */
export class DefaultDeploymentSecretResolver implements DeploymentSecretReferenceResolver {
  private readonly envSource: NodeJS.ProcessEnv;
  private readonly keychainBackend?: SecretProviderBackend;
  private readonly vaultBackend?: SecretProviderBackend;

  constructor(options: {
    envSource?: NodeJS.ProcessEnv;
    keychainBackend?: SecretProviderBackend;
    vaultBackend?: SecretProviderBackend;
  } = {}) {
    this.envSource = options.envSource ?? process.env;
    this.keychainBackend = options.keychainBackend;
    this.vaultBackend = options.vaultBackend;
  }

  private async lookup(reference: DeploymentSecretReference): Promise<string> {
    if (reference.provider === 'environment') {
      if (!reference.ref.startsWith('env://')) {
        throw new DeploymentTransportError('required_secret_reference_missing');
      }
      const envKey = reference.ref.slice('env://'.length);
      if (!ENV_NAME_RE.test(envKey)) {
        throw new DeploymentTransportError('required_secret_reference_missing');
      }
      const value = this.envSource[envKey];
      if (typeof value !== 'string' || value.length === 0) {
        throw new DeploymentTransportError('required_secret_reference_missing');
      }
      return value;
    }

    if (reference.provider === 'os_keychain') {
      if (!this.keychainBackend || !reference.ref.startsWith('keychain://')) {
        throw new DeploymentTransportError('provider_unavailable');
      }
      const key = reference.ref.slice('keychain://'.length);
      const value = await this.keychainBackend.resolve(key);
      if (typeof value !== 'string' || value.length === 0) {
        throw new DeploymentTransportError('required_secret_reference_missing');
      }
      return value;
    }

    if (reference.provider === 'vault') {
      if (!this.vaultBackend || !reference.ref.startsWith('vault://')) {
        throw new DeploymentTransportError('provider_unavailable');
      }
      const key = reference.ref.slice('vault://'.length);
      const value = await this.vaultBackend.resolve(key);
      if (typeof value !== 'string' || value.length === 0) {
        throw new DeploymentTransportError('required_secret_reference_missing');
      }
      return value;
    }

    throw new DeploymentTransportError('provider_unavailable');
  }

  public async withSecret<T>(
    reference: DeploymentSecretReference,
    use: (secretValue: string) => Promise<T>,
  ): Promise<T> {
    const value = await this.lookup(reference);
    registerSecretForRedaction(value);
    try {
      return await use(value);
    } catch (error) {
      if (error instanceof DeploymentTransportError) throw error;
      throw new DeploymentTransportError('transport_operation_failed');
    }
  }
}

export type ExecCommandFn = (
  command: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

async function defaultExecCommand(
  command: string,
  args: string[],
  options: { timeoutMs: number },
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: options.timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    shell: false,
  });
  return { stdout, stderr };
}

function parseTransportResult(
  stdout: string,
  expectedReleaseId: string,
): DeploymentTransportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new DeploymentTransportError('transport_operation_failed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DeploymentTransportError('transport_operation_failed');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj['accepted'] !== 'boolean' || obj['release_id'] !== expectedReleaseId) {
    throw new DeploymentTransportError('transport_operation_failed');
  }
  const rawEvidence = obj['evidence'];
  const evidence =
    rawEvidence && typeof rawEvidence === 'object' && !Array.isArray(rawEvidence)
      ? {
          ...(typeof (rawEvidence as Record<string, unknown>)['observed_commit'] === 'string'
            ? { observed_commit: (rawEvidence as Record<string, unknown>)['observed_commit'] as string }
            : {}),
          ...(['healthy', 'unhealthy', 'unknown'].includes(String((rawEvidence as Record<string, unknown>)['health']))
            ? { health: (rawEvidence as Record<string, unknown>)['health'] as 'healthy' | 'unhealthy' | 'unknown' }
            : {}),
          ...(typeof (rawEvidence as Record<string, unknown>)['detail_code'] === 'string'
            ? { detail_code: (rawEvidence as Record<string, unknown>)['detail_code'] as string }
            : {}),
        }
      : undefined;
  return {
    accepted: obj['accepted'],
    ...(typeof obj['operation_id'] === 'string' ? { operation_id: obj['operation_id'] } : {}),
    release_id: expectedReleaseId,
    ...(evidence ? { evidence } : {}),
  };
}

/**
 * Audited SSH deployment driver.
 * - Uses strict host-key verification (`StrictHostKeyChecking=yes`, `GlobalKnownHostsFile=/dev/null`,
 *   `IdentitiesOnly=yes`, `BatchMode=yes`).
 * - Materializes identity and known_hosts only inside an ephemeral `0700` temp dir with `0600` files,
 *   always removed in `finally`.
 * - Invokes a single fixed remote deployment agent command via `execFile` (`shell: false`), passing
 *   the typed operation as base64url JSON; never executes arbitrary user shell strings.
 */
export class SubprocessSshDeploymentDriver implements SshDeploymentDriver {
  private readonly execCommand: ExecCommandFn;
  private readonly sshBin: string;
  private readonly remoteAgentCommand: string;
  private readonly timeoutMs: number;

  constructor(options: {
    execCommand?: ExecCommandFn;
    sshBin?: string;
    remoteAgentCommand?: string;
    timeoutMs?: number;
  } = {}) {
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.sshBin = options.sshBin ?? 'ssh';
    this.remoteAgentCommand = options.remoteAgentCommand ?? 'kdk-deploy-agent';
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  public async execute(
    endpoint: { host: string; port: number; username: string },
    credentials: { hostKey: string; identity: string },
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ssh-deploy-'));
    await fsp.chmod(tempDir, 0o700);
    const identityPath = path.join(tempDir, 'id');
    const knownHostsPath = path.join(tempDir, 'known_hosts');
    try {
      const normalizedIdentity = credentials.identity.endsWith('\n')
        ? credentials.identity
        : `${credentials.identity}\n`;
      const normalizedHostKey = credentials.hostKey.endsWith('\n')
        ? credentials.hostKey
        : `${credentials.hostKey}\n`;
      await fsp.writeFile(identityPath, normalizedIdentity, { encoding: 'utf8', mode: 0o600 });
      await fsp.writeFile(knownHostsPath, normalizedHostKey, { encoding: 'utf8', mode: 0o600 });
      await fsp.chmod(identityPath, 0o600);
      await fsp.chmod(knownHostsPath, 0o600);

      const encodedOp = Buffer.from(JSON.stringify(operation), 'utf8').toString('base64url');
      const args = [
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${knownHostsPath}`,
        '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', 'IdentitiesOnly=yes',
        '-o', 'ConnectTimeout=12',
        '-o', 'ServerAliveInterval=10',
        '-i', identityPath,
        '-p', String(endpoint.port),
        `${endpoint.username}@${endpoint.host}`,
        this.remoteAgentCommand,
        '--operation-b64',
        encodedOp,
      ];
      const { stdout } = await this.execCommand(this.sshBin, args, { timeoutMs: this.timeoutMs });
      return parseTransportResult(stdout, operation.release_id);
    } catch (error) {
      if (error instanceof DeploymentTransportError) throw error;
      throw new DeploymentTransportError('transport_operation_failed');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export interface KdkAgentChannelEndpoint {
  url: string;
  bearerToken: string;
}

/**
 * Authenticated HTTP/HTTPS control-channel driver for KDK Agent deployment operations.
 * Endpoints are resolved strictly from Hub-registered channel maps, never from caller input.
 */
export class FederationKdkAgentDeploymentChannel implements KdkAgentDeploymentChannel {
  private readonly resolveEndpoint: (controlChannelId: string, nodeId: string) => KdkAgentChannelEndpoint | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly stageTimeoutMs: number;

  constructor(options: {
    resolveEndpoint: (controlChannelId: string, nodeId: string) => KdkAgentChannelEndpoint | null;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    stageTimeoutMs?: number;
  }) {
    this.resolveEndpoint = options.resolveEndpoint;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.stageTimeoutMs = options.stageTimeoutMs ?? 150_000;
  }

  public async send(
    controlChannelId: string,
    nodeId: string,
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult> {
    const endpoint = this.resolveEndpoint(controlChannelId, nodeId);
    if (!endpoint) {
      throw new DeploymentTransportError('provider_unavailable');
    }
    registerSecretForRedaction(endpoint.bearerToken);
    try {
      const response = await this.fetchImpl(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${endpoint.bearerToken}`,
          'X-KestrelDock-Control-Channel': controlChannelId,
          'X-KestrelDock-Target-Node': nodeId,
        },
        body: JSON.stringify({
          schema_version: 1,
          node_id: nodeId,
          control_channel_id: controlChannelId,
          operation,
        }),
        signal: AbortSignal.timeout(
          operation.kind === 'stage_release' ? this.stageTimeoutMs : this.timeoutMs,
        ),
      });
      if (!response.ok) {
        let detail = `http_${response.status}`;
        try {
          const body = await response.json() as Record<string, unknown>;
          const remoteCode = typeof body?.['detail_code'] === 'string'
            ? body['detail_code']
            : typeof body?.['error'] === 'string'
              ? body['error']
              : '';
          if (remoteCode && /^[a-z0-9_.:-]{1,64}$/i.test(remoteCode)) {
            detail = `${detail}:${remoteCode}`;
          }
        } catch {
          // Non-JSON error body; keep HTTP status only.
        }
        throw new DeploymentTransportError('transport_operation_failed', detail);
      }
      const text = await response.text();
      return parseTransportResult(text, operation.release_id);
    } catch (error) {
      if (error instanceof DeploymentTransportError) throw error;
      const errName = error instanceof Error ? error.name : '';
      const detail = errName === 'TimeoutError' || errName === 'AbortError' ? 'timeout' : 'fetch_failed';
      throw new DeploymentTransportError('transport_operation_failed', detail);
    }
  }
}
