import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stringify as stringifyYaml } from 'yaml';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import {
  AGENT_WRITE_CAPABLE_TOOLS,
  buildAgentEffectivePreview,
  resolveEffectiveAgentRuntime,
} from '../../dispatcher/core/agent-effective-config.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

const PROJECT_ROOT = process.cwd();

function setup(opts?: { validateMcp?: boolean }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-cap-ceiling-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const userRolesDir = path.join(tmp, 'user-roles');
  const agentPath = path.join(tmp, 'agents.yaml');
  const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
  const freshRoles = () =>
    RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir });
  const validateMcpBindings = opts?.validateMcp === false
    ? undefined
    : (_id: string, _dp: string, _b: unknown) => {};
  const makeRegistry = () =>
    new AgentRegistry(freshRoles(), agentPath, { overlaysPath, validateMcpBindings: validateMcpBindings as never });
  return { tmp, agentPath, freshRoles, makeRegistry };
}

test('explicit tools list narrows final builtin tools and survives save/load and preview', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    registry.upsertAgent({
      id: 'narrow_tools_agent',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      tools: ['read', 'grep'],
      data_policy: 'cloud_allowed',
    });
    const entry = registry.getAgent('narrow_tools_agent')!;
    assert.deepEqual(entry.tools, ['read', 'grep']);
    const role = ctx.freshRoles().get('general/researcher')!;
    const preview = buildAgentEffectivePreview({
      role,
      agent: entry,
      chatExposure: 'assistant',
      independent: true,
      subjectId: entry.id,
      roleRegistry: ctx.freshRoles(),
    });
    assert.deepEqual(preview.builtin_tools, ['read', 'grep']);
    assert.equal(preview.soul_source, 'role_default');
    assert.deepEqual(preview.warnings, []);

    registry.upsertAgent({ id: 'narrow_tools_agent', tools: [] });
    const reloaded = ctx.makeRegistry().getAgent('narrow_tools_agent')!;
    assert.deepEqual(reloaded.tools, []);
    assert.deepEqual(
      resolveEffectiveAgentRuntime({
        role,
        agent: reloaded,
        chatExposure: 'assistant',
        independent: true,
        subjectId: reloaded.id,
        roleRegistry: ctx.freshRoles(),
        strictCapabilityCeiling: true,
      }).tools,
      [],
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('unknown or non-ceiling builtin tool rejected in strict mode', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    assert.throws(
      () => registry.upsertAgent({ id: 'bad_tools', role: 'general/researcher', tools: ['not_a_tool_xyz'] }),
      /tools|authorized|ceiling/i,
    );
    assert.throws(
      () => registry.upsertAgent({ id: 'bad_shell_tools', role: 'general/researcher', tools: ['shell_exec'] }),
      /tools|authorized|ceiling/i,
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('skills cannot auto-grant required_tools in strict save but legacy runtime is unchanged', () => {
  const ctx = setup();
  try {
    const registry = ctx.makeRegistry();
    const roles = ctx.freshRoles();
    const role = roles.get('general/researcher')!;
    const legacy = resolveEffectiveAgentRuntime({
      role,
      agent: { skills: ['office/word-docs'], soul: undefined },
      chatExposure: 'assistant',
      independent: true,
      subjectId: 'legacy_skill_agent',
      roleRegistry: roles,
    });
    assert.ok(legacy.tools.includes('office_create_docx'), 'legacy non-strict independent runtime still auto-grants skill tools');

    assert.throws(
      () => registry.upsertAgent({
        id: 'skill_no_tools',
        role: 'general/researcher',
        chat_exposure: 'assistant',
        skills: ['office/word-docs'],
        data_policy: 'cloud_allowed',
      }),
      /office_create_docx|requires tool/i,
    );

    const withTool = registry.upsertAgent({
      id: 'skill_with_tools',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      skills: ['office/word-docs'],
      tools: [...role.tools, 'office_create_docx'],
      permission_profile: 'daily_collab',
      data_policy: 'cloud_allowed',
    });
    assert.ok(withTool.tools?.includes('office_create_docx'));
    assert.ok(!withTool.tools?.includes('write'));

    // Narrowing tools while leaving incompatible skills untouched also fails strict preflight
    assert.throws(
      () => registry.upsertAgent({ id: 'skill_with_tools', tools: ['read'] }),
      /office_create_docx|requires tool/i,
    );
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('P64: independent Agents bind pool-validated MCP directly without Role pre-authorization while non-independent callers stay narrow-only', () => {
  const ctx = setup({ validateMcp: false });
  try {
    const roles = ctx.freshRoles();
    const role = roles.get('general/researcher')!;
    // Non-independent callers (e.g. runtime agent_spec) still enforce Role mcp_tools subset strictly
    assert.throws(
      () => resolveEffectiveAgentRuntime({
        role,
        agent: { mcp_tools: [{ server: 'ctx7', allow: ['*'] }], data_policy: 'cloud_allowed' },
        chatExposure: 'subagent',
        independent: false,
        subjectId: 'ephemeral_subagent',
        roleRegistry: roles,
      }),
      /cannot widen mcp_tools/,
    );

    // Independent configured Agents validate against McpClientPool + data_policy instead of Role mcp_tools
    const poolValidatedRegistry = new AgentRegistry(roles, ctx.agentPath, {
      overlaysPath: path.join(ctx.tmp, 'ov-p64.yaml'),
      validateMcpBindings: (_id, dp, bindings) => {
        for (const b of bindings) {
          if (b.server !== 'ctx7' && b.server !== 'local-rag') throw new Error(`unknown MCP server '${b.server}'`);
          if (dp === 'local_only' && b.server === 'ctx7') throw new Error(`data_policy_violation: '${b.server}' requires cloud_allowed`);
        }
      },
    });
    assert.throws(
      () => poolValidatedRegistry.upsertAgent({
        id: 'mcp_unknown',
        role: 'general/researcher',
        chat_exposure: 'assistant',
        mcp_tools: [{ server: 'not_registered', allow: ['*'] }],
        data_policy: 'cloud_allowed',
      }),
      /unknown MCP server/,
    );
    assert.throws(
      () => poolValidatedRegistry.upsertAgent({
        id: 'mcp_local_egress',
        role: 'general/researcher',
        chat_exposure: 'assistant',
        mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
        data_policy: 'local_only',
      }),
      /data_policy_violation/,
    );
    const saved = poolValidatedRegistry.upsertAgent({
      id: 'mcp_independent_ok',
      role: 'general/researcher',
      chat_exposure: 'assistant',
      mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
      data_policy: 'cloud_allowed',
    });
    assert.deepEqual(saved.mcp_tools, [{ server: 'ctx7', allow: ['*'] }]);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('legacy config in YAML with out-of-role MCP survives reload when untouched', () => {
  const ctx = setup({ validateMcp: false });
  try {
    fs.writeFileSync(
      ctx.agentPath,
      stringifyYaml({
        version: 2,
        agents: {
          legacy_agent: {
            active_version: '1.0.0',
            releases: {
              '1.0.0': {
                id: 'legacy_agent',
                version: '1.0.0',
                owner: 'local',
                role: 'general/researcher',
                enabled: true,
                description: '存量超上限 MCP 助手',
                chat_exposure: 'assistant',
                data_policy: 'cloud_allowed',
                mcp_tools: [{ server: 'ctx7', allow: ['*'] }],
                compatibility: { platforms: [], architectures: [] },
              },
            },
            rollout: null,
          },
        },
      }),
      'utf8',
    );
    const r1 = ctx.makeRegistry();
    const entry = r1.getAgent('legacy_agent');
    assert.ok(entry, 'legacy agent must remain visible after reload');
    assert.deepEqual(entry.mcp_tools, [{ server: 'ctx7', allow: ['*'] }]);

    // Editing only an unrelated field must not be blocked by legacy out-of-ceiling MCP
    registryUpsertUnrelated(r1);
    const updated = r1.getAgent('legacy_agent')!;
    assert.equal(updated.description, '只改简介');
    assert.deepEqual(updated.mcp_tools, [{ server: 'ctx7', allow: ['*'] }]);
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

function registryUpsertUnrelated(registry: AgentRegistry): void {
  registry.upsertAgent({ id: 'legacy_agent', description: '只改简介' });
}

test('read_only write_access filters write extra_tools in ceiling preview and preview warns on legacy issues', () => {
  const ctx = setup();
  try {
    const roles = ctx.freshRoles();
    const role = roles.get('general/researcher')!;
    assert.ok(AGENT_WRITE_CAPABLE_TOOLS.has('write'));
    const preview = buildAgentEffectivePreview({
      role,
      agent: { permission_profile: 'read_only', mcp_tools: [{ server: 'ctx7', allow: ['*'] }], data_policy: 'local_only' },
      chatExposure: 'assistant',
      independent: true,
      subjectId: 'preview_agent',
      roleRegistry: roles,
      validateMcpBindings: (_id, dp, bindings) => {
        if (dp === 'local_only' && bindings.some((b) => b.server === 'ctx7')) {
          throw new Error('data_policy_violation: ctx7 requires cloud_allowed');
        }
      },
    });
    const writeOpt = preview.tool_ceiling.find((t) => t.id === 'write');
    const editOpt = preview.tool_ceiling.find((t) => t.id === 'edit');
    assert.equal(writeOpt?.allowed, false);
    assert.equal(editOpt?.allowed, false);
    assert.equal(preview.tool_ceiling.find((t) => t.id === 'office_create_docx')?.allowed, false);

    // general/researcher artifacts_only allows Office generation but not direct workspace write/edit
    const artifactsPreview = buildAgentEffectivePreview({
      role,
      agent: {},
      chatExposure: 'assistant',
      independent: true,
      subjectId: 'preview_artifacts',
      roleRegistry: roles,
    });
    assert.equal(artifactsPreview.tool_ceiling.find((t) => t.id === 'office_create_docx')?.allowed, true);
    assert.equal(artifactsPreview.tool_ceiling.find((t) => t.id === 'write')?.allowed, false);
    assert.ok(preview.warnings.length >= 1, 'preview warns about legacy over-ceiling MCP');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});
