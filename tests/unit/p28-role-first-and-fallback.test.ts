import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import {
  filterMcpToolDefinitions,
  LEGACY_AGENT_WORKFLOW_MCP_TOOLS,
  MCP_TOOL_GROUPS,
} from '../../dispatcher/core/mcp-tool-groups.js';
import { buildFleetReadinessAdvisoryProposals } from '../../dispatcher/core/operation-proposals.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { resolveRoleFallbackPlan } from '../../dispatcher/core/role-fallback-plans.js';
import { renderAgentStudioClientScript } from '../../dispatcher/web/ui/views/agent-studio.js';
import { renderWorkflowsClientScript } from '../../dispatcher/web/ui/views/workflows.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P28.1: AgentRegistry.listAgents preserves default catalog and supports opt-in explicitOnly filter', () => {
  const tmpDir = makeTempDir('kdk-p28-agents-');
  try {
    const projectRoot = path.resolve(process.cwd());
    const roleRegistry = RoleRegistry.load(
      projectRoot,
      path.join(projectRoot, 'roles/registry.yaml'),
      { userRolesDir: path.join(tmpDir, 'user-roles') },
    );
    const agentsFile = path.join(tmpDir, 'agents.yaml');
    const registry = new AgentRegistry(roleRegistry, agentsFile);

    const allBefore = registry.listAgents();
    assert.ok(allBefore.some((a) => a.source === 'builtin_role'));
    assert.deepEqual(registry.listAgents({ explicitOnly: true }), []);

    registry.upsertAgent({
      id: 'managed_sec_reviewer',
      role: 'coding/reviewer',
      version: '1.0.0',
      owner: 'sec-team',
      description: 'Promoted security reviewer',
    });

    const allAfter = registry.listAgents();
    const explicitOnly = registry.listAgents({ explicitOnly: true });
    assert.ok(allAfter.length > explicitOnly.length);
    assert.equal(explicitOnly.length, 1);
    assert.equal(explicitOnly[0]?.id, 'managed_sec_reviewer');
    assert.equal(explicitOnly[0]?.source, 'local_registry');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P28.1: Dashboard views include Role-First Promote bar, collapsible Governance panel, and roleId-first stage defaults', () => {
  const agentStudioJs = renderAgentStudioClientScript();
  assert.ok(agentStudioJs.includes('Promote Role → Agent'));
  assert.ok(agentStudioJs.includes('governanceExpanded'));
  assert.ok(agentStudioJs.includes("kdkEl('details'"));

  const workflowsJs = renderWorkflowsClientScript();
  assert.ok(workflowsJs.includes("bindingKind: 'role'"));
  assert.ok(workflowsJs.includes('roleId: firstChoice.value'));
});

test('P28.2: filterMcpToolDefinitions can hide legacy P11.4 agent workflow tools while preserving group taxonomy', () => {
  const all = [
    ...MCP_TOOL_GROUPS.core,
    ...MCP_TOOL_GROUPS.workflow,
    ...MCP_TOOL_GROUPS.ops,
  ].map((name) => ({ name }));

  const defaultAll = filterMcpToolDefinitions(all, 'all');
  assert.equal(defaultAll.length, all.length);

  const trimmed = filterMcpToolDefinitions(all, ['core', 'workflow'], {
    excludeLegacyAgentWorkflows: true,
  });
  for (const legacyName of LEGACY_AGENT_WORKFLOW_MCP_TOOLS) {
    assert.equal(trimmed.some((t) => t.name === legacyName), false, `expected ${legacyName} to be filtered`);
  }
  assert.ok(trimmed.some((t) => t.name === 'create_agent_workflow'));
  assert.ok(trimmed.some((t) => t.name === 'start_workflow_run'));
});

