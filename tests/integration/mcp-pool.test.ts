import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  interpolateEnvString,
  McpClientPool,
} from '../../dispatcher/core/mcp-client-pool.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { redactSensitiveText } from '../../dispatcher/core/secret-hygiene.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { ChatCompletionRequest, InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const PROJECT_ROOT = path.resolve(process.cwd());

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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

function policyGateBackend(): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    apiKey: 'test-policy-gate',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      latencyMs: 1,
      models: ['policy-gate-mock'],
    }),
    chatCompletion: async () => {
      throw new Error('policyGateBackend must not be called by the policy rejection test.');
    },
  };
}

/**
 * Writes a real stdio MCP server (simulating Blender MCP) to a temp .mjs file
 * so we exercise the real @modelcontextprotocol/sdk StdioClientTransport end-to-end.
 */
async function writeMockStdioMcpServer(dir: string): Promise<string> {
  const sdkServerIndex = path.join(
    PROJECT_ROOT,
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'dist',
    'esm',
    'server',
    'index.js',
  );
  const sdkServerStdio = path.join(
    PROJECT_ROOT,
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'dist',
    'esm',
    'server',
    'stdio.js',
  );
  const sdkTypes = path.join(
    PROJECT_ROOT,
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'dist',
    'esm',
    'types.js',
  );

  const scriptPath = path.join(dir, 'mock-blender-mcp.mjs');
  const script = `
import { Server } from ${JSON.stringify(sdkServerIndex)};
import { StdioServerTransport } from ${JSON.stringify(sdkServerStdio)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypes)};

let activeCalls = 0;
let maxObservedOverlap = 0;

const server = new Server(
  { name: 'mock-blender-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'get_scene_info',
      description: 'Inspect current Blender scene objects and camera',
      inputSchema: {
        type: 'object',
        properties: {
          include_materials: { type: 'boolean' },
        },
      },
    },
    {
      name: 'render_preview',
      description: 'Render viewport screenshot as PNG image',
      inputSchema: {
        type: 'object',
        properties: {
          camera: { type: 'string' },
        },
      },
    },
    {
      name: 'slow_op',
      description: 'Simulates exclusive single-scene Blender mutation',
      inputSchema: {
        type: 'object',
        properties: {
          delay_ms: { type: 'number' },
          tag: { type: 'string' },
        },
      },
    },
    {
      name: 'dangerous_shell',
      description: 'Should never be exposed when not in role allowlist',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === 'get_scene_info') {
    const token = process.env.MOCK_BLENDER_TOKEN || 'unset';
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            scene: 'StudioScene',
            objects: ['Cube', 'KeyLight', 'MainCamera'],
            include_materials: Boolean(args.include_materials),
            token_seen: token,
          }),
        },
      ],
    };
  }
  if (name === 'render_preview') {
    return {
      content: [
        { type: 'text', text: 'Rendered preview from camera ' + (args.camera || 'MainCamera') },
        { type: 'image', mimeType: 'image/png', data: ${JSON.stringify(TINY_PNG_BASE64)} },
      ],
    };
  }
  if (name === 'slow_op') {
    activeCalls += 1;
    if (activeCalls > maxObservedOverlap) maxObservedOverlap = activeCalls;
    const delay = Number(args.delay_ms || 120);
    await new Promise((r) => setTimeout(r, delay));
    const observed = maxObservedOverlap;
    activeCalls -= 1;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ tag: args.tag || 'op', maxObservedOverlap: observed }),
        },
      ],
    };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: 'Unknown tool: ' + name }],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  await fsp.writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('Global MCP Client Pool, Tool Allowlists, Multi-Turn Calling & Web UI', () => {
  let tmpDir: string;
  let userRolesDir: string;
  let mcpServersFile: string;
  let mockServerScript: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-mcp-pool-'));
    userRolesDir = path.join(tmpDir, 'user-roles');
    mcpServersFile = path.join(tmpDir, 'mcp_servers.yaml');
    mockServerScript = await writeMockStdioMcpServer(tmpDir);
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    if (dispatcher) {
      await dispatcher.mcpPool.closeAll();
      dispatcher.shutdown();
      dispatcher = null;
    }
    delete process.env['MOCK_BLENDER_TOKEN'];
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('interpolates ${ENV_VAR} at runtime without persisting raw secrets to disk', () => {
    const out = interpolateEnvString('Bearer ${MY_SECRET_KEY}', {
      MY_SECRET_KEY: 'top-secret-123',
    });
    assert.equal(out, 'Bearer top-secret-123');
    assert.equal(redactSensitiveText('captured=' + out), 'captured=Bearer [REDACTED]');
    assert.throws(
      () => interpolateEnvString('Bearer ${MISSING_VAR}', {}),
      /Missing required environment variable 'MISSING_VAR'/,
    );
  });

  it('registers MCP server once, discovers tools, caches them, and enforces max_concurrency=1 lock', async () => {
    process.env['MOCK_BLENDER_TOKEN'] = 'env-injected-ok';
    const pool = new McpClientPool(mcpServersFile);

    // Built-in presets include blender, remotion, google_flow
    const presetIds = pool.listPresets().map((p) => p.id);
    assert.ok(presetIds.includes('blender'));
    assert.ok(presetIds.includes('remotion'));
    assert.ok(presetIds.includes('google_flow'));

    await pool.saveServer({
      id: 'blender',
      transport: 'stdio',
      command: process.execPath,
      args: [mockServerScript],
      env: { MOCK_BLENDER_TOKEN: '${MOCK_BLENDER_TOKEN}' },
      network_policy: 'local_only',
      max_concurrency: 1,
      tool_timeout_seconds: 60,
      idle_ttl_seconds: 300,
    });

    // Secret placeholder must stay unexpanded in YAML on disk
    const rawYaml = fs.readFileSync(mcpServersFile, 'utf8');
    assert.ok(rawYaml.includes('${MOCK_BLENDER_TOKEN}'));
    assert.ok(!rawYaml.includes('env-injected-ok'));

    // Test & discover tools
    const testRes = await pool.testAndDiscover('blender');
    assert.equal(testRes.ok, true);
    assert.equal(testRes.tools.length, 4);
    assert.deepEqual(
      testRes.tools.map((t) => t.name),
      ['dangerous_shell', 'get_scene_info', 'render_preview', 'slow_op'],
    );

    // Verify env expansion worked at runtime
    const infoRes = await pool.callTool('blender', 'get_scene_info', { include_materials: true });
    assert.equal(infoRes.ok, true);
    assert.ok(infoRes.text.includes('env-injected-ok'));

    // Verify max_concurrency: 1 serializes concurrent calls cleanly (Blender single-scene safety)
    const [r1, r2] = await Promise.all([
      pool.callTool('blender', 'slow_op', { delay_ms: 120, tag: 'first' }),
      pool.callTool('blender', 'slow_op', { delay_ms: 120, tag: 'second' }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    const p1 = JSON.parse(r1.text) as { maxObservedOverlap: number };
    const p2 = JSON.parse(r2.text) as { maxObservedOverlap: number };
    assert.equal(p1.maxObservedOverlap, 1);
    assert.equal(p2.maxObservedOverlap, 1);

    await pool.closeAll();
  });

  it('runs multi-turn Function-Calling in GenericAgentAdapter with strict allowlist & image artifact persistence', async () => {
    process.env['MOCK_BLENDER_TOKEN'] = 'multi-turn-token';
    const seenRequests: ChatCompletionRequest[] = [];
    let callIdx = 0;

    const multiTurnBackend: InferenceBackend = {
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
        models: ['mock-qwen'],
      }),
      chatCompletion: async (req) => {
        seenRequests.push(req);
        callIdx += 1;

        if (callIdx === 1) {
          // Turn 1: model requests 2 allowed tools + 1 unauthorized tool to test hard guard
          return {
            content: '',
            finishReason: 'tool_calls',
            model: req.model,
            toolCalls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'mcp__blender__get_scene_info',
                  arguments: JSON.stringify({ include_materials: true }),
                },
              },
              {
                id: 'call_2',
                type: 'function',
                function: {
                  name: 'mcp__blender__render_preview',
                  arguments: JSON.stringify({ camera: 'MainCamera' }),
                },
              },
              {
                id: 'call_3',
                type: 'function',
                function: {
                  name: 'mcp__blender__dangerous_shell',
                  arguments: '{}',
                },
              },
            ],
            usage: {
              promptTokens: 200,
              completionTokens: 45,
              cachedTokens: 150,
              reasoningTokens: 0,
              totalTokens: 245,
            },
          };
        }

        // Turn 2: model returns final structured report referencing tool outputs
        return {
          content: JSON.stringify({
            summary: 'Inspected StudioScene and rendered MainCamera preview via Blender MCP.',
            sections: [
              {
                title: 'Scene Inspection',
                content: 'Objects found: Cube, KeyLight, MainCamera.',
              },
            ],
            notes: ['Viewport preview saved as PNG artifact.'],
          }),
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 320,
            completionTokens: 60,
            cachedTokens: 200,
            reasoningTokens: 0,
            totalTokens: 380,
          },
        };
      },
    };

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', multiTurnBackend]]),
      },
    );
    await dispatcher.init();

    // Configure global MCP server once
    await dispatcher.mcpPool.saveServer({
      id: 'blender',
      transport: 'stdio',
      command: process.execPath,
      args: [mockServerScript],
      env: { MOCK_BLENDER_TOKEN: '${MOCK_BLENDER_TOKEN}' },
      network_policy: 'local_only',
      max_concurrency: 1,
    });

    // Bind only 2 allowlisted tools to a custom role under video/
    await dispatcher.roleManager.saveRole({
      group: 'video',
      name: 'blender_artist',
      description: 'Local Blender 3D assistant',
      adapter: 'generic_agent',
      capability: 'general_research',
      data_policy: 'local_only',
      mcp_tools: [
        { server: 'blender', allow: ['get_scene_info', 'render_preview'] },
      ],
      max_turns: 4,
      soulContent: '# Role: Blender Artist\nInspect scenes and capture viewport previews.',
    });
    dispatcher.reloadRegistry();

    const view = await dispatcher.dispatchTask({
      role: 'video/blender_artist',
      task: 'Inspect the current Blender scene and capture a viewport preview.',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(seenRequests.length, 2);
    // Only the 2 allowlisted MCP tools + declared read workspace tool (sorted deterministically) were sent to the model
    assert.deepEqual(
      seenRequests[0]!.tools?.map((t) => t.function.name),
      ['mcp__blender__get_scene_info', 'mcp__blender__render_preview', 'read'],
    );

    // Turn 2 messages contain tool outputs: 2 succeeded, 1 unauthorized denied
    const turn2ToolMsgs = seenRequests[1]!.messages.filter((m) => m.role === 'tool');
    assert.equal(turn2ToolMsgs.length, 3);
    assert.ok(String(turn2ToolMsgs[0]!.content).includes('StudioScene'));
    assert.ok(String(turn2ToolMsgs[1]!.content).includes('mcp-blender-1.png'));
    assert.ok(String(turn2ToolMsgs[2]!.content).includes('Unauthorized or unknown tool'));

    // Image artifact from Blender MCP was persisted
    assert.ok(view.artifacts.some((a) => a.name === 'mcp-blender-1.png'));
    assert.equal(view.metrics?.turns, 2);
    assert.equal(view.metrics?.modelCalls, 2);
    assert.equal(view.metrics?.toolCalls, 3);
  });

  it('enforces local_only vs allow_egress hard policy and blocks cloud override of mcp_tools', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', policyGateBackend()]]),
      },
    );
    await dispatcher.init();

    // Register cloud egress MCP server (like Google Flow)
    await dispatcher.mcpPool.saveServer({
      id: 'google_flow',
      transport: 'streamable_http',
      url: 'https://example.invalid/mcp',
      network_policy: 'allow_egress',
      max_concurrency: 2,
      tool_timeout_seconds: 600,
    });

    // Save a local_only role referencing allow_egress MCP -> must fail dispatch & validation
    await dispatcher.roleManager.saveRole({
      group: 'video',
      name: 'leaky_role',
      description: 'Should be blocked by local_only guard',
      adapter: 'generic_agent',
      capability: 'general_research',
      data_policy: 'local_only',
      mcp_tools: [{ server: 'google_flow', allow: ['generate_video'] }],
      soulContent: '# Leaky role test',
    });
    dispatcher.reloadRegistry();

    const validation = dispatcher.roleManager.validateAll(dispatcher.mcpPool);
    assert.equal(validation.ok, false);
    assert.ok(validation.errors.some((e) => e.includes('local_only')));

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'video/leaky_role',
          task: 'Try to call cloud MCP from local_only role',
          inputs: { workspace: PROJECT_ROOT },
        }),
      (err: unknown) =>
        err instanceof PolicyViolationError && err.code === 'data_policy_violation',
    );

    // Cloud agent attempting to inject mcp_tools at request time -> forbidden_override
    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'coding/scout',
          task: 'Sneak in mcp_tools',
          inputs: {
            workspace: PROJECT_ROOT,
            extra: { mcp_tools: [{ server: 'google_flow', allow: ['*'] }] },
          },
        }),
      (err: unknown) =>
        err instanceof PolicyViolationError && err.code === 'forbidden_override',
    );
  });

  it('serves /api/mcp-servers CRUD + test endpoints and renders valid bilingual Dashboard JS', async () => {
    // 1. Validate Dashboard HTML inline script compiles cleanly with zero JS syntax errors
    const html = renderDashboardHtml();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], 'Dashboard HTML should contain an inline <script>');
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));
    assert.ok(html.includes('id="navMcp"'));
    assert.ok(html.includes('MCP 服务'));

    // 2. Test Web Server MCP APIs
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir,
            mcpServersFile,
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
      },
    );
    await dispatcher.init();

    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const info = await web.start();

    // PUT /api/mcp-servers/blender
    const putRes = await fetch(`${info.url}/api/mcp-servers/blender`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transport: 'stdio',
        command: process.execPath,
        args: [mockServerScript],
        network_policy: 'local_only',
        max_concurrency: 1,
        tool_timeout_seconds: 300,
      }),
    });
    assert.equal(putRes.status, 200);

    // POST /api/mcp-servers/blender/test
    const testRes = await fetch(`${info.url}/api/mcp-servers/blender/test`, { method: 'POST' });
    assert.equal(testRes.status, 200);
    const testData = (await testRes.json()) as { ok: boolean; tools: Array<{ name: string }> };
    assert.equal(testData.ok, true);
    assert.equal(testData.tools.length, 4);

    // GET /api/mcp-servers returns cached tools and presets
    const listRes = await fetch(`${info.url}/api/mcp-servers`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as {
      servers: Array<{ id: string; discovered_tool_count: number }>;
      presets: Array<{ id: string }>;
    };
    assert.equal(listData.servers.length, 1);
    assert.equal(listData.servers[0]!.discovered_tool_count, 4);
    assert.ok(listData.presets.some((p) => p.id === 'google_flow'));

    // PUT /api/mcp-servers/google_flow (allow_egress)
    const flowRes = await fetch(`${info.url}/api/mcp-servers/google_flow`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transport: 'streamable_http',
        url: 'https://example.invalid/mcp',
        network_policy: 'allow_egress',
        max_concurrency: 2,
      }),
    });
    assert.equal(flowRes.status, 200);

    // Binding allow_egress MCP to a local_only role via Web API must fail atomically with 400
    const badRoleRes = await fetch(`${info.url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'video',
        name: 'flow_director',
        adapter: 'generic_agent',
        capability: 'general_research',
        data_policy: 'local_only',
        mcp_tools: [{ server: 'google_flow', allow: ['generate_video'] }],
        soulContent: '# Flow Director',
      }),
    });
    assert.equal(badRoleRes.status, 400);
    // Verify it was NOT written to disk
    assert.equal(dispatcher.registry.get('video/flow_director'), undefined);

    // Switching to cloud_allowed succeeds cleanly
    const goodRoleRes = await fetch(`${info.url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'video',
        name: 'flow_director',
        adapter: 'generic_agent',
        capability: 'general_research',
        data_policy: 'cloud_allowed',
        mcp_tools: [{ server: 'google_flow', allow: ['generate_video'] }],
        soulContent: '# Flow Director',
      }),
    });
    assert.equal(goodRoleRes.status, 201);
    assert.equal(dispatcher.registry.get('video/flow_director')?.mcp_tools.length, 1);
  });
});
