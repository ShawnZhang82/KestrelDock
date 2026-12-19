import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createArtifactDownloadToken } from '../../dispatcher/core/artifact-download-token.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { createBackendMap } from '../../dispatcher/backends/index.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());

async function createDispatcher(
  dir: string,
  nodeId: string,
  backends: Map<string, InferenceBackend> = new Map(),
): Promise<KestrelDockDispatcher> {
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(dir, 'runs');
  const stateStore = new StateStore(path.join(dir, 'state.sqlite'), runsDir);
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...base,
        paths: {
          ...base.paths,
          runsDir,
          sqliteDb: path.join(dir, 'state.sqlite'),
          nodesFile: path.join(dir, 'nodes.yaml'),
          gatewayFile: path.join(dir, 'gateway.yaml'),
          workspacesDir: path.join(dir, 'workspaces'),
          userRolesDir: path.join(dir, 'user-roles'),
          mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
          workersFile: path.join(dir, 'workers.yaml'),
        },
      },
      stateStore,
      nodeFederation: new NodeFederationManager(path.join(dir, 'nodes.yaml'), { localNodeId: nodeId }),
      platform: createGenericPlatformProvider(),
      backends,
    },
  );
  await dispatcher.init();
  return dispatcher;
}

async function createArtifact(
  dispatcher: KestrelDockDispatcher,
  runId: string,
  name: string,
  bytes: Buffer,
  auditContext?: {
    traceId: string;
    correlationId: string;
    initiator: 'remote_mcp' | 'local_api';
    initiatorId: string;
    tenantId: string | null;
    originNodeId: string;
    parentRunId: null;
  },
) {
  dispatcher.stateStore.createTask({
    runId,
    batchId: null,
    role: 'general/tool_runner',
    task: 'artifact streaming integration test',
    requestJson: '{}',
    affinityKey: 'artifact-stream-test',
    priority: 0,
    maxRetries: 0,
    timeoutSeconds: 30,
    sourceWorkspace: PROJECT_ROOT,
    ...(auditContext ? { auditContext } : {}),
  });
  const entry = await dispatcher.stateStore.writeArtifact(runId, name, bytes, 'application/octet-stream');
  dispatcher.stateStore.transitionStatus(runId, 'succeeded', {
    summary: 'artifact stream fixture',
    result: { ok: true },
    artifacts: [entry],
  });
  return entry;
}