test('P28.3: Role fallback_plan YAML schema and resolveRoleFallbackPlan override name-suffix heuristic safely', () => {
  // Declarative override for custom role not ending in writer/tester
  const custom = resolveRoleFallbackPlan({
    roleId: 'qa/hil_verifier',
    officeKind: null,
    hasStructuredInput: false,
    declaredPlan: { id: 'qa.hil_deterministic_check@1.0.0', fulfillment: 'partial' },
    writeAccess: 'artifacts_only',
  });
  assert.deepEqual(custom, { id: 'qa.hil_deterministic_check@1.0.0', fulfillment: 'partial' });

  // Safety invariant: isolated_worktree role cannot claim 'complete' under zero-model degradation
  const clamped = resolveRoleFallbackPlan({
    roleId: 'coding/firmware_implementer',
    officeKind: null,
    hasStructuredInput: false,
    declaredPlan: { id: 'coding.fake_complete@1.0.0', fulfillment: 'complete' },
    writeAccess: 'isolated_worktree',
  });
  assert.deepEqual(clamped, { id: 'coding.fake_complete@1.0.0', fulfillment: 'context_only' });

  // Verify YAML loading parses fallback_plan into RoleDefinition
  const tmpDir = makeTempDir('kdk-p28-role-yaml-');
  try {
    const userRolesDir = path.join(tmpDir, 'user-roles');
    const customGroupDir = path.join(userRolesDir, 'qa');
    fs.mkdirSync(path.join(customGroupDir, 'hil_verifier'), { recursive: true });
    fs.writeFileSync(
      path.join(customGroupDir, 'group.yaml'),
      'title: QA\ndescription: Custom QA group\nenabled: true\n',
    );
    fs.writeFileSync(
      path.join(customGroupDir, 'hil_verifier', 'SOUL.md'),
      '# HIL Verifier\n',
    );
    fs.writeFileSync(
      path.join(customGroupDir, 'hil_verifier', 'role.yaml'),
      [
        'name: hil_verifier',
        'description: Custom HIL verifier',
        'adapter: generic_agent',
        'capability: coding_fast',
        'write_access: artifacts_only',
        'permission_tier: write',
        'fallback_plan:',
        '  id: qa.hil_deterministic_check@1.0.0',
        '  fulfillment: partial',
        'tools:',
        '  - read',
      ].join('\n') + '\n',
    );

    const projectRoot = path.resolve(process.cwd());
    const roleRegistry = RoleRegistry.load(
      projectRoot,
      path.join(projectRoot, 'roles/registry.yaml'),
      { userRolesDir },
    );
    const loaded = roleRegistry.get('qa/hil_verifier');
    assert.ok(loaded);
    assert.deepEqual(loaded.fallback_plan, {
      id: 'qa.hil_deterministic_check@1.0.0',
      fulfillment: 'partial',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P28.4: buildFleetReadinessAdvisoryProposals allows P24 tool sync only and marks roles/credentials/binaries advisory-only', () => {
  const proposals = buildFleetReadinessAdvisoryProposals({
    workflowId: 'topic-to-narrated-video',
    version: '1.0.0',
    evaluatedAt: '2026-12-23T12:00:00.000Z',
    nodes: [
      {
        nodeId: 'tokyo-vps',
        isLocal: false,
        online: true,
        syncableTools: ['render_topic_deck'],
        missingRoles: ['copywriting/drafter'],
        workerIssues: [{ worker: 'codex_cli', state: 'auth_missing', hint: 'run codex login' }],
        missingBinaries: ['ffmpeg'],
        missingPythonEnvs: [],
        missingFonts: true,
      },
      {
        nodeId: 'allen-laptop',
        isLocal: false,
        online: false,
        syncableTools: [],
        missingRoles: [],
        missingBinaries: [],
        missingPythonEnvs: [],
        missingFonts: false,
      },
    ],
  });

  const toolSync = proposals.find((p) => p.action.kind === 'sync_workflow_tools');
  assert.ok(toolSync);
  assert.equal(toolSync.risk.level, 'low');
  assert.equal(toolSync.risk.autoExecutableViaP24, true);
  assert.equal(toolSync.risk.advisoryOnly, false);

  const nonToolSync = proposals.filter((p) => p.action.kind !== 'sync_workflow_tools');
  assert.equal(nonToolSync.length, 4);
  for (const p of nonToolSync) {
    assert.equal(p.risk.advisoryOnly, true, `${p.action.kind} must be advisoryOnly`);
    assert.equal(p.risk.autoExecutableViaP24, false, `${p.action.kind} must not auto-execute`);
  }
});
