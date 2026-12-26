import { isIP } from 'node:net';
import type { DeploymentProfileV1, DeploymentSecretReference } from './deployment-profile.js';
import type { ComputeNodeConfig } from './types.js';

/**
 * Transport endpoints are resolved by trusted Hub registration/federation code.
 * They must never be populated from deployment tool arguments or user input.
 */
export type TrustedDeploymentTransportBinding =
  | {
      source: 'hub_registry';
      provider: 'kdk_agent';
      node_id: string;
      control_channel_id: string;
    }
  | {
      source: 'hub_registry';
      provider: 'ssh';
      node_id: string;
      host: string;
      port: number;
      username: string;
    };

/**
 * Resolves only an explicit deployment transport configured in the Hub's
 * trusted nodes.yaml registry. Generic federation URL/token are deliberately
 * not interpreted as SSH endpoints or Agent control-channel credentials.
 */
export function resolveTrustedDeploymentTransportBinding(
  registeredNode: ComputeNodeConfig | undefined,
  profile: DeploymentProfileV1,
): TrustedDeploymentTransportBinding {
  if (!registeredNode || registeredNode.id !== profile.node_id) {
    throw new DeploymentTransportError('transport_node_mismatch');
  }
  if (!registeredNode.enabled || registeredNode.readonly_only || !profile.deploy_enabled) {
    throw new DeploymentTransportError('deployment_disabled');
  }
  const transport = registeredNode.deployment_transport;
  if (!transport) throw new DeploymentTransportError('provider_unavailable');
  if (transport.provider === 'ssh') {
    return {
      source: 'hub_registry',
      provider: 'ssh',
      node_id: registeredNode.id,
      host: transport.host,
      port: transport.port,
      username: transport.username,
    };
  }
  return {
    source: 'hub_registry',
    provider: 'kdk_agent',
    node_id: registeredNode.id,
    control_channel_id: transport.control_channel_id,
  };
}

export type DeploymentTransportOperation =
  | { kind: 'preflight'; release_id: string; manifest_sha256: string }
  | { kind: 'stage_release'; release_id: string; artifact_ref: string; manifest_sha256: string }
  | { kind: 'activate_release'; release_id: string; expected_commit: string; allow_downgrade?: boolean }
  | { kind: 'health_check'; release_id: string; expected_commit: string }
  | { kind: 'rollback'; release_id: string }
  | {
      kind: 'migrate_legacy';
      release_id: string;
      mode: 'inspect' | 'plan' | 'apply' | 'rollback';
      plan_sha256?: string;
      backup_dir?: string;
    };

export interface DeploymentTransportResult {
  accepted: boolean;
  operation_id?: string;
  release_id: string;
  evidence?: {
    observed_commit?: string;
    health?: 'healthy' | 'unhealthy' | 'unknown';
    detail_code?: string;
  };
}

