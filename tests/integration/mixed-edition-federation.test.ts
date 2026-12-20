import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { GatewayAuthStore, KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { isEditionProfile, type KdkEditionId } from '../../dispatcher/core/edition-profile.js';
import {
  DeploymentProfileStore,
  evaluateRegisteredDeploymentEligibilityV1,
  type DeploymentProfileV1,
} from '../../dispatcher/core/deployment-profile.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import type { TaskAuditContext } from '../../dispatcher/core/types.js';
import type { NodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';

const PROJECT_ROOT = path.resolve(process.cwd());

interface PeerFixture {
  id: string;
  edition: KdkEditionId;
  tenantId: string;
  otherTenantId: string;
  readOnlyTenantId: string;
  workspace: string;
  url: string;
  writerToken: string;
  otherTenantToken: string;
  readOnlyToken: string;
}

async function createIsolatedDispatcher(params: {
  dir: string;
  nodeId: string;
  workspace: string;
}): Promise<KestrelDockDispatcher> {
  const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseConfig.paths,
    runsDir: path.join(params.dir, 'runs'),
    workspacesDir: path.join(params.dir, 'workspaces'),
    userRolesDir: path.join(params.dir, 'user-roles'),
    mcpServersFile: path.join(params.dir, 'mcp_servers.yaml'),
    workersFile: path.join(params.dir, 'workers.yaml'),
    nodesFile: path.join(params.dir, 'nodes.yaml'),
    gatewayFile: path.join(params.dir, 'gateway.yaml'),
    sqliteDb: path.join(params.dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseConfig,
        paths,
        security: { ...baseConfig.security, allowedWorkspaces: [params.workspace] },
      },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      nodeFederation: new NodeFederationManager(paths.nodesFile, { localNodeId: params.nodeId }),
      platform: createGenericPlatformProvider(),
    },
  );
  await dispatcher.init();
  return dispatcher;
}

function issueTenantToken(
  authStore: GatewayAuthStore,
  name: string,
  tenantId: string,
  readOnly: boolean,
): string {
  const client = authStore.createOAuthClient({ name, tenantId, readOnly });
  return authStore.issueAccessToken({
    clientId: client.client_id,
    readOnly,
    tenantId: client.tenant_id,
  }).access_token;
}

