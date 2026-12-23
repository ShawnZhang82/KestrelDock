import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentCapabilityProfile } from '../../dispatcher/core/agent-capability-profile.js';
import {
  AgentRoutingRequirementsSchema,
  assessAgentCandidate,
  planAgentRoute,
} from '../../dispatcher/core/agent-routing.js';
import { mergeBackendsAndBindings, UserBackendsFileSchema } from '../../dispatcher/core/backend-store.js';
import type { CapabilityBinding } from '../../dispatcher/core/types.js';

type ProfilePatch = Omit<Partial<AgentCapabilityProfile>, 'agent' | 'role' | 'declared' | 'verified'> & {
  agent?: Partial<AgentCapabilityProfile['agent']>;
  role?: Partial<AgentCapabilityProfile['role']>;
  declared?: Partial<AgentCapabilityProfile['declared']>;
  verified?: Omit<Partial<AgentCapabilityProfile['verified']>, 'built_in_tools' | 'mcp_tools' | 'worker' | 'backend' | 'context_limits'> & {
    built_in_tools?: Partial<AgentCapabilityProfile['verified']['built_in_tools']>;
    mcp_tools?: Partial<AgentCapabilityProfile['verified']['mcp_tools']>;
    worker?: Partial<AgentCapabilityProfile['verified']['worker']>;
    backend?: Partial<AgentCapabilityProfile['verified']['backend']>;
    context_limits?: Partial<AgentCapabilityProfile['verified']['context_limits']>;
  };
};

