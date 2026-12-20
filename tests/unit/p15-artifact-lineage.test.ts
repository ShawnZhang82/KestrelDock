import test from 'node:test';
import assert from 'node:assert/strict';
import { ArtifactLineageCatalog } from '../../dispatcher/pro/index.js';

const SHA_IN = '1'.repeat(64);
const SHA_MID = '2'.repeat(64);
const SHA_OUT = '3'.repeat(64);

test('ArtifactLineageCatalog traces end-to-end provenance and enforces cross-node security, checksum, tenant, and retention policies', () => {
  const catalog = new ArtifactLineageCatalog();

  catalog.registerArtifact({
    artifactId: 'art_input_1',
    role: 'input',
    uri: 'kdk://artifacts/input.csv',
    sha256: SHA_IN,
    sizeBytes: 2048,
    mimeType: 'text/csv',
    producer: { nodeId: 'kdk-hub', workerToolName: 'ingest', workerToolVersion: '1.0.0' },
    workflowId: 'wf_analytics',
    runId: 'wfrun_10',
    stageId: 'ingest',
    version: 1,
    retentionClass: 'standard',
    tenantId: 'tenant_alpha',
    workspaceId: 'ws_1',
    dataPolicy: 'local_only',
    trustZone: 'private_lan',
    parentArtifactIds: [],
    validationEvidenceIds: ['ev_ingest_ok'],
    createdAt: '2026-12-10T00:00:00.000Z',
  });

  catalog.registerArtifact({
    artifactId: 'art_mid_1',
    role: 'intermediate',
    uri: 'kdk://artifacts/summary.json',
    sha256: SHA_MID,
    sizeBytes: 1024,
    mimeType: 'application/json',
    producer: { nodeId: 'mac-m5', agentId: 'data-analysis/analyst', agentVersion: '2.1.0' },
    workflowId: 'wf_analytics',
    runId: 'wfrun_10',
    stageId: 'analyze',
    version: 1,
    retentionClass: 'ephemeral',
    tenantId: 'tenant_alpha',
    workspaceId: 'ws_1',
    dataPolicy: 'local_only',
    trustZone: 'private_lan',
    parentArtifactIds: ['art_input_1'],
    validationEvidenceIds: ['ev_analyze_ok'],
    createdAt: '2026-12-10T00:01:00.000Z',
  });

  catalog.registerArtifact({
    artifactId: 'art_final_1',
    role: 'deliverable',
    uri: 'kdk://artifacts/final-report.pdf',
    sha256: SHA_OUT,
    sizeBytes: 8192,
    mimeType: 'application/pdf',
    producer: { nodeId: 'mac-m5', agentId: 'office/doc_assistant', agentVersion: '1.4.0' },
    workflowId: 'wf_analytics',
    runId: 'wfrun_10',
    stageId: 'deliver',
    version: 1,
    retentionClass: 'compliance',
    tenantId: 'tenant_alpha',
    workspaceId: 'ws_1',
    dataPolicy: 'local_only',
    trustZone: 'private_lan',
    parentArtifactIds: ['art_mid_1'],
    validationEvidenceIds: ['ev_deliver_ok'],
    createdAt: '2026-12-10T00:02:00.000Z',
  });

  // 1. Full lineage trace from input -> intermediate -> deliverable
  const trace = catalog.traceArtifactLineage('art_final_1');
  assert.deepEqual(trace.rootInputArtifactIds, ['art_input_1']);
  assert.deepEqual(
    trace.orderedChain.map((a) => a.artifactId),
    ['art_input_1', 'art_mid_1', 'art_final_1'],
  );
  assert.deepEqual(trace.producingNodes, ['kdk-hub', 'mac-m5']);
  assert.ok(trace.producerVersions.includes('data-analysis/analyst@2.1.0'));
  assert.deepEqual(trace.validationEvidenceIds, ['ev_ingest_ok', 'ev_analyze_ok', 'ev_deliver_ok']);

  // 2. Authorized cross-node handoff within private_lan with matching checksum -> allowed
  const okTransfer = catalog.authorizeArtifactTransfer({
    artifactId: 'art_mid_1',
    consumerNodeId: 'kdk-hub',
    consumerTrustZone: 'private_lan',
    consumerTenantId: 'tenant_alpha',
    consumerWorkspaceId: 'ws_1',
    consumerAuthorized: true,
    expectedSha256: SHA_MID,
  });
  assert.equal(okTransfer.allowed, true);
  assert.equal(okTransfer.crossNode, true);
  assert.equal(okTransfer.handoffRef?.sha256, SHA_MID);

  // 3. Cross-tenant transfer -> blocked
  const crossTenant = catalog.authorizeArtifactTransfer({
    artifactId: 'art_mid_1',
    consumerNodeId: 'kdk-hub',
    consumerTrustZone: 'private_lan',
    consumerTenantId: 'tenant_beta',
    consumerWorkspaceId: 'ws_1',
    consumerAuthorized: true,
  });
  assert.equal(crossTenant.allowed, false);
  assert.equal(crossTenant.reasonCode, 'tenant_isolation_violation');

  // 4. local_only artifact to public_cloud -> blocked
  const cloudBlocked = catalog.authorizeArtifactTransfer({
    artifactId: 'art_mid_1',
    consumerNodeId: 'tokyo-vps',
    consumerTrustZone: 'public_cloud',
    consumerTenantId: 'tenant_alpha',
    consumerWorkspaceId: 'ws_1',
    consumerAuthorized: true,
  });
  assert.equal(cloudBlocked.allowed, false);
  assert.equal(cloudBlocked.reasonCode, 'local_only_cloud_transfer_blocked');

  // 5. Checksum mismatch -> blocked
  const badHash = catalog.authorizeArtifactTransfer({
    artifactId: 'art_mid_1',
    consumerNodeId: 'kdk-hub',
    consumerTrustZone: 'private_lan',
    consumerTenantId: 'tenant_alpha',
    consumerWorkspaceId: 'ws_1',
    consumerAuthorized: true,
    expectedSha256: 'f'.repeat(64),
  });
  assert.equal(badHash.allowed, false);
  assert.equal(badHash.reasonCode, 'artifact_checksum_mismatch');

  // 6. Retention eligibility: ephemeral expires under approved P13 policy, compliance is protected
  const policy = {
    approvedPolicyId: 'p13_retention_default',
    ttlMsByClass: {
      ephemeral: 24 * 3600_000,
      standard: 7 * 24 * 3600_000,
      deliverable: 30 * 24 * 3600_000,
      compliance: 365 * 24 * 3600_000,
    },
  };
  const nowMs = Date.parse('2026-12-19T00:00:00.000Z');
  assert.equal(catalog.evaluateRetentionEligibility('art_mid_1', policy, nowMs).eligibleForCleanup, true);
  assert.equal(catalog.evaluateRetentionEligibility('art_final_1', policy, nowMs).eligibleForCleanup, false);
  assert.equal(
    catalog.evaluateRetentionEligibility('art_final_1', policy, nowMs).reasonCode,
    'compliance_retention_protected',
  );
});
