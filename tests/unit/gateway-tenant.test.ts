import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';

test('OAuth clients default to private tenants and may explicitly share a tenant', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-gateway-tenant-'));
  try {
    const store = new GatewayAuthStore(path.join(dir, 'gateway.yaml'));
    const privateClient = store.createOAuthClient({ name: 'private-client' });
    assert.equal(privateClient.tenant_id, 'tenant:' + privateClient.client_id);

    const teamClientA = store.createOAuthClient({ name: 'team-a-app', tenantId: 'team-a' });
    const teamClientB = store.createOAuthClient({ name: 'team-a-agent', tenantId: 'team-a' });
    assert.equal(teamClientA.tenant_id, 'tenant:team-a');
    assert.equal(teamClientB.tenant_id, 'tenant:team-a');

    const verified = store.verifyOAuthClient(teamClientA.client_id, teamClientA.client_secret);
    assert.equal(verified.valid, true);
    assert.equal(verified.tenantId, 'tenant:team-a');

    const aToken = store.issueAccessToken({ clientId: teamClientA.client_id, readOnly: false });
    const aClaims = store.verifyBearerToken(aToken.access_token);
    assert.equal(aClaims.valid, true);
    assert.equal(aClaims.tenantId, 'tenant:team-a');

    const rotated = store.refreshAccessToken(aToken.refresh_token);
    assert.ok(rotated);
    assert.equal(store.verifyBearerToken(rotated.access_token).tenantId, 'tenant:team-a');

    const privateToken = store.issueAccessToken({ clientId: privateClient.client_id, readOnly: false });
    assert.equal(store.verifyBearerToken(privateToken.access_token).tenantId, privateClient.tenant_id);
    assert.equal(store.verifyBearerToken(store.getEffectiveMasterToken()).tenantId, null);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('Gateway tenant configuration rejects malformed tenant names', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-invalid-gateway-tenant-'));
  try {
    const store = new GatewayAuthStore(path.join(dir, 'gateway.yaml'));
    assert.throws(() => store.createOAuthClient({ name: 'bad-tenant', tenantId: '../other' }), /Invalid tenant_id/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
