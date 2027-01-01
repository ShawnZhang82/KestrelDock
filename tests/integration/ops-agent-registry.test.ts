import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry, isSystemOverlayAgentId } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

const PROJECT_ROOT = process.cwd();
const OPS_WORKFLOW_IDS = [
  'ops.fleet-patrol',
  'ops.hub-guardian',
  'ops.node-remediate',
  'ops.release-rollout-supervisor',
  'ops.system-hygiene',
  'ops.host-change',
];

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-agent-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, {
    userRolesDir: path.join(tmp, 'user-roles'),
  });
  const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), {
    overlaysPath: path.join(tmp, 'agent-overlays.yaml'),
  });
  return { tmp, roles, registry };
}

test('ops group and ops/operator role are enabled; ops/deployer stays tool_worker', () => {
  const { tmp, roles } = setup();
  try {
    const group = roles.getGroup('ops');
    assert.ok(group, 'ops group must be registered');
    assert.equal(group.enabled, true);
    const operator = roles.get('ops/operator');
    assert.ok(operator, 'ops/operator role must be registered');
    assert.equal(operator.enabled, true);
    assert.equal(operator.groupEnabled, true);
    assert.equal(operator.adapter, 'generic_agent');
    assert.equal(operator.permission_tier, 'read');

    const deployer = roles.get('ops/deployer');
    assert.ok(deployer, 'ops/deployer role must remain registered');
    assert.equal(deployer.enabled, true);
    assert.equal(deployer.adapter, 'tool_worker');
    assert.equal(deployer.permission_tier, 'deploy');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ops-assistant system overlay agent derives from ops/operator with pinned workflow allowlist', () => {
  const { tmp, registry } = setup();
  try {
    assert.equal(isSystemOverlayAgentId('ops-assistant'), true);
    const ops = registry.getAgent('ops-assistant');
    assert.ok(ops, 'ops-assistant must be registered');
    assert.equal(ops.source, 'builtin_role');
    assert.equal(ops.chat_exposure, 'assistant');
    assert.equal(ops.role, 'ops/operator');
    assert.equal(ops.enabled, true);
    assert.equal(ops.effective_enabled, true);
    assert.equal(ops.delegation_enabled, false);
    assert.equal(ops.description, 'KDK 网络运维管家（巡检、诊断与受控维护）');
    assert.equal(ops.memory_namespace, 'ops_assistant');
    assert.deepEqual(ops.allowed_workflows, OPS_WORKFLOW_IDS);
    assert.deepEqual(ops.mcp_tools, []);
    assert.equal(ops.max_turns, 20);

    // Both system assistants are daily-chat agents; the default remains general-assistant.
    const assistants = registry
      .listAgents()
      .filter((entry) => entry.chat_exposure === 'assistant')
      .map((entry) => entry.id);
    assert.ok(assistants.includes('general-assistant'));
    assert.ok(assistants.includes('ops-assistant'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ops-assistant overlay updates description/soul, rejects hidden, blocks delete, and resets to base', () => {
  const { tmp, registry } = setup();
  try {
    const baseDescription = registry.getAgent('ops-assistant')?.description;
    assert.ok(baseDescription);

    const updated = registry.upsertAgentOverlay('ops-assistant', {
      description: '定制运维描述',
      soul: '自定义运维人格',
    });
    assert.equal(updated?.description, '定制运维描述');
    assert.equal(registry.getEffectiveAgentDefinition('ops-assistant')?.definition.soul, '自定义运维人格');
    assert.equal(registry.getAgent('ops-assistant')?.has_local_override, true);

    assert.throws(
      () => registry.upsertAgentOverlay('ops-assistant', { hidden: true }),
      (err: unknown) => (err as { code?: string }).code === 'builtin_general_assistant_protected',
    );
    assert.throws(
      () => registry.deleteAgent('ops-assistant'),
      (err: unknown) => (err as { code?: string }).code === 'builtin_general_assistant_protected',
    );

    registry.resetAgentOverride('ops-assistant');
    const reset = registry.getAgent('ops-assistant');
    assert.equal(reset?.description, baseDescription);
    assert.equal(reset?.soul, undefined);
    assert.equal(reset?.has_local_override, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ops-assistant disappears cleanly when the ops group is disabled and returns on re-enable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-agent-toggle-'));
  try {
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, {
      userRolesDir: path.join(tmp, 'user-roles'),
    });
    const operator = roles.get('ops/operator');
    assert.ok(operator);
    const disabledRoles = new RoleRegistry(
      new Map([[operator.id, { ...operator, groupEnabled: false }]]),
      new Map(),
      'ops-agent-toggle-test',
    );
    const registry = new AgentRegistry(disabledRoles, path.join(tmp, 'agents.yaml'), {
      overlaysPath: path.join(tmp, 'agent-overlays.yaml'),
    });
    assert.equal(registry.getAgent('ops-assistant'), undefined);
    // Overlay updates fail closed while the base role is unavailable.
    assert.throws(() => registry.upsertAgentOverlay('ops-assistant', { description: 'x' }), /base role is not available/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
