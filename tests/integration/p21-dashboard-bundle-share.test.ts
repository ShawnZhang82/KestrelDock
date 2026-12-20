import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { CustomToolRegistry } from '../../dispatcher/core/custom-tools.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P21 Portable Workflow Bundles & Web Dashboard Cross-User Sharing', () => {
  let tmpDir = '';
  let prevAgentsFile: string | undefined;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    if (prevAgentsFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
    else process.env['KESTRELDOCK_AGENTS_FILE'] = prevAgentsFile;
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  async function setup() {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p21-share-'));
    prevAgentsFile = process.env['KESTRELDOCK_AGENTS_FILE'];
    process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');

    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      projectsDir: path.join(tmpDir, 'projects'),
      projectsFile: path.join(tmpDir, 'projects.yaml'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      backendsFile: path.join(tmpDir, 'backends.yaml'),
      customToolsDir: path.join(tmpDir, 'tools'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseConfig,
          paths,
          security: {
            ...baseConfig.security,
            allowedWorkspaces: [PROJECT_ROOT, tmpDir],
          },
        },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir, {
          outputsDir: paths.outputsDir,
          conversationsDir: paths.conversationsDir,
        }),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
      },
    );
    await dispatcher.init();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
    const baseUrl = (await web.start()).url;
    return { paths, baseUrl };
  }

  it('exports sanitized bundle with custom tools, inspects in quarantine with P13.7 preflight, and imports as draft with conflict resolution', async () => {
    const { paths, baseUrl } = await setup();

    // 1. Register a custom tool in isolated toolsDir
    const toolReg = new CustomToolRegistry(paths.customToolsDir);
    await toolReg.createTool({
      name: 'demo_render',
      description: 'Demo chart/slide renderer',
      runtime: 'bash',
      code: '#!/usr/bin/env bash\necho "Rendering from /home/alice/work"\n',
    });

    // 2. Create & publish a host-pinned workflow referencing demo_render
    const def = {
      schemaVersion: 1,
      workflowId: 'share_demo_pipeline',
      name: 'Share Demo Pipeline',
      owner: 'alice',
      description: 'End-to-end portable workflow test',
      tags: ['p21', 'share'],
      inputSchema: { fields: { topic: { type: 'string', required: true } } },
      outputSchema: { fields: { deck: { type: 'artifact_ref', required: true } } },
      permissionRequirements: { maxTier: 'execute', allowedTools: ['custom_tool_run'] },
      compatibility: { minKdkVersion: '0.7.0' },
      placement: { scope: 'node_restricted', strategy: 'per_stage', allowedNodes: ['kdk-hub'] },
      runtimeDependencies: {
        schemaVersion: 1,
        binaries: [{ name: 'node' }],
        networkEgress: [{ host: 'speech.platform.bing.com', port: 443, required: true, reason: 'TTS' }],
      },
      maxParallel: 2,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'render_step',
          kind: 'worker_tool',
          dependsOn: [],
          allowedNodes: ['kdk-hub'],
          requiredPermissionTier: 'execute',
          toolName: 'custom_tool_run',
          toolArgs: { name: 'demo_render', dir: '/Users/alice/projects' },
        },
      ],
      edges: [],
    };
    dispatcher!.createWorkflowDraft(def, '1.0.0', { actor: 'test' });
    dispatcher!.validateWorkflowVersion('share_demo_pipeline', '1.0.0', { actor: 'test' });
    dispatcher!.publishWorkflowVersion('share_demo_pipeline', '1.0.0', { actor: 'test' });

    // 3. Export via Web Dashboard REST API (default sanitize=true)
    const expRes = await fetch(`${baseUrl}/api/workflows/share_demo_pipeline/versions/1.0.0/bundle`);
    assert.equal(expRes.status, 200);
    const expJson = (await expRes.json()) as {
      ok: boolean;
      bundle: {
        manifest: { workflowId: string; version: string; sanitizedForSharing: boolean; bundledTools: Array<{ name: string }> };
        files: Array<{ path: string; content: string }>;
      };
      sanitizeReport: { strippedNodePins: boolean; strippedLocalPathCount: number };
    };
    assert.equal(expJson.ok, true);
    assert.equal(expJson.sanitizeReport.strippedNodePins, true);
    assert.ok(expJson.sanitizeReport.strippedLocalPathCount >= 2);
    assert.equal(expJson.bundle.manifest.sanitizedForSharing, true);
    assert.equal(expJson.bundle.manifest.bundledTools.length, 1);
    assert.equal(expJson.bundle.manifest.bundledTools[0]?.name, 'demo_render');

    // 4. Inspect uploaded bundle in quarantine (read-only + P13.7 placement preflight)
    const inspRes = await fetch(`${baseUrl}/api/workflows/bundles/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: expJson.bundle, resolve_placement: true }),
    });
    assert.equal(inspRes.status, 200);
    const inspJson = (await inspRes.json()) as {
      ok: boolean;
      bundledTools: Array<{ name: string; codePreview: string }>;
      networkEgressHosts: Array<{ host: string }>;
      placement?: { ok: boolean; stages: Array<{ dependencyDiff?: Record<string, { status: string }> }> };
    };
    assert.equal(inspJson.ok, true);
    assert.equal(inspJson.bundledTools.length, 1);
    assert.ok(inspJson.bundledTools[0]?.codePreview.includes('$HOME/work'));
    assert.equal(inspJson.networkEgressHosts[0]?.host, 'speech.platform.bing.com');
    assert.ok(inspJson.placement?.stages[0]?.dependencyDiff);

    // 5. Import into same catalog with conflict_policy=fail -> 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/api/workflows/bundles/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: expJson.bundle, conflict_policy: 'fail' }),
    });
    assert.equal(conflictRes.status, 409);

    // 6. Import with conflict_policy=bump_version -> 201 Created in draft state (never auto-published)
    const impRes = await fetch(`${baseUrl}/api/workflows/bundles/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: expJson.bundle, conflict_policy: 'bump_version', install_tools: true }),
    });
    assert.equal(impRes.status, 201);
    const impJson = (await impRes.json()) as {
      ok: boolean;
      version: { workflowId: string; version: string; state: string; active: boolean };
    };
    assert.equal(impJson.ok, true);
    assert.equal(impJson.version.workflowId, 'share_demo_pipeline');
    assert.equal(impJson.version.version, '1.0.1');
    assert.equal(impJson.version.state, 'draft');
    assert.equal(impJson.version.active, false);

    // 7. Tampered bundle is rejected with 422 on both inspect and import
    const tampered = structuredClone(expJson.bundle);
    tampered.files[1]!.content += '\n# tampered\n';
    const tampInsp = await fetch(`${baseUrl}/api/workflows/bundles/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: tampered }),
    });
    assert.equal(tampInsp.status, 422);
    const tampImp = await fetch(`${baseUrl}/api/workflows/bundles/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: tampered, conflict_policy: 'rename_id' }),
    });
    assert.equal(tampImp.status, 422);
  });

  it('blocks Web Dashboard export when a bundled custom tool contains a leaked secret', async () => {
    const { paths, baseUrl } = await setup();

    const toolReg = new CustomToolRegistry(paths.customToolsDir);
    await toolReg.createTool({
      name: 'leaky_tool',
      description: 'Tool with hardcoded key',
      runtime: 'bash',
      code: '#!/usr/bin/env bash\nexport OPENAI_API_KEY="sk-abcdef1234567890abcdef1234567890"\n',
    });

    const def = {
      schemaVersion: 1,
      workflowId: 'leaky_wf',
      name: 'Leaky WF',
      owner: 'alice',
      description: 'Should be blocked on export',
      tags: ['test'],
      inputSchema: { fields: {} },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'execute', allowedTools: ['custom_tool_run'] },
      compatibility: { minKdkVersion: '0.7.0' },
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      maxParallel: 1,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'step1',
          kind: 'worker_tool',
          dependsOn: [],
          toolName: 'custom_tool_run',
          toolArgs: { name: 'leaky_tool' },
        },
      ],
      edges: [],
    };
    dispatcher!.createWorkflowDraft(def, '1.0.0', { actor: 'test' });

    const expRes = await fetch(`${baseUrl}/api/workflows/leaky_wf/versions/1.0.0/bundle`);
    assert.equal(expRes.status, 422);
    const expJson = (await expRes.json()) as { error: { code: string } };
    assert.equal(expJson.error.code, 'export_secret_detected');
  });
});