function profile(overrides: ProfilePatch = {}): AgentCapabilityProfile {
  const base: AgentCapabilityProfile = {
    profile_version: 1,
    generated_at: '2026-12-18T00:00:00.000Z',
    verification_requested: false,
    agent: { id: 'builtin:general/tool_runner', version: '1.0.0', owner: 'kestreldock', effective_enabled: true },
    role: { id: 'general/tool_runner', group: 'general', source: 'builtin', enabled: true },
    declared: {
      task_classes: [
        { id: 'general', source: 'role_registry' },
        { id: 'general/tool_runner', source: 'role_registry' },
      ],
      worker: { adapter: 'tool_worker', worker_id: null, on_failure_adapter: null },
      tools: { built_in: ['repo_snapshot'], mcp: [] },
      backend: null,
      limits: { max_turns: 3, timeout_seconds: 60, max_retries: 0, max_concurrent_tasks: 1 },
      data_access: { data_policy: 'local_only', permission_tier: 'admin', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', skills: [] },
      result_schema: 'markdown',
    },
    verified: {
      role: { status: 'verified', evidence: 'role_registry' },
      built_in_tools: { status: 'verified', allowed: ['repo_snapshot'], denied: [] },
      mcp_tools: { status: 'not_required', resolved: [], missing: [], reason_code: null, evidence: null },
      worker: { status: 'not_required', reason_code: null, evidence: null },
      backend: { status: 'not_required', health_ok: null, model_available: null, latency_ms: null, reason_code: null, evidence: null },
      context_limits: { status: 'not_required', observed_context_tokens: null, reason_code: 'no_backend_context_limit_declared' },
    },
    overall_status: 'verified',
  };
  return {
    ...base,
    ...overrides,
    agent: { ...base.agent, ...(overrides.agent ?? {}) },
    role: { ...base.role, ...(overrides.role ?? {}) },
    declared: {
      ...base.declared,
      ...(overrides.declared ?? {}),
      task_classes: overrides.declared?.task_classes ?? base.declared.task_classes,
      worker: { ...base.declared.worker, ...(overrides.declared?.worker ?? {}) },
      tools: {
        ...base.declared.tools,
        ...(overrides.declared?.tools ?? {}),
        built_in: overrides.declared?.tools?.built_in ?? base.declared.tools.built_in,
        mcp: overrides.declared?.tools?.mcp ?? base.declared.tools.mcp,
      },
      backend: overrides.declared?.backend === undefined ? base.declared.backend : overrides.declared.backend,
      limits: { ...base.declared.limits, ...(overrides.declared?.limits ?? {}) },
      data_access: { ...base.declared.data_access, ...(overrides.declared?.data_access ?? {}) },
    },
    verified: {
      ...base.verified,
      ...(overrides.verified ?? {}),
      role: { ...base.verified.role, ...(overrides.verified?.role ?? {}) },
      built_in_tools: { ...base.verified.built_in_tools, ...(overrides.verified?.built_in_tools ?? {}) },
      mcp_tools: { ...base.verified.mcp_tools, ...(overrides.verified?.mcp_tools ?? {}) },
      worker: { ...base.verified.worker, ...(overrides.verified?.worker ?? {}) },
      backend: { ...base.verified.backend, ...(overrides.verified?.backend ?? {}) },
      context_limits: { ...base.verified.context_limits, ...(overrides.verified?.context_limits ?? {}) },
    },
  };
}

const req = (overrides: Record<string, unknown> = {}) => AgentRoutingRequirementsSchema.parse({
  task_class: 'general',
  ...overrides,
});

describe('P11.3 explainable Agent routing', () => {
  it('rejects schema extras and overlong requirements', () => {
    assert.throws(() => AgentRoutingRequirementsSchema.parse({ task_class: 'general', permission_tier: 'admin' }));
    assert.throws(() => AgentRoutingRequirementsSchema.parse({ task_class: 'general', required_tools: Array.from({ length: 33 }, () => 'repo_snapshot') }));
  });

  it('marks task class mismatch or disabled Agent as incompatible', () => {
    assert.equal(assessAgentCandidate(profile(), req({ task_class: 'coding' })).status, 'incompatible');
    assert.equal(assessAgentCandidate(profile({ agent: { effective_enabled: false } }), req()).status, 'incompatible');
  });

  it('selects an exact match when every required built-in tool is verified', () => {
    const candidate = assessAgentCandidate(profile(), req({ required_tools: ['repo_snapshot'] }));
    assert.equal(candidate.status, 'exact');
    assert.deepEqual(candidate.matched, ['tool:repo_snapshot']);
    const plan = planAgentRoute([profile()], req({ required_tools: ['repo_snapshot'] }));
    assert.equal(plan.selected_agent_id, 'builtin:general/tool_runner');
    assert.equal(plan.fallback_used, false);
  });

  it('requires explicit allow_partial before selecting declared but unverified capabilities', () => {
    const unverified = profile({ verified: {
      built_in_tools: { status: 'not_checked', allowed: [], denied: [] },
    } });
    const requirements = req({ required_tools: ['repo_snapshot'] });
    assert.equal(assessAgentCandidate(unverified, requirements).status, 'partial');
    assert.equal(planAgentRoute([unverified], requirements).selected_agent_id, null);
    const fallback = planAgentRoute([unverified], req({ required_tools: ['repo_snapshot'], allow_partial: true }));
    assert.equal(fallback.selected_agent_id, 'builtin:general/tool_runner');
    assert.equal(fallback.status, 'partial');
    assert.equal(fallback.fallback_used, true);
  });

  it('marks denied or undeclared built-in tools unavailable', () => {
    const denied = profile({ verified: {
      built_in_tools: { status: 'unavailable', allowed: [], denied: [{ name: 'shell_exec', reason_code: 'permission_tier_insufficient' }] },
    } });
    const decision = assessAgentCandidate(denied, req({ required_tools: ['shell_exec'] }));
    assert.equal(decision.status, 'unavailable');
    assert.ok(decision.reasons.includes('tool_permission_denied'));
    assert.equal(assessAgentCandidate(profile(), req({ required_tools: ['shell_exec'] })).status, 'unavailable');
  });

  it('requires declared and verified backend/model availability', () => {
    const declaredBackend = {
      capability_id: 'cap_a', backend: 'local', model_id: 'model-a', quant: null,
      reasoning_mode: 'off', thinking_budget: null, max_context_tokens: 32768, max_output_tokens: 2048,
    };
    const declaredOnly = profile({
      declared: { backend: declaredBackend },
      verified: { backend: { status: 'not_checked', health_ok: null, model_available: null, latency_ms: null, reason_code: null, evidence: null } },
    });
    assert.equal(assessAgentCandidate(declaredOnly, req({ backend: 'local', model_id: 'model-a' })).status, 'partial');
    const unavailable = profile({
      declared: { backend: declaredBackend },
      verified: { backend: { status: 'unavailable', health_ok: true, model_available: false, latency_ms: 4, reason_code: 'model_not_advertised', evidence: 'backend_health_check' } },
    });
    assert.equal(assessAgentCandidate(unavailable, req({ model_id: 'model-a' })).status, 'unavailable');
    const wrongBinding = profile({ declared: { backend: { ...declaredBackend, backend: 'remote' } } });
    assert.equal(assessAgentCandidate(wrongBinding, req({ backend: 'local' })).status, 'unavailable');
  });

  it('requires live MCP discovery when a declared MCP tool is required', () => {
    const declared = profile({
      declared: { tools: { built_in: ['repo_snapshot'], mcp: [{ server: 'search', allow: ['query'] }] } },
      verified: { mcp_tools: { status: 'not_checked', resolved: [], missing: [], reason_code: null, evidence: null } },
    });
    assert.equal(assessAgentCandidate(declared, req({ required_mcp_tools: ['search/query'] })).status, 'partial');
    const live = profile({
      declared: { tools: { built_in: ['repo_snapshot'], mcp: [{ server: 'search', allow: ['query'] }] } },
      verified: { mcp_tools: { status: 'verified', resolved: ['search__query'], missing: [], reason_code: null, evidence: 'live_mcp_discovery' } },
    });
    assert.equal(assessAgentCandidate(live, req({ required_mcp_tools: ['search/query'] })).status, 'exact');
  });

  it('never treats a configured context cap as a measured context window', () => {
    const enoughDeclared = profile({ declared: { backend: {
      capability_id: 'cap_a', backend: 'local', model_id: 'model-a', quant: null,
      reasoning_mode: 'off', thinking_budget: null, max_context_tokens: 32768, max_output_tokens: 2048,
    } } });
    const requirement = req({ min_context_tokens: 16000 });
    const match = assessAgentCandidate(enoughDeclared, requirement);
    assert.equal(match.status, 'partial');
    assert.ok(match.reasons.includes('context_window_not_measured'));
    const tooLow = profile({ declared: { backend: { ...enoughDeclared.declared.backend!, max_context_tokens: 8192 } } });
    assert.equal(assessAgentCandidate(tooLow, requirement).status, 'unavailable');
  });

  it('prioritizes exact matches, then uses a deterministic Agent ID tie break', () => {
    const exactB = profile({ agent: { id: 'builtin:general/tool_runner_b' } });
    const exactA = profile({ agent: { id: 'builtin:general/tool_runner_a' } });
    const partial = profile({ agent: { id: 'builtin:general/tool_runner_0' }, verified: {
      built_in_tools: { status: 'not_checked', allowed: [], denied: [] },
    } });
    const decision = planAgentRoute([exactB, partial, exactA], req({ required_tools: ['repo_snapshot'] }));
    assert.equal(decision.selected_agent_id, 'builtin:general/tool_runner_a');
    assert.equal(decision.status, 'exact');
    assert.equal(decision.candidates[0]?.status, 'exact');
  });

  it('returns unavailable when no Agent can be planned', () => {
    const plan = planAgentRoute([], req());
    assert.equal(plan.status, 'unavailable');
    assert.equal(plan.selected_agent_id, null);
  });
});


describe('P27.4 output and vision capability requirements', () => {
  const backend = {
    capability_id: 'cap_a', backend: 'local', model_id: 'model-a', quant: null,
    reasoning_mode: 'off' as const, thinking_budget: null, max_context_tokens: 32768, max_output_tokens: 4096,
  };
  const verifiedBackend = {
    status: 'verified' as const, health_ok: true, model_available: true, latency_ms: 2, reason_code: null, evidence: 'backend_health_check' as const,
  };

  it('preserves supports_vision through user binding schema and merge', () => {
    const baseBinding: CapabilityBinding = {
      capability: 'vision_inspect', backend: 'local', model_id: 'model-a', adapter: null,
      reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 4096, supports_vision: true,
    };
    const userFile = UserBackendsFileSchema.parse({
      backends: {
        local: { base_url: 'http://127.0.0.1:8000/v1', is_local: true },
      },
      capability_bindings: {
        vision_inspect: { backend: 'local', model_id: 'model-a', supports_vision: false },
      },
    });
    const merged = mergeBackendsAndBindings({
      baseProfileBackends: {},
      baseProfileBindings: { vision_inspect: baseBinding },
      userFile,
    });
    assert.equal(merged.capabilityBindings['vision_inspect']?.supports_vision, false);
  });

  it('rejects insufficient declared output tokens', () => {
    const candidate = profile({
      declared: { backend: { ...backend, max_output_tokens: 1024 } },
      verified: { backend: verifiedBackend },
    });
    const match = assessAgentCandidate(candidate, req({ min_output_tokens: 2048 }));
    assert.equal(match.status, 'unavailable');
    assert.ok(match.reasons.includes('output_limit_below_requirement'));
    const capable = profile({ declared: { backend }, verified: { backend: verifiedBackend } });
    assert.equal(assessAgentCandidate(capable, req({ min_output_tokens: 2048 })).status, 'exact');
  });

  it('fails closed for explicit vision unless support is declared and verified', () => {
    const capable = profile({
      declared: { backend: { ...backend, supports_vision: true } },
      verified: { backend: verifiedBackend },
    });
    assert.equal(assessAgentCandidate(capable, req({ requires_vision: true })).status, 'exact');

    const unsupported = profile({
      declared: { backend: { ...backend, supports_vision: false } },
      verified: { backend: verifiedBackend },
    });
    assert.equal(assessAgentCandidate(unsupported, req({ requires_vision: true })).status, 'unavailable');

    const unknown = profile({ declared: { backend }, verified: { backend: verifiedBackend } });
    const unknownMatch = assessAgentCandidate(unknown, req({ requires_vision: true }));
    assert.equal(unknownMatch.status, 'unavailable');
    assert.ok(unknownMatch.reasons.includes('vision_capability_not_declared'));

    assert.equal(assessAgentCandidate(unknown, req()).status, 'exact');
  });
});
