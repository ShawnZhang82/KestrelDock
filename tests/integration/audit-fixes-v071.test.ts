import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runDeterministicTool } from '../../dispatcher/adapters/tool-worker.js';
import { executeWorkspaceTool } from '../../dispatcher/adapters/workspace-tools.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { ReleaseUpgradeManager } from '../../dispatcher/core/release-updater.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import {
  buildWorkflowBundleV1,
  inspectWorkflowBundleV1,
  type WorkflowBundleArchiveV1,
} from '../../dispatcher/pro/workflow-bundle.js';
import type { WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function makeSimpleWorkflow(workflowId: string): WorkflowDefinitionV1 {
  return {
    schemaVersion: 1,
    workflowId,
    name: 'Audit Test Workflow',
    owner: 'platform',
    description: 'Regression test workflow',
    tags: ['test'],
    inputSchema: { fields: { topic: { type: 'string', required: false } } },
    outputSchema: { fields: { summary: { type: 'string', required: false } } },
    permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'custom_tool_run'] },
    compatibility: { minKdkVersion: '0.5.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'step_1',
        kind: 'worker_tool',
        dependsOn: [],
        toolName: 'shell_exec',
        toolArgs: { command: 'echo ok' },
      },
    ],
    edges: [],
  };
}

describe('Full code-review regression fixes', () => {
  let tmpDir: string;
  let dispatchers: KestrelDockDispatcher[];
  let webServers: KestrelDockWebServer[];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-audit-fixes-'));
    dispatchers = [];
    webServers = [];
  });

  afterEach(async () => {
    for (const w of webServers.reverse()) {
      await w.close().catch(() => {});
    }
    for (const d of dispatchers.reverse()) {
      try { d.shutdown(); } catch {}
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function createDispatcher(sub: string): Promise<{ dispatcher: KestrelDockDispatcher; dir: string }> {
    const dir = path.join(tmpDir, sub);
    const runsDir = path.join(dir, 'runs');
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(dir, 'state.sqlite'), runsDir);
    const dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir,
            workspacesDir: path.join(dir, 'workspaces'),
            userRolesDir: path.join(dir, 'user-roles'),
            customToolsDir: path.join(dir, 'custom-tools'),
            mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
            workersFile: path.join(dir, 'workers.yaml'),
            nodesFile: path.join(dir, 'nodes.yaml'),
            gatewayFile: path.join(dir, 'gateway.yaml'),
            sqliteDb: path.join(dir, 'state.sqlite'),
          },
        },
        stateStore: store,
        nodeFederation: new NodeFederationManager(path.join(dir, 'nodes.yaml'), {
          localNodeId: `node-${sub}`,
        }),
        workflowPlatform: new ProWorkflowPlatformEngine(),
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
    dispatchers.push(dispatcher);
    return { dispatcher, dir };
  }

  it('cleans up process exit listener and PID file on shutdown without leaking listeners', async () => {
    const beforeCount = process.listenerCount('exit');
    for (let i = 0; i < 6; i++) {
      const { dispatcher, dir } = await createDispatcher(`leak-${i}`);
      const pidPath = path.join(dir, 'runs', '.dispatcher.pid');
      assert.equal(fs.existsSync(pidPath), true);
      dispatcher.shutdown();
      assert.equal(fs.existsSync(pidPath), false, '.dispatcher.pid should be removed on shutdown');
    }
    assert.equal(
      process.listenerCount('exit'),
      beforeCount,
      'process exit listener count must not grow across dispatcher init/shutdown cycles',
    );
  });

  it('prevents concurrent ReleaseUpgradeManager.startUpgrade race while previewUpgrade is in flight', async () => {
    const dir = path.join(tmpDir, 'upgrade-race');
    await fsp.mkdir(dir, { recursive: true });
    let releaseProbe!: () => void;
    const probeBarrier = new Promise<void>((resolve) => { releaseProbe = resolve; });

    const manager = new ReleaseUpgradeManager({
      projectRoot: PROJECT_ROOT,
      nodesFilePath: path.join(dir, 'nodes.yaml'),
      userDataDir: dir,
      listRegisteredNodes: () => [],
      probeAllNodes: async () => {
        await probeBarrier;
        return [];
      },
      createBackup: async (outDir) => ({ backupDir: outDir }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v0.7.0',
            name: 'KestrelDock v0.7.0',
            html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.7.0',
            assets: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof globalThis.fetch,
    });

    const firstPromise = manager.startUpgrade({ scope: 'nodes', confirm: true });
    await assert.rejects(
      () => manager.startUpgrade({ scope: 'nodes', confirm: true }),
      /already running/i,
    );
    releaseProbe();
    const first = await firstPromise;
    assert.ok(first.job_id);
  });

  it('ignores spoofed sizeBytes and malformed file entries in inspectWorkflowBundleV1', () => {
    const built = buildWorkflowBundleV1({
      version: '1.0.0',
      definition: makeSimpleWorkflow('audit.bundle.size'),
    });
    assert.equal(built.ok, true);
    const tampered: WorkflowBundleArchiveV1 = {
      manifest: built.bundle!.manifest,
      files: [
        {
          ...built.bundle!.files[0]!,
          sizeBytes: -99999999,
        },
        // Malformed entry with non-string content must produce validation issue instead of throwing
        { path: 'notes.txt', content: 12345 as unknown as string },
      ],
    };

    const inspected = inspectWorkflowBundleV1(tampered);
    assert.equal(inspected.ok, false);
    assert.ok(inspected.totalBytes > 0, 'totalBytes must use real UTF-8 byte length, never spoofed negative sizeBytes');
    assert.ok(inspected.issues.some((i) => i.code === 'invalid_bundle_file_content'));
  });

  it('supports >64 KiB bundle inspect, blocks non-platform tenant tool install, fixes rename_id & bump_version, and sanitizes download headers', async () => {
    const { dispatcher, dir } = await createDispatcher('bundle-web');
    const authStore = new GatewayAuthStore(path.join(dir, 'gateway.yaml'));
    authStore.ensureInitialized({ nodeId: 'hub-audit' });
    const masterToken = authStore.getEffectiveMasterToken();
    const tenantClient = authStore.createOAuthClient({ name: 'tenant-app', tenantId: 'team-x' });
    const tenantToken = authStore.issueAccessToken({
      clientId: tenantClient.client_id,
      readOnly: false,
    }).access_token;

    const web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      allowRemote: true,
    });
    webServers.push(web);
    const { url } = await web.start();

    // 1. Build a ~85 KiB bundle with a bundled custom tool
    const bigComment = '# ' + 'A'.repeat(85 * 1024);
    const built = buildWorkflowBundleV1({
      version: '1.0.0',
      definition: makeSimpleWorkflow('audit.large.workflow'),
      tools: [
        {
          name: 'audit_custom_tool',
          runtime: 'bash',
          content: `#!/usr/bin/env bash\n${bigComment}\necho hi\n`,
        },
      ],
    });
    assert.equal(built.ok, true);

    // 2. >64 KiB inspect succeeds with 200 (previously failed with 500 Request body too large)
    const inspectRes = await fetch(`${url}/api/workflows/bundles/inspect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bundle: built.bundle, resolve_placement: false }),
    });
    assert.equal(inspectRes.status, 200);
    const inspectJson = (await inspectRes.json()) as { ok: boolean; totalBytes: number };
    assert.equal(inspectJson.ok, true);
    assert.ok(inspectJson.totalBytes > 80_000);

    // 3. Invalid JSON returns 400 (not 500)
    const badJsonRes = await fetch(`${url}/api/workflows/bundles/inspect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'Content-Type': 'application/json',
      },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 4. Non-platform tenant cannot install bundled host-global custom tools (403)
    const tenantImportRes = await fetch(`${url}/api/workflows/bundles/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tenantToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bundle: built.bundle, install_tools: true }),
    });
    assert.equal(tenantImportRes.status, 403);
    const tenantToolsDir = path.join(dir, 'custom-tools');
    assert.equal(fs.existsSync(path.join(tenantToolsDir, 'audit_custom_tool')), false);

    // 5. Platform operator can import, and conflictPolicy rename_id + bump_version both succeed cleanly
    const bundleArg = built.bundle! as unknown as Parameters<KestrelDockDispatcher['installWorkflowBundle']>[0];
    const firstImport = await dispatcher.installWorkflowBundle(bundleArg, {
      installTools: false,
      conflictPolicy: 'fail',
    });
    assert.equal(firstImport.ok, true);
    assert.equal(firstImport.version?.workflowId, 'audit.large.workflow');

    const renamedImport = await dispatcher.installWorkflowBundle(bundleArg, {
      installTools: false,
      conflictPolicy: 'rename_id',
    });
    assert.equal(renamedImport.ok, true);
    assert.match(renamedImport.version!.workflowId, /^[a-z][a-z0-9._:-]{0,63}$/);
    assert.ok(!renamedImport.version!.workflowId.includes('_'));

    const bump1 = await dispatcher.installWorkflowBundle(bundleArg, {
      installTools: false,
      conflictPolicy: 'bump_version',
    });
    assert.equal(bump1.version?.version, '1.0.1');

    const bump2 = await dispatcher.installWorkflowBundle(bundleArg, {
      installTools: false,
      conflictPolicy: 'bump_version',
    });
    assert.equal(bump2.version?.version, '1.0.2');

    // 6. Malformed URI encoding returns 400 instead of 500
    const badUriRes = await fetch(`${url}/api/workflows/%E0%A4%A/versions/1.0.0/bundle`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(badUriRes.status, 400);
  });

  it('blocks writing through dangling symlinks in both tool-worker and workspace-tools', async () => {
    const { dispatcher } = await createDispatcher('dangling-symlink');
    const wsDir = path.join(tmpDir, 'ws-confined');
    const outsideDir = path.join(tmpDir, 'outside-secret');
    await fsp.mkdir(wsDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    const outsideTarget = path.join(outsideDir, 'pwned.txt');
    const danglingLink = path.join(wsDir, 'escape-link.txt');
    await fsp.symlink(outsideTarget, danglingLink);

    // 1. tool-worker fs_write must refuse dangling symlink
    await assert.rejects(
      () =>
        runDeterministicTool('fs_write', {
          workdir: wsDir,
          runId: 'run_dangling_test_1',
          stateStore: dispatcher.stateStore,
          permissionTier: 'write',
          toolArgs: { path: 'escape-link.txt', content: 'escaped!' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'path_traversal_blocked',
    );
    assert.equal(fs.existsSync(outsideTarget), false);

    // 2. workspace-tools write must also refuse dangling symlink
    const fakeRole = {
      id: 'test/writer',
      name: 'writer',
      group: 'test',
      tools: ['write'],
      write_access: 'workspace_direct',
    } as unknown as RoleDefinition;
    const wsToolRes = await executeWorkspaceTool(
      'write',
      { path: 'escape-link.txt', content: 'escaped!' },
      {
        role: fakeRole,
        workspace: {
          workdir: wsDir,
          sourcePath: wsDir,
          baseRevision: 'HEAD',
          isDirty: false,
          isIsolatedWorktree: false,
          cleanup: async () => {},
        },
      },
    );
    assert.equal(wsToolRes.ok, false);
    assert.match(wsToolRes.text, /symlink/i);
    assert.equal(fs.existsSync(outsideTarget), false);
  });
});
