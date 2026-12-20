import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeploymentProfileStore, type DeploymentProfileV1 } from '../../dispatcher/core/deployment-profile.js';
import {
  prepareAuthorizedDeploymentTargets,
  runOpsDeployPreflight,
  runOpsDeployRelease,
  runOpsNodeHealth,
  runOpsNodeMigration,
  type OpsDeploymentAuthorization,
} from '../../dispatcher/adapters/ops-deployment-tools.js';
import type { DeploymentTransportOperation, DeploymentTransportProvider, DeploymentTransportResult } from '../../dispatcher/core/deployment-transport.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';

const commit = 'a'.repeat(40);
const nodeBase: ComputeNodeConfig = {
  id: 'test-node', title: 'test-node', enabled: true, url: 'http://127.0.0.1:8790',
  readonly_only: false, trust_zone: 'private_lan', allow_private_http: true,
  priority: 10, tags: ['test'], timeout_seconds: 30,
  deployment_transport: { provider: 'ssh', host: 'deploy.example.test', port: 2222, username: 'deployer' },
};
const profile: DeploymentProfileV1 = {
  schema_version: 1, node_id: 'test-node', owner: { scope: 'platform' }, deploy_enabled: true,
  purpose: 'test', platform: { os: 'linux', architecture: 'x64', runtime: 'node' },
  adapter: 'linux_systemd', channel: 'stable',
  install: { service_name: 'kestreldock', service_manager: 'systemd', install_root: '/opt/kestreldock' },
  secret_refs: [
    { purpose: 'ssh_host_key', provider: 'vault', ref: 'vault://test/host-key' },
    { purpose: 'ssh_identity', provider: 'vault', ref: 'vault://test/identity' },
  ],
};

class FakeProvider implements DeploymentTransportProvider {
  readonly provider = 'ssh' as const;
  readonly calls: Array<{ bindingHost: string; operation: DeploymentTransportOperation }> = [];
  constructor(private readonly respond: (operation: DeploymentTransportOperation) => DeploymentTransportResult = (operation) => operation.kind === 'health_check' ? ({ accepted: true, release_id: operation.release_id, evidence: { health: 'healthy', observed_commit: commit } }) : ({ accepted: true, release_id: operation.release_id })) {}
  async execute(binding: Parameters<DeploymentTransportProvider['execute']>[0], _profile: Parameters<DeploymentTransportProvider['execute']>[1], operation: DeploymentTransportOperation): Promise<DeploymentTransportResult> {
    this.calls.push({ bindingHost: binding.provider === 'ssh' ? binding.host : 'agent', operation });
    return this.respond(operation);
  }
}

function fixture(options: { node?: ComputeNodeConfig; requester?: OpsDeploymentAuthorization['requester']; provider?: FakeProvider | null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-deployment-runtime-'));
  const repo = path.join(root, 'repo');
  const artifactRelative = 'artifacts/deploy/kestreldock-v1.2.3-linux-x64.tar.gz';
  const artifactPath = path.join(repo, artifactRelative);
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'kestreldock' }));
  const artifactBytes = Buffer.from('fake immutable release artifact');
  fs.writeFileSync(artifactPath, artifactBytes);
  fs.writeFileSync(artifactPath + '.manifest.json', JSON.stringify({
    schemaVersion: 1, package: 'kestreldock', version: '1.2.3', gitCommit: commit,
    dirty: false, dirtyPaths: [], deployable: true,
    target: { platform: 'linux', arch: 'x64' },
    sha256: createHash('sha256').update(artifactBytes).digest('hex'),
  }));
  const node = options.node ?? nodeBase;
  const store = new DeploymentProfileStore(path.join(root, 'profiles.yaml'));
  const provider = options.provider === null ? null : (options.provider ?? new FakeProvider());
  let probes = 0;
  const authorization: OpsDeploymentAuthorization = {
    profileStorePath: store.filePath,
    requester: options.requester ?? { scope: 'platform' },
    listNodes: () => [node],
    probeNode: async () => { probes += 1; return { online: true, checkedAt: new Date().toISOString() }; },
    providers: provider ? [provider] : [],
  };
  const state = { writeArtifact: async () => ({}) } as unknown as StateStore;
  return { root, repo, artifactRelative, node, store, provider, authorization, state, get probes() { return probes; } };
}

async function saveProfile(f: ReturnType<typeof fixture>, value: DeploymentProfileV1 = profile) {
  await f.store.saveProfile(value, [f.node]);
}

