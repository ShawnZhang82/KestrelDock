import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { computeCustomToolSha256, CustomToolRegistry } from '../../dispatcher/core/custom-tools.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { MCP_TOOL_GROUPS } from '../../dispatcher/core/mcp-tool-groups.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P24 Workflow Fleet Readiness, Sync-Tools & Pull-Tool REST + MCP API', () => {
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
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p24-api-'));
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

  it('serves fleet-readiness, sync-tools dry-run, pull-tool validation, Dashboard UI markers, and MCP tool group coverage', async () => {
    const { paths, baseUrl } = await setup();

    const reg = new CustomToolRegistry(paths.customToolsDir);
    const code = '#!/usr/bin/env node\nconsole.log("p24-api-tool");\n';
    await reg.createTool({ name: 'p24_render', description: 'P24 API render tool', runtime: 'node', code });
    const sha = computeCustomToolSha256(code);

    dispatcher!.createWorkflowDraft(
      {
        schemaVersion: 1,
        workflowId: 'p24.api_demo',
        name: 'P24 API Demo',
        owner: 'platform',
        description: 'Demo workflow for REST/MCP verification',
        tags: ['p24'],
        inputSchema: { fields: {} },
        outputSchema: { fields: {} },
        permissionRequirements: { maxTier: 'execute' },
        compatibility: { minKdkVersion: '0.7.5' },
        placement: { scope: 'fleet_portable', strategy: 'per_stage' },
        runtimeDependencies: {
          schemaVersion: 1,
          customTools: [{ name: 'p24_render', runtime: 'node', sha256: sha }],
        },
        maxParallel: 1,
        failurePolicy: 'stop',
        nodes: [
          {
            id: 'render_step',
            kind: 'worker_tool',
            dependsOn: [],
            toolName: 'custom_tool_run',
            toolArgs: { name: 'p24_render' },
          },
        ],
        edges: [],
      },
      '1.0.0',
    );
    dispatcher!.validateWorkflowVersion('p24.api_demo', '1.0.0');
    dispatcher!.publishWorkflowVersion('p24.api_demo', '1.0.0');

    // 1. GET /api/workflows/:id/fleet-readiness
    const readinessRes = await fetch(`${baseUrl}/api/workflows/p24.api_demo/fleet-readiness`);
    assert.equal(readinessRes.status, 200);
    const readiness = (await readinessRes.json()) as Record<string, unknown>;
    assert.equal(readiness['workflowId'], 'p24.api_demo');
    assert.equal(readiness['version'], '1.0.0');
    assert.ok(Array.isArray(readiness['nodes']));
    assert.ok(Array.isArray(readiness['referencedCustomTools']));

    // 2. POST /api/workflows/:id/sync-tools (dry_run)
    const syncRes = await fetch(`${baseUrl}/api/workflows/p24.api_demo/sync-tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as Record<string, unknown>;
    assert.equal(syncJson['ok'], true);
    assert.equal(syncJson['dryRun'], true);

    // 3. POST /api/workflows/tools/pull rejects local Hub node cleanly
    const pullRes = await fetch(`${baseUrl}/api/workflows/tools/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_node_id: dispatcher!.nodeFederation.localNodeId,
        tool_name: 'p24_render',
      }),
    });
    assert.equal(pullRes.status, 400);
    const pullErr = (await pullRes.json()) as { error?: { code?: string } };
    assert.equal(pullErr.error?.code, 'cannot_pull_from_local_node');

    // 4. Dashboard HTML renders the P24 Fleet Readiness & Tool Collaboration panel
    const htmlRes = await fetch(`${baseUrl}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Fleet Readiness & Tool Collaboration (P24)'));
    assert.ok(html.includes('/fleet-readiness'));
    assert.ok(html.includes('/sync-tools'));
    assert.ok(html.includes('/api/workflows/tools/pull'));

    // 5. MCP tool group registration & read-only guard enforcement
    assert.ok(MCP_TOOL_GROUPS.workflow.includes('get_workflow_fleet_readiness'));
    assert.ok(MCP_TOOL_GROUPS.workflow.includes('sync_workflow_tools'));
    assert.ok(MCP_TOOL_GROUPS.workflow.includes('pull_workflow_tool_from_node'));

    const roMcp = createKestrelDockMcpServer(dispatcher!, { readOnly: true }) as unknown as {
      _requestHandlers: Map<string, (req: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>>;
    };
    const callTool = roMcp._requestHandlers.get('tools/call')!;
    const roReadiness = await callTool({
      method: 'tools/call',
      params: { name: 'get_workflow_fleet_readiness', arguments: { workflow_id: 'p24.api_demo' } },
    });
    assert.notEqual(roReadiness.isError, true);
    const roSync = await callTool({
      method: 'tools/call',
      params: { name: 'sync_workflow_tools', arguments: { workflow_id: 'p24.api_demo', dry_run: true } },
    });
    assert.equal(roSync.isError, true);
    const roPull = await callTool({
      method: 'tools/call',
      params: { name: 'pull_workflow_tool_from_node', arguments: { source_node_id: 'mac-m5', tool_name: 'p24_render' } },
    });
    assert.equal(roPull.isError, true);
  });
});
