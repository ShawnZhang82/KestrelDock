import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgentRegistry, type AgentRegistryEntry } from '../../dispatcher/core/agent-registry.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { buildDeclaredAgentCapabilityProfile } from '../../dispatcher/core/agent-capability-profile.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { CapabilityBinding, InferenceBackend, RoleDefinition } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const config = loadConfig({ projectRoot: PROJECT_ROOT });
const roots: string[] = [];

async function fixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-agent-capability-'));
  roots.push(root);
  await fsp.mkdir(path.join(root, 'roles'), { recursive: true });
  const roles = RoleRegistry.load(PROJECT_ROOT, config.paths.rolesRegistry, {
    userRolesDir: path.join(root, 'roles'),
  });
  const agents = new AgentRegistry(roles, path.join(root, 'agents.yaml'), {
    platform: 'linux', architecture: 'x64',
  });
  const role = roles.get('general/tool_runner');
  assert.ok(role);
  const agent = agents.getAgent(`builtin:${role.id}`);
  assert.ok(agent);
  return { root, roles, agents, role, agent };
}



function mockDispatcher(
  agent: AgentRegistryEntry,
  role: RoleDefinition,
  options: {
    backend?: InferenceBackend;
    mcpTools?: Array<{ qualifiedName: string; serverId: string; toolName: string; description: string; inputSchema: Record<string, unknown> }>;
    workers?: Array<{ id: string; enabled: boolean; available: boolean }>;
    onMcpResolve?: () => void;
  } = {},
): KestrelDockDispatcher {
  const dispatcher = Object.create(KestrelDockDispatcher.prototype) as KestrelDockDispatcher;
  const binding: CapabilityBinding | undefined = role.capability ? {
    capability: role.capability,
    backend: 'profile-backend',
    model_id: 'profile-model',
    quant: undefined,
    adapter: null,
    reasoning_mode: 'off',
    max_context_tokens: 32768,
    max_output_tokens: 2048,
  } : undefined;
  Object.assign(dispatcher, {
    agentRegistry: { getAgent: (id: string) => id === agent.id ? agent : undefined },
    registry: { get: (id: string) => id === role.id ? role : undefined },
    config: { capabilityBindings: binding ? { [role.capability!]: binding } : {} },
    backends: new Map(options.backend ? [['profile-backend', options.backend]] : []),
    workerRegistry: { listWorkers: () => options.workers ?? [] },
    mcpPool: {
      resolveToolsForRole: async () => {
        options.onMcpResolve?.();
        return options.mcpTools ?? [];
      },
    },
  });
  return dispatcher;
}

