import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { buildMcpToolDefinitions } from '../../dispatcher/core/mcp-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function mockNormalPlatform() {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: 'mock_normal',
      sample: async () => ({
        pressureLevel: 'normal' as const,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

function mockBackend(): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'paged_ssd',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      latencyMs: 2,
      models: ['mock'],
    }),
    chatCompletion: async (req) => ({
      content: JSON.stringify({
        summary: 'Generated custom group output',
        sections: [{ title: 'Main', content: 'Detailed draft content' }],
        notes: [],
      }),
      finishReason: 'stop',
      model: req.model,
      usage: {
        promptTokens: 80,
        completionTokens: 40,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 120,
      },
    }),
  };
}

describe('Role Groups, User Overlay (~/.kestreldock/roles), MCP list_roles & Web Manager', () => {
  let tmpDir: string;
  let userRolesDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-groups-'));
    userRolesDir = path.join(tmpDir, 'user-roles');
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
      },
    );
    await dispatcher.init();
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('discovers all 6 built-in groups and resolves both canonical group/role and short names', () => {
    const groupIds = dispatcher!.registry.listGroups().map((g) => g.id);
    for (const expected of ['coding', 'general', 'office', 'copywriting', 'data-analysis', 'video']) {
      assert.ok(groupIds.includes(expected), `Expected built-in group '${expected}'`);
    }

    const byFull = dispatcher!.registry.requireEnabled('coding/scout');
    const byShort = dispatcher!.registry.requireEnabled('scout');
    assert.equal(byFull.id, 'coding/scout');
    assert.equal(byShort.id, 'coding/scout');

    const agents = dispatcher!.listAgents();
    const scoutAgent = agents.find((agent) => agent.id === 'builtin:coding/scout');
    assert.ok(scoutAgent);
    assert.equal(scoutAgent.role, 'coding/scout');
    assert.equal(scoutAgent.source, 'builtin_role');
    assert.ok(agents.some((agent) => agent.id === 'builtin:general/tool_runner'));

    const storyboarder = dispatcher!.registry.requireEnabled('video/storyboarder');
    assert.equal(storyboarder.group, 'video');
    assert.equal(storyboarder.adapter, 'generic_agent');
    assert.equal(storyboarder.result_schema, 'schemas/generic-report.json');

    // Includes lifecycle controls, read-only unified asset index tools, P15 workflow tools, P44 Hub ops tools, and P58 remote ops/bootstrap tools.
    const mcpTools = buildMcpToolDefinitions(dispatcher!);
    assert.equal(mcpTools.length, 88);
    assert.ok(mcpTools.some((tool) => tool.name === 'run_node_shell'));
    assert.ok(mcpTools.some((tool) => tool.name === 'bootstrap_vps_node'));
    assert.ok(mcpTools.some((tool) => tool.name === 'ops_fleet_snapshot'));
    assert.ok(mcpTools.some((tool) => tool.name === 'ops_node_diagnostics'));
    assert.ok(mcpTools.some((tool) => tool.name === 'ops_hub_cache_audit'));
    assert.ok(mcpTools.some((tool) => tool.name === 'ops_execute_action'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_workflows'));
    assert.ok(mcpTools.some((tool) => tool.name === 'validate_workflow'));
    assert.ok(mcpTools.some((tool) => tool.name === 'start_workflow_run'));
    assert.ok(mcpTools.some((tool) => tool.name === 'wait_for_workflow_run'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_pending_approvals'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_workflow_approval_context'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_operation_audit_events'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_node_capability_snapshot'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_federated_node_capability_snapshots'));
    assert.ok(mcpTools.some((tool) => tool.name === 'match_node_capability_candidates'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_task_events'));
    assert.ok(mcpTools.some((tool) => tool.name === 'create_artifact_download_link'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_trace_events'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_trace_timeline'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_metric_definitions'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_metric_samples'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_operations_incidents'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_operations_incident'));
    assert.ok(mcpTools.some((tool) => tool.name === 'acknowledge_operations_incident'));
    assert.ok(mcpTools.some((tool) => tool.name === 'resolve_operations_incident'));
    const readOnlyMcpTools = buildMcpToolDefinitions(dispatcher!, { readOnly: true });
    assert.ok(readOnlyMcpTools.some((tool) => tool.name === 'list_operations_incidents'));
    assert.ok(readOnlyMcpTools.some((tool) => tool.name === 'list_operation_audit_events'));
    assert.ok(readOnlyMcpTools.some((tool) => tool.name === 'get_node_capability_snapshot'));
    assert.ok(readOnlyMcpTools.some((tool) => tool.name === 'list_federated_node_capability_snapshots'));
    assert.ok(!readOnlyMcpTools.some((tool) => tool.name === 'acknowledge_operations_incident'));
    assert.ok(!readOnlyMcpTools.some((tool) => tool.name === 'resolve_operations_incident'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_federated_metric_samples'));
    assert.ok(mcpTools.some((tool) => tool.name === 'list_agents'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_agent_capability_profile'));
    assert.ok(mcpTools.some((tool) => tool.name === 'plan_agent_route'));
    assert.ok(mcpTools.some((tool) => tool.name === 'get_agent_quality_report'));
    for (const versionTool of [
      'list_agent_versions', 'register_agent_version', 'activate_agent_version',
      'rollback_agent_version', 'set_agent_rollout_policy', 'deprecate_agent_version',
      'get_agent_registry_events',
    ]) {
      assert.ok(mcpTools.some((tool) => tool.name === versionTool), `missing MCP tool ${versionTool}`);
    }
    const registerVersionTool = mcpTools.find((tool) => tool.name === 'register_agent_version');
    assert.ok(registerVersionTool);
    assert.equal((registerVersionTool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);
    const rolloutTool = mcpTools.find((tool) => tool.name === 'set_agent_rollout_policy');
    assert.ok(rolloutTool);
    assert.equal((rolloutTool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);
    const qualityTool = mcpTools.find((tool) => tool.name === 'get_agent_quality_report');
    assert.ok(qualityTool);
    const qualitySchema = qualityTool.inputSchema as { additionalProperties?: boolean; properties?: Record<string, { minimum?: number; maximum?: number }> };
    assert.equal(qualitySchema.additionalProperties, false);
    assert.equal(qualitySchema.properties?.['min_sample_size']?.minimum, 5);
    assert.equal(qualitySchema.properties?.['min_sample_size']?.maximum, 100);
    for (const workflowTool of [
      'create_agent_workflow', 'get_agent_workflow', 'list_agent_workflows',
      'wait_for_agent_workflow', 'resume_agent_workflow', 'cancel_agent_workflow',
      'get_agent_workflow_events',
    ]) {
      assert.ok(mcpTools.some((tool) => tool.name === workflowTool), `missing MCP tool ${workflowTool}`);
    }
    const workflowCreateTool = mcpTools.find((tool) => tool.name === 'create_agent_workflow');
    assert.ok(workflowCreateTool);
    assert.deepEqual((workflowCreateTool.inputSchema as { required?: string[] }).required, ['spec']);
    const dispatchTool = mcpTools.find((tool) => tool.name === 'dispatch_task');
    assert.ok(dispatchTool);
    const dispatchSchema = dispatchTool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
    assert.deepEqual(dispatchSchema.required, ['task']);
    assert.ok(dispatchSchema.properties?.['agent_id']);
    assert.ok(dispatchSchema.properties?.['agent_requirements']);
    assert.ok(mcpTools.some((t) => t.name === 'storage_growth'));
    assert.ok(mcpTools.some((t) => t.name === 'list_roles'));
    assert.ok(mcpTools.some((t) => t.name === 'list_nodes'));
    assert.ok(mcpTools.some((t) => t.name === 'assets_list'));
    assert.ok(mcpTools.some((t) => t.name === 'assets_duplicates'));
    assert.ok(mcpTools.some((t) => t.name === 'assets_verify'));
    assert.ok(mcpTools.some((t) => t.name === 'retention_status'));
    assert.ok(mcpTools.some((t) => t.name === 'retention_plan'));
    assert.ok(mcpTools.some((t) => t.name === 'retention_get_policy'));
    assert.ok(mcpTools.some((t) => t.name === 'retention_set_policy'));
    assert.ok(mcpTools.some((t) => t.name === 'retention_clear_policy'));
    assert.ok(mcpTools.some((t) => t.name === 'manage_project'));
  });

  it('dispatches a built-in domain role (copywriting/drafter) with default generic-report schema', async () => {
    const view = await dispatcher!.dispatchTask({
      role: 'copywriting/drafter',
      task: 'Draft a short launch announcement for KestrelDock',
      inputs: { workspace: PROJECT_ROOT, paths: ['README.md'] },
      wait_seconds: 10,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(view.result?.['summary'], 'Generated custom group output');
    assert.ok(Array.isArray(view.result?.['sections']));
  });

  it('supports user custom group/role creation, built-in override+revert, and group disable blocking via Web API', async () => {
    web = new KestrelDockWebServer(dispatcher!, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();

    // 1. Create custom group "podcast"
    const cgRes = await fetch(`${url}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'podcast',
        title: '播客制作 (Podcast)',
        description: 'Show notes and episode outlines',
      }),
    });
    assert.equal(cgRes.status, 201);
    assert.ok(fs.existsSync(path.join(userRolesDir, 'podcast', 'group.yaml')));

    // 2. Create custom role "podcast/show_notes"
    const crRes = await fetch(`${url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'podcast',
        name: 'show_notes',
        description: 'Extracts timestamps and show notes from episode transcripts',
        adapter: 'generic_agent',
        capability: 'general_research',
        soulContent: '# Role: Show Notes Writer\nSummarize episode key moments concisely.',
      }),
    });
    assert.equal(crRes.status, 201);
    assert.equal(dispatcher!.registry.requireEnabled('podcast/show_notes').source, 'user');
    const customRoleAgent = dispatcher!.agentRegistry.getAgent('role:podcast/show_notes');
    assert.ok(customRoleAgent);
    assert.equal(customRoleAgent.source, 'role_alias');
    assert.equal(customRoleAgent.effective_enabled, true);

    // 3. Dispatch the newly hot-reloaded custom role immediately!
    const customRun = await dispatcher!.dispatchTask({
      role: 'podcast/show_notes',
      task: 'Draft show notes',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 10,
    });
    assert.equal(customRun.status, 'succeeded');

    // 4. Disable group "podcast" -> dispatching its role must be blocked!
    const disRes = await fetch(`${url}/api/groups/podcast`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disRes.status, 200);
    assert.equal(dispatcher!.agentRegistry.getAgent('role:podcast/show_notes')?.effective_enabled, false);
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'podcast/show_notes',
          task: 'Should be blocked while group disabled',
          inputs: { workspace: PROJECT_ROOT },
        }),
      /group 'podcast', which is currently disabled/i,
    );

    // 5. Override built-in role "copywriting/drafter" SOUL.md without touching repo, then revert cleanly
    const ovRes = await fetch(`${url}/api/roles/copywriting/drafter`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adapter: 'generic_agent',
        capability: 'general_research',
        soulContent: '# Custom Drafter Override\nAlways write in crisp bullet points.',
      }),
    });
    assert.equal(ovRes.status, 200);
    const overridden = dispatcher!.registry.get('copywriting/drafter');
    assert.equal(overridden?.source, 'user_override');
    assert.ok(overridden?.soulContent.includes('Custom Drafter Override'));

    const revRes = await fetch(`${url}/api/roles/copywriting/drafter`, { method: 'DELETE' });
    assert.equal(revRes.status, 200);
    const revJson = (await revRes.json()) as { action: string; tombstoned?: boolean };
    assert.equal(revJson.action, 'deleted');
    assert.equal(revJson.tombstoned, true);
    assert.equal(dispatcher!.registry.get('copywriting/drafter'), undefined);
    const restoreRoleRes = await fetch(`${url}/api/roles/copywriting/drafter/restore-default`, { method: 'POST' });
    assert.equal(restoreRoleRes.status, 200);
    assert.equal(dispatcher!.registry.get('copywriting/drafter')?.source, 'builtin');

    // 6. Delete user role and custom group
    const delRoleRes = await fetch(`${url}/api/roles/podcast/show_notes`, { method: 'DELETE' });
    assert.equal(delRoleRes.status, 200);
    const delGrpRes = await fetch(`${url}/api/groups/podcast`, { method: 'DELETE' });
    assert.equal(delGrpRes.status, 200);
    assert.equal(dispatcher!.registry.getGroup('podcast'), undefined);

    // Built-in group deletion tombstones and can be restored to factory
    const badDel = await fetch(`${url}/api/groups/coding`, { method: 'DELETE' });
    assert.equal(badDel.status, 200);
    assert.equal(dispatcher!.registry.getGroup('coding'), undefined);
    const restoreGrpRes = await fetch(`${url}/api/groups/coding/restore-default`, { method: 'POST' });
    assert.equal(restoreGrpRes.status, 200);
    assert.ok(dispatcher!.registry.getGroup('coding'));
  });
});
