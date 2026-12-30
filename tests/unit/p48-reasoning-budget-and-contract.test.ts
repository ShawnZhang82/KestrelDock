import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeBackendsAndBindings, UserBackendsFileSchema } from '../../dispatcher/core/backend-store.js';
import { buildFreshSubagentHandoff } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { buildFrozenPrefixPrompt } from '../../dispatcher/core/prefix.js';
import {
  reconcileDefaultedRoleMap,
  resolveEffectiveReasoningMode,
} from '../../dispatcher/core/reasoning-budget.js';
import type { BackendConfig, CapabilityBinding, RoleDefinition } from '../../dispatcher/core/types.js';

test('P48.4 resolveEffectiveReasoningMode shifts unpinned defaults by budget preset and respects user pins', () => {
  assert.equal(resolveEffectiveReasoningMode('high', 'large'), 'high');
  assert.equal(resolveEffectiveReasoningMode('high', 'medium'), 'medium');
  assert.equal(resolveEffectiveReasoningMode('high', 'small'), 'low');
  assert.equal(resolveEffectiveReasoningMode('medium', 'small'), 'off');
  assert.equal(resolveEffectiveReasoningMode('off', 'small'), 'off');

  // Explicit pin must never be overwritten by global budget
  assert.equal(resolveEffectiveReasoningMode('high', 'small', 'high'), 'high');
});

test('P48.4 mergeBackendsAndBindings applies reasoning_budget to unpinned base capabilities only', () => {
  const baseProfileBackends: Record<string, BackendConfig> = {
    local_llm: {
      driver: 'openai_compat',
      base_url: 'http://127.0.0.1:8080/v1',
      health_check: '/v1/models',
      api_key: '',
      is_local: true,
      capabilities: {
        continuous_batching: false,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: true,
      },
    },
  };
  const baseProfileBindings: Record<string, CapabilityBinding> = {
    coding_deep: {
      capability: 'coding_deep',
      backend: 'local_llm',
      model_id: 'qwen-32b',
      adapter: null,
      reasoning_mode: 'high',
      max_context_tokens: 32768,
      max_output_tokens: 4096,
    },
    coding_fast: {
      capability: 'coding_fast',
      backend: 'local_llm',
      model_id: 'qwen-7b',
      adapter: null,
      reasoning_mode: 'medium',
      max_context_tokens: 32768,
      max_output_tokens: 2048,
    },
  };

  const userFile = UserBackendsFileSchema.parse({
    version: 1,
    reasoning_budget: 'small',
    capability_bindings: {
      // User explicitly pinned coding_deep to high
      coding_deep: {
        backend: 'local_llm',
        model_id: 'qwen-32b',
        reasoning_mode: 'high',
      },
    },
  });

  const merged = mergeBackendsAndBindings({
    baseProfileBackends,
    baseProfileBindings,
    userFile,
  });

  assert.equal(merged.reasoningBudget, 'small');
  assert.equal(merged.capabilityBindings['coding_deep']?.reasoning_mode, 'high');
  assert.equal(merged.capabilityBindings['coding_fast']?.reasoning_mode, 'off');
});

test('P48.4 reconcileDefaultedRoleMap upgrades recognized old defaults, preserves user choices, and drops retired keys', () => {
  const result = reconcileDefaultedRoleMap({
    current: {
      code: 'old-default-model',
      review: 'user-custom-model',
      retired_role: 'some-model',
    },
    oldDefaults: {
      code: 'old-default-model',
      review: 'old-review-default',
    },
    newDefaults: {
      code: 'new-default-model',
      review: 'new-review-default',
      verify: 'new-verify-default',
    },
    retiredKeys: ['retired_role'],
    currentDefaultsVersion: 2,
    targetDefaultsVersion: 3,
  });

  assert.equal(result.resolved['code'], 'new-default-model');
  assert.equal(result.resolved['review'], 'user-custom-model');
  assert.equal(result.resolved['verify'], 'new-verify-default');
  assert.equal('retired_role' in result.resolved, false);
  assert.deepEqual(result.replacedKeys, ['code']);
  assert.deepEqual(result.preservedUserKeys, ['review']);
  assert.deepEqual(result.droppedRetiredKeys, ['retired_role']);
  assert.equal(result.defaultsVersion, 3);
});

test('P48.4 buildFrozenPrefixPrompt keeps deterministic Execution Discipline L1 hash and buildFreshSubagentHandoff formats clean handoff', () => {
  const role: RoleDefinition = {
    id: 'coding/reviewer',
    group: 'coding',
    name: 'Reviewer',
    description: 'Code auditor',
    capability: 'coding_deep',
    permission_tier: 'read',
    sandbox_profile: 'ro_no_net',
    write_access: 'none',
    data_policy: 'local_only',
    tools: ['read', 'grep'],
    soulContent: '# Role: Reviewer',
    skillContents: [],
    timeout_seconds: 120,
    max_turns: 8,
  } as unknown as RoleDefinition;

  const workspace = {
    baseRevision: 'abc1234',
    isDirty: false,
    rootPath: '/tmp/ws',
  } as unknown as Parameters<typeof buildFrozenPrefixPrompt>[0]['workspace'];

  const p1 = buildFrozenPrefixPrompt({
    role,
    request: { role: 'coding/reviewer', task: 'Audit patch 1' },
    workspace,
  });
  const p2 = buildFrozenPrefixPrompt({
    role,
    request: { role: 'coding/reviewer', task: 'Audit patch 2' },
    workspace,
  });

  assert.equal(p1.l1Hash, p2.l1Hash);
  assert.match(p1.systemPrompt, /## Execution Discipline/);
  assert.match(p1.systemPrompt, /never claim a check passed without running it/i);

  const handoff = buildFreshSubagentHandoff({
    originalGoal: 'Fix workflow cancel race',
    directives: ['Keep fail-closed semantics'],
    priorRunId: 'run_prev_1',
    priorOutcomeSummary: 'Added guard in coordinator',
    priorFailureReason: 'Edge case test failed on concurrent approval',
    artifactRefs: ['artifact:patch.diff', 'artifact:test.log'],
    nextStepFocus: 'Handle concurrent approval transition and re-run cancel suite',
  });
  assert.match(handoff, /## Original Goal/);
  assert.match(handoff, /Prior Run ID: run_prev_1/);
  assert.match(handoff, /artifact:patch\.diff/);
  assert.match(handoff, /## Scope For This Fresh Run/);
});
