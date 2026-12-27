import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P14.6 Agent Operations and Observability API + Dashboard UI', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  let baseUrl = '';

  async function startServer(options: { allowRemote: boolean }) {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-p14-6-ui-'));
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseConfig, paths, security: { ...baseConfig.security, lightweightToolRunner: false } },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
      },
    );
    await dispatcher.init();
    web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      allowRemote: options.allowRemote,
    });
    baseUrl = (await web.start()).url;
    return { paths };
  }

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  it('serves bilingual Agents observability UI, separates declared capability from verified readiness, filters runs, and links trace/quality APIs', async () => {
    await startServer({ allowRemote: false });

    // 1. Dashboard HTML includes P14.6 Agents view & valid inline JS
    const htmlRes = await fetch(`${baseUrl}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="navAgents"'));
    assert.ok(html.includes('id="agentsView"'));
    assert.ok(html.includes('id="agentsTabCatalog"'));
    assert.ok(html.includes('id="agentsTabRuns"'));
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], 'Main dashboard <script> block should exist');
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));

    // 2. Register an Agent and inspect /api/agents/catalog?verify=true
    dispatcher!.registerAgent({
      id: 'ops_catalog_agent',
      version: '1.2.0',
      owner: 'platform',
      role: 'general/tool_runner',
      description: 'Agent for P14.6 catalog readiness check',
    });

    const catalogRes = await fetch(`${baseUrl}/api/agents/catalog?verify=true`);
    assert.equal(catalogRes.status, 200);
    const catalog = (await catalogRes.json()) as {
      agents: Array<{
        id: string;
        version: string;
        role: string;
        effective_enabled: boolean;
        declared_capability: Record<string, unknown>;
        verified_runtime_readiness: Record<string, unknown>;
        links: { quality_report: string; runs: string };
      }>;
    };
    const found = catalog.agents.find((a) => a.id === 'ops_catalog_agent');
    assert.ok(found, 'Expected registered Agent in catalog');
    assert.equal(found.version, '1.2.0');
    assert.equal(found.role, 'general/tool_runner');
    assert.equal(found.effective_enabled, true);
    assert.ok(found.declared_capability && typeof found.declared_capability === 'object');
    assert.ok(found.verified_runtime_readiness && typeof found.verified_runtime_readiness === 'object');
    assert.equal(found.verified_runtime_readiness['verification_requested'], true);

    // 3. Execute a parent Agent run + local plan + child delegation
    const parent = await dispatcher!.dispatchTask(
      {
        role: 'general/tool_runner',
        agent_id: 'ops_catalog_agent',
        task: 'Parent observability run',
        wait_seconds: 10,
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
      },
      {
        auditContext: {
          traceId: 'trace-p14-6-ops-ui-001',
          initiator: 'local_api',
          initiatorId: 'ops-test',
          originNodeId: 'hub-node-01',
        },
      },
    );
    assert.equal(parent.status, 'succeeded');

    dispatcher!.updateTaskLocalPlan(parent.run_id, {
      planId: 'plan_obs_1',
      steps: [
        { stepId: 's1', title: 'Inspect cwd', kind: 'tool_call', status: 'completed', toolName: 'shell_exec' },
        { stepId: 's2', title: 'Delegate child check', kind: 'delegate_agent', status: 'completed', targetAgentId: 'ops_catalog_agent' },
      ],
    });

    const del = await dispatcher!.delegateChildTask(parent.run_id, {
      targetAgentId: 'ops_catalog_agent',
      role: 'general/tool_runner',
      task: 'Child observability run',
      delegationAuthorized: true,
      wait_seconds: 10,
      inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
    });
    assert.equal(del.decision, 'approved');
    assert.ok(del.child_task);

    // 4. Filter /api/agents/runs by agent_id, status, node_id, time window + validate bad queries
    const filteredRes = await fetch(
      `${baseUrl}/api/agents/runs?agent_id=ops_catalog_agent&status=succeeded&node_id=hub-node-01&since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`,
    );
    assert.equal(filteredRes.status, 200);
    const filtered = (await filteredRes.json()) as {
      runs: Array<{ run_id: string; agent_id: string; node_id: string; child_runs_count: number; stop_reason: string; verification_outcome: string }>;
    };
    assert.ok(filtered.runs.some((r) => r.run_id === parent.run_id && r.child_runs_count === 1));

    const badStatusRes = await fetch(`${baseUrl}/api/agents/runs?status=not_a_real_status`);
    assert.equal(badStatusRes.status, 400);
    const badSinceRes = await fetch(`${baseUrl}/api/agents/runs?since=not-a-timestamp`);
    assert.equal(badSinceRes.status, 400);
    const badLimitRes = await fetch(`${baseUrl}/api/agents/runs?limit=9999`);
    assert.equal(badLimitRes.status, 400);

    // 5. Inspect /api/agents/runs/:runId details & follow P13 trace/quality links
    const detailRes = await fetch(`${baseUrl}/api/agents/runs/${encodeURIComponent(parent.run_id)}`);
    assert.equal(detailRes.status, 200);
    const { detail } = (await detailRes.json()) as {
      detail: {
        run: { run_id: string };
        agent_id: string;
        plan_summary: { planId: string; steps: unknown[] } | null;
        checkpoint: { state: string; stopReason?: string } | null;
        child_runs: Array<{ run_id: string }>;
        verification_result: { accepted: boolean; outcome: string } | null;
        stop_reason: string | null;
        links: { trace_timeline: string | null; quality_report: string; task_events: string };
      };
    };
    assert.equal(detail.run.run_id, parent.run_id);
    assert.equal(detail.agent_id, 'ops_catalog_agent');
    assert.equal(detail.plan_summary?.planId, 'plan_obs_1');
    assert.equal(detail.plan_summary?.steps.length, 2);
    assert.equal(detail.checkpoint?.state, 'completed');
    assert.equal(detail.child_runs.length, 1);
    assert.equal(detail.child_runs[0]?.run_id, del.child_task!.run_id);
    assert.equal(detail.verification_result?.accepted, true);
    assert.equal(detail.stop_reason, 'objective_completed');
    assert.ok(detail.links.trace_timeline);

    // Follow links to P13 Trace Timeline and Agent Quality Report
    const traceRes = await fetch(`${baseUrl}${detail.links.trace_timeline}`);
    assert.equal(traceRes.status, 200);
    const qualityRes = await fetch(`${baseUrl}${detail.links.quality_report}`);
    assert.equal(qualityRes.status, 200);
  });

  it('enforces remote Gateway authentication and strict tenant isolation on /api/agents/runs and /api/agents/catalog', async () => {
    const { paths } = await startServer({ allowRemote: true });
    const authStore = new GatewayAuthStore(paths.gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;

    // Issue a tenant-scoped token for tenant-a
    const clientA = authStore.createOAuthClient({
      name: 'tenant-a-client',
      readOnly: true,
      tenantId: 'tenant-a-ops',
    });
    const issuedA = authStore.issueAccessToken({
      clientId: clientA.client_id,
      readOnly: true,
      tenantId: clientA.tenant_id,
    });
    const tenantAToken = issuedA.access_token;
    const tenantAId = clientA.tenant_id!;
    assert.ok(tenantAId);

    const runA = await dispatcher!.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Tenant A run',
        wait_seconds: 10,
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
      },
      {
        auditContext: { tenantId: tenantAId, initiator: 'remote_mcp', initiatorId: clientA.client_id },
      },
    );
    const runB = await dispatcher!.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Tenant B run',
        wait_seconds: 10,
        inputs: { workspace: PROJECT_ROOT, tool: 'shell_exec', tool_args: { command: 'pwd' } },
      },
      {
        auditContext: { tenantId: 'tenant-b-isolated', initiator: 'remote_mcp', initiatorId: 'client-b' },
      },
    );

    // Unauthenticated fails closed (401)
    assert.equal((await fetch(`${baseUrl}/api/agents/runs`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/agents/catalog`)).status, 401);

    // Tenant A principal: sees only runA, gets 404 on runB, gets 403 on platform-wide catalog
    const tenantCatalog = await fetch(`${baseUrl}/api/agents/catalog`, {
      headers: { Authorization: `Bearer ${tenantAToken}` },
    });
    assert.equal(tenantCatalog.status, 403);

    const tenantRunsRes = await fetch(`${baseUrl}/api/agents/runs`, {
      headers: { Authorization: `Bearer ${tenantAToken}` },
    });
    assert.equal(tenantRunsRes.status, 200);
    const tenantRuns = (await tenantRunsRes.json()) as { runs: Array<{ run_id: string }> };
    assert.ok(tenantRuns.runs.some((r) => r.run_id === runA.run_id));
    assert.ok(!tenantRuns.runs.some((r) => r.run_id === runB.run_id));

    const tenantOwnDetail = await fetch(`${baseUrl}/api/agents/runs/${encodeURIComponent(runA.run_id)}`, {
      headers: { Authorization: `Bearer ${tenantAToken}` },
    });
    assert.equal(tenantOwnDetail.status, 200);

    const tenantCrossDetail = await fetch(`${baseUrl}/api/agents/runs/${encodeURIComponent(runB.run_id)}`, {
      headers: { Authorization: `Bearer ${tenantAToken}` },
    });
    assert.equal(tenantCrossDetail.status, 404);

    // Platform operator token: sees catalog and both runs
    const opCatalog = await fetch(`${baseUrl}/api/agents/catalog`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(opCatalog.status, 200);
    const opDetailB = await fetch(`${baseUrl}/api/agents/runs/${encodeURIComponent(runB.run_id)}`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(opDetailB.status, 200);
  });
});