export interface DeploymentTransportProvider {
  readonly provider: TrustedDeploymentTransportBinding['provider'];
  execute(
    binding: TrustedDeploymentTransportBinding,
    profile: DeploymentProfileV1,
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult>;
}

/**
 * Secret values are scoped to a callback and are never returned as ordinary
 * resolver results. Implementations must not log the value or callback errors.
 */
export interface DeploymentSecretReferenceResolver {
  withSecret<T>(
    reference: DeploymentSecretReference,
    use: (secretValue: string) => Promise<T>,
  ): Promise<T>;
}

export interface KdkAgentDeploymentChannel {
  send(
    controlChannelId: string,
    nodeId: string,
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult>;
}

export interface SshDeploymentDriver {
  execute(
    endpoint: { host: string; port: number; username: string },
    credentials: { hostKey: string; identity: string },
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult>;
}

export class DeploymentTransportError extends Error {
  public constructor(
    public readonly code:
      | 'transport_binding_untrusted'
      | 'transport_node_mismatch'
      | 'deployment_disabled'
      | 'provider_unavailable'
      | 'required_secret_reference_missing'
      | 'transport_operation_failed',
    public readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DeploymentTransportError';
  }
}

function secretReference(
  profile: DeploymentProfileV1,
  purpose: DeploymentSecretReference['purpose'],
): DeploymentSecretReference {
  const reference = profile.secret_refs.find((item) => item.purpose === purpose);
  if (!reference) throw new DeploymentTransportError('required_secret_reference_missing');
  return reference;
}

function isTrustedSshHost(host: string): boolean {
  if (isIP(host) !== 0) return true;
  if (host.length > 253) return false;
  const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
  return new RegExp('^(?:' + label + ')(?:\\.(?:' + label + '))*\\.?$').test(host);
}

function assertBinding(
  binding: TrustedDeploymentTransportBinding,
  profile: DeploymentProfileV1,
): void {
  if (binding.source !== 'hub_registry') {
    throw new DeploymentTransportError('transport_binding_untrusted');
  }
  if (binding.node_id !== profile.node_id) {
    throw new DeploymentTransportError('transport_node_mismatch');
  }
  if (!profile.deploy_enabled) {
    throw new DeploymentTransportError('deployment_disabled');
  }
  if (binding.provider === 'ssh') {
    if (!isTrustedSshHost(binding.host)
      || !Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65535
      || !/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/.test(binding.username)) {
      throw new DeploymentTransportError('transport_binding_untrusted');
    }
  } else if (!binding.control_channel_id || binding.control_channel_id.length > 160) {
    throw new DeploymentTransportError('transport_binding_untrusted');
  }
}

/**
 * Selects a provider only from a Hub-sourced binding and an explicitly
 * deploy-enabled profile. Owner/tenant authorization must be checked first by
 * assertDeploymentTargetsEligibleV1; this function is not an authorization gate.
 */
export function selectDeploymentTransportProvider(
  profile: DeploymentProfileV1,
  binding: TrustedDeploymentTransportBinding,
  providers: readonly DeploymentTransportProvider[],
): DeploymentTransportProvider {
  assertBinding(binding, profile);
  const provider = providers.find((candidate) => candidate.provider === binding.provider);
  if (!provider) throw new DeploymentTransportError('provider_unavailable');
  if (binding.provider === 'ssh') {
    secretReference(profile, 'ssh_host_key');
    secretReference(profile, 'ssh_identity');
  }
  return provider;
}

export class KdkAgentDeploymentTransportProvider implements DeploymentTransportProvider {
  public readonly provider = 'kdk_agent' as const;

  public constructor(private readonly channel: KdkAgentDeploymentChannel) {}

  public async execute(
    binding: TrustedDeploymentTransportBinding,
    profile: DeploymentProfileV1,
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult> {
    assertBinding(binding, profile);
    if (binding.provider !== this.provider) {
      throw new DeploymentTransportError('transport_binding_untrusted');
    }
    try {
      return await this.channel.send(binding.control_channel_id, binding.node_id, operation);
    } catch (error) {
      if (error instanceof DeploymentTransportError && error.code === 'transport_operation_failed') {
        const safeDetail = error.detail && /^[a-z0-9_.:-]{1,64}$/i.test(error.detail)
          ? error.detail
          : undefined;
        throw new DeploymentTransportError('transport_operation_failed', safeDetail);
      }
      throw new DeploymentTransportError('transport_operation_failed');
    }
  }
}

export class SshDeploymentTransportProvider implements DeploymentTransportProvider {
  public readonly provider = 'ssh' as const;

  public constructor(
    private readonly driver: SshDeploymentDriver,
    private readonly secrets: DeploymentSecretReferenceResolver,
  ) {}

  public async execute(
    binding: TrustedDeploymentTransportBinding,
    profile: DeploymentProfileV1,
    operation: DeploymentTransportOperation,
  ): Promise<DeploymentTransportResult> {
    assertBinding(binding, profile);
    if (binding.provider !== this.provider) {
      throw new DeploymentTransportError('transport_binding_untrusted');
    }
    const hostKeyReference = secretReference(profile, 'ssh_host_key');
    const identityReference = secretReference(profile, 'ssh_identity');
    try {
      return await this.secrets.withSecret(hostKeyReference, async (hostKey) =>
        this.secrets.withSecret(identityReference, async (identity) =>
          this.driver.execute(
            { host: binding.host, port: binding.port, username: binding.username },
            { hostKey, identity },
            operation,
          ),
        ),
      );
    } catch {
      // Deliberately discard lower-level errors: they may contain credential material.
      throw new DeploymentTransportError('transport_operation_failed');
    }
  }
}