describe('P13.9.6 Lite / Standard / Pro mixed-edition federation security matrix', () => {
  let tmpDir = '';
  const dispatchers: KestrelDockDispatcher[] = [];
  const servers: KestrelDockRemoteServer[] = [];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-mixed-edition-'));
  });

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (dispatchers.length > 0) dispatchers.pop()!.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('discovers all editions, lists Roles, dispatches work, streams artifacts, and preserves Tenant/read-only boundaries', async () => {
    const editionCases: Array<{ id: string; edition: KdkEditionId }> = [
      { id: 'peer-lite', edition: 'lite' },
      { id: 'peer-standard', edition: 'standard' },
      { id: 'peer-pro', edition: 'pro' },
    ];
    const peers: PeerFixture[] = [];

    for (const item of editionCases) {
      const dir = path.join(tmpDir, item.id);
      const workspace = path.join(dir, 'workspace');
      await fsp.mkdir(workspace, { recursive: true });
      const peerDispatcher = await createIsolatedDispatcher({ dir, nodeId: item.id, workspace });
      dispatchers.push(peerDispatcher);

      const peerServer = new KestrelDockRemoteServer(peerDispatcher, {
        host: '127.0.0.1',
        port: 0,
        nodeId: item.id,
        edition: item.edition,
        allowedWorkspaces: [workspace],
      });
      servers.push(peerServer);
      const started = await peerServer.start();

      const writerTenantKey = 'tenant-' + item.edition + '-writer';
      const otherTenantKey = 'tenant-' + item.edition + '-other';
      const readOnlyTenantKey = 'tenant-' + item.edition + '-reader';
      const tenantId = 'tenant:' + writerTenantKey;
      const otherTenantId = 'tenant:' + otherTenantKey;
      const readOnlyTenantId = 'tenant:' + readOnlyTenantKey;
      peers.push({
        ...item,
        tenantId,
        otherTenantId,
        readOnlyTenantId,
        workspace,
        url: started.url,
        writerToken: issueTenantToken(peerServer.authStore, item.edition + '-writer', writerTenantKey, false),
        otherTenantToken: issueTenantToken(peerServer.authStore, item.edition + '-other', otherTenantKey, false),
        readOnlyToken: issueTenantToken(peerServer.authStore, item.edition + '-reader', readOnlyTenantKey, true),
      });
    }

    const hubs: Array<{ id: string; workspace: string; tokenFor: (peer: PeerFixture) => string; readOnly: boolean }> = [
      { id: 'hub-writer', workspace: '', tokenFor: (peer) => peer.writerToken, readOnly: false },
      { id: 'hub-other-tenant', workspace: '', tokenFor: (peer) => peer.otherTenantToken, readOnly: false },
      { id: 'hub-read-only', workspace: '', tokenFor: (peer) => peer.readOnlyToken, readOnly: true },
    ];
    const hubDispatchers = new Map<string, KestrelDockDispatcher>();
    for (const hubConfig of hubs) {
      const dir = path.join(tmpDir, hubConfig.id);
      const workspace = path.join(dir, 'workspace');
      await fsp.mkdir(workspace, { recursive: true });
      const hub = await createIsolatedDispatcher({ dir, nodeId: hubConfig.id, workspace });
      dispatchers.push(hub);
      hubConfig.workspace = workspace;
      hubDispatchers.set(hubConfig.id, hub);
      for (const [priority, peer] of peers.entries()) {
        await hub.nodeFederation.saveNode({
          id: peer.id,
          title: peer.edition + ' peer',
          url: peer.url,
          token: hubConfig.tokenFor(peer),
          readonly_only: hubConfig.readOnly,
          trust_zone: 'private_lan',
          priority: 30 - priority,
          default_workspace: peer.workspace,
        });
      }
    }
    const hub = hubDispatchers.get('hub-writer')!;
    const otherHub = hubDispatchers.get('hub-other-tenant')!;
    const readOnlyHub = hubDispatchers.get('hub-read-only')!;

    // Discovery + authenticated capability handshake: Edition is metadata, while
    // capability evidence comes from the separate canonical snapshot.
    const probes = await hub.nodeFederation.probeAllNodes({ forceRefresh: true, enabledOnly: true });
    assert.equal(probes.length, 3);
    for (const peer of peers) {
      const probe = probes.find((entry) => entry.node.id === peer.id);
      assert.ok(probe?.online, peer.id + ' should be online');
      assert.equal(probe.info?.edition_profile?.edition, peer.edition);
      assert.equal(isEditionProfile(probe.info?.edition_profile), true);
      assert.equal(probe.info?.capability_snapshot?.schemaVersion, 1);
      assert.equal(probe.info?.edition_profile?.features.federation, true);
      assert.equal(probe.info?.edition_profile?.features.sandbox, true);
      assert.equal(
        isEditionProfile({ ...probe.info!.edition_profile!, permission_tier: 'platform_admin' } as unknown),
        false,
        'edition declarations must not carry permission grants',
      );
      assert.equal(
        isEditionProfile({ ...probe.info!.edition_profile!, deploy_enabled: true } as unknown),
        false,
        'edition declarations must not carry deployment authorization',
      );
    }

    const taskViews = new Map<string, { runId: string; artifactName: string }>();
    for (const peer of peers) {
      const roleCatalog = await hub.nodeFederation.callRemoteMcpTool<{
        groups?: Array<{
          roles?: Array<{
            id?: string;
            name?: string;
            inference_binding?: { mode?: string; capability?: string | null };
            execution_policy?: { sandbox_profile?: string; tool_allowlist?: string[] };
          }>;
        }>;
      }>(peer.id, 'list_roles', {});
      const roles = (roleCatalog.groups ?? []).flatMap((group) => group.roles ?? []);
      const toolRunner = roles.find((role) => role.name === 'tool_runner' || role.id === 'general/tool_runner');
      assert.ok(toolRunner, peer.edition + ' must expose the core deterministic tool_runner Role');
      assert.ok(toolRunner.execution_policy?.sandbox_profile, 'Role policy must retain an explicit sandbox profile');
      assert.ok(toolRunner.execution_policy?.tool_allowlist?.includes('office_create_docx'));

      const sandboxBackedRole = roles.find((role) => role.id === 'coding/writer');
      assert.ok(sandboxBackedRole, peer.edition + ' must expose the shared Pi Worker sandbox-backed Role');
      assert.equal(sandboxBackedRole.execution_policy?.sandbox_profile, 'worktree_rw_no_net');

      const inferenceRole = roles.find((role) => role.id === 'copywriting/drafter');
      assert.ok(inferenceRole, peer.edition + ' should expose the shared Role policy catalog');
      if (peer.edition === 'lite') {
        assert.equal(inferenceRole.inference_binding?.mode, 'none');
        assert.equal(inferenceRole.inference_binding?.capability ?? null, null);
      } else {
        assert.notEqual(inferenceRole.inference_binding?.mode, 'none');
      }

      await assert.rejects(
        () => hub.nodeFederation.callRemoteMcpTool(peer.id, 'list_operation_runbooks', {}),
        /platform-scoped|platform operator principal/i,
      );

      const auditContext: Partial<TaskAuditContext> = {
        traceId: 'trace-mixed-' + peer.edition,
        correlationId: 'corr-mixed-' + peer.edition,
        initiator: 'web_api',
        initiatorId: 'mixed-edition-test-' + peer.edition,
        originNodeId: hub.nodeFederation.localNodeId,
        tenantId: peer.tenantId,
      };
      const impossibleInheritedRequirements: NodeCapabilityRequirementSetV1 = {
        schemaVersion: 1,
        hardRequirements: [{
          key: 'cpu.logical_cores',
          operator: 'greater_than_or_equal',
          value: 1_000_000,
          unit: 'cores',
          minimumEvidenceState: 'probed',
        }],
        softPreferences: [],
      };
      await assert.rejects(
        () => hub.dispatchTask({
          role: 'tool_runner',
          target_node: peer.id,
          task: 'Tenant-scoped bearer must not assert a federated parent capability envelope',
          wait_seconds: 0,
        }, {
          auditContext,
          inheritedCapabilityRequirements: impossibleInheritedRequirements,
        }),
        /federation_capability_envelope_invalid/i,
        peer.edition + ' peer must reject capability envelopes authenticated only by a tenant token',
      );

      const peerNode = hub.nodeFederation.getNode(peer.id);
      assert.ok(peerNode);
      const peerMasterToken = new GatewayAuthStore(path.join(tmpDir, peer.id, 'gateway.yaml'))
        .ensureInitialized().master_token;
      await hub.nodeFederation.saveNode({ ...peerNode, token: peerMasterToken });
      const peerDispatcher = dispatchers.find((candidate) => candidate.nodeFederation.localNodeId === peer.id);
      assert.ok(peerDispatcher, peer.edition + ' peer Dispatcher must be available for the sandbox spy');
      const sandboxProvider = peerDispatcher.platform.sandbox;
      const originalWrapCommand = sandboxProvider.wrapCommand.bind(sandboxProvider);
      let sandboxInvocations = 0;
      sandboxProvider.wrapCommand = async () => {
        sandboxInvocations += 1;
        throw new Error('Sandbox must not start when inherited hard requirements are unmet');
      };
      try {
        await assert.rejects(
          () => hub.dispatchTask({
            role: 'coding/writer',
            target_node: peer.id,
            task: 'This federated Pi Worker child must be rejected before sandbox startup',
            wait_seconds: 0,
          }, {
            auditContext,
            inheritedCapabilityRequirements: impossibleInheritedRequirements,
          }),
          /does not satisfy inherited hard capability requirements/i,
          peer.edition + ' peer must enforce the authenticated inherited hard requirement before Pi Worker sandbox startup',
        );
        assert.equal(sandboxInvocations, 0, peer.edition + ' peer must not invoke SandboxProvider.wrapCommand');
      } finally {
        sandboxProvider.wrapCommand = originalWrapCommand;
        await hub.nodeFederation.saveNode({ ...peerNode, token: peer.writerToken });
      }

      const filename = peer.edition + '-federation-artifact.docx';
      const taskView = await hub.dispatchTask({
        role: 'tool_runner',
        target_node: peer.id,
        task: 'Create a deterministic ' + peer.edition + ' federation artifact',
        inputs: {
          tool: 'office_create_docx',
          tool_args: {
            filename,
            title: peer.edition + ' Federation Evidence',
            sections: [{ heading: 'Edition', content: 'Peer edition: ' + peer.edition }],
          },
        },
        wait_seconds: 10,
      }, { auditContext });

      assert.equal(taskView.status, 'succeeded', peer.edition + ' dispatch should succeed');
      assert.equal(taskView.node_id, peer.id);
      assert.equal(taskView.audit_context?.tenantId, peer.tenantId);
      const artifact = taskView.artifacts.find((entry) => entry.name === filename);
      assert.ok(artifact, peer.edition + ' task should register its DOCX artifact');

      const artifactChunk = await hub.getArtifact(taskView.run_id, filename, 0, 128 * 1024, auditContext);
      assert.equal(artifactChunk.name, filename);
      assert.equal(artifactChunk.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      assert.ok(artifactChunk.returnedBytes > 0);
      assert.equal(artifactChunk.eof, true);
      taskViews.set(peer.id, { runId: taskView.run_id, artifactName: filename });
    }

    // A different Tenant cannot read any of the three edition peers' artifacts.
    for (const peer of peers) {
      const task = taskViews.get(peer.id)!;
      const otherTenantContext: Partial<TaskAuditContext> = {
        traceId: 'trace-cross-tenant-' + peer.edition,
        correlationId: 'corr-cross-tenant-' + peer.edition,
        initiator: 'web_api',
        initiatorId: 'other-tenant-test-' + peer.edition,
        originNodeId: otherHub.nodeFederation.localNodeId,
        tenantId: peer.otherTenantId,
      };
      await assert.rejects(() => otherHub.getArtifact(
        task.runId,
        task.artifactName,
        0,
        128 * 1024,
        otherTenantContext,
      ));
    }

    // Read-only Tenant credentials may inspect Roles but cannot dispatch work.
    for (const peer of peers) {
      const roles = await readOnlyHub.nodeFederation.callRemoteMcpTool(peer.id, 'list_roles', {});
      assert.ok(roles);
      await assert.rejects(
        () => readOnlyHub.nodeFederation.callRemoteMcpTool(peer.id, 'dispatch_task', {
          role: 'tool_runner',
          task: 'This write must be denied for a read-only principal',
        }),
        /dispatch_task|read.only|forbidden|not allowed/i,
      );
    }
  });

  it('keeps mac-m5 development-only and excluded from Hub deployment even when another macos_launchd node is deployable', async () => {
    const store = new DeploymentProfileStore(path.join(tmpDir, 'deployment-profiles.yaml'));
    const macDevNode = {
      id: 'mac-m5', title: 'mac-m5', enabled: true, url: 'http://127.0.0.1:8790',
      readonly_only: false, trust_zone: 'private_lan' as const, allow_private_http: true,
      priority: 10, tags: ['development'], timeout_seconds: 300,
    };
    const macCustomerNode = {
      id: 'mac-customer-prod', title: 'mac-customer-prod', enabled: true, url: 'http://127.0.0.1:8791',
      readonly_only: false, trust_zone: 'private_lan' as const, allow_private_http: true,
      priority: 10, tags: ['production'], timeout_seconds: 300,
    };
    const registeredNodes = [macDevNode, macCustomerNode];
    const macDevProfile: DeploymentProfileV1 = {
      schema_version: 1,
      node_id: 'mac-m5',
      owner: { scope: 'platform' },
      deploy_enabled: false,
      purpose: 'development',
      platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
      adapter: 'macos_launchd',
      channel: 'development',
      install: { service_name: 'not-configured', service_manager: 'launchd', install_root: '/not-configured' },
      secret_refs: [],
    };
    const macCustomerProfile: DeploymentProfileV1 = {
      schema_version: 1,
      node_id: 'mac-customer-prod',
      owner: { scope: 'platform' },
      deploy_enabled: true,
      purpose: 'production',
      platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
      adapter: 'macos_launchd',
      channel: 'stable',
      install: { service_name: 'com.kestreldock.serve', service_manager: 'launchd', install_root: '/opt/kestreldock' },
      secret_refs: [{ purpose: 'ssh_identity', provider: 'os_keychain', ref: 'keychain://kestreldock/mac-customer-prod/deploy' }],
    };

    await store.saveProfile(macDevProfile, registeredNodes);
    await store.saveProfile(macCustomerProfile, registeredNodes);

    const nowMs = Date.now();
    const freshConn = { online: true, checkedAt: new Date(nowMs).toISOString() };
    assert.deepEqual(
      evaluateRegisteredDeploymentEligibilityV1(store, 'mac-customer-prod', registeredNodes, {
        connection: freshConn,
        requester: { scope: 'platform' },
        nowMs,
      }),
      { eligible: true },
    );
    assert.deepEqual(
      evaluateRegisteredDeploymentEligibilityV1(store, 'mac-m5', registeredNodes, {
        connection: freshConn,
        requester: { scope: 'platform' },
        nowMs,
      }),
      { eligible: false, reasonCode: 'deployment_not_enabled' },
    );
  });
});