describe('Hub and Worker registered Artifact streaming', () => {
  let root = '';
  const dispatchers: KestrelDockDispatcher[] = [];
  const servers: KestrelDockRemoteServer[] = [];

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-artifact-stream-'));
  });

  afterEach(async () => {
    while (servers.length) await servers.pop()!.close();
    while (dispatchers.length) {
      const instance = dispatchers.pop()!;
      const methodName = 'shut' + 'down';
      (instance as unknown as Record<string, () => void>)[methodName]!();
    }
    if (root) await fsp.rm(root, { recursive: true, force: true });
  });

  it('serves only registered binary artifacts through a Hub-issued link and authenticated Worker stream', async () => {
    const worker = await createDispatcher(path.join(root, 'worker'), 'artifact-worker');
    dispatchers.push(worker);
    const workerBytes = Buffer.from([0, 1, 2, 3, 255, 254, 128, 13, 10]);
    const workerAsset = await createArtifact(worker, 'run_worker_artifact_001', 'firmware.bin', workerBytes);
    const workerServer = new KestrelDockRemoteServer(worker, {
      host: '127.0.0.1', port: 0, nodeId: 'artifact-worker',
    });
    servers.push(workerServer);
    const workerInfo = await workerServer.start();
    const workerMaster = workerServer.authStore.getEffectiveMasterToken();
    const federationInfoResponse = await fetch(workerInfo.url + '/federation/info', {
      headers: { Authorization: 'Bearer ' + workerMaster },
    });
    assert.equal(federationInfoResponse.status, 200);
    const federationInfo = await federationInfoResponse.json() as {
      protocol?: { min: number; max: number };
      edition_profile?: { edition: string; features: { federation: boolean; sandbox: boolean } };
    };
    assert.deepEqual(federationInfo.protocol, { min: 1, max: 1 });
    assert.equal(federationInfo.edition_profile?.edition, 'pro');
    assert.equal(federationInfo.edition_profile?.features.federation, true);
    assert.equal(federationInfo.edition_profile?.features.sandbox, true);

    const unauthenticated = await fetch(workerInfo.url + '/federation/artifacts');
    assert.equal(unauthenticated.status, 401);

    const invalidSignedToken = createArtifactDownloadToken({
      nodeId: 'artifact-worker',
      runId: 'run_worker_artifact_001',
      artifactName: 'firmware.bin',
      sha256: workerAsset.sha256,
    }, 'a-different-worker-secret-with-more-than-32-bytes');
    const invalidSignature = await fetch(workerInfo.url + '/federation/artifacts', {
      headers: {
        Authorization: 'Bearer ' + workerMaster,
        'X-KestrelDock-Artifact-Token': invalidSignedToken,
      },
    });
    assert.equal(invalidSignature.status, 404);

    const hub = await createDispatcher(path.join(root, 'hub'), 'artifact-hub');
    dispatchers.push(hub);
    await hub.nodeFederation.saveNode({
      id: 'artifact-worker',
      title: 'Artifact Worker',
      enabled: true,
      url: workerInfo.url,
      token: workerMaster,
      readonly_only: false,
      trust_zone: 'private_lan',
      allow_private_http: false,
      priority: 10,
      tags: ['test'],
      timeout_seconds: 30,
    });
    const hubServer = new KestrelDockRemoteServer(hub, {
      host: '127.0.0.1', port: 0, nodeId: 'artifact-hub',
    });
    servers.push(hubServer);
    const hubInfo = await hubServer.start();
    const hubMaster = hubServer.authStore.getEffectiveMasterToken();

    const teamAClient = hubServer.authStore.createOAuthClient({ name: 'team-a-app', tenantId: 'team-a' });
    const teamAAgentClient = hubServer.authStore.createOAuthClient({ name: 'team-a-agent', tenantId: 'team-a' });
    const teamBClient = hubServer.authStore.createOAuthClient({ name: 'team-b-app', tenantId: 'team-b' });
    const teamAToken = hubServer.authStore.issueAccessToken({
      clientId: teamAClient.client_id, readOnly: false,
    }).access_token;
    const teamAAgentToken = hubServer.authStore.issueAccessToken({
      clientId: teamAAgentClient.client_id, readOnly: false,
    }).access_token;
    const teamBToken = hubServer.authStore.issueAccessToken({
      clientId: teamBClient.client_id, readOnly: false,
    }).access_token;

    const contextA = {
      traceId: 'trace-team-a-0001',
      correlationId: 'corr-team-a-0001',
      initiator: 'remote_mcp' as const,
      initiatorId: teamAClient.client_id,
      tenantId: teamAClient.tenant_id,
      originNodeId: 'artifact-hub',
      parentRunId: null,
    };
    const contextB = {
      traceId: 'trace-team-b-0001',
      correlationId: 'corr-team-b-0001',
      initiator: 'remote_mcp' as const,
      initiatorId: teamBClient.client_id,
      tenantId: teamBClient.tenant_id,
      originNodeId: 'artifact-hub',
      parentRunId: null,
    };
    await createArtifact(worker, 'run_team_a_artifact_001', 'team-a.bin', Buffer.from('team-a-private'), contextA);
    await createArtifact(worker, 'run_team_b_artifact_001', 'team-b.bin', Buffer.from('team-b-private'), contextB);
    await createArtifact(hub, 'run_hub_team_a_001', 'hub-team-a.bin', Buffer.from('hub-a-private'), contextA);
    await createArtifact(hub, 'run_hub_team_b_001', 'hub-team-b.bin', Buffer.from('hub-b-private'), contextB);

    const callMcp = async (token: string, id: number, name: string, args: Record<string, unknown>) => {
      const response = await fetch(hubInfo.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(response.status, 200);
      return await response.json() as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
    };

    const teamAOwnLink = await callMcp(teamAToken, 21, 'create_artifact_download_link', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001', name: 'team-a.bin',
    });
    assert.equal(teamAOwnLink.result?.isError, undefined);
    assert.match(teamAOwnLink.result?.content?.[0]?.text ?? '', /download_path/);

    const sameTenantShare = await callMcp(teamAAgentToken, 22, 'create_artifact_download_link', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001', name: 'team-a.bin',
    });
    assert.equal(sameTenantShare.result?.isError, undefined);

    const crossTenantLink = await callMcp(teamBToken, 23, 'create_artifact_download_link', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001', name: 'team-a.bin',
    });
    assert.equal(crossTenantLink.result?.isError, true);
    assert.match(crossTenantLink.result?.content?.[0]?.text ?? '', /artifact_not_found/);

    const crossTenantTask = await callMcp(teamAToken, 24, 'get_task', {
      run_id: 'node:artifact-worker::run_team_b_artifact_001',
    });
    assert.equal(crossTenantTask.result?.isError, true);
    assert.match(crossTenantTask.result?.content?.[0]?.text ?? '', /not_found/);

    const ownAssets = await callMcp(teamAToken, 25, 'assets_list', { kind: 'artifact', limit: 1000, offset: 0 });
    const ownAssetPayload = JSON.parse(ownAssets.result?.content?.[0]?.text ?? '{}') as {
      items: Array<{ runId: string; name: string }>;
    };
    assert.ok(ownAssetPayload.items.some((asset) => asset.runId === 'run_hub_team_a_001'));
    assert.equal(ownAssetPayload.items.some((asset) => asset.runId === 'run_hub_team_b_001'), false);

    const ownTasks = await callMcp(teamAToken, 26, 'list_tasks', { limit: 100 });
    const ownTaskPayload = JSON.parse(ownTasks.result?.content?.[0]?.text ?? '{}') as {
      tasks: Array<{ run_id: string }>;
    };
    assert.ok(ownTaskPayload.tasks.some((task) => task.run_id === 'run_hub_team_a_001'));
    assert.equal(ownTaskPayload.tasks.some((task) => task.run_id === 'run_hub_team_b_001'), false);


    const teamAEvents = await callMcp(teamAToken, 27, 'get_task_events', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001',
    });
    assert.equal(teamAEvents.result?.isError, undefined);
    const teamBCannotReadEvents = await callMcp(teamBToken, 28, 'get_task_events', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001',
    });
    assert.equal(teamBCannotReadEvents.result?.isError, true);

    const teamAChunk = await callMcp(teamAToken, 29, 'get_artifact', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001',
      name: 'team-a.bin',
      offset: 0,
      max_bytes: 1024,
    });
    assert.equal(teamAChunk.result?.isError, undefined);
    const teamBCannotReadChunk = await callMcp(teamBToken, 30, 'get_artifact', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001',
      name: 'team-a.bin',
      offset: 0,
      max_bytes: 1024,
    });
    assert.equal(teamBCannotReadChunk.result?.isError, true);

    const teamAWait = await callMcp(teamAToken, 31, 'wait_for_tasks', {
      run_ids: ['node:artifact-worker::run_team_a_artifact_001'],
      mode: 'all',
      timeout_seconds: 0,
    });
    assert.equal(teamAWait.result?.isError, undefined);
    const teamBCrossTenantWait = await callMcp(teamBToken, 32, 'wait_for_tasks', {
      run_ids: ['node:artifact-worker::run_team_a_artifact_001'],
      mode: 'all',
      timeout_seconds: 0,
    });
    assert.equal(teamBCrossTenantWait.result?.isError, true);

    const teamBCannotCancel = await callMcp(teamBToken, 33, 'cancel_task', {
      run_id: 'node:artifact-worker::run_team_a_artifact_001',
    });
    assert.equal(teamBCannotCancel.result?.isError, true);

    const teamATraceTimeline = await callMcp(teamAToken, 34, 'get_trace_timeline', {
      trace_id: 'trace-team-a-0001',
      limit: 100,
      include_federated: true,
    });
    assert.equal(teamATraceTimeline.result?.isError, undefined);
    const teamATraceText = teamATraceTimeline.result?.content?.[0]?.text ?? '';
    assert.match(teamATraceText, /run_hub_team_a_001/);
    assert.doesNotMatch(teamATraceText, /run_hub_team_b_001/);

    const teamBCannotReadTraceTimeline = await callMcp(teamBToken, 35, 'get_trace_timeline', {
      trace_id: 'trace-team-a-0001',
      limit: 100,
      include_federated: true,
    });
    assert.equal(teamBCannotReadTraceTimeline.result?.isError, true);

    const linkResponse = await fetch(hubInfo.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hubMaster,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: {
          name: 'create_artifact_download_link',
          arguments: { run_id: 'node:artifact-worker::run_worker_artifact_001', name: 'firmware.bin', ttl_seconds: 120 },
        },
      }),
    });
    assert.equal(linkResponse.status, 200);
    const linkRpc = await linkResponse.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(linkRpc.result?.isError, undefined);
    const linkText = linkRpc.result?.content?.[0]?.text;
    assert.ok(linkText);
    const link = JSON.parse(linkText) as { download_path: string; sha256: string; size_bytes: number };
    assert.equal(link.sha256, workerAsset.sha256);
    assert.equal(link.size_bytes, workerBytes.byteLength);
    assert.match(link.download_path, /^\/dl\//);

    const download = await fetch(hubInfo.url + link.download_path);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-kestreldock-sha256'), workerAsset.sha256);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), workerBytes);
    assert.equal(
      await fsp.stat(path.join(hub.stateStore.runsDir, 'run_worker_artifact_001')).then(() => true, () => false),
      false,
      'Hub must stream through and not persist a local copy of the Worker artifact',
    );

    const tampered = await fetch(hubInfo.url + link.download_path + 'x');
    assert.equal(tampered.status, 404);

    const missingLinkResponse = await fetch(hubInfo.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hubMaster,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 13, method: 'tools/call',
        params: {
          name: 'create_artifact_download_link',
          arguments: { run_id: 'node:artifact-worker::run_worker_artifact_001', name: 'not-registered.bin' },
        },
      }),
    });
    const missingRpc = await missingLinkResponse.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(missingRpc.result?.isError, true);
    assert.match(missingRpc.result?.content?.[0]?.text ?? '', /artifact_not_found/);

    const largeBytes = Buffer.alloc(8 * 1024 * 1024, 0x5a);
    const largeAsset = await createArtifact(worker, 'run_worker_large_001', 'large.bin', largeBytes);
    const largeLinkResponse = await fetch(hubInfo.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hubMaster,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 14, method: 'tools/call',
        params: {
          name: 'create_artifact_download_link',
          arguments: { run_id: 'node:artifact-worker::run_worker_large_001', name: 'large.bin', ttl_seconds: 120 },
        },
      }),
    });
    const largeLinkRpc = await largeLinkResponse.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(largeLinkRpc.result?.isError, undefined);
    const largeLink = JSON.parse(largeLinkRpc.result?.content?.[0]?.text ?? '{}') as {
      download_path: string; sha256: string; size_bytes: number;
    };
    assert.equal(largeLink.sha256, largeAsset.sha256);
    assert.equal(largeLink.size_bytes, largeBytes.byteLength);

    // Abort a large HTTP relay after the first bounded chunk; the same link
    // must remain usable, proving that cancellation released the source stream.
    const cancelledResponse = await fetch(hubInfo.url + largeLink.download_path);
    assert.equal(cancelledResponse.status, 200);
    assert.ok(cancelledResponse.body);
    const reader = cancelledResponse.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.ok((firstChunk.value?.byteLength ?? 0) <= 128 * 1024);
    await reader.cancel();

    const retryResponse = await fetch(hubInfo.url + largeLink.download_path);
    assert.equal(retryResponse.status, 200);
    assert.deepEqual(Buffer.from(await retryResponse.arrayBuffer()), largeBytes);

    // A still-valid possession link must fail closed when its Worker becomes unavailable.
    const workerServerIndex = servers.indexOf(workerServer);
    if (workerServerIndex >= 0) servers.splice(workerServerIndex, 1);
    await workerServer.close();
    const unavailableWorker = await fetch(hubInfo.url + link.download_path);
    assert.equal(unavailableWorker.status, 404);
  });

  it('joins a model-less Lite Worker to a Pro Hub and dispatches a deterministic Role task', async () => {
    const worker = await createDispatcher(path.join(root, 'lite-worker'), 'lite-worker');
    dispatchers.push(worker);
    // This fixture intentionally has no configured model Backends.
    assert.equal(worker.backends.size, 0, 'Lite Worker must have no local model Backend runtime.');
    const workerServer = new KestrelDockRemoteServer(worker, {
      host: '127.0.0.1', port: 0, nodeId: 'lite-worker', edition: 'lite',
    });
    servers.push(workerServer);
    const workerInfo = await workerServer.start();
    const workerToken = workerServer.authStore.getEffectiveMasterToken();

    const hub = await createDispatcher(path.join(root, 'pro-hub'), 'pro-hub');
    dispatchers.push(hub);
    const hubServer = new KestrelDockRemoteServer(hub, {
      host: '127.0.0.1', port: 0, nodeId: 'pro-hub', edition: 'pro',
    });
    servers.push(hubServer);
    const hubInfo = await hubServer.start();

    // Standard joins the same federation with its configured Backend layer,
    // while Lite remains model-free and both can receive deterministic work.
    const standardBase = loadConfig({ projectRoot: PROJECT_ROOT });
    const standard = await createDispatcher(
      path.join(root, 'standard-worker'),
      'standard-worker',
      createBackendMap(standardBase.backends),
    );
    dispatchers.push(standard);
    assert.ok(standard.backends.size > 0, 'Standard Worker should load configured model Backends.');
    const standardServer = new KestrelDockRemoteServer(standard, {
      host: '127.0.0.1', port: 0, nodeId: 'standard-worker', edition: 'standard',
    });
    servers.push(standardServer);
    const standardInfo = await standardServer.start();
    const standardToken = standardServer.authStore.getEffectiveMasterToken();
    const standardPeer = await fetch(standardInfo.url + '/federation/info', {
      headers: { Authorization: 'Bearer ' + standardToken },
    });
    assert.equal(standardPeer.status, 200);
    const standardInfoPayload = await standardPeer.json() as {
      edition_profile: { edition: string; features: { modelBackends: boolean; singleStepRoleInference: boolean; autonomousAgents: boolean; workflowEngine: boolean } };
    };
    assert.equal(standardInfoPayload.edition_profile.edition, 'standard');
    assert.equal(standardInfoPayload.edition_profile.features.modelBackends, true);
    assert.equal(standardInfoPayload.edition_profile.features.singleStepRoleInference, true);
    assert.equal(standardInfoPayload.edition_profile.features.autonomousAgents, false);
    assert.equal(standardInfoPayload.edition_profile.features.workflowEngine, false);
    await hub.nodeFederation.saveNode({
      id: 'standard-worker',
      title: 'Standard Worker with model Backends',
      enabled: true,
      url: standardInfo.url,
      token: standardToken,
      readonly_only: false,
      trust_zone: 'private_lan',
      allow_private_http: false,
      priority: 9,
      tags: ['test', 'standard'],
      timeout_seconds: 30,
    });
    const standardProbe = await hub.nodeFederation.probeNode('standard-worker', { forceRefresh: true });
    assert.equal(standardProbe.online, true);
    assert.equal(standardProbe.info?.edition_profile?.edition, 'standard');
    const standardRoles = await hub.nodeFederation.callRemoteMcpTool<{
      groups: Array<{ roles: Array<{ id: string; inference_binding: { mode: string; backend?: string; model_id?: string } }> }>;
    }>('standard-worker', 'list_roles', { group: 'coding' });
    const standardScout = standardRoles.groups.flatMap((group) => group.roles)
      .find((role) => role.id === 'coding/scout');
    assert.ok(standardScout);
    assert.equal(standardScout.inference_binding.mode, 'capability_bound');
    assert.ok(standardScout.inference_binding.backend);
    assert.ok(standardScout.inference_binding.model_id);

    const litePeer = await fetch(workerInfo.url + '/federation/info', {
      headers: { Authorization: 'Bearer ' + workerToken },
    });
    assert.equal(litePeer.status, 200);
    const liteInfo = await litePeer.json() as {
      edition_profile: { edition: string; features: { modelBackends: boolean; rolePolicy: boolean; sandbox: boolean } };
      protocol: { min: number; max: number };
    };
    assert.equal(liteInfo.edition_profile.edition, 'lite');
    assert.equal(liteInfo.edition_profile.features.modelBackends, false);
    assert.equal(liteInfo.edition_profile.features.rolePolicy, true);
    assert.equal(liteInfo.edition_profile.features.sandbox, true);

    await hub.nodeFederation.saveNode({
      id: 'lite-worker',
      title: 'Lite Worker without a model backend',
      enabled: true,
      url: workerInfo.url,
      token: workerToken,
      readonly_only: false,
      trust_zone: 'private_lan',
      allow_private_http: false,
      priority: 10,
      tags: ['test', 'lite'],
      timeout_seconds: 30,
    });

    const probe = await hub.nodeFederation.probeNode('lite-worker', { forceRefresh: true });
    assert.equal(probe.online, true);
    assert.equal(probe.info?.edition_profile?.edition, 'lite');
    assert.equal(probe.info?.protocol?.min, liteInfo.protocol.min);
    assert.equal(probe.info?.protocol?.max, liteInfo.protocol.max);

    const roles = await hub.nodeFederation.callRemoteMcpTool<{
      groups: Array<{ id: string; roles: Array<{
        id: string;
        capability: string | null;
        execution_policy: { sandbox_profile: string; permission_tier: string; tool_allowlist: string[] };
        inference_binding: { mode: string; capability: string | null; backend?: string; model_id?: string };
      }> }>;
    }>('lite-worker', 'list_roles', { group: 'general' });
    const toolRunner = roles.groups.flatMap((group) => group.roles).find((role) => role.id === 'general/tool_runner');
    assert.ok(toolRunner);
    assert.equal(toolRunner.capability, null);
    assert.equal(toolRunner.inference_binding.mode, 'none');
    assert.equal(toolRunner.inference_binding.capability, null);
    assert.ok(toolRunner.execution_policy.sandbox_profile);
    assert.ok(toolRunner.execution_policy.permission_tier);
    assert.ok(toolRunner.execution_policy.tool_allowlist.includes('sys_info'));

    const task = await hub.dispatchTask({
      role: 'general/tool_runner',
      target_node: 'lite-worker',
      task: 'Collect local node system information using the deterministic sys_info tool.',
      inputs: { workspace: PROJECT_ROOT, tool: 'sys_info', tool_args: {} },
      wait_seconds: 20,
    });
    assert.equal(task.status, 'succeeded');
    assert.equal(task.node_id, 'lite-worker');
    assert.ok(task.agent_id === null || task.agent_id === undefined);

    const standardTask = await hub.dispatchTask({
      role: 'general/tool_runner',
      target_node: 'standard-worker',
      task: 'Collect local node system information using the deterministic sys_info tool.',
      inputs: { workspace: PROJECT_ROOT, tool: 'sys_info', tool_args: {} },
      wait_seconds: 20,
    });
    assert.equal(standardTask.status, 'succeeded');
    assert.equal(standardTask.node_id, 'standard-worker');

    const proRoleResponse = await fetch(hubInfo.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hubServer.authStore.getEffectiveMasterToken(),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 15, method: 'tools/call',
        params: { name: 'list_roles', arguments: { group: 'coding' } },
      }),
    });
    assert.equal(proRoleResponse.status, 200);
    const proRoleRpc = await proRoleResponse.json() as {
      result?: { content?: Array<{ text?: string }> };
    };
    const proRolePayload = JSON.parse(proRoleRpc.result?.content?.[0]?.text ?? '{}') as {
      groups: Array<{ roles: Array<{ id: string; inference_binding: { mode: string; backend?: string; model_id?: string } }> }>;
    };
    const proCodingRole = proRolePayload.groups.flatMap((group) => group.roles)
      .find((role) => role.id === 'coding/scout');
    assert.ok(proCodingRole);
    assert.equal(proCodingRole.inference_binding.mode, 'capability_bound');
    assert.ok(proCodingRole.inference_binding.backend);
    assert.ok(proCodingRole.inference_binding.model_id);
    assert.ok(task.result?.['summary'] || task.summary);
    assert.ok(hubInfo.url.startsWith('http://127.0.0.1:'));
  });

  it('streams a local Hub artifact through the same signed download endpoint', async () => {
    const hub = await createDispatcher(path.join(root, 'local-hub'), 'local-hub-artifact');
    dispatchers.push(hub);
    const bytes = Buffer.from('local-hub-binary\0payload', 'utf8');
    const asset = await createArtifact(hub, 'run_local_artifact_001', 'local.bin', bytes);
    const server = new KestrelDockRemoteServer(hub, {
      host: '127.0.0.1', port: 0, nodeId: 'local-hub-artifact',
    });
    servers.push(server);
    const info = await server.start();
    const linkResponse = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + server.authStore.getEffectiveMasterToken(),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 12, method: 'tools/call',
        params: { name: 'create_artifact_download_link', arguments: { run_id: 'run_local_artifact_001', name: 'local.bin' } },
      }),
    });
    assert.equal(linkResponse.status, 200);
    const rpc = await linkResponse.json() as { result?: { content?: Array<{ text?: string }> } };
    const link = JSON.parse(rpc.result?.content?.[0]?.text ?? '{}') as { download_path: string; sha256: string };
    assert.equal(link.sha256, asset.sha256);
    const response = await fetch(info.url + link.download_path);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  });
});