test('owner/tenant gate runs before registry binding is read or provider is selected', async () => {
  let bindingReads = 0;
  const node = { ...nodeBase } as ComputeNodeConfig;
  Object.defineProperty(node, 'deployment_transport', { get() { bindingReads += 1; return nodeBase.deployment_transport; } });
  const f = fixture({ node, requester: { scope: 'tenant', tenant_id: 'tenant-a' } });
  try {
    await saveProfile(f);
    await assert.rejects(prepareAuthorizedDeploymentTargets(['test-node'], f.authorization), /owner_scope_mismatch/);
    assert.equal(f.probes, 0);
    assert.equal(bindingReads, 0);
    assert.equal(f.provider?.calls.length, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('missing registry binding and missing provider fail closed after authorization', async () => {
  const noBinding = { ...nodeBase, deployment_transport: undefined } as ComputeNodeConfig;
  const f1 = fixture({ node: noBinding });
  try {
    await saveProfile(f1);
    await assert.rejects(prepareAuthorizedDeploymentTargets(['test-node'], f1.authorization), /provider_unavailable/);
    assert.equal(f1.probes, 1);
  } finally { fs.rmSync(f1.root, { recursive: true, force: true }); }
  const f2 = fixture({ provider: null });
  try {
    await saveProfile(f2);
    await assert.rejects(prepareAuthorizedDeploymentTargets(['test-node'], f2.authorization), /provider_unavailable/);
    assert.equal(f2.probes, 1);
  } finally { fs.rmSync(f2.root, { recursive: true, force: true }); }
});

test('preflight uses only the Hub registry endpoint and ignores caller-supplied endpoint fields', async () => {
  const f = fixture();
  try {
    await saveProfile(f);
    const result = await runOpsDeployPreflight(f.repo, 'preflight', f.state, {
      artifact: f.artifactRelative, node_ids: ['test-node'], host: 'attacker.invalid',
      endpoint: 'ssh://attacker.invalid', scp_target: 'root@attacker.invalid:/tmp/payload',
    }, undefined, f.authorization);
    assert.equal(result.ok, true);
    assert.equal(f.provider?.calls.length, 1);
    assert.equal(f.provider?.calls[0]?.operation.kind, 'preflight');
    assert.equal(f.provider?.calls[0]?.bindingHost, 'deploy.example.test');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('release lifecycle executes stage, activate, health in order and requires exact healthy commit evidence', async () => {
  const f = fixture();
  try {
    await saveProfile(f);
    const result = await runOpsDeployRelease(f.repo, 'release', f.state, {
      artifact: f.artifactRelative, node_ids: ['test-node'], confirmation: 'DEPLOY 1.2.3 TO test-node',
    }, undefined, f.authorization);
    assert.equal(result.ok, true);
    assert.deepEqual(f.provider?.calls.map((call) => call.operation.kind), ['stage_release', 'activate_release', 'health_check']);
    assert.equal(f.provider?.calls[0]?.operation.kind === 'stage_release' ? f.provider.calls[0].operation.artifact_ref.startsWith('file:') : false, true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('release lifecycle rolls back after stage rejection, activation rejection, or unhealthy health evidence', async () => {
  for (const failure of ['stage_release', 'activate_release', 'health_unhealthy'] as const) {
    const provider = new FakeProvider((operation) => {
      if (failure === 'health_unhealthy' && operation.kind === 'health_check') return { accepted: true, release_id: operation.release_id, evidence: { health: 'unhealthy', observed_commit: commit } };
      if (operation.kind === failure) return { accepted: false, release_id: operation.release_id };
      return { accepted: true, release_id: operation.release_id };
    });
    const f = fixture({ provider });
    try {
      await saveProfile(f);
      await assert.rejects(runOpsDeployRelease(f.repo, 'release', f.state, {
        artifact: f.artifactRelative, node_ids: ['test-node'], confirmation: 'DEPLOY 1.2.3 TO test-node',
      }, undefined, f.authorization), /Deployment lifecycle failed/);
      assert.equal(provider.calls.at(-1)?.operation.kind, 'rollback');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('legacy node migration is disabled and performs no remote transport operation', async () => {
  const f = fixture();
  try {
    await assert.rejects(runOpsNodeMigration(f.repo, 'migration', f.state, { node_id: 'test-node', mode: 'plan' }, undefined, f.authorization), /migration is disabled/);
    assert.equal(f.provider?.calls.length, 0);
    assert.equal(f.probes, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('ops_node_health probes registered nodes and reports online status without shell execution', async () => {
  const f = fixture();
  try {
    const res = await runOpsNodeHealth(f.repo, 'health-check', f.state, {}, undefined, f.authorization);
    assert.equal(res.ok, true);
    assert.equal(f.probes, 1);
    assert.equal((res.stats as { online_count?: number }).online_count, 1);
    assert.equal((res.stats as { total_count?: number }).total_count, 1);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
