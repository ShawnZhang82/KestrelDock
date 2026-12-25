import path from 'node:path';
import type { LoadedConfig } from '../config.js';
import { DeploymentCore } from '../deployment-core.js';
import {
  DeploymentProfileStore,
  resolveDeploymentInstallRoot,
  type DeploymentProfileV1,
} from '../deployment-profile.js';
import {
  DeploymentLockManager,
  DeploymentRolloutController,
  type RolloutExecutionReport,
  type RolloutNodeReport,
} from '../deployment-rollout.js';
import {
  resolveTrustedDeploymentTransportBinding,
  selectDeploymentTransportProvider,
  type DeploymentTransportProvider,
} from '../deployment-transport.js';
import { getRuntimeEditionProfile } from '../edition-profile.js';
import {
  buildFleetHealthVerification,
  type FleetHealthVerificationReport,
} from '../fleet-ops.js';
import type { NodeFederationManager } from '../node-federation.js';
import type { UpgradeTargetPlatform } from '../release-updater.js';
import type { PressureLevel } from '../types.js';
import type { buildNodeWorkerHealthProfile } from '../worker-health.js';
type NodeWorkerHealthProfile = ReturnType<typeof buildNodeWorkerHealthProfile>;

export interface FleetDeploymentServiceDeps {
  config: LoadedConfig;
  deploymentProviders: readonly DeploymentTransportProvider[];
  nodeFederation: NodeFederationManager;
  getStatus: (options: { recordObservations?: boolean; probeToolReadiness?: boolean }) => Promise<{
    scheduler: { pressureLevel: PressureLevel };
    worker_health: NodeWorkerHealthProfile;
  }>;
}

export class FleetDeploymentService {
  private readonly config: LoadedConfig;
  private readonly deploymentProviders: readonly DeploymentTransportProvider[];
  private readonly nodeFederation: NodeFederationManager;
  private readonly getStatusFn: FleetDeploymentServiceDeps['getStatus'];

  constructor(deps: FleetDeploymentServiceDeps) {
    this.config = deps.config;
    this.deploymentProviders = deps.deploymentProviders;
    this.nodeFederation = deps.nodeFederation;
    this.getStatusFn = deps.getStatus;
  }

  public getRegisteredDeploymentProviders(): readonly string[] {
    return this.deploymentProviders.map((provider) => provider.provider);
  }

