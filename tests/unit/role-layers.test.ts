import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { splitRoleDefinition } from '../../dispatcher/core/role-layers.js';
import { getDefaultEditionProfile } from '../../dispatcher/core/edition-profile.js';

const config = loadConfig({ projectRoot: process.cwd() });
const registry = RoleRegistry.load(process.cwd(), config.paths.rolesRegistry);
const modelRole = registry.requireEnabled('coding/scout');
const deterministicRole = registry.requireEnabled('general/tool_runner');

test('Role projection separates policy from optional capability-bound inference', () => {
  const model = splitRoleDefinition(modelRole, config.capabilityBindings);
  const deterministic = splitRoleDefinition(deterministicRole, config.capabilityBindings);
  const configured = config.capabilityBindings[modelRole.capability!];
  assert.equal(model.inference.mode, 'capability_bound');
  assert.ok(model.inference.capability);
  assert.equal(model.inference.backend, configured?.backend);
  assert.equal(model.inference.model_id, configured?.model_id);
  assert.equal(model.inference.reasoning_mode, configured?.reasoning_mode);
  assert.equal(model.inference.max_context_tokens, configured?.max_context_tokens);
  assert.equal(model.inference.max_output_tokens, configured?.max_output_tokens);
  assert.equal(model.inference.multiTurnToolLoop, modelRole.max_turns > 1);
  assert.equal(deterministic.inference.mode, 'none');
  assert.equal(deterministic.inference.capability, null);
  assert.equal('backend' in deterministic.inference, false);
  assert.equal('model_id' in deterministic.inference, false);
});

test('deterministic and model-backed variants retain the same independent policy contract', () => {
  const base = splitRoleDefinition(modelRole, config.capabilityBindings);
  const alternate = splitRoleDefinition({ ...modelRole, capability: null }, config.capabilityBindings);
  assert.deepEqual(alternate.policy, base.policy);
  assert.equal(alternate.inference.mode, 'none');
  assert.equal(alternate.policy.adapter, modelRole.adapter);
  assert.equal(alternate.inference.multiTurnToolLoop, false);
  assert.equal(base.policy.adapter, modelRole.adapter);
  assert.deepEqual(base.inference.adapter, config.capabilityBindings[modelRole.capability!]?.adapter);
  assert.equal('adapter' in alternate.inference, false);
  assert.equal(base.inference.multiTurnToolLoop, modelRole.max_turns > 1);
  assert.equal(base.inference.mode, 'capability_bound');
});

test('policy retains sandbox, permissions, tool allowlists and execution limits', () => {
  const policy = splitRoleDefinition(modelRole).policy;
  assert.equal(policy.sandbox_profile, modelRole.sandbox_profile);
  assert.equal(policy.permission_tier, modelRole.permission_tier);
  assert.deepEqual(policy.tools, modelRole.tools);
  assert.deepEqual(policy.mcp_tools, modelRole.mcp_tools);
  assert.equal(policy.timeout_seconds, modelRole.timeout_seconds);
  assert.equal(policy.max_retries, modelRole.max_retries);
});


test('Lite keeps the same Role execution policy while omitting optional model inference', () => {
  const lite = splitRoleDefinition(modelRole, config.capabilityBindings, getDefaultEditionProfile('lite'));
  const standard = splitRoleDefinition(modelRole, config.capabilityBindings, getDefaultEditionProfile('standard'));

  assert.equal(lite.inference.mode, 'none');
  assert.equal(lite.inference.capability, null);
  assert.equal(lite.inference.backend, undefined);
  assert.equal(lite.inference.model_id, undefined);
  assert.equal(lite.inference.multiTurnToolLoop, false);
  assert.deepEqual(lite.policy, standard.policy);
  assert.equal(standard.inference.mode, 'capability_bound');
  assert.equal(standard.inference.backend, config.capabilityBindings[modelRole.capability!]?.backend);
});

test('missing or mismatched capability bindings remain unresolved and do not invent backend data', () => {
  const unresolved = splitRoleDefinition(modelRole, {});
  assert.equal(unresolved.inference.mode, 'unresolved');
  assert.equal(unresolved.inference.capability, modelRole.capability);
  assert.equal(unresolved.inference.backend, undefined);
  assert.equal(unresolved.inference.model_id, undefined);
  assert.equal(unresolved.inference.multiTurnToolLoop, false);

  const mismatched = splitRoleDefinition(modelRole, {
    [modelRole.capability!]: {
      ...config.capabilityBindings[modelRole.capability!]!,
      capability: 'another_capability',
    },
  });
  assert.equal(mismatched.inference.mode, 'unresolved');
  assert.equal(mismatched.inference.backend, undefined);
});