function syntheticBackend(options: {
  isLocal?: boolean;
  ok?: boolean;
  models?: string[];
  onHealth?: () => void;
} = {}): InferenceBackend {
  return {
    name: 'profile-backend',
    driver: 'mock',
    baseUrl: 'https://must-not-be-exposed.invalid',
    apiKey: 'profile-secret-must-not-be-exposed',
    isLocal: options.isLocal ?? true,
    capabilities: {} as InferenceBackend['capabilities'],
    healthCheck: async () => {
      options.onHealth?.();
      return {
        ok: options.ok ?? true,
        backend: 'profile-backend',
        driver: 'mock',
        baseUrl: 'https://must-not-be-exposed.invalid',
        latencyMs: 7,
        models: options.models ?? ['profile-model'],
      };
    },
    chatCompletion: async () => { throw new Error('not used by capability tests'); },
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

describe('P11.2 Agent capability profiles', () => {
  it('derives task classes, tools, worker and data access declarations from canonical Role metadata', async () => {
    const { role, agent } = await fixture();
    const profile = buildDeclaredAgentCapabilityProfile(agent, role, null);
    assert.deepEqual(profile.declared.task_classes, [
      { id: role.group, source: 'role_registry' },
      { id: role.id, source: 'role_registry' },
    ]);
    assert.equal(profile.declared.worker.adapter, role.adapter);
    assert.equal(profile.declared.worker.worker_id, role.worker_id ?? null);
    assert.deepEqual(profile.declared.tools.built_in, role.tools);
    assert.deepEqual(profile.declared.tools.mcp, role.mcp_tools.map((binding) => ({
      server: binding.server, allow: binding.allow,
    })));
    assert.equal(profile.declared.data_access.permission_tier, role.permission_tier ?? 'read');
    assert.equal(profile.declared.data_access.data_policy, role.data_policy);
    assert.equal(profile.declared.data_access.sandbox_profile, role.sandbox_profile);
    assert.equal(profile.declared.data_access.write_access, role.write_access);
    assert.equal(profile.declared.limits.max_turns, role.max_turns);
    assert.equal(profile.declared.limits.timeout_seconds, role.timeout_seconds);
    assert.equal(profile.declared.limits.max_retries, role.max_retries);
    assert.equal(profile.declared.result_schema, role.result_schema);
    const serialized = JSON.stringify(profile);
    assert.ok(!serialized.includes(role.soulContent));
    for (const skill of role.skillContents) assert.ok(!serialized.includes(skill.content));
    assert.ok(!serialized.includes('api_key'));
    assert.ok(!serialized.includes('Authorization'));
  });

  it('records context and output token caps as declarations, never as measured runtime evidence', async () => {
    const { role, agent } = await fixture();
    const roleWithCapability = { ...role, capability: 'test_local_model' };
    const binding: CapabilityBinding = {
      capability: 'test_local_model',
      backend: 'local_backend',
      model_id: 'local-model-v1',
      quant: 'Q4_K_M',
      adapter: null,
      reasoning_mode: 'medium',
      thinking_budget: 2048,
      max_context_tokens: 32768,
      max_output_tokens: 4096,
    };
    const profile = buildDeclaredAgentCapabilityProfile(agent, roleWithCapability, binding);
    assert.deepEqual(profile.declared.backend, {
      capability_id: 'test_local_model',
      backend: 'local_backend',
      model_id: 'local-model-v1',
      quant: 'Q4_K_M',
      reasoning_mode: 'medium',
      thinking_budget: 2048,
      max_context_tokens: 32768,
      max_output_tokens: 4096,
    });
    assert.equal(profile.verified.backend.status, 'not_checked');
    assert.equal(profile.verified.context_limits.status, 'declared_only');
    assert.equal(profile.verified.context_limits.observed_context_tokens, null);
    assert.equal(profile.verified.context_limits.reason_code, 'backend_health_api_does_not_report_actual_context_window');
  });

  it('marks context and backend requirements not required for a tool-only role', async () => {
    const { role, agent } = await fixture();
    const profile = buildDeclaredAgentCapabilityProfile(agent, role, null);
    assert.equal(profile.declared.backend, null);
    assert.equal(profile.verified.backend.status, 'not_required');
    assert.equal(profile.verified.context_limits.status, 'not_required');
    assert.equal(profile.verified.mcp_tools.status, role.mcp_tools.length ? 'not_checked' : 'not_required');
  });

  it('fails closed when a Role declares a capability whose binding is missing', async () => {
    const { role, agent } = await fixture();
    const roleWithMissingBinding = { ...role, capability: 'missing_capability_binding' };
    const profile = buildDeclaredAgentCapabilityProfile(agent, roleWithMissingBinding, null);
    assert.equal(profile.declared.backend, null);
    assert.equal(profile.verified.backend.status, 'unavailable');
    assert.equal(profile.verified.backend.reason_code, 'capability_binding_missing');
  });

  it('separates declared configuration from verified tool, MCP, Worker and Backend evidence', async () => {
    const { role, agent } = await fixture();
    const roleWithNeeds: RoleDefinition = {
      ...role,
      adapter: 'cli_worker',
      worker_id: 'claude',
      capability: 'profile_capability',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'search', allow: ['query'] }],
    };
    const backend = syntheticBackend();
    const dispatcher = mockDispatcher(agent, roleWithNeeds, {
      backend,
      workers: [{ id: 'claude', enabled: true, available: true }],
      mcpTools: [{
        qualifiedName: 'search__query', serverId: 'search', toolName: 'query',
        description: 'safe metadata only', inputSchema: {},
      }],
    });
    const profile = await dispatcher.getAgentCapabilityProfile(agent.id, { verify: true });
    assert.ok(profile);
    assert.equal(profile.verified.worker.status, 'verified');
    assert.equal(profile.verified.worker.evidence, 'executable_resolution');
    assert.equal(profile.verified.backend.status, 'verified');
    assert.equal(profile.verified.backend.model_available, true);
    assert.equal(profile.verified.mcp_tools.status, 'verified');
    assert.deepEqual(profile.verified.mcp_tools.resolved, ['search__query']);
    assert.equal(profile.verified.built_in_tools.status, roleWithNeeds.tools.length ? 'verified' : 'not_required');
    assert.equal(profile.verified.context_limits.status, 'declared_only');
    assert.equal(profile.verified.context_limits.observed_context_tokens, null);
    assert.equal(profile.overall_status, 'partial', 'context-window limits remain unverified');
    const serialized = JSON.stringify(profile);
    assert.ok(!serialized.includes('profile-secret-must-not-be-exposed'));
    assert.ok(!serialized.includes('must-not-be-exposed.invalid'));
    assert.ok(!serialized.includes('command-from-worker-config'));
    assert.ok(!serialized.includes('worker-env-secret'));
  });

  it('does not probe a non-local Backend for a local_only Role', async () => {
    const { role, agent } = await fixture();
    const roleWithLocalPolicy: RoleDefinition = {
      ...role,
      capability: 'profile_capability',
      data_policy: 'local_only',
    };
    let healthCalls = 0;
    const backend = syntheticBackend({ isLocal: false, onHealth: () => { healthCalls += 1; } });
    const dispatcher = mockDispatcher(agent, roleWithLocalPolicy, { backend });
    const profile = await dispatcher.getAgentCapabilityProfile(agent.id, { verify: true });
    assert.ok(profile);
    assert.equal(healthCalls, 0);
    assert.equal(profile.verified.backend.status, 'unavailable');
    assert.equal(profile.verified.backend.reason_code, 'data_policy_backend_mismatch');
  });

  it('marks a requested model unavailable when the healthy Backend does not advertise it', async () => {
    const { role, agent } = await fixture();
    const roleWithNeeds: RoleDefinition = { ...role, capability: 'profile_capability', data_policy: 'cloud_allowed' };
    const backend = syntheticBackend({ models: ['another-model'] });
    const dispatcher = mockDispatcher(agent, roleWithNeeds, { backend });
    const profile = await dispatcher.getAgentCapabilityProfile(agent.id, { verify: true });
    assert.ok(profile);
    assert.equal(profile.verified.backend.health_ok, true);
    assert.equal(profile.verified.backend.model_available, false);
    assert.equal(profile.verified.backend.status, 'unavailable');
    assert.equal(profile.verified.backend.reason_code, 'model_not_advertised');
  });

  it('does not perform live probes unless verify=true', async () => {
    const { role, agent } = await fixture();
    const roleWithNeeds: RoleDefinition = {
      ...role,
      capability: 'profile_capability',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'search', allow: ['query'] }],
    };
    let healthCalls = 0;
    let mcpCalls = 0;
    const backend = syntheticBackend({ onHealth: () => { healthCalls += 1; } });
    const dispatcher = mockDispatcher(agent, roleWithNeeds, {
      backend, onMcpResolve: () => { mcpCalls += 1; },
    });
    const profile = await dispatcher.getAgentCapabilityProfile(agent.id);
    assert.ok(profile);
    assert.equal(healthCalls, 0);
    assert.equal(mcpCalls, 0);
    assert.equal(profile.verification_requested, false);
    assert.equal(profile.verified.backend.status, 'not_checked');
    assert.equal(profile.verified.mcp_tools.status, 'not_checked');
  });

  it('skips all external probes when the Agent is disabled', async () => {
    const { role, agent } = await fixture();
    const disabledAgent = { ...agent, effective_enabled: false };
    const roleWithNeeds: RoleDefinition = {
      ...role,
      capability: 'profile_capability',
      data_policy: 'cloud_allowed',
      mcp_tools: [{ server: 'search', allow: ['query'] }],
    };
    let healthCalls = 0;
    let mcpCalls = 0;
    const backend = syntheticBackend({ onHealth: () => { healthCalls += 1; } });
    const dispatcher = mockDispatcher(disabledAgent, roleWithNeeds, {
      backend, onMcpResolve: () => { mcpCalls += 1; },
    });
    const profile = await dispatcher.getAgentCapabilityProfile(agent.id, { verify: true });
    assert.ok(profile);
    assert.equal(healthCalls, 0);
    assert.equal(mcpCalls, 0);
    assert.equal(profile.overall_status, 'unavailable');
    assert.equal(profile.verified.backend.reason_code, 'agent_disabled_probe_skipped');
    assert.equal(profile.verified.mcp_tools.reason_code, 'agent_disabled_probe_skipped');
  });

});
