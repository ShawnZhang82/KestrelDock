import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../../dispatcher/core/policy.js';
import { GatewayAuthStore, KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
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

    // 5. Tenant-owned projects are isolated across MCP CRUD and task binding.
    const teamA = hubSrv.authStore.createOAuthClient({ name: 'team-a-projects', tenantId: 'team-a' });
    const teamAColleague = hubSrv.authStore.createOAuthClient({ name: 'team-a-colleague', tenantId: 'team-a' });
    const teamB = hubSrv.authStore.createOAuthClient({ name: 'team-b-projects', tenantId: 'team-b' });
    const tokenFor = (clientId: string) => hubSrv.authStore.issueAccessToken({ clientId, readOnly: false }).access_token;
    const teamAToken = tokenFor(teamA.client_id);
    const teamAColleagueToken = tokenFor(teamAColleague.client_id);
    const teamBToken = tokenFor(teamB.client_id);
    const callMcpAs = async (token: string, name: string, argumentsObj: Record<string, unknown>) => {
      const res = await fetch(`${hubInfo.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name, arguments: argumentsObj },
        }),
      });
      assert.equal(res.status, 200);
      return await res.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    };

    const createdA = await callMcpAs(teamAToken, 'manage_project', {
      action: 'create', id: 'team-a-project', title: 'Team A Private Project',
    });
    assert.notEqual(createdA.result.isError, true);
    const createdAProject = JSON.parse(createdA.result.content[0]!.text) as { project: { tenant_id?: string; root_path: string } };
    assert.equal(createdAProject.project.tenant_id, teamA.tenant_id);

    const crossTenantPathAlias = await callMcpAs(teamBToken, 'manage_project', {
      action: 'attach', id: 'team-b-path-alias', path: createdAProject.project.root_path,
    });
    assert.equal(crossTenantPathAlias.result.isError, true);
    assert.equal(JSON.parse(crossTenantPathAlias.result.content[0]!.text).error.code, 'project_not_found');
    const nestedTenantPath = path.join(createdAProject.project.root_path, 'team-b-nested');
    await fsp.mkdir(nestedTenantPath, { recursive: true });
    const crossTenantNestedPath = await callMcpAs(teamBToken, 'manage_project', {
      action: 'attach', id: 'team-b-nested-project', path: nestedTenantPath,
    });
    assert.equal(crossTenantNestedPath.result.isError, true);
    assert.equal(JSON.parse(crossTenantNestedPath.result.content[0]!.text).error.code, 'project_not_found');
    const symlinkTenantPath = path.join(allowedDir, 'team-a-project-symlink');
    await fsp.symlink(createdAProject.project.root_path, symlinkTenantPath, 'dir');
    const crossTenantSymlinkPath = await callMcpAs(teamBToken, 'manage_project', {
      action: 'attach', id: 'team-b-symlink-project', path: symlinkTenantPath,
    });
    assert.equal(crossTenantSymlinkPath.result.isError, true);
    assert.equal(JSON.parse(crossTenantSymlinkPath.result.content[0]!.text).error.code, 'project_not_found');

    const colleagueRead = await callMcpAs(teamAColleagueToken, 'manage_project', {
      action: 'get', id: 'team-a-project',
    });
    assert.notEqual(colleagueRead.result.isError, true);

    const teamBList = await callMcpAs(teamBToken, 'manage_project', { action: 'list' });
    const teamBProjects = JSON.parse(teamBList.result.content[0]!.text) as { projects: Array<{ id: string }> };
    assert.equal(teamBProjects.projects.some((project) => project.id === 'team-a-project'), false);

    for (const action of ['get', 'archive', 'delete'] as const) {
      const denied = await callMcpAs(teamBToken, 'manage_project', { action, id: 'team-a-project' });
      assert.equal(denied.result.isError, true, `team-b ${action} must be denied`);
      assert.equal(JSON.parse(denied.result.content[0]!.text).error.code, 'project_not_found');
    }

    const duplicateCreate = await callMcpAs(teamBToken, 'manage_project', {
      action: 'create', id: 'team-a-project', title: 'Attempted Claim',
    });
    assert.equal(duplicateCreate.result.isError, true);
    assert.equal(JSON.parse(duplicateCreate.result.content[0]!.text).error.code, 'project_not_found');

    const wrongTenantDispatch = await callMcpAs(teamBToken, 'dispatch_task', {
      role: 'tool_runner', task: 'Attempt to bind another tenant project', project: 'team-a-project',
      inputs: { tool: 'sys_info' }, wait_seconds: 1,
    });
    assert.equal(wrongTenantDispatch.result.isError, true);
    assert.match(wrongTenantDispatch.result.content[0]!.text, /project_not_found/);

    const legacyProject = await callMcp('/mcp', 'manage_project', {
      action: 'create', id: 'legacy-unowned-project', title: 'Legacy Unowned Project',
    });
    assert.notEqual(legacyProject.result.isError, true);
    const teamAList = await callMcpAs(teamAToken, 'manage_project', { action: 'list', include_archived: true });
    const teamAProjects = JSON.parse(teamAList.result.content[0]!.text) as { projects: Array<{ id: string }> };
    assert.equal(teamAProjects.projects.some((project) => project.id === 'legacy-unowned-project'), false);

    for (const toolName of ['list_operations_incidents', 'list_operation_proposals']) {
      const readableOps = await callMcpAs(teamAToken, toolName, { limit: 10 });
      assert.notEqual(readableOps.result.isError, true, `${toolName} is owner-scoped and readable by its Tenant`);
    }
    const deniedRunbook = await callMcpAs(teamAToken, 'run_readonly_operation_runbook', { runbook_id: 'inspect_recent_operations' });
    assert.equal(deniedRunbook.result.isError, true, 'the global diagnostic runbook remains platform-only');
    assert.equal(JSON.parse(deniedRunbook.result.content[0]!.text).error.code, 'platform_operator_required');
    const workflowCreated = await callMcpAs(teamAToken, 'create_agent_workflow', {
      spec: {
        version: 1,
        max_parallel: 1,
        failure_policy: 'stop',
        nodes: [{
          id: 'scan',
          agent_id: 'builtin:general/tool_runner',
          task: 'Collect a repository snapshot',
          inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        }],
      },
    });
    assert.notEqual(workflowCreated.result.isError, true);
    const createdWorkflow = JSON.parse(workflowCreated.result.content[0]!.text) as {
      workflowId: string; tenantId: string | null;
    };
    assert.equal(createdWorkflow.tenantId, teamA.tenant_id);

    const ownWorkflowRead = await callMcpAs(teamAToken, 'get_agent_workflow', {
      workflow_id: createdWorkflow.workflowId,
    });
    assert.notEqual(ownWorkflowRead.result.isError, true);
    const ownWorkflowEvents = await callMcpAs(teamAToken, 'get_agent_workflow_events', {
      workflow_id: createdWorkflow.workflowId,
    });
    assert.notEqual(ownWorkflowEvents.result.isError, true);
    const crossTenantWorkflowRead = await callMcpAs(teamBToken, 'get_agent_workflow', {
      workflow_id: createdWorkflow.workflowId,
    });
    assert.equal(crossTenantWorkflowRead.result.isError, true);
    const crossTenantWorkflowEvents = await callMcpAs(teamBToken, 'get_agent_workflow_events', {
      workflow_id: createdWorkflow.workflowId,
    });
    assert.equal(crossTenantWorkflowEvents.result.isError, true);
    for (const [toolName, argumentsObj] of [
      ['wait_for_agent_workflow', { workflow_id: createdWorkflow.workflowId, timeout_seconds: 0 }],
      ['resume_agent_workflow', { workflow_id: createdWorkflow.workflowId }],
      ['cancel_agent_workflow', { workflow_id: createdWorkflow.workflowId }],
    ] as Array<[string, Record<string, unknown>]>) {
      const deniedWorkflowAction = await callMcpAs(teamBToken, toolName, argumentsObj);
      assert.equal(deniedWorkflowAction.result.isError, true, `${toolName} must conceal cross-Tenant workflow`);
    }
    const teamBWorkflowList = await callMcpAs(teamBToken, 'list_agent_workflows', { limit: 50 });
    const teamBWorkflowIds = (JSON.parse(teamBWorkflowList.result.content[0]!.text) as {
      workflows: Array<{ workflowId: string }>;
    }).workflows.map((workflow) => workflow.workflowId);
    assert.equal(teamBWorkflowIds.includes(createdWorkflow.workflowId), false);
    const teamAWorkflowList = await callMcpAs(teamAToken, 'list_agent_workflows', { limit: 50 });
    const teamAWorkflowIds = (JSON.parse(teamAWorkflowList.result.content[0]!.text) as {
      workflows: Array<{ workflowId: string }>;
    }).workflows.map((workflow) => workflow.workflowId);
    assert.ok(teamAWorkflowIds.includes(createdWorkflow.workflowId));

    const tenantToolsResponse = await fetch(`${hubInfo.url}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + teamAToken, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }),
    });
    assert.equal(tenantToolsResponse.status, 200);
    const tenantTools = await tenantToolsResponse.json() as { result: { tools: Array<{ name: string }> } };
    const tenantToolNames = tenantTools.result.tools.map((tool) => tool.name);
    assert.equal(tenantToolNames.includes('list_operations_incidents'), true);
    assert.equal(tenantToolNames.includes('list_operation_proposals'), true);
    assert.equal(tenantToolNames.includes('approve_operation_proposal'), false);
    assert.equal(tenantToolNames.includes('assets_list'), true);
    assert.equal(tenantToolNames.includes('get_trace_timeline'), true);
    for (const registryTool of [
      'list_agents', 'get_agent_capability_profile', 'list_agent_versions', 'register_agent_version',
      'activate_agent_version', 'rollback_agent_version', 'set_agent_rollout_policy',
      'deprecate_agent_version', 'get_agent_registry_events', 'plan_agent_route', 'get_agent_quality_report',
    ]) {
      assert.equal(tenantToolNames.includes(registryTool), false, `${registryTool} is platform-scoped`);
    }
    assert.equal(tenantToolNames.includes('create_agent_workflow'), true);
    assert.equal(tenantToolNames.includes('get_agent_workflow'), true);
    assert.equal(tenantToolNames.includes('list_agent_workflows'), true);
    for (const registryTool of ['list_agents', 'register_agent_version', 'activate_agent_version', 'get_agent_quality_report']) {
      const deniedRegistryCall = await callMcpAs(teamAToken, registryTool, {});
      assert.equal(deniedRegistryCall.result.isError, true, `${registryTool} direct call must be blocked`);
      assert.equal(JSON.parse(deniedRegistryCall.result.content[0]!.text).error.code, 'platform_operator_required');
    }

    const deleteOwn = await callMcpAs(teamAToken, 'manage_project', { action: 'delete', id: 'team-a-project' });
    assert.notEqual(deleteOwn.result.isError, true);
  });

  it('authenticates remote Dashboard REST and scopes Project/Asset APIs by Gateway Tenant', async () => {
    const authStore = new GatewayAuthStore(dispatcher!.config.paths.gatewayFile);
    const teamA = authStore.createOAuthClient({ name: 'web-team-a', tenantId: 'web-team-a' });
    const teamB = authStore.createOAuthClient({ name: 'web-team-b', tenantId: 'web-team-b' });
    const readOnlyTeamA = authStore.createOAuthClient({ name: 'web-team-a-readonly', tenantId: 'web-team-a', readOnly: true });
    const tokenFor = (clientId: string, readOnly = false) =>
      authStore.issueAccessToken({ clientId, readOnly }).access_token;
    const teamAToken = tokenFor(teamA.client_id);
    const teamBToken = tokenFor(teamB.client_id);
    const readOnlyToken = tokenFor(readOnlyTeamA.client_id, true);
    const masterToken = authStore.getEffectiveMasterToken();

    const seedTenantAssetRun = async (runId: string, tenantId: string) => {
      dispatcher!.stateStore.createTask({
        runId,
        batchId: null,
        role: 'tester',
        task: `REST tenant asset fixture for ${tenantId}`,
        requestJson: JSON.stringify({ task: 'asset fixture' }),
        affinityKey: `rest-asset-${runId}`,
        priority: 0,
        auditContext: {
          traceId: `trace-${runId}`,
          correlationId: `corr-${runId}`,
          initiator: 'remote_mcp',
          initiatorId: `client-${runId}`,
          tenantId,
          originNodeId: null,
          parentRunId: null,
        },
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      const artifact = await dispatcher!.stateStore.writeArtifact(runId, 'tenant-private.txt', `private asset for ${tenantId}`);
      dispatcher!.stateStore.transitionStatus(runId, 'succeeded', {
        artifacts: [artifact], result: { completed: true }, summary: 'tenant asset fixture complete',
      });
    };
    const teamARunId = 'run_web_rest_team_a_assets';
    const teamBRunId = 'run_web_rest_team_b_assets';
    assert.ok(teamA.tenant_id);
    assert.ok(teamB.tenant_id);
    await seedTenantAssetRun(teamARunId, teamA.tenant_id!);
    await seedTenantAssetRun(teamBRunId, teamB.tenant_id!);

    const web = new KestrelDockWebServer(dispatcher!, {
      host: '127.0.0.1', port: 0, allowRemote: true,
    });
    const info = await web.start();
    const callApi = (pathname: string, options: {
      token?: string; method?: string; body?: Record<string, unknown>;
    } = {}) => fetch(`${info.url}${pathname}`, {
      method: options.method ?? 'GET',
      headers: {
        ...(options.token ? { Authorization: 'Bearer ' + options.token } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    try {
      // Every remote REST API requires a valid Gateway bearer token.
      assert.equal((await callApi('/api/projects')).status, 401);
      assert.equal((await callApi('/api/status')).status, 401);
      assert.equal((await callApi('/api/projects', { token: 'not-a-real-token' })).status, 401);

      const created = await callApi('/api/projects', {
        token: teamAToken, method: 'POST',
        body: { action: 'create', id: 'web-tenant-a-project', title: 'Tenant A Web Project' },
      });
      assert.equal(created.status, 201);
      const createdPayload = await created.json() as { project: { id: string; tenant_id?: string } };
      assert.equal(createdPayload.project.tenant_id, teamA.tenant_id);

      const teamAListResponse = await callApi('/api/projects', { token: teamAToken });
      assert.equal(teamAListResponse.status, 200);
      const teamAList = await teamAListResponse.json() as {
        projects: Array<{ id: string }>;
        config_path?: string;
        projects_dir?: string;
        allowed_workspaces?: string[];
      };
      assert.ok(teamAList.projects.some((project) => project.id === 'web-tenant-a-project'));
      assert.equal(teamAList.config_path, undefined);
      assert.equal(teamAList.projects_dir, undefined);
      assert.equal(teamAList.allowed_workspaces, undefined);

      const teamBListResponse = await callApi('/api/projects?all=1', { token: teamBToken });
      assert.equal(teamBListResponse.status, 200);
      const teamBList = await teamBListResponse.json() as { projects: Array<{ id: string }> };
      assert.equal(teamBList.projects.some((project) => project.id === 'web-tenant-a-project'), false);

      const crossTenantGet = await callApi('/api/projects/web-tenant-a-project', { token: teamBToken });
      assert.equal(crossTenantGet.status, 404);
      assert.equal(((await crossTenantGet.json()) as { error: { code: string } }).error.code, 'project_not_found');
      const crossTenantPatch = await callApi('/api/projects/web-tenant-a-project', {
        token: teamBToken, method: 'PATCH', body: { title: 'Unauthorized edit' },
      });
      assert.equal(crossTenantPatch.status, 404);
      const crossTenantDelete = await callApi('/api/projects/web-tenant-a-project', {
        token: teamBToken, method: 'DELETE',
      });
      assert.equal(crossTenantDelete.status, 404);
      const crossTenantClaim = await callApi('/api/projects', {
        token: teamBToken, method: 'POST',
        body: { action: 'create', id: 'web-tenant-a-project', title: 'Attempted Claim' },
      });
      assert.equal(crossTenantClaim.status, 404);

      // Tenant principals may use only REST surfaces that already enforce ownership.
      for (const assetPath of ['/api/assets', '/api/assets/duplicates', '/api/assets/verify']) {
        assert.equal((await callApi(assetPath, { token: teamAToken })).status, 200, assetPath);
      }
      const teamAAssetsResponse = await callApi('/api/assets', { token: teamAToken });
      const teamAAssets = await teamAAssetsResponse.json() as { items: Array<{ runId: string }> };
      assert.ok(teamAAssets.items.some((asset) => asset.runId === teamARunId));
      assert.equal(teamAAssets.items.some((asset) => asset.runId === teamBRunId), false);
      const teamBAssetsResponse = await callApi('/api/assets', { token: teamBToken });
      const teamBAssets = await teamBAssetsResponse.json() as { items: Array<{ runId: string }> };
      assert.ok(teamBAssets.items.some((asset) => asset.runId === teamBRunId));
      assert.equal(teamBAssets.items.some((asset) => asset.runId === teamARunId), false);
      const tenantIncidentAccess = await callApi('/api/incidents', { token: teamAToken });
      assert.equal(tenantIncidentAccess.status, 200, 'incident reads are allowed when filtered by persisted Tenant ownership');
      assert.equal((await callApi('/api/metrics', { token: teamBToken })).status, 403);
      assert.equal((await callApi('/api/nodes', { token: teamBToken })).status, 403);

      // Read-only Gateway tokens can browse owned Projects but cannot mutate them.
      assert.equal((await callApi('/api/projects', { token: readOnlyToken })).status, 200);
      const readOnlyCreate = await callApi('/api/projects', {
        token: readOnlyToken, method: 'POST',
        body: { action: 'create', id: 'readonly-project', title: 'Should Not Be Created' },
      });
      assert.equal(readOnlyCreate.status, 403);
      assert.equal(((await readOnlyCreate.json()) as { error: { code: string } }).error.code, 'read_only_token');

      // A real platform master token retains access to global Operations REST.
      assert.equal((await callApi('/api/incidents', { token: masterToken })).status, 200);
      const platformProjectsResponse = await callApi('/api/projects', { token: masterToken });
      assert.equal(platformProjectsResponse.status, 200);
      const platformProjects = await platformProjectsResponse.json() as { config_path?: string };
      assert.equal(typeof platformProjects.config_path, 'string');

      // The project remains owned by team-a and can still be changed/deleted by its owner.
      const ownPatch = await callApi('/api/projects/web-tenant-a-project', {
        token: teamAToken, method: 'PATCH', body: { title: 'Tenant A Updated' },
      });
      assert.equal(ownPatch.status, 200);
      const ownDelete = await callApi('/api/projects/web-tenant-a-project', {
        token: teamAToken, method: 'DELETE',
      });
      assert.equal(ownDelete.status, 200);
    } finally {
      await web.close();
    }
  });

  it('authenticates remote Task REST and scopes task details, events, artifacts, and cancellation by Gateway Tenant', async () => {
    const authStore = new GatewayAuthStore(dispatcher!.config.paths.gatewayFile);
    const teamA = authStore.createOAuthClient({ name: 'task-web-team-a', tenantId: 'task-web-team-a' });
    const teamB = authStore.createOAuthClient({ name: 'task-web-team-b', tenantId: 'task-web-team-b' });
    const readOnlyA = authStore.createOAuthClient({ name: 'task-web-team-a-ro', tenantId: 'task-web-team-a', readOnly: true });
    const tokenFor = (clientId: string, readOnly = false) =>
      authStore.issueAccessToken({ clientId, readOnly }).access_token;
    const teamAToken = tokenFor(teamA.client_id);
    const teamBToken = tokenFor(teamB.client_id);
    const readOnlyToken = tokenFor(readOnlyA.client_id, true);
    const masterToken = tokenFor('master');

    const seedTask = async (runId: string, tenantId: string | null, completed: boolean) => {
      dispatcher!.stateStore.createTask({
        runId,
        batchId: null,
        role: 'writer',
        task: `REST task fixture ${runId}`,
        requestJson: JSON.stringify({ task: 'REST task fixture' }),
        affinityKey: `rest-task-${runId}`,
        priority: 0,
        auditContext: tenantId ? {
          traceId: `trace-${runId}`,
          correlationId: `corr-${runId}`,
          initiator: 'remote_mcp',
          initiatorId: `client-${runId}`,
          tenantId,
          originNodeId: null,
          parentRunId: null,
        } : undefined,
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: tmpDir,
      });
      if (completed) {
        const artifact = await dispatcher!.stateStore.writeArtifact(runId, 'tenant-private.txt', `private content ${runId}`);
        dispatcher!.stateStore.transitionStatus(runId, 'succeeded', {
          artifacts: [artifact],
          result: { completed: true },
          summary: `completed ${runId}`,
        });
      }
    };

    const teamARun = 'run_web_task_team_a_done';
    const teamBRun = 'run_web_task_team_b_done';
    const teamAQueuedRun = 'run_web_task_team_a_queued';
    const legacyRun = 'run_web_task_legacy_done';
    await seedTask(teamARun, teamA.tenant_id, true);
    await seedTask(teamBRun, teamB.tenant_id, true);
    await seedTask(legacyRun, null, true);

    const web = new KestrelDockWebServer(dispatcher!, {
      host: '127.0.0.1', port: 0, allowRemote: true,
    });
    const info = await web.start();
    // Seed the queued fixture only after start() completes recovery of orphaned runs.
    await seedTask(teamAQueuedRun, teamA.tenant_id, false);
    const callApi = (pathname: string, options: {
      token?: string; method?: string; body?: Record<string, unknown>;
    } = {}) => fetch(`${info.url}${pathname}`, {
      method: options.method ?? 'GET',
      headers: {
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    try {
      const teamAListResponse = await callApi('/api/tasks?limit=100', { token: teamAToken });
      assert.equal(teamAListResponse.status, 200);
      const teamAList = await teamAListResponse.json() as { tasks: Array<{ run_id: string }> };
      const teamAIds = teamAList.tasks.map((task) => task.run_id);
      assert.ok(teamAIds.includes(teamARun));
      assert.ok(teamAIds.includes(teamAQueuedRun));
      assert.ok(!teamAIds.includes(teamBRun));
      assert.ok(!teamAIds.includes(legacyRun));

      assert.equal((await callApi(`/api/tasks/${teamARun}`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/tasks/${teamARun}/events`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/tasks/${teamARun}/diff`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/tasks/${teamARun}/artifacts/tenant-private.txt`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/tasks/${teamARun}/artifacts/tenant-private.txt/download`, { token: teamAToken })).status, 200);

      // Cross-tenant and legacy task IDs are concealed as not found on every tenant path.
      for (const pathname of [
        `/api/tasks/${teamARun}`,
        `/api/tasks/${teamARun}/events`,
        `/api/tasks/${teamARun}/stream`,
        `/api/tasks/${teamARun}/diff`,
        `/api/tasks/${teamARun}/artifacts/tenant-private.txt`,
        `/api/tasks/${teamARun}/artifacts/tenant-private.txt/download`,
        `/api/tasks/${legacyRun}`,
      ]) {
        const response = await callApi(pathname, { token: teamBToken });
        assert.equal(response.status, 404, `${pathname} should be hidden from another Tenant`);
      }

      const crossTenantCancel = await callApi(`/api/tasks/${teamAQueuedRun}/cancel`, {
        token: teamBToken, method: 'POST',
      });
      assert.equal(crossTenantCancel.status, 404);
      assert.equal(dispatcher!.stateStore.getTask(teamAQueuedRun)?.status, 'queued');

      const readOnlyDetail = await callApi(`/api/tasks/${teamARun}`, { token: readOnlyToken });
      assert.equal(readOnlyDetail.status, 200);
      const readOnlyCancel = await callApi(`/api/tasks/${teamAQueuedRun}/cancel`, {
        token: readOnlyToken, method: 'POST',
      });
      assert.equal(readOnlyCancel.status, 403);
      assert.equal(((await readOnlyCancel.json()) as { error: { code: string } }).error.code, 'read_only_token');

      // Tenant-scoped clients cannot reach global Trace/SSE or workspace-changing review/approve/reject controls.
      const deniedStream = await callApi('/api/stream', { token: teamAToken });
      assert.equal(deniedStream.status, 403);
      assert.equal(((await deniedStream.json()) as { error: { code: string } }).error.code, 'platform_operator_required');

      const deniedTrace = await callApi('/api/traces/trace-web-task/timeline', { token: teamAToken });
      assert.equal(deniedTrace.status, 403);
      assert.equal(((await deniedTrace.json()) as { error: { code: string } }).error.code, 'platform_operator_required');

      for (const action of ['review', 'approve', 'reject'] as const) {
        const deniedMutation = await callApi(`/api/tasks/${teamARun}/${action}`, {
          token: teamAToken, method: 'POST', body: {},
        });
        assert.equal(deniedMutation.status, 403, `tenant must not reach /api/tasks/:id/${action}`);
        assert.equal(((await deniedMutation.json()) as { error: { code: string } }).error.code, 'platform_operator_required');
      }
      assert.equal((await callApi(`/api/tasks/${teamARun}`, {
        token: teamAToken, method: 'DELETE',
      })).status, 403);

      const ownCancel = await callApi(`/api/tasks/${teamAQueuedRun}/cancel`, {
        token: teamAToken, method: 'POST',
      });
      assert.equal(ownCancel.status, 200);
      const cancelledPayload = await ownCancel.json() as { task: { status: string } };
      assert.equal(cancelledPayload.task.status, 'cancelled');

      const teamBDetail = await callApi(`/api/tasks/${teamBRun}`, { token: teamBToken });
      assert.equal(teamBDetail.status, 200);
      const platformDetail = await callApi(`/api/tasks/${teamBRun}`, { token: masterToken });
      assert.equal(platformDetail.status, 200);
      const platformList = await callApi('/api/tasks?limit=100', { token: masterToken });
      assert.equal(platformList.status, 200);
      const platformTasks = await platformList.json() as { tasks: Array<{ run_id: string }> };
      const platformIds = platformTasks.tasks.map((task) => task.run_id);
      assert.ok(platformIds.includes(teamARun));
      assert.ok(platformIds.includes(teamBRun));
      assert.ok(platformIds.includes(legacyRun));
    } finally {
      await web.close();
    }
  });

  it('authenticates remote Agent Workflow REST and scopes workflow resources by Gateway Tenant', async () => {
    const authStore = new GatewayAuthStore(dispatcher!.config.paths.gatewayFile);
    const teamA = authStore.createOAuthClient({ name: 'workflow-web-team-a', tenantId: 'workflow-web-team-a' });
    const teamB = authStore.createOAuthClient({ name: 'workflow-web-team-b', tenantId: 'workflow-web-team-b' });
    const readOnlyA = authStore.createOAuthClient({ name: 'workflow-web-team-a-ro', tenantId: 'workflow-web-team-a', readOnly: true });
    const tokenFor = (clientId: string, readOnly = false) =>
      authStore.issueAccessToken({ clientId, readOnly }).access_token;
    const teamAToken = tokenFor(teamA.client_id);
    const teamBToken = tokenFor(teamB.client_id);
    const readOnlyToken = tokenFor(readOnlyA.client_id, true);
    const masterToken = tokenFor('master');

    const web = new KestrelDockWebServer(dispatcher!, {
      host: '127.0.0.1', port: 0, allowRemote: true,
    });
    const info = await web.start();
    const callApi = (pathname: string, options: {
      token?: string; method?: string; body?: Record<string, unknown>;
    } = {}) => fetch(`${info.url}${pathname}`, {
      method: options.method ?? 'GET',
      headers: {
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    const seededSpec = {
      version: 1,
      max_parallel: 1,
      failure_policy: 'stop',
      nodes: [{
        id: 'seed', agent_id: 'builtin:general/tool_runner', task: 'Seed workflow owner metadata',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      }],
    };
    try {
      assert.equal((await callApi('/api/agent-workflows')).status, 401);

      const created = await callApi('/api/agent-workflows', {
        token: teamAToken,
        method: 'POST',
        body: {
          version: 1,
          max_parallel: 1,
          failure_policy: 'stop',
          nodes: [{
            id: 'scan',
            agent_id: 'builtin:general/tool_runner',
            task: 'Collect a repository snapshot',
            inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
          }],
        },
      });
      assert.equal(created.status, 202);
      const createdPayload = await created.json() as { workflow: { workflowId: string; tenantId: string | null; status: string } };
      const teamAWorkflowId = createdPayload.workflow.workflowId;
      assert.equal(createdPayload.workflow.tenantId, teamA.tenant_id);

      // Seed a second-Tenant workflow and a legacy unowned row after server start/recovery.
      const teamBWorkflowId = 'wf_web_tenant_b_seed';
      const legacyWorkflowId = 'wf_web_legacy_seed';
      dispatcher!.stateStore.createAgentWorkflow({
        workflowId: teamBWorkflowId,
        batchId: 'awb_web_tenant_b_seed',
        tenantId: teamB.tenant_id,
        spec: seededSpec,
        maxParallel: 1,
      });
      dispatcher!.stateStore.createAgentWorkflow({
        workflowId: legacyWorkflowId,
        batchId: 'awb_web_legacy_seed',
        spec: seededSpec,
        maxParallel: 1,
      });

      const teamAListResponse = await callApi('/api/agent-workflows?limit=100', { token: teamAToken });
      assert.equal(teamAListResponse.status, 200);
      const teamAList = await teamAListResponse.json() as { workflows: Array<{ workflowId: string }> };
      const teamAIds = teamAList.workflows.map((workflow) => workflow.workflowId);
      assert.ok(teamAIds.includes(teamAWorkflowId));
      assert.ok(!teamAIds.includes(teamBWorkflowId));
      assert.ok(!teamAIds.includes(legacyWorkflowId));

      const teamBListResponse = await callApi('/api/agent-workflows?limit=100', { token: teamBToken });
      assert.equal(teamBListResponse.status, 200);
      const teamBList = await teamBListResponse.json() as { workflows: Array<{ workflowId: string }> };
      const teamBIds = teamBList.workflows.map((workflow) => workflow.workflowId);
      assert.ok(teamBIds.includes(teamBWorkflowId));
      assert.ok(!teamBIds.includes(teamAWorkflowId));
      assert.ok(!teamBIds.includes(legacyWorkflowId));

      assert.equal((await callApi(`/api/agent-workflows/${teamAWorkflowId}`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/agent-workflows/${teamAWorkflowId}/events`, { token: teamAToken })).status, 200);
      assert.equal((await callApi(`/api/agent-workflows/${teamBWorkflowId}`, { token: teamBToken })).status, 200);

      for (const pathname of [
        `/api/agent-workflows/${teamAWorkflowId}`,
        `/api/agent-workflows/${teamAWorkflowId}/events`,
        `/api/agent-workflows/${legacyWorkflowId}`,
      ]) {
        const response = await callApi(pathname, { token: teamBToken });
        assert.equal(response.status, 404, `${pathname} must be concealed from another Tenant`);
      }
      for (const action of ['wait', 'resume', 'cancel']) {
        const response = await callApi(`/api/agent-workflows/${teamAWorkflowId}/${action}`, {
          token: teamBToken, method: 'POST',
        });
        assert.equal(response.status, 404, `${action} must not operate on another Tenant workflow`);
      }
      const teamBStatusBefore = dispatcher!.stateStore.getAgentWorkflow(teamBWorkflowId)?.status;
      const crossTenantCancel = await callApi(`/api/agent-workflows/${teamBWorkflowId}/cancel`, {
        token: teamAToken, method: 'POST',
      });
      assert.equal(crossTenantCancel.status, 404);
      assert.equal(dispatcher!.stateStore.getAgentWorkflow(teamBWorkflowId)?.status, teamBStatusBefore);

      const ownCancel = await callApi(`/api/agent-workflows/${teamBWorkflowId}/cancel`, {
        token: teamBToken, method: 'POST',
      });
      assert.equal(ownCancel.status, 200);
      assert.equal((await ownCancel.json() as { workflow: { status: string } }).workflow.status, 'cancelled');

      assert.equal((await callApi('/api/agent-workflows', { token: readOnlyToken })).status, 200);
      const readOnlyWait = await callApi(`/api/agent-workflows/${teamAWorkflowId}/wait`, {
        token: readOnlyToken, method: 'POST',
      });
      assert.equal(readOnlyWait.status, 403);
      assert.equal(((await readOnlyWait.json()) as { error: { code: string } }).error.code, 'read_only_token');

      for (const pathname of ['/api/agents', '/api/agents/quality']) {
        assert.equal((await callApi(pathname, { token: teamAToken })).status, 403, pathname);
      }
      assert.equal((await callApi('/api/agents', {
        token: teamAToken, method: 'POST', body: { id: 'tenant-agent' },
      })).status, 403);

      const legacyPlatformRead = await callApi(`/api/agent-workflows/${legacyWorkflowId}`, { token: masterToken });
      assert.equal(legacyPlatformRead.status, 200);
      const platformListResponse = await callApi('/api/agent-workflows?limit=100', { token: masterToken });
      assert.equal(platformListResponse.status, 200);
      const platformList = await platformListResponse.json() as { workflows: Array<{ workflowId: string }> };
      const platformIds = platformList.workflows.map((workflow) => workflow.workflowId);
      assert.ok(platformIds.includes(teamAWorkflowId));
      assert.ok(platformIds.includes(teamBWorkflowId));
      assert.ok(platformIds.includes(legacyWorkflowId));
    } finally {
      await web.close();
    }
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
