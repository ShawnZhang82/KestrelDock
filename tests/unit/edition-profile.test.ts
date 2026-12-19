import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_EDITION_PROFILES, getDefaultEditionProfile, isEditionProfile, negotiateProtocolVersion } from '../../dispatcher/core/edition-profile.js';

test('all editions retain federation, Role policy, deterministic tools and sandbox', () => {
  for (const edition of ['lite', 'standard', 'pro'] as const) {
    const profile = getDefaultEditionProfile(edition);
    assert.equal(profile.features.federation, true);
    assert.equal(profile.features.rolePolicy, true);
    assert.equal(profile.features.deterministicTools, true);
    assert.equal(profile.features.sandbox, true);
    assert.equal(isEditionProfile(profile), true);
  }
});

test('Lite excludes model inference and autonomous engines but remains valid', () => {
  const lite = DEFAULT_EDITION_PROFILES.lite;
  assert.equal(lite.features.modelBackends, false);
  assert.equal(lite.features.singleStepRoleInference, false);
  assert.equal(lite.features.autonomousAgents, false);
  assert.equal(lite.features.workflowEngine, false);
  assert.deepEqual(lite.defaultMcpGroups, ['core']);
});

test('Standard supports single-step inference but not autonomous Agent or Workflow engines', () => {
  const standard = DEFAULT_EDITION_PROFILES.standard;
  assert.equal(standard.features.modelBackends, true);
  assert.equal(standard.features.singleStepRoleInference, true);
  assert.equal(standard.features.autonomousAgents, false);
  assert.equal(standard.features.workflowEngine, false);
});

test('Pro enables full platform while keeping Workflow and Ops groups opt-in', () => {
  const pro = DEFAULT_EDITION_PROFILES.pro;
  assert.equal(pro.features.autonomousAgents, true);
  assert.equal(pro.features.workflowEngine, true);
  assert.equal(pro.features.multiBackendRouting, true);
  assert.deepEqual(pro.defaultMcpGroups, ['core']);
  assert.deepEqual(pro.optionalMcpGroups, ['workflow', 'ops']);
});

test('protocol negotiation selects highest overlap and rejects incompatible ranges', () => {
  assert.equal(negotiateProtocolVersion({ min: 1, max: 3 }, { min: 2, max: 4 }), 3);
  assert.equal(negotiateProtocolVersion({ min: 1, max: 1 }, { min: 2, max: 2 }), null);
  assert.equal(negotiateProtocolVersion({ min: 0, max: 1 }, { min: 1, max: 1 }), null);
});

test('edition validation rejects invalid profiles', () => {
  assert.equal(isEditionProfile({ ...DEFAULT_EDITION_PROFILES.lite, edition: 'unknown' }), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    features: { ...DEFAULT_EDITION_PROFILES.lite.features, modelBackends: true },
  }), false);
  assert.equal(isEditionProfile({ ...DEFAULT_EDITION_PROFILES.lite, protocol: { min: 3, max: 2 } }), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    features: { ...DEFAULT_EDITION_PROFILES.lite.features, sandbox: false },
  }), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    permission_tier: 'admin',
  } as unknown), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    deploy_enabled: true,
  } as unknown), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    protocol: { ...DEFAULT_EDITION_PROFILES.lite.protocol, can_deploy: true },
  } as unknown), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.lite,
    features: { ...DEFAULT_EDITION_PROFILES.lite.features, deploy_enabled: true },
  } as unknown), false);
  assert.equal(isEditionProfile({
    ...DEFAULT_EDITION_PROFILES.pro,
    optionalMcpGroups: ['workflow'],
  }), false);
});