  /**
   * Secret-free transport readiness diagnostic for a registered node.
   * Distinguishes missing provider, missing/mismatched transport binding,
   * missing/unresolvable credentials, and disabled/readonly node state.
   */
  public diagnoseDeploymentTransport(nodeId: string): {
    node_id: string;
    registered_providers: readonly string[];
    ok: boolean;
    provider?: string;
    endpoint_url?: string;
    reason_code?:
      | 'node_not_found'
      | 'node_disabled'
      | 'node_readonly'
      | 'missing_transport_binding'
      | 'provider_unavailable'
      | 'transport_binding_mismatch'
      | 'missing_credentials'
      | 'invalid_endpoint';
  } {
    const registeredProviders = this.getRegisteredDeploymentProviders();
    const node = this.nodeFederation.getNode(nodeId);
    if (!node) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_not_found' };
    }
    if (!node.enabled) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_disabled' };
    }
    if (node.readonly_only) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_readonly' };
    }
    const binding = node.deployment_transport;
    if (!binding) {
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: false,
        reason_code: 'missing_transport_binding',
      };
    }
    if (!registeredProviders.includes(binding.provider)) {
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: false,
        provider: binding.provider,
        reason_code: 'provider_unavailable',
      };
    }
    if (binding.provider === 'kdk_agent') {
      const diag = this.nodeFederation.diagnoseKdkAgentDeploymentEndpoint(binding.control_channel_id, nodeId);
      if (!diag.ok) {
        return {
          node_id: nodeId,
          registered_providers: registeredProviders,
          ok: false,
          provider: binding.provider,
          reason_code: diag.reasonCode,
        };
      }
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: true,
        provider: binding.provider,
        endpoint_url: diag.url,
      };
    }
    return {
      node_id: nodeId,
      registered_providers: registeredProviders,
      ok: true,
      provider: binding.provider,
    };
  }

  public canUseDeploymentCoreForSsh(nodeId: string): boolean {
    if (!this.deploymentProviders.some((p) => p.provider === 'ssh')) {
      return false;
    }
    const registeredNodes = this.nodeFederation.listNodes();
    const profilesPath = path.join(path.dirname(this.config.paths.nodesFile), 'deployment-profiles.yaml');
    const profileStore = new DeploymentProfileStore(profilesPath);
    const profile = profileStore.getProfile(nodeId, registeredNodes);
    if (!profile) return false;
    const hasHostKey = profile.secret_refs.some((ref) => ref.purpose === 'ssh_host_key');
    const hasIdentity = profile.secret_refs.some((ref) => ref.purpose === 'ssh_identity');
    return hasHostKey && hasIdentity;
  }

  private resolveDeploymentCoreTarget(params: {
    nodeId: string;
    platform: UpgradeTargetPlatform;
    arch?: string;
  }) {
    const registeredNodes = this.nodeFederation.listNodes();
    const node = registeredNodes.find((n) => n.id === params.nodeId);
    if (!node) {
      throw new Error(`Registered node '${params.nodeId}' not found in Hub registry.`);
    }

    const profilesPath = path.join(path.dirname(this.config.paths.nodesFile), 'deployment-profiles.yaml');
    const profileStore = new DeploymentProfileStore(profilesPath);
    const existingProfile = profileStore.getProfile(params.nodeId, registeredNodes);

    const osKey: 'linux' | 'macos' | 'windows' =
      existingProfile?.platform.os ??
      (params.platform === 'windows' ? 'windows' : params.platform === 'macos' ? 'macos' : 'linux');
    const adapterKey: DeploymentProfileV1['adapter'] =
      existingProfile?.adapter ??
      (osKey === 'windows'
        ? 'windows_scheduled_task'
        : osKey === 'macos'
          ? 'macos_launchd'
          : 'linux_systemd');
    const managerKey: DeploymentProfileV1['install']['service_manager'] =
      existingProfile?.install.service_manager ??
      (osKey === 'windows'
        ? 'scheduled_task'
        : osKey === 'macos'
          ? 'launchd'
          : 'systemd');
    const serviceName =
      existingProfile?.install.service_name ??
      (osKey === 'windows'
        ? 'KestrelDockServe'
        : osKey === 'macos'
          ? 'com.kestreldock.serve'
          : 'kdk-serve.service');
    const resolvedRoot = resolveDeploymentInstallRoot(osKey, existingProfile?.install.install_root);

    const effectiveProfile: DeploymentProfileV1 = existingProfile
      ? {
          ...existingProfile,
          install: {
            ...existingProfile.install,
            install_root: resolvedRoot.path,
          },
        }
      : {
          schema_version: 1,
          node_id: params.nodeId,
          owner: { scope: 'platform' },
          deploy_enabled: !node.readonly_only && node.enabled,
          purpose: 'production',
          platform: {
            os: osKey,
            architecture: params.arch ?? 'x64',
            runtime: managerKey,
          },
          adapter: adapterKey,
          channel: 'stable',
          install: {
            service_name: serviceName,
            service_manager: managerKey,
            install_root: resolvedRoot.path,
          },
          secret_refs: [],
        };

    const effectiveNode = node.deployment_transport
      ? node
      : {
          ...node,
          deployment_transport: {
            provider: 'kdk_agent' as const,
            control_channel_id: `federation:${node.id}`,
          },
        };

    const binding = resolveTrustedDeploymentTransportBinding(effectiveNode, effectiveProfile);
    const provider = selectDeploymentTransportProvider(effectiveProfile, binding, this.deploymentProviders);
    return { profile: effectiveProfile, binding, provider };
  }

  private buildDeploymentVerificationCallbacks(params: {
    nodeId: string;
    providerKind: 'kdk_agent' | 'ssh';
    releaseId: string;
    targetVersion: string;
    expectedCommit: string;
    previousVersion: string | null;
    previousCommit: string | null;
    allowDowngrade: boolean;
  }): Parameters<DeploymentCore['deployRelease']>[2] {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommitNorm = params.expectedCommit.trim().toLowerCase();
    return {
      allowDowngrade: params.allowDowngrade,
      previousVersion: params.previousVersion,
      previousCommit: params.previousCommit,
      waitForPostActivate: async () => {
        const deadline = Date.now() + 45_000;
        await new Promise((r) => setTimeout(r, 800));
        while (Date.now() < deadline) {
          const probe = await this.nodeFederation
            .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
            .catch(() => null);
          if (probe?.online && !probe.healthTelemetryInvalid && probe.info) {
            const runtime = probe.info.deployment_runtime;
            if (runtime?.last_switch_status === 'rolled_back') {
              throw new Error(
                `Node '${params.nodeId}' Watchdog rolled back release '${params.releaseId}': ${runtime.last_switch_reason ?? 'startup_failed'}`,
              );
            }
            const observedCommit =
              typeof probe.info.git_commit === 'string' ? probe.info.git_commit.trim().toLowerCase() : '';
            const versionMatches = probe.info.version === params.targetVersion;
            const commitMatches = fullCommitRe.test(observedCommit) && observedCommit === expectedCommitNorm;
            const runtimeMatches =
              params.providerKind !== 'kdk_agent' ||
              (runtime?.managed === true &&
                runtime.active_release === params.releaseId &&
                (runtime.pending_release === null || runtime.pending_release === undefined));
            if (versionMatches && commitMatches && runtimeMatches) {
              return;
            }
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        throw new Error('post_activate_verification_timeout');
      },
      waitForPostRollback: async ({ previousVersion, previousCommit, failedReleaseId, failedCommit }) => {
        const deadline = Date.now() + 45_000;
        const prevCommitNorm =
          previousCommit && fullCommitRe.test(previousCommit.trim()) ? previousCommit.trim().toLowerCase() : null;
        const failedCommitNorm = fullCommitRe.test(failedCommit.trim()) ? failedCommit.trim().toLowerCase() : null;
        let lastOnline = false;
        let lastCommit: string | undefined;
        await new Promise((r) => setTimeout(r, 800));
        while (Date.now() < deadline) {
          const probe = await this.nodeFederation
            .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
            .catch(() => null);
          if (probe?.online && !probe.healthTelemetryInvalid && probe.info) {
            lastOnline = true;
            const rawCommit = typeof probe.info.git_commit === 'string' ? probe.info.git_commit.trim().toLowerCase() : '';
            if (rawCommit) lastCommit = rawCommit;
            const runtime = probe.info.deployment_runtime;
            const noPending = runtime?.pending_release === null || runtime?.pending_release === undefined;
            const notFailedRelease =
              params.providerKind !== 'kdk_agent' || runtime?.active_release !== failedReleaseId;
            const versionOk = !previousVersion || probe.info.version === previousVersion;
            const commitOk = fullCommitRe.test(rawCommit) &&
              (!failedCommitNorm || rawCommit !== failedCommitNorm) &&
              (!prevCommitNorm || rawCommit === prevCommitNorm);
            if (noPending && notFailedRelease && versionOk && commitOk) {
              return { verified: true, observedCommit: rawCommit, health: 'healthy' };
            }
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return {
          verified: false,
          ...(lastCommit ? { observedCommit: lastCommit } : {}),
          health: lastOnline ? 'unhealthy' : 'unknown',
        };
      },
    };
  }

  public async upgradeRemoteNodeViaDeploymentCore(params: {
    nodeId: string;
    targetTag: string;
    targetVersion: string;
    platform: UpgradeTargetPlatform;
    arch?: string;
    artifactRef: string;
    expectedSha256: string;
    expectedCommit: string;
    allowDowngrade?: boolean;
  }): Promise<{ message: string }> {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommit = params.expectedCommit.trim().toLowerCase();
    if (!fullCommitRe.test(expectedCommit)) {
      throw new Error(`Invalid expectedCommit for '${params.nodeId}': full 40-char hex commit is required.`);
    }
    const target = this.resolveDeploymentCoreTarget({
      nodeId: params.nodeId,
      platform: params.platform,
      arch: params.arch,
    });
    const preProbe = await this.nodeFederation
      .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
      .catch(() => null);
    const previousVersion = preProbe?.info?.version ?? null;
    const rawPrevCommit = preProbe?.info?.git_commit;
    const previousCommit =
      typeof rawPrevCommit === 'string' && fullCommitRe.test(rawPrevCommit.trim())
        ? rawPrevCommit.trim().toLowerCase()
        : null;

    const releaseId = params.targetTag.startsWith('v') ? params.targetTag : `v${params.targetVersion}`;
    const lockManager = new DeploymentLockManager(path.join(this.config.paths.userDataDir, 'deploy-locks'));
    const core = new DeploymentCore({ lockManager });

    const verifyCallbacks = this.buildDeploymentVerificationCallbacks({
      nodeId: params.nodeId,
      providerKind: target.binding.provider,
      releaseId,
      targetVersion: params.targetVersion,
      expectedCommit,
      previousVersion,
      previousCommit,
      allowDowngrade: params.allowDowngrade === true,
    });

    const outcome = await core.deployRelease(
      target,
      {
        releaseId,
        artifactRef: params.artifactRef,
        manifestSha256: params.expectedSha256,
        artifact: {
          version: params.targetVersion,
          gitCommit: expectedCommit,
          platform: 'any',
          arch: 'any',
          sha256: params.expectedSha256,
        },
      },
      {
        ...verifyCallbacks,
        runId: `upgrade_${params.nodeId}_${releaseId}`,
      },
    );

    if (!outcome.ok) {
      throw new Error(
        `DeploymentCore upgrade of '${params.nodeId}' to ${releaseId} failed (${outcome.error_code ?? 'unknown'}; rollback_attempted=${outcome.rollback_attempted}, rollback_verified=${outcome.rollback_verified}).`,
      );
    }

    return {
      message: `Upgraded to ${releaseId} cleanly via DeploymentCore (${target.binding.provider}, adapter=${outcome.adapter}, commit=${expectedCommit.slice(0, 12)}).`,
    };
  }

  public async executeFleetRolloutViaDeploymentCore(params: {
    nodes: Array<{
      nodeId: string;
      platform: UpgradeTargetPlatform;
      arch?: string;
      deployMethod: 'ssh_release' | 'federation_agent';
    }>;
    targetTag: string;
    targetVersion: string;
    artifactRef: string;
    expectedSha256: string;
    expectedCommit: string;
    allowDowngrade?: boolean;
    canaryNodeId?: string;
    batchSize?: number;
  }): Promise<RolloutExecutionReport> {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommit = params.expectedCommit.trim().toLowerCase();
    if (!fullCommitRe.test(expectedCommit)) {
      throw new Error('Invalid expectedCommit for fleet rollout: full 40-char hex commit is required.');
    }
    const releaseId = params.targetTag.startsWith('v') ? params.targetTag : `v${params.targetVersion}`;
    const lockManager = new DeploymentLockManager(path.join(this.config.paths.userDataDir, 'deploy-locks'));
    const core = new DeploymentCore({ lockManager });
    const rolloutController = new DeploymentRolloutController(core);

    const targetsByChannel = new Map<DeploymentProfileV1['channel'], Array<ReturnType<FleetDeploymentService['resolveDeploymentCoreTarget']>>>();
    const prevByNode = new Map<string, { version: string | null; commit: string | null }>();
    const resolutionErrors: RolloutNodeReport[] = [];

    for (const item of params.nodes) {
      try {
        const target = this.resolveDeploymentCoreTarget({
          nodeId: item.nodeId,
          platform: item.platform,
          arch: item.arch,
        });
        const preProbe = await this.nodeFederation
          .probeNode(item.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
          .catch(() => null);
        const rawPrevCommit = preProbe?.info?.git_commit;
        prevByNode.set(item.nodeId, {
          version: preProbe?.info?.version ?? null,
          commit:
            typeof rawPrevCommit === 'string' && fullCommitRe.test(rawPrevCommit.trim())
              ? rawPrevCommit.trim().toLowerCase()
              : null,
        });
        const list = targetsByChannel.get(target.profile.channel) ?? [];
        list.push(target);
        targetsByChannel.set(target.profile.channel, list);
      } catch (err) {
        resolutionErrors.push({
          node_id: item.nodeId,
          phase: 'canary',
          channel: 'stable',
          status: 'failed',
          version: params.targetVersion,
          expected_commit: expectedCommit,
          error_code: err instanceof Error ? err.message.slice(0, 160) : 'target_resolution_failed',
        });
      }
    }

    const channelOrder: DeploymentProfileV1['channel'][] = ['canary', 'beta', 'stable', 'development'];
    const allReports: RolloutNodeReport[] = [...resolutionErrors];
    let halted = resolutionErrors.length > 0;
    let canaryNodeId: string | null = null;

    for (const channel of channelOrder) {
      const targets = targetsByChannel.get(channel);
      if (!targets || targets.length === 0) continue;
      if (halted) {
        for (const t of targets) {
          allReports.push({
            node_id: t.profile.node_id,
            phase: 'batch',
            channel,
            status: 'skipped_fail_stop',
            version: params.targetVersion,
            expected_commit: expectedCommit,
            error_code: 'halted_after_channel_failure',
          });
        }
        continue;
      }

      const explicitCanary =
        params.canaryNodeId && targets.some((t) => t.profile.node_id === params.canaryNodeId)
          ? params.canaryNodeId
          : undefined;
      const report = await rolloutController.executeRollout({
        channel,
        release: {
          releaseId,
          artifactRef: params.artifactRef,
          manifestSha256: params.expectedSha256,
          artifact: {
            version: params.targetVersion,
            gitCommit: expectedCommit,
            platform: 'any',
            arch: 'any',
            sha256: params.expectedSha256,
          },
        },
        targets,
        canaryNodeId: explicitCanary,
        batchSize: params.batchSize ?? 1,
        runIdPrefix: `upgrade_${releaseId}_${channel}`,
        getDeployOptions: (target) => {
          const prev = prevByNode.get(target.profile.node_id) ?? { version: null, commit: null };
          return this.buildDeploymentVerificationCallbacks({
            nodeId: target.profile.node_id,
            providerKind: target.binding.provider,
            releaseId,
            targetVersion: params.targetVersion,
            expectedCommit,
            previousVersion: prev.version,
            previousCommit: prev.commit,
            allowDowngrade: params.allowDowngrade === true,
          });
        },
      });
      if (!canaryNodeId) canaryNodeId = report.canary_node_id;
      allReports.push(...report.nodes);
      if (!report.ok || report.halted_on_failure) {
        halted = true;
      }
    }

    const succeededCount = allReports.filter((r) => r.status === 'succeeded').length;
    const failedCount = allReports.filter((r) => r.status === 'failed' || r.status === 'channel_mismatch').length;
    const skippedCount = allReports.filter((r) => r.status === 'skipped_fail_stop').length;

    return {
      ok: failedCount === 0 && skippedCount === 0,
      channel: targetsByChannel.size === 1 ? [...targetsByChannel.keys()][0]! : 'stable',
      release_id: releaseId,
      version: params.targetVersion,
      expected_commit: expectedCommit,
      canary_node_id: canaryNodeId,
      halted_on_failure: halted,
      succeeded_count: succeededCount,
      failed_count: failedCount,
      skipped_count: skippedCount,
      nodes: allReports,
    };
  }

  public async verifyFleetHealth(options: {
    forceRefresh?: boolean;
  } = {}): Promise<FleetHealthVerificationReport> {
    const status = await this.getStatusFn({ recordObservations: false, probeToolReadiness: true });
    const remoteProbes = await this.nodeFederation.probeAllNodes({
      forceRefresh: options.forceRefresh !== false,
      enabledOnly: true,
    });
    return buildFleetHealthVerification({
      hubNodeId: this.nodeFederation.localNodeId,
      localEdition: getRuntimeEditionProfile(),
      localPressure: status.scheduler.pressureLevel,
      localWorkerHealth: status.worker_health,
      remoteProbes,
    });
  }
}
