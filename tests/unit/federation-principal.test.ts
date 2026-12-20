import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFederationPrincipalAssertion,
  verifyFederationPrincipalAssertion,
} from '../../dispatcher/core/federation-principal.js';

const secret = 'worker-master-key-used-only-by-this-test-123456';
const claims = {
  origin_node_id: 'hub-node',
  principal_id: 'oauth-client-team-a',
  tenant_id: 'tenant:team-a',
};

test('assertion binds authenticated origin node, principal, tenant and expiry', () => {
  const assertion = createFederationPrincipalAssertion(claims, secret, { nowMs: 100_000, ttlSeconds: 60 });
  const verified = verifyFederationPrincipalAssertion(assertion, secret, { nowMs: 120_000 });
  assert.deepEqual(verified, {
    version: 1,
    ...claims,
    exp: 160,
  });
});

test('assertion rejects tampering, wrong key and expiry', () => {
  const assertion = createFederationPrincipalAssertion(claims, secret, { nowMs: 100_000, ttlSeconds: 60 });
  assert.throws(() => verifyFederationPrincipalAssertion(assertion + 'x', secret, { nowMs: 110_000 }), /signature|assertion/);
  assert.throws(() => verifyFederationPrincipalAssertion(assertion, 'wrong-secret-with-at-least-32-bytes', { nowMs: 110_000 }), /signature/);
  assert.throws(() => verifyFederationPrincipalAssertion(assertion, secret, { nowMs: 161_000 }), /expired/);
});

test('assertion rejects unknown authority-shaped fields and malformed identities', () => {
  assert.throws(() => createFederationPrincipalAssertion({
    ...claims,
    tenant_id: '../other',
  }, secret), /tenant_id/);
  assert.throws(() => createFederationPrincipalAssertion({
    ...claims,
    principal_id: 'x'.repeat(140),
  }, secret), /subject/);
  assert.throws(() => createFederationPrincipalAssertion({
    ...claims,
    origin_node_id: '../../hub',
  }, secret), /origin node/);
});

test('platform operator identity can be forwarded with explicit null tenant', () => {
  const assertion = createFederationPrincipalAssertion({
    origin_node_id: 'hub-node',
    principal_id: 'master',
    tenant_id: null,
  }, secret);
  const verified = verifyFederationPrincipalAssertion(assertion, secret);
  assert.equal(verified.principal_id, 'master');
  assert.equal(verified.tenant_id, null);
  assert.equal(verified.platform_operator, undefined);
});

test('delegated OAuth platform operator flag is preserved only with null tenant', () => {
  const assertion = createFederationPrincipalAssertion({
    origin_node_id: 'hub-node',
    principal_id: 'kdk_gemini-web_d85204ab5841',
    tenant_id: null,
    platform_operator: true,
  }, secret);
  const verified = verifyFederationPrincipalAssertion(assertion, secret);
  assert.equal(verified.principal_id, 'kdk_gemini-web_d85204ab5841');
  assert.equal(verified.tenant_id, null);
  assert.equal(verified.platform_operator, true);

  assert.throws(() => createFederationPrincipalAssertion({
    ...claims,
    platform_operator: true,
  }, secret), /platform_operator/);
});
