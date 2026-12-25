import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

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
        summary: 'Workflow skill pin smoke ok',
        sections: [{ title: 'Result', content: 'ok' }],
        notes: [],
      }),
      finishReason: 'stop',
      model: req.model,
      usage: {
        promptTokens: 50,
        completionTokens: 20,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 70,
      },
    }),
  };
}

describe('P32.4 Role Skills REST API, atomic validation, CLI, and Workflow skillRefs pinning', () => {
  let tmpDir: string;
  let userRolesDir: string;
  let userSkillsDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p32-api-'));
    userRolesDir = path.join(tmpDir, 'roles');
    userSkillsDir = path.join(tmpDir, 'skills');
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseCfg.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      userRolesDir,
      userSkillsDir,
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          capabilityBindings: {
            ...baseCfg.capabilityBindings,
            general_research: {
              capability: 'general_research',
              backend: 'local_primary',
              model_id: 'mock',
              adapter: null,
              reasoning_mode: 'off',
              max_context_tokens: 32768,
              max_output_tokens: 2048,
            },
          },
          paths,
        },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({
              pressureLevel: 'normal' as const,
              timestamp: new Date().toISOString(),
            }),
          },
        },
        backends: new Map([['local_primary', mockBackend()]]),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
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

  it('validates skills before writing role.yaml so failed saves leave disk clean', async () => {
    await assert.rejects(
      () =>
        dispatcher!.roleManager.saveRole({
          group: 'custom',
          name: 'broken_skill_role',
          description: 'should not persist',
          adapter: 'generic_agent',
          capability: 'general_research',
          tools: ['read'],
          skills: ['office/word-docs'],
          soulContent: '# Broken Skill Role\n',
        }),
      /requires missing tool\(s\): office_create_docx/i,
    );
    const badYaml = path.join(userRolesDir, 'custom', 'broken_skill_role', 'role.yaml');
    assert.equal(fs.existsSync(badYaml), false, 'must not write broken role.yaml on validation failure');
    assert.equal(dispatcher!.roleManager.loadRegistry().get('custom/broken_skill_role'), undefined);
  });

  it('exposes /api/skills, preview endpoint, and /api/roles skill binding CRUD', async () => {
    web = new KestrelDockWebServer(dispatcher!, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();

    const listRes = await fetch(`${url}/api/skills`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { skills: Array<{ id: string; ref: string }> };
    assert.ok(listData.skills.some((s) => s.id === 'coding/code-review' && s.ref === 'coding/code-review@1.0.0'));

    const showRes = await fetch(`${url}/api/skills/coding/code-review`);
    assert.equal(showRes.status, 200);
    const showData = (await showRes.json()) as { skill: { id: string; content: string } };
    assert.equal(showData.skill.id, 'coding/code-review');
    assert.ok(showData.skill.content.includes('Boundary & Input Validation'));
    assert.equal(showData.skill.content.includes('required_tools:'), false);

    const missingRes = await fetch(`${url}/api/skills/coding/does-not-exist`);
    assert.equal(missingRes.status, 404);

    const badCreate = await fetch(`${url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'custom',
        name: 'api_bad',
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read'],
        skills: ['office/word-docs'],
        soulContent: '# Bad API Role',
      }),
    });
    assert.equal(badCreate.status, 400);

    const goodCreate = await fetch(`${url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'custom',
        name: 'api_doc_writer',
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read', 'office_create_docx'],
        skills: ['office/word-docs'],
        soulContent: '# API Doc Writer',
      }),
    });
    assert.equal(goodCreate.status, 201);
    const createdJson = (await goodCreate.json()) as { role: { id: string; skills: string[] } };
    assert.deepEqual(createdJson.role.skills, ['office/word-docs']);

    const groupsRes = await fetch(`${url}/api/groups`);
    assert.equal(groupsRes.status, 200);
    const groupsJson = (await groupsRes.json()) as {
      groups: Array<{ id: string; roles: Array<{ id: string; skills: string[]; skill_refs: string[] }> }>;
    };
    const customGroup = groupsJson.groups.find((g) => g.id === 'custom');
    const foundRole = customGroup?.roles.find((r) => r.id === 'custom/api_doc_writer');
    assert.ok(foundRole);
    assert.deepEqual(foundRole.skills, ['office/word-docs']);
    assert.deepEqual(foundRole.skill_refs, ['office/word-docs@1.0.0']);

    const clearRes = await fetch(`${url}/api/roles/custom/api_doc_writer`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adapter: 'generic_agent',
        capability: 'general_research',
        tools: ['read'],
        skills: [],
        soulContent: '# API Doc Writer Cleared',
      }),
    });
    assert.equal(clearRes.status, 200);
    const clearedJson = (await clearRes.json()) as { role: { skills: string[] } };
    assert.deepEqual(clearedJson.role.skills, []);
  });

  it('pins sorted skillRefs (id@version) into P15 workflow run snapshot stageBindings', async () => {
    // Pass explicit capabilityBindings & wait for health sample so placement resolves cleanly.
    const res = await dispatcher!.runEphemeralDag({
      version: 1,
      name: 'p32-skill-refs-snapshot',
      max_parallel: 1,
      failure_policy: 'stop',
      nodes: [
        {
          id: 'draft_doc',
          task: 'Draft a short note',
          agent_id: 'builtin:copywriting/drafter',
          inputs: { workspace: tmpDir },
          depends_on: [],
        },
      ],
    });
    assert.equal(res.engine, 'p15_ephemeral');
    const binding = res.run.snapshot.stageBindings.find((b) => b.nodeId === 'draft_doc');
    assert.ok(binding);
    assert.equal(binding.roleBinding, 'copywriting/drafter');
    assert.deepEqual(binding.skillRefs, ['office/word-docs@1.0.0']);
    // Let the background stage finish cleanly before teardown.
    await dispatcher!.waitForWorkflowRun(res.run.runId, 15);
  });

  it('supports `kdk skill list|show|validate` CLI subcommands', async () => {
    const cliEntry = path.join(PROJECT_ROOT, 'dist', 'dispatcher', 'cli', 'index.js');
    const env = {
      ...process.env,
      KDK_HOME: tmpDir,
      KESTRELDOCK_USER_ROLES_DIR: userRolesDir,
      KESTRELDOCK_USER_SKILLS_DIR: userSkillsDir,
    };

    const listOut = await execFileAsync(process.execPath, [cliEntry, 'skill', 'list', '--json'], {
      cwd: PROJECT_ROOT,
      env,
    });
    const listJson = JSON.parse(listOut.stdout) as { skills: Array<{ id: string; ref: string }> };
    assert.ok(listJson.skills.some((s) => s.ref === 'coding/code-review@1.0.0'));

    const showOut = await execFileAsync(
      process.execPath,
      [cliEntry, 'skill', 'show', 'coding/code-review', '--json'],
      { cwd: PROJECT_ROOT, env },
    );
    const showJson = JSON.parse(showOut.stdout) as { id: string; content: string };
    assert.equal(showJson.id, 'coding/code-review');
    assert.ok(showJson.content.includes('Evidence Discipline'));

    const valOut = await execFileAsync(process.execPath, [cliEntry, 'skill', 'validate'], {
      cwd: PROJECT_ROOT,
      env,
    });
    const valJson = JSON.parse(valOut.stdout) as { ok: boolean; skills_count: number; bound_roles_count: number };
    assert.equal(valJson.ok, true);
    assert.equal(valJson.skills_count, 5);
    assert.equal(valJson.bound_roles_count, 8);
  });
});
