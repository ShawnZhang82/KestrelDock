import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../../dispatcher/core/policy.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Dual-Mode Daily Session vs. Project Management (~/.kestreldock/projects)', () => {
  let tmpDir: string;
  let allowedDir: string;
  let projectsDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  const servers: KestrelDockRemoteServer[] = [];
  const extraDispatchers: KestrelDockDispatcher[] = [];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-projects-'));
    allowedDir = path.join(tmpDir, 'user-work');
    projectsDir = path.join(tmpDir, 'projects');
    await fsp.mkdir(allowedDir, { recursive: true });
    await fsp.mkdir(projectsDir, { recursive: true });

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const runsDir = path.join(tmpDir, 'runs');
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), runsDir, {
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
    });
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir,
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            projectsDir,
            projectsFile: path.join(tmpDir, 'projects.yaml'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir: path.join(tmpDir, 'user-roles'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            workersFile: path.join(tmpDir, 'workers.yaml'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            customToolsDir: path.join(tmpDir, 'tools'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
          security: { allowedWorkspaces: [allowedDir] },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();
  });

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (extraDispatchers.length > 0) {
      extraDispatchers.pop()!.shutdown();
    }
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('defaults projectsDir to ~/.kestreldock/projects and exempts projects subdir while blocking ~/.kestreldock secrets', () => {
    const defaultCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const homeKdk = path.join(os.homedir(), '.kestreldock');
    const homeProjects = path.join(homeKdk, 'projects');
    const homeWorkspaces = path.join(homeKdk, 'workspaces');
    const homeRuns = path.join(homeKdk, 'runs');
    assert.equal(defaultCfg.paths.projectsDir, homeProjects);

    // Managed project path inside ~/.kestreldock/projects/<id> IS permitted when projectsDir is whitelisted
    assert.doesNotThrow(() =>
      assertWorkspaceAllowed(path.join(homeProjects, 'my-demo'), [homeProjects]),
    );

    // Isolated writer/test worktrees are allowed only when explicitly whitelisted.
    assert.doesNotThrow(() =>
      assertWorkspaceAllowed(path.join(homeWorkspaces, 'wt-run-123', 'test-temp'), [homeWorkspaces]),
    );
    // Runtime task directories remain protected even if ~/.kestreldock is broadly whitelisted.
    assert.throws(
      () => assertWorkspaceAllowed(path.join(homeRuns, 'run-123', 'tmp'), [homeKdk]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );

    // ~/.kestreldock root and secret config files remain HARD-BLOCKED
    assert.throws(
      () => assertWorkspaceAllowed(homeKdk, [homeProjects, homeKdk]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );
    assert.throws(
      () => assertWorkspaceAllowed(path.join(homeKdk, 'gateway.yaml'), [homeProjects, homeKdk]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );
    assert.throws(
      () =>
        assertWorkspaceAllowed(path.join(homeProjects, '..', 'gateway.yaml'), [homeProjects]),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workspace_not_allowed',
    );
  });

  it('distinguishes Daily Session vs. Managed/Custom/Attached Projects, mirrors outputs, updates PROJECT.md, and promotes sessions', async () => {
    // 1. Daily session mode (no `project` field) -> saves in default outputs/ & conversations/
    const sessionTask = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      task: 'Daily session quick PPT',
      inputs: {
        workspace: allowedDir,
        tool: 'office_create_pptx',
        tool_args: {
          filename: 'quick-note.pptx',
          title: 'Quick Note',
          slides: [{ title: 'Hello', bullets: ['Daily session'] }],
        },
      },
      wait_seconds: 10,
    });
    assert.equal(sessionTask.status, 'succeeded');
    assert.equal(sessionTask.work_mode, 'session');
    assert.equal(sessionTask.project_id, null);
    assert.ok(sessionTask.output_files?.[0]?.startsWith(path.join(tmpDir, 'outputs')));

    // 2. Managed project (auto-created under projectsDir/<id>)
    const managed = await dispatcher!.projectManager.createProject({
      id: 'winter-deck',
      title: 'Winter Presentation Project',
      description: 'Iterative seasonal deck',
    });
    assert.equal(managed.mode, 'managed');
    assert.equal(managed.root_path, path.join(projectsDir, 'winter-deck'));

    const projTask = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      project: 'winter-deck',
      task: 'Generate deck inside winter-deck project',
      inputs: {
        tool: 'office_create_pptx',
        tool_args: {
          filename: 'v1.pptx',
          title: 'Winter V1',
          slides: [{ title: 'Winter V1', bullets: ['Snow'] }],
        },
      },
      wait_seconds: 10,
    });
    assert.equal(projTask.status, 'succeeded');
    assert.equal(projTask.work_mode, 'project');
    assert.equal(projTask.project_id, 'winter-deck');
    assert.equal(projTask.project_dir, managed.root_path);
    assert.ok(projTask.output_files?.some((p) => p.startsWith(path.join(managed.root_path, 'outputs'))));
    assert.ok(projTask.conversation_log?.startsWith(path.join(managed.root_path, '.kdk', 'conversations')));

    const ctxMd = await fsp.readFile(path.join(managed.root_path, '.kdk', 'PROJECT.md'), 'utf8');
    assert.ok(ctxMd.includes('Winter Presentation Project'));
    assert.ok(ctxMd.includes(projTask.run_id));

    // 3. User-specified new custom directory & attaching an existing directory
    const customDir = path.join(allowedDir, 'custom-new-app');
    const customProj = await dispatcher!.projectManager.createProject({
      id: 'custom-app',
      title: 'Custom Dir App',
      path: customDir,
      allowedWorkspaces: [allowedDir],
    });
    assert.equal(customProj.mode, 'attached');
    assert.equal(customProj.root_path, customDir);

    const existingDir = path.join(allowedDir, 'existing-repo');
    await fsp.mkdir(existingDir, { recursive: true });
    await fsp.writeFile(path.join(existingDir, 'app.txt'), 'hello project', 'utf8');
    const attachedProj = await dispatcher!.projectManager.attachProject({
      id: 'existing-repo',
      path: existingDir,
      allowedWorkspaces: [allowedDir],
    });
    assert.equal(attachedProj.mode, 'attached');

    const readInAttached = await dispatcher!.dispatchTask({
      role: 'tool_runner',
      project: 'existing-repo',
      task: 'Read file inside attached project',
      inputs: { tool: 'fs_read', tool_args: { path: 'app.txt' } },
      wait_seconds: 10,
    });
    assert.equal(readInAttached.status, 'succeeded');
    const stats = (readInAttached.result?.['stats'] ?? {}) as { preview?: string };
    assert.equal(stats.preview, 'hello project');

    // 4. Promote daily-session run into a brand-new managed project
    const promoted = await dispatcher!.projectManager.promoteRunToProject({
      runId: sessionTask.run_id,
      projectId: 'promoted-deck',
      title: 'Promoted Deck',
      stateStore: dispatcher!.stateStore,
      allowedWorkspaces: [allowedDir],
    });
    assert.equal(promoted.project.id, 'promoted-deck');
    assert.ok(promoted.output_files.some((p) => p.endsWith('quick-note.pptx')));
    assert.ok(promoted.conversation_log);
  });

  it('exposes manage_project over remote MCP, enforces /mcp/ro isolation, and auto-routes remote-node projects', async () => {
    // 1. Start a remote peer compute node
    const peerTmp = path.join(tmpDir, 'peer');
    const peerWs = path.join(peerTmp, 'peer-project');
    await fsp.mkdir(peerWs, { recursive: true });
    await fsp.writeFile(path.join(peerWs, 'marker.txt'), 'from-remote-peer', 'utf8');

    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const peerStore = new StateStore(path.join(peerTmp, 'state.sqlite'), path.join(peerTmp, 'runs'));
    const peerDisp = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(peerTmp, 'runs'),
            outputsDir: path.join(peerTmp, 'outputs'),
            conversationsDir: path.join(peerTmp, 'conversations'),
            projectsDir: path.join(peerTmp, 'projects'),
            projectsFile: path.join(peerTmp, 'projects.yaml'),
            workspacesDir: path.join(peerTmp, 'workspaces'),
            nodesFile: path.join(peerTmp, 'nodes.yaml'),
            gatewayFile: path.join(peerTmp, 'gateway.yaml'),
            sqliteDb: path.join(peerTmp, 'state.sqlite'),
          },
          security: { allowedWorkspaces: [peerWs] },
        },
        stateStore: peerStore,
        platform: createGenericPlatformProvider(),
      },
    );
    await peerDisp.init();
    extraDispatchers.push(peerDisp);

    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'peer-mac',
      allowedWorkspaces: [peerWs],
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();

    // Register peer-mac on hub
    await dispatcher!.nodeFederation.saveNode({
      id: 'peer-mac',
      title: 'Remote Peer Mac',
      url: peerInfo.url,
      token: peerSrv.authStore.getEffectiveMasterToken(),
      trust_zone: 'private_lan',
      priority: 10,
      default_workspace: peerWs,
    });

    // Start Hub Remote MCP Server
    const hubSrv = new KestrelDockRemoteServer(dispatcher!, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'hub-main',
      allowedWorkspaces: [allowedDir],
    });
    servers.push(hubSrv);
    const hubInfo = await hubSrv.start();
    const hubTok = hubSrv.authStore.getEffectiveMasterToken();

    const callMcp = async (endpoint: '/mcp' | '/mcp/ro', name: string, argumentsObj: Record<string, unknown>) => {
      const res = await fetch(`${hubInfo.url}${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hubTok}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: argumentsObj },
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    };

    // 2. /mcp/ro blocks manage_project(create) but allows list
    const roCreate = await callMcp('/mcp/ro', 'manage_project', {
      action: 'create',
      id: 'blocked-ro',
      title: 'Blocked',
    });
    assert.equal(roCreate.result.isError, true);
    assert.equal(JSON.parse(roCreate.result.content[0]!.text).error.code, 'readonly_endpoint_violation');

    const roList = await callMcp('/mcp/ro', 'manage_project', { action: 'list' });
    assert.notEqual(roList.result.isError, true);

    // 3. Full /mcp registers a remote project hosted on peer-mac
    const regRemote = await callMcp('/mcp', 'manage_project', {
      action: 'attach',
      id: 'mac-proj',
      title: 'Mac Hosted Project',
      path: peerWs,
      node_id: 'peer-mac',
    });
    assert.notEqual(regRemote.result.isError, true);

    // 4. Dispatch task with ONLY `project: "mac-proj"` (no target_node, no workspace!) -> auto-routes to peer-mac!
    const routed = await callMcp('/mcp', 'dispatch_task', {
      role: 'tool_runner',
      project: 'mac-proj',
      task: 'Read marker on peer-mac',
      inputs: { tool: 'fs_read', tool_args: { path: 'marker.txt' } },
      wait_seconds: 10,
    });
    assert.notEqual(routed.result.isError, true);
    const routedTask = JSON.parse(routed.result.content[0]!.text) as {
      status: string;
      node_id: string;
      work_mode: string;
      project_id: string;
      result: { stats: { preview: string } };
    };
    assert.equal(routedTask.status, 'succeeded');
    assert.equal(routedTask.node_id, 'peer-mac');
    assert.equal(routedTask.work_mode, 'project');
    assert.equal(routedTask.project_id, 'mac-proj');
    assert.equal(routedTask.result.stats.preview, 'from-remote-peer');
  });

  it('serves full Web /api/projects CRUD (create, attach, get, patch, archive/unarchive, delete) and valid bilingual Projects UI', async () => {
    const html = renderDashboardHtml();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1]);
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));
    assert.ok(html.includes('id="navProjects"'));
    assert.ok(html.includes('id="projectsView"'));
    assert.ok(html.includes('项目目录'));

    const web = new KestrelDockWebServer(dispatcher!, { host: '127.0.0.1', port: 0 });
    const info = await web.start();
    try {
      // 1. Create managed project
      const createRes = await fetch(`${info.url}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create',
          id: 'web-proj',
          title: 'Web Managed Project',
          description: 'Initial desc',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { project: { id: string; root_path: string } };
      assert.equal(created.project.id, 'web-proj');
      assert.ok(fs.existsSync(created.project.root_path));

      // Write a sample output file and fetch GET /api/projects/:id
      await fsp.writeFile(path.join(created.project.root_path, 'outputs', 'deck.pptx'), 'dummy', 'utf8');
      const getRes = await fetch(`${info.url}/api/projects/web-proj`);
      assert.equal(getRes.status, 200);
      const detail = (await getRes.json()) as {
        project: { id: string; exists_locally: boolean; output_files: Array<{ name: string }>; context_markdown?: string };
      };
      assert.equal(detail.project.exists_locally, true);
      assert.ok(detail.project.output_files.some((f) => f.name === 'deck.pptx'));
      assert.ok(detail.project.context_markdown?.includes('Web Managed Project'));

      // 2. PATCH title, description, archive & restore
      const patchRes = await fetch(`${info.url}/api/projects/web-proj`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Renamed Project', description: 'Updated', archived: true }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { project: { title: string; archived: boolean } };
      assert.equal(patched.project.title, 'Renamed Project');
      assert.equal(patched.project.archived, true);

      // 3. Smart action="add" on existing directory attaches it
      const existingDir = path.join(allowedDir, 'existing-repo');
      await fsp.mkdir(existingDir, { recursive: true });
      const addRes = await fetch(`${info.url}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', id: 'attached-one', path: existingDir }),
      });
      assert.equal(addRes.status, 201);
      const added = (await addRes.json()) as { project: { mode: string } };
      assert.equal(added.project.mode, 'attached');

      // 4. DELETE attached project never removes external disk files
      const delAttached = await fetch(`${info.url}/api/projects/attached-one?delete_files=1`, { method: 'DELETE' });
      assert.equal(delAttached.status, 200);
      const delAttachedData = (await delAttached.json()) as { deleted: boolean; files_removed: boolean };
      assert.equal(delAttachedData.deleted, true);
      assert.equal(delAttachedData.files_removed, false);
      assert.ok(fs.existsSync(existingDir));

      // 5. DELETE managed project with delete_files=1 removes managed directory cleanly
      const delManaged = await fetch(`${info.url}/api/projects/web-proj?delete_files=1`, { method: 'DELETE' });
      assert.equal(delManaged.status, 200);
      const delManagedData = (await delManaged.json()) as { deleted: boolean; files_removed: boolean };
      assert.equal(delManagedData.deleted, true);
      assert.equal(delManagedData.files_removed, true);
      assert.equal(fs.existsSync(created.project.root_path), false);
    } finally {
      await web.close();
    }
  });
});
