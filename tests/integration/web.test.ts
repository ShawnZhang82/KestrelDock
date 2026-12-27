import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { detectDeviceProfile } from '../../dispatcher/core/device-identity.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Phase 2: Local Web observability dashboard', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  const savedEnv: Record<string, string | undefined> = {};
  const ISOLATED_ENV_KEYS = [
    'KESTRELDOCK_USER_ROLES_DIR',
    'KESTRELDOCK_AGENTS_FILE',
    'KESTRELDOCK_MCP_SERVERS_FILE',
    'KESTRELDOCK_BACKENDS_FILE',
  ] as const;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-web-'));
    for (const key of ISOLATED_ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');
    process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
    process.env['KESTRELDOCK_MCP_SERVERS_FILE'] = path.join(tmpDir, 'mcp_servers.yaml');
    process.env['KESTRELDOCK_BACKENDS_FILE'] = path.join(tmpDir, 'backends.yaml');
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    for (const key of ISOLATED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('refuses binding to non-loopback host without allowRemote', () => {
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
            userRolesDir: path.join(tmpDir, 'roles'),
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );

    assert.throws(
      () => new KestrelDockWebServer(dispatcher!, { host: '0.0.0.0', port: 0 }),
      /non-loopback/i,
    );
  });

  it('serves dashboard HTML, REST APIs, artifact preview, cancel endpoint, and SSE stream', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const mockBackend: InferenceBackend = {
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
        latencyMs: 4,
        models: ['mock-qwen4'],
      }),
      chatCompletion: async () => {
        throw new Error('unused');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            userRolesDir: path.join(tmpDir, 'roles'),
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({
              pressureLevel: 'normal',
              timestamp: new Date().toISOString(),
            }),
          },
        },
        backends: new Map([['local_primary', mockBackend]]),
      },
    );

    await Promise.all([
      fsp.mkdir(path.join(tmpDir, 'runs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'outputs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'conversations'), { recursive: true }),
    ]);
    web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      sseIntervalMs: 200,
    });
    const { url } = await web.start();

    const scalingResponse = await fetch(`${url}/api/scaling/recommendations`);
    assert.equal(scalingResponse.status, 200);
    const scalingPayload = await scalingResponse.json() as { schema_version: number; recommendations: unknown[]; proposals: unknown[] };
    assert.equal(scalingPayload.schema_version, 1);
    assert.ok(Array.isArray(scalingPayload.recommendations));
    assert.ok(Array.isArray(scalingPayload.proposals));
    assert.equal(dispatcher.stateStore.listOperationProposals().length, scalingPayload.proposals.length);

    const agentsResponse = await fetch(`${url}/api/agents`);
    assert.equal(agentsResponse.status, 200);
    const agentsPayload = await agentsResponse.json() as { agents: Array<{ id: string; version: string; owner: string; role: string; effective_enabled: boolean; source: string }> };
    assert.ok(agentsPayload.agents.some((agent) => agent.id === 'builtin:general/tool_runner'));
    const toolRunnerAgent = agentsPayload.agents.find((agent) => agent.role.endsWith('/tool_runner'));
    assert.ok(toolRunnerAgent);
    assert.equal(toolRunnerAgent.version, '1.0.0');
    assert.equal(toolRunnerAgent.owner, 'kestreldock');
    assert.equal(toolRunnerAgent.source, 'builtin_role');
    assert.equal(typeof toolRunnerAgent.effective_enabled, 'boolean');

    const createAgentResponse = await fetch(`${url}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'web_registered_agent',
        version: '1.0.0',
        owner: 'web-test',
        role: 'general/tool_runner',
        enabled: true,
        description: 'Created through the local agent registry API',
        compatibility: { platforms: [process.platform], architectures: [process.arch] },
      }),
    });
    assert.equal(createAgentResponse.status, 201);
    const createdAgent = await createAgentResponse.json() as { agent: { id: string; source: string; effective_enabled: boolean } };
    assert.equal(createdAgent.agent.id, 'web_registered_agent');
    assert.equal(createdAgent.agent.source, 'local_registry');
    assert.equal(createdAgent.agent.effective_enabled, true);

    const registerReleaseResponse = await fetch(`${url}/api/agents/web_registered_agent/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'web_registered_agent',
        version: '1.1.0',
        owner: 'web-test',
        role: 'coding/scout',
        enabled: true,
        description: 'Candidate release for rollout validation',
        compatibility: { platforms: [process.platform], architectures: [process.arch] },
      }),
    });
    assert.equal(registerReleaseResponse.status, 201);
    const registeredRelease = await registerReleaseResponse.json() as { release: { version: string; role: string } };
    assert.equal(registeredRelease.release.version, '1.1.0');
    assert.equal(registeredRelease.release.role, 'coding/scout');

    const versionsBeforeRolloutResponse = await fetch(`${url}/api/agents/web_registered_agent/versions`);
    assert.equal(versionsBeforeRolloutResponse.status, 200);
    const versionsBeforeRollout = await versionsBeforeRolloutResponse.json() as { versions: Array<{ version: string; active: boolean; rollout_candidate: boolean }> };
    assert.equal(versionsBeforeRollout.versions.find((version) => version.version === '1.0.0')?.active, true);
    assert.equal(versionsBeforeRollout.versions.find((version) => version.version === '1.1.0')?.active, false);

    const rolloutResponse = await fetch(`${url}/api/agents/web_registered_agent/rollout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: { strategy: 'percentage', candidate_version: '1.1.0', percentage: 100 } }),
    });
    assert.equal(rolloutResponse.status, 200);
    const rolloutPayload = await rolloutResponse.json() as { policy: Record<string, unknown> };
    assert.equal(rolloutPayload.policy['candidate_version'], '1.1.0');
    assert.equal('salt' in rolloutPayload.policy, false, 'server-generated rollout salt must not be returned');
    const versionsDuringRollout = await (await fetch(`${url}/api/agents/web_registered_agent/versions`)).json() as { versions: Array<{ version: string; active: boolean; rollout_candidate: boolean }> };
    assert.equal(versionsDuringRollout.versions.find((version) => version.version === '1.0.0')?.active, true);
    assert.equal(versionsDuringRollout.versions.find((version) => version.version === '1.1.0')?.rollout_candidate, true);

    const activateResponse = await fetch(`${url}/api/agents/web_registered_agent/activate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.1.0', reason: 'promote release after staging validation' }),
    });
    assert.equal(activateResponse.status, 200);
    const activatedAgent = await activateResponse.json() as { agent: { version: string } };
    assert.equal(activatedAgent.agent.version, '1.1.0');

    const rollbackResponse = await fetch(`${url}/api/agents/web_registered_agent/rollback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0', reason: 'rollback after regression check' }),
    });
    assert.equal(rollbackResponse.status, 200);
    const rolledBackAgent = await rollbackResponse.json() as { agent: { version: string } };
    assert.equal(rolledBackAgent.agent.version, '1.0.0');

    const deprecateResponse = await fetch(`${url}/api/agents/web_registered_agent/deprecate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.1.0', note: 'superseded after rollback review' }),
    });
    assert.equal(deprecateResponse.status, 200);
    const deprecatedRelease = await deprecateResponse.json() as { version: { deprecated: boolean } };
    assert.equal(deprecatedRelease.version.deprecated, true);

    const versionEventsResponse = await fetch(`${url}/api/agents/web_registered_agent/version-events?limit=50`);
    assert.equal(versionEventsResponse.status, 200);
    const versionEvents = await versionEventsResponse.json() as { events: Array<{ action: string }> };
    for (const action of ['release_registered', 'rollout_changed', 'version_activated', 'version_rolled_back', 'version_deprecated']) {
      assert.ok(versionEvents.events.some((event) => event.action === action), `missing version audit action ${action}`);
    }
    assert.ok(!JSON.stringify(versionEvents).includes('salt'));

    const profileResponse = await fetch(`${url}/api/agents/web_registered_agent/capabilities?verify=true`);
    assert.equal(profileResponse.status, 200);
    const capabilityProfile = await profileResponse.json() as {
      verification_requested: boolean;
      declared: { task_classes: Array<{ id: string; source: string }>; data_access: { permission_tier: string }; limits: { max_turns: number; timeout_seconds: number } };
      verified: { role: { status: string }; built_in_tools: { status: string }; context_limits: { status: string; observed_context_tokens: number | null } };
      overall_status: string;
    };
    assert.equal(capabilityProfile.verification_requested, true);
    assert.ok(capabilityProfile.declared.task_classes.some((item) => item.id === 'general/tool_runner' && item.source === 'role_registry'));
    assert.equal(capabilityProfile.declared.data_access.permission_tier, 'execute');
    assert.ok(capabilityProfile.declared.limits.max_turns > 0);
    assert.equal(capabilityProfile.verified.role.status, 'verified');
    assert.equal(capabilityProfile.verified.context_limits.status, 'not_required');
    assert.equal(capabilityProfile.verified.context_limits.observed_context_tokens, null);
    assert.ok(['verified', 'partial', 'unavailable'].includes(capabilityProfile.overall_status));
    const forbiddenAgentResponse = await fetch(`${url}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'unsafe_agent', version: '1.0.0', owner: 'test', role: 'general/tool_runner', tools: ['shell_exec'] }),
    });
    assert.equal(forbiddenAgentResponse.status, 400);

    const routePlanResponse = await fetch(`${url}/api/agents/route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task_class: 'general/tool_runner',
        required_tools: ['repo_snapshot'],
        verify: false,
      }),
    });
    assert.equal(routePlanResponse.status, 200);
    const routePlan = await routePlanResponse.json() as {
      status: string; selected_agent_id: string | null; selected_role: string | null; fallback_used: boolean;
    };
    assert.equal(routePlan.status, 'exact');
    assert.equal(routePlan.selected_agent_id, 'builtin:general/tool_runner');
    assert.equal(routePlan.selected_role, 'general/tool_runner');
    assert.equal(routePlan.fallback_used, false);

    const enabledAgentsResponse = await fetch(`${url}/api/agents?enabled_only=true`);
    assert.equal(enabledAgentsResponse.status, 200);
    const enabledAgents = await enabledAgentsResponse.json() as { agents: Array<{ effective_enabled: boolean }> };
    assert.ok(enabledAgents.agents.every((agent) => agent.effective_enabled));

    const workflowCreateResponse = await fetch(`${url}/api/agent-workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        max_parallel: 2,
        failure_policy: 'stop',
        nodes: [
          {
            id: 'snapshot',
            agent_id: 'builtin:general/tool_runner',
            task: 'Create a repository snapshot for Web workflow test',
            inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
          },
          {
            id: 'followup',
            agent_id: 'builtin:general/tool_runner',
            task: 'Use the completed snapshot from the previous workflow node',
            inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
            depends_on: ['snapshot'],
          },
        ],
      }),
    });
    assert.equal(workflowCreateResponse.status, 202);
    const workflowCreated = await workflowCreateResponse.json() as { workflow: { workflowId: string; status: string } };
    assert.ok(workflowCreated.workflow.workflowId);
    const workflowWaitResponse = await fetch(`${url}/api/agent-workflows/${workflowCreated.workflow.workflowId}/wait?timeout_seconds=30`, { method: 'POST' });
    assert.equal(workflowWaitResponse.status, 200);
    const workflowWait = await workflowWaitResponse.json() as { workflow: { status: string; execution: { nodes: Record<string, { status: string; runId: string | null }> } } };
    assert.equal(workflowWait.workflow.status, 'succeeded');
    assert.equal(workflowWait.workflow.execution.nodes['snapshot']?.status, 'succeeded');
    assert.equal(workflowWait.workflow.execution.nodes['followup']?.status, 'succeeded');
    const workflowGetResponse = await fetch(`${url}/api/agent-workflows/${workflowCreated.workflow.workflowId}`);
    assert.equal(workflowGetResponse.status, 200);
    const workflowEventsResponse = await fetch(`${url}/api/agent-workflows/${workflowCreated.workflow.workflowId}/events?limit=100`);
    assert.equal(workflowEventsResponse.status, 200);
    const workflowEvents = await workflowEventsResponse.json() as { events: Array<{ eventType: string }> };
    assert.ok(workflowEvents.events.some((event) => event.eventType === 'workflow_node_dispatched'));
    assert.ok(workflowEvents.events.some((event) => event.eventType === 'workflow_completed'));
    const workflowListResponse = await fetch(`${url}/api/agent-workflows?limit=10`);
    assert.equal(workflowListResponse.status, 200);
    const workflowList = await workflowListResponse.json() as { workflows: Array<{ workflowId: string }> };
    assert.ok(workflowList.workflows.some((workflow) => workflow.workflowId === workflowCreated.workflow.workflowId));

    // Create a real completed deterministic task
    const task = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Snapshot for web test',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    });
    assert.equal(task.status, 'succeeded');

    // 1. HTML dashboard (includes left rail, theme switch, bilingual ZH/EN, Nodes & Remote, Quick Dispatch, and valid JS)
    const htmlRes = await fetch(`${url}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('KestrelDock'));
    assert.ok(html.includes('id="langSwitch"'));
    assert.ok(html.includes('id="themeSwitch"'));
    assert.ok(html.includes('id="navNodes"'));
    assert.ok(html.includes('id="navStorage"'));
    assert.ok(html.includes('id="storageView"'));
    assert.ok(html.includes('Run read-only duplicate audit'));
    assert.ok(html.includes('storage-growth-section'));
    assert.ok(html.includes('storage-forecast-card'));
    assert.ok(html.includes('Fleet managed-data forecast'));
    assert.ok(html.includes('storage-alert-panel'));
    assert.ok(html.includes('Capacity alerts &amp; recovery') || html.includes('Capacity alerts & recovery'));
    assert.ok(html.includes('storage-fleet-table'));
    assert.ok(html.includes('Runtime health:'));
    assert.ok(html.includes('Heartbeat:'));
    assert.ok(html.includes('Fleet capacity &amp; scheduling eligibility') || html.includes('Fleet capacity & scheduling eligibility'));
    assert.ok(html.includes('集群节点容量与调度资格'));
    assert.ok(html.includes('id="navMetrics"'));
    assert.ok(html.includes('id="metricsView"'));
    assert.ok(html.includes('id="metricsBody"'));
    assert.ok(html.includes('/api/metrics/latest?limit=500'));
    assert.ok(html.includes('id="navIncidents"'));
    assert.ok(html.includes('id="incidentsView"'));
    assert.ok(html.includes('id="incidentsBody"'));
    assert.ok(html.includes('/api/incidents?'));
    assert.ok(html.includes('incidentsReadonlyNote'));
    assert.ok(html.includes('Storage growth trends'));
    assert.ok(html.includes('近 7 天净增长'));
    assert.ok(html.includes('近 30 天净增长'));
    assert.ok(html.includes('Capture today’s snapshot'));
    assert.ok(html.includes('采集今日快照'));
    assert.ok(html.includes('/api/storage/growth?days=7'));
    assert.ok(html.includes('/api/storage/growth?days=30'));
    assert.ok(html.includes('尚无每日快照'));
    assert.ok(html.includes('fetchStorageDuplicateAudit'));
    assert.ok(html.includes('id="dispatchDialog"'));
    assert.ok(html.includes('任务监控'));
    assert.ok(html.includes('Tasks Monitor'));
    assert.ok(html.includes('queueFairnessPanel'));
    assert.ok(html.includes('scalingRecommendationsPanel'));
    assert.ok(html.includes('Worker scaling recommendations'));
    assert.ok(html.includes('仅提供建议'));
    assert.ok(html.includes('Evidence:'));
    assert.ok(html.includes('证据：'));
    assert.ok(html.includes('Queue fairness'));
    assert.ok(html.includes('队列公平调度'));
    assert.ok(html.includes('priority_then_role_round_robin'));
    assert.ok(html.includes('角色与分组'));
    assert.ok(html.includes('Roles & Groups'));
    assert.ok(html.includes('Trusted Queue Priority'));
    assert.ok(html.includes('单节点角色并发上限'));
    assert.ok(html.includes('跨网与节点'));
    assert.ok(html.includes('fulfillmentLabels'));
    assert.ok(html.includes("task.fulfillment && task.fulfillment !== 'complete'"));
    assert.ok(html.includes('kvFulfillment'));
    assert.ok(html.includes('kvSelectedWorker'));
    assert.ok(html.includes('secRouteCandidates'));
    assert.ok(html.includes('Route Candidates'));
    assert.ok(html.includes('路由候选'));
    assert.ok(html.includes('routePayload.candidates.slice(0, 5)'));
    assert.ok(html.includes('assignedWorkerRef'));
    assert.ok(html.includes('requirementSnapshot'));
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], 'Main dashboard <script> block should exist');
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));

    // 2. GET /api/status
    const stRes = await fetch(`${url}/api/status`);
    assert.equal(stRes.status, 200);
    const statusJson = (await stRes.json()) as {
      profile: string;
      device: { hostname: string; device_fingerprint: string };
      backends: Array<{ ok: boolean }>;
      scheduler: {
        fairnessPolicy: string;
        maxStarvationMs: number;
        roleQueues: Array<{ roleKey: string; priority: number; active: number; queued: number; concurrencyLimit: number | null }>;
      };
    };
    assert.equal(statusJson.profile, detectDeviceProfile());
    assert.ok(statusJson.device.hostname.length > 0);
    assert.equal(statusJson.device.device_fingerprint.length, 8);
    assert.equal(statusJson.backends[0]?.ok, true);
    assert.equal(statusJson.scheduler.fairnessPolicy, 'priority_then_role_round_robin');
    assert.ok(statusJson.scheduler.maxStarvationMs > 0);
    assert.ok(Array.isArray(statusJson.scheduler.roleQueues));
    const metricDefinitionsResponse = await fetch(`${url}/api/metrics/definitions`);
    assert.equal(metricDefinitionsResponse.status, 200);
    const metricDefinitions = await metricDefinitionsResponse.json() as { definitions: Array<{ name: string; unit: string }> };
    assert.ok(metricDefinitions.definitions.some((definition) => definition.name === 'task.prompt_tokens' && definition.unit === 'tokens'));

    const metricRunId = 'run_web_metrics_query';
    const metricTraceId = 'trace-web-metrics-query-123';
    dispatcher.stateStore.createTask({ runId: metricRunId, batchId: null, role: 'tool_runner', task: 'metric query test',
      requestJson: '{}', affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId: metricTraceId, correlationId: 'web-metrics-correlation', initiator: 'web_api',
        initiatorId: 'web-metrics-test', originNodeId: 'kdk-hub', parentRunId: null } });
    dispatcher.stateStore.appendMetricSample({ schemaVersion: 1, name: 'task.prompt_tokens', kind: 'counter', value: 10, unit: 'tokens',
      subject: { kind: 'task', id: metricRunId }, sampledAt: '2026-12-19T00:00:00.000Z', source: 'worker_adapter', confidence: 'measured', attribution: 'direct',
      context: { runId: metricRunId, traceId: metricTraceId } });
    dispatcher.stateStore.appendMetricSample({ schemaVersion: 1, name: 'task.prompt_tokens', kind: 'counter', value: 15, unit: 'tokens',
      subject: { kind: 'task', id: metricRunId }, sampledAt: '2026-12-19T00:00:01.000Z', source: 'worker_adapter', confidence: 'measured', attribution: 'direct',
      context: { runId: metricRunId, traceId: metricTraceId } });
    const metricPage1Response = await fetch(`${url}/api/metrics?name=task.prompt_tokens&subject_kind=task&subject_id=${metricRunId}&limit=1`);
    assert.equal(metricPage1Response.status, 200);
    const metricPage1 = await metricPage1Response.json() as {
      scope: string; node_id: string; samples: Array<{ id: number; sample: { value: number; context?: { traceId?: string } } }>;
      next_after_id: number; has_more: boolean;
    };
    assert.equal(metricPage1.scope, 'local_node');
    assert.equal(metricPage1.node_id, dispatcher.nodeFederation.localNodeId);
    assert.equal(metricPage1.samples.length, 1);
    assert.equal(metricPage1.samples[0]?.sample.value, 10);
    assert.equal(metricPage1.samples[0]?.sample.context?.traceId, metricTraceId);
    assert.equal(metricPage1.has_more, true);
    const metricPage2Response = await fetch(`${url}/api/metrics?name=task.prompt_tokens&subject_kind=task&subject_id=${metricRunId}&limit=1&after_id=${metricPage1.next_after_id}`);
    const metricPage2 = await metricPage2Response.json() as { samples: Array<{ id: number; sample: { value: number } }>; has_more: boolean };
    assert.equal(metricPage2Response.status, 200);
    assert.deepEqual(metricPage2.samples.map((item) => item.sample.value), [15]);
    assert.equal(metricPage2.has_more, false);
    const latestMetricResponse = await fetch(`${url}/api/metrics/latest?name=task.prompt_tokens&subject_kind=task&subject_id=${metricRunId}&limit=10`);
    assert.equal(latestMetricResponse.status, 200);
    const latestMetricData = await latestMetricResponse.json() as {
      scope: string; node_id: string; samples: Array<{ sample: { name: string; subject: { id: string }; value: number } }>;
    };
    assert.equal(latestMetricData.scope, 'local_node');
    assert.equal(latestMetricData.node_id, dispatcher.nodeFederation.localNodeId);
    const latestTaskUsage = latestMetricData.samples.filter((item) => item.sample.name === 'task.prompt_tokens' && item.sample.subject.id === metricRunId);
    assert.deepEqual(latestTaskUsage.map((item) => item.sample.value), [15, 10]);
    assert.equal((await fetch(`${url}/api/metrics/latest?limit=501`)).status, 400);
    assert.equal((await fetch(`${url}/api/metrics?name=task.unknown_metric`)).status, 400);
    assert.equal((await fetch(`${url}/api/metrics?limit=501`)).status, 400);
    assert.equal((await fetch(`${url}/api/metrics?since=yesterday`)).status, 400);
    const federatedMetricResponse = await fetch(`${url}/api/metrics/federated?name=task.prompt_tokens&subject_kind=task&subject_id=${metricRunId}&limit=10`);
    assert.equal(federatedMetricResponse.status, 200);
    const federatedMetricData = await federatedMetricResponse.json() as {
      scope: string; samples: Array<{ node_id: string }>; coverage: { complete: boolean; local_node_id: string; queried_nodes: string[] };
    };
    assert.equal(federatedMetricData.scope, 'federated');
    assert.equal(federatedMetricData.coverage.complete, true);
    assert.equal(federatedMetricData.coverage.local_node_id, dispatcher.nodeFederation.localNodeId);
    assert.ok(federatedMetricData.coverage.queried_nodes.includes(dispatcher.nodeFederation.localNodeId));
    assert.equal((await fetch(`${url}/api/metrics/federated?limit=10&cursor=malformed-cursor`)).status, 400);

    const scalingRes = await fetch(url + '/api/scaling/recommendations');
    assert.equal(scalingRes.status, 200);
    const scalingJson = await scalingRes.json() as {
      schema_version: number;
      policy: { advisory_only: boolean; manual_provisioning_required: boolean; minimum_samples: number; minimum_window_ms: number };
      coverage: { nodes: Array<{ node_id: string; sample_count: number; quality: string }> };
      recommendations: Array<{ manual_only: boolean }>;
    };
    assert.equal(scalingJson.schema_version, 1);
    assert.equal(scalingJson.policy.advisory_only, true);
    assert.equal(scalingJson.policy.manual_provisioning_required, true);
    assert.equal(scalingJson.policy.minimum_samples, 3);
    assert.equal(scalingJson.policy.minimum_window_ms, 120_000);
    assert.equal(scalingJson.coverage.nodes.length, 1);
    assert.ok(scalingJson.coverage.nodes.some((node) => node.sample_count === 1 && node.quality === 'insufficient'));
    assert.ok(scalingJson.recommendations.every((recommendation) => recommendation.manual_only));
    const groupsRes = await fetch(url + '/api/groups');
    assert.equal(groupsRes.status, 200);
    const groupsJson = await groupsRes.json() as { groups: Array<{ roles: Array<{ queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string }> }> };
    const listedRoles = groupsJson.groups.flatMap((group) => group.roles);
    assert.ok(listedRoles.length > 0);
    assert.ok(listedRoles.every((role) => ['read', 'write', 'execute', 'deploy', 'admin'].includes(role.permission_tier)));
    assert.ok(listedRoles.every((role) => Number.isInteger(role.queue_priority)));
    assert.ok(listedRoles.every((role) => role.max_concurrent_tasks === null
      || (Number.isInteger(role.max_concurrent_tasks) && role.max_concurrent_tasks >= 1 && role.max_concurrent_tasks <= 64)));
    const groupCreateRes = await fetch(`${url}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'fair_queue_test', title: 'Fair Queue Test', description: 'Test trusted role queue policies' }),
    });
    assert.equal(groupCreateRes.status, 201);
    const roleCreateRes = await fetch(`${url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'fair_queue_test', name: 'priority_worker', description: 'Role queue policy round trip',
        enabled: true, adapter: 'tool_worker', capability: null, data_policy: 'local_only',
        sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', tools: ['read', 'repo_snapshot'],
        mcp_tools: [], timeout_seconds: 120, max_turns: 1, queue_priority: 7,
        max_concurrent_tasks: 1, permission_tier: 'write', soulContent: '# Priority worker',
      }),
    });
    assert.equal(roleCreateRes.status, 201);
    const roleCreateJson = await roleCreateRes.json() as { role: { queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string } };
    assert.equal(roleCreateJson.role.queue_priority, 7);
    assert.equal(roleCreateJson.role.max_concurrent_tasks, 1);
    assert.equal(roleCreateJson.role.permission_tier, 'write');

    const roleUpdateRes = await fetch(`${url}/api/roles/fair_queue_test/priority_worker`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue_priority: -4, max_concurrent_tasks: 2, permission_tier: 'execute', soulContent: '# Updated priority worker' }),
    });
    assert.equal(roleUpdateRes.status, 200);
    const roleUpdateJson = await roleUpdateRes.json() as { role: { queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string } };
    assert.equal(roleUpdateJson.role.queue_priority, -4);
    assert.equal(roleUpdateJson.role.max_concurrent_tasks, 2);
    assert.equal(roleUpdateJson.role.permission_tier, 'execute');

    // Older API clients that omit permission_tier must preserve the existing operator grant.
    const legacyRoleUpdateRes = await fetch(`${url}/api/roles/fair_queue_test/priority_worker`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue_priority: -3, soulContent: '# Legacy client update' }),
    });
    assert.equal(legacyRoleUpdateRes.status, 200);
    const legacyRoleUpdateJson = await legacyRoleUpdateRes.json() as { role: { permission_tier: string } };
    assert.equal(legacyRoleUpdateJson.role.permission_tier, 'execute');

    const groupsAfterRoleSave = await fetch(`${url}/api/groups`);
    assert.equal(groupsAfterRoleSave.status, 200);
    const groupsAfterRoleJson = await groupsAfterRoleSave.json() as { groups: Array<{ id: string; roles: Array<{ id: string; queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string }> }> };
    const persistedPolicyRole = groupsAfterRoleJson.groups.find((group) => group.id === 'fair_queue_test')?.roles
      .find((role) => role.id === 'fair_queue_test/priority_worker');
    assert.ok(persistedPolicyRole);
    assert.equal(persistedPolicyRole.queue_priority, -3);
    assert.equal(persistedPolicyRole.max_concurrent_tasks, 2);
    assert.equal(persistedPolicyRole.permission_tier, 'execute');

    // Storage endpoints are read-only and stay inside this test's isolated data root.
    const storageStatusRes = await fetch(url + '/api/storage/status');
    assert.equal(storageStatusRes.status, 200);
    const storageStatusJson = await storageStatusRes.json() as {
      roots: Record<string, { path?: string; files?: number; bytes?: number } | undefined>;
      dryRunByDefault: boolean;
      filesystem: {
        totalBytes: number;
        capacityUsedBytes: number;
        freeBytes: number;
        availableBytes: number;
        usedPercent: number;
        level: 'normal' | 'warning' | 'cleanup' | 'emergency';
        thresholds: { warningPercent: number; cleanupPercent: number; emergencyPercent: number };
      } | null;
    };
    assert.equal(storageStatusJson.dryRunByDefault, true);
    assert.ok(storageStatusJson.roots.runs?.path?.startsWith(tmpDir));
    assert.ok(storageStatusJson.filesystem);
    assert.ok(storageStatusJson.filesystem.totalBytes > 0);
    assert.ok(storageStatusJson.filesystem.availableBytes >= 0);
    assert.ok(storageStatusJson.filesystem.usedPercent >= 0 && storageStatusJson.filesystem.usedPercent <= 100);
    assert.deepEqual(storageStatusJson.filesystem.thresholds, {
      warningPercent: 70, cleanupPercent: 85, emergencyPercent: 92,
    });
    assert.ok(storageStatusJson.roots.outputs?.path?.startsWith(tmpDir));

    const storagePlanRes = await fetch(url + '/api/storage/plan');
    assert.equal(storagePlanRes.status, 200);
    const storagePlanJson = await storagePlanRes.json() as {
      candidateCount: number;
      candidateBytes: number;
    };
    assert.equal(storagePlanJson.candidateCount, 0);
    assert.equal(storagePlanJson.candidateBytes, 0);

    const fleetStatusRes = await fetch(url + '/api/storage/fleet/status');
    assert.equal(fleetStatusRes.status, 200);
    const fleetStatusJson = await fleetStatusRes.json() as {
      localNodeId: string;
      local: { roots: Record<string, { path?: string } | undefined>; filesystem: { sampledAt: string } | null };
      localStorageCapacity: {
        state: 'ok' | 'unavailable'; total_bytes: number | null; available_bytes: number | null;
        used_percent: number | null; pressure_level: string | null; sampled_at: string | null;
      } | null;
      localScheduling: { state: 'eligible' | 'limited' | 'blocked' | 'unknown'; reasonCode: string; reason: string };
      localHealth: { state: string; reason_code: string; heartbeat_state: string };
      localWorkerHealth: { schema_version: number; state: string; backend_summary: { state: string }; role_readiness: unknown[] } | null;
      nodes: Array<{
        nodeId: string; online: boolean; storageCapacity: unknown;
        scheduling: { state: string; reasonCode: string; reason: string };
      }>;
    };
    assert.ok(fleetStatusJson.localNodeId.length > 0);
    assert.ok(fleetStatusJson.local.roots.runs?.path?.startsWith(tmpDir));
    assert.ok(fleetStatusJson.local.filesystem?.sampledAt);
    assert.equal(fleetStatusJson.localStorageCapacity?.state, 'ok');
    assert.ok((fleetStatusJson.localStorageCapacity?.total_bytes ?? 0) > 0);
    assert.ok((fleetStatusJson.localStorageCapacity?.available_bytes ?? -1) >= 0);
    assert.ok(fleetStatusJson.localStorageCapacity?.sampled_at);
    // CI runners have different real disk usage; validate the pressure-to-scheduling mapping.
    assert.ok(['eligible', 'limited', 'blocked'].includes(fleetStatusJson.localScheduling.state));
    assert.ok(['capacity_ok', 'disk_warning', 'disk_cleanup', 'disk_emergency'].includes(fleetStatusJson.localScheduling.reasonCode));
    assert.equal(fleetStatusJson.localHealth.state, 'ready');
    assert.equal(fleetStatusJson.localWorkerHealth?.schema_version, 1);
    assert.ok(Array.isArray(fleetStatusJson.localWorkerHealth?.role_readiness));
    assert.equal(fleetStatusJson.nodes.length, 0);

    const fleetAlertsRes = await fetch(url + '/api/storage/fleet/alerts', { method: 'POST' });
    assert.equal(fleetAlertsRes.status, 200);
    const fleetAlertsJson = await fleetAlertsRes.json() as {
      enabled: boolean;
      status: string;
      expectedNodeCount: number;
      observedNodeCount: number;
      unavailableNodeCount: number;
      activeAlerts: unknown[];
      recentEvents: unknown[];
    };
    assert.equal(fleetAlertsJson.enabled, true);
    assert.equal(fleetAlertsJson.expectedNodeCount, 1);
    assert.equal(fleetAlertsJson.observedNodeCount, 1);
    assert.equal(fleetAlertsJson.unavailableNodeCount, 0);
    assert.ok(['ok', 'warning', 'critical'].includes(fleetAlertsJson.status));
    assert.ok(Array.isArray(fleetAlertsJson.activeAlerts));
    assert.ok(Array.isArray(fleetAlertsJson.recentEvents));

    const assetsRes = await fetch(url + '/api/assets?limit=2');
    assert.equal(assetsRes.status, 200);
    const assetsJson = await assetsRes.json() as {
      items: Array<{ runId: string; kind: string }>;
      total: number;
      summary: { runCount: number; assetCount: number };
      hasMore: boolean;
    };
    assert.ok(assetsJson.items.every((item) => typeof item.runId === 'string' && typeof item.kind === 'string'));
    assert.ok(assetsJson.summary.runCount >= 1);
    assert.ok(assetsJson.summary.assetCount >= assetsJson.items.length);

    const duplicateAuditRes = await fetch(url + '/api/assets/duplicates?limit=10');
    assert.equal(duplicateAuditRes.status, 200);
    const duplicateAuditJson = await duplicateAuditRes.json() as {
      scope: string;
      runCount: number;
      candidateFiles: number;
      duplicateGroupsTotal: number;
      independentDuplicateBytes: number;
    };
    assert.equal(duplicateAuditJson.scope, 'registered_artifacts_and_output_mirrors');
    assert.ok(duplicateAuditJson.runCount >= 1);
    assert.ok(duplicateAuditJson.candidateFiles >= 0);
    assert.ok(duplicateAuditJson.duplicateGroupsTotal >= 0);
    assert.ok(duplicateAuditJson.independentDuplicateBytes >= 0);
    const invalidDuplicateLimitRes = await fetch(url + '/api/assets/duplicates?limit=0');
    assert.equal(invalidDuplicateLimitRes.status, 400);

    const assetsVerifyRes = await fetch(url + '/api/assets/verify?runId=' + encodeURIComponent(task.run_id) + '&limit=1');
    assert.equal(assetsVerifyRes.status, 200);
    const assetsVerifyJson = await assetsVerifyRes.json() as {
      checked: number;
      totalFiles: number;
      limit: number;
      hasMore: boolean;
    };
    assert.equal(assetsVerifyJson.limit, 1);
    assert.ok(assetsVerifyJson.checked <= 1);
    assert.ok(assetsVerifyJson.totalFiles >= assetsVerifyJson.checked);

    const artifactVerifyRes = await fetch(
      url + '/api/assets/verify?runId=' + encodeURIComponent(task.run_id) + '&kind=artifact&limit=10',
    );
    assert.equal(artifactVerifyRes.status, 200);
    const artifactVerifyJson = await artifactVerifyRes.json() as {
      items: Array<{ kind: string }>;
    };
    assert.ok(artifactVerifyJson.items.every((item) => item.kind === 'artifact'));

    const badKindVerifyRes = await fetch(url + '/api/assets/verify?kind=invalid');
    assert.equal(badKindVerifyRes.status, 400);

    const badAssetsVerifyRes = await fetch(url + '/api/assets/verify?limit=0');
    assert.equal(badAssetsVerifyRes.status, 400);

    const fleetPlanRes = await fetch(url + '/api/storage/fleet/plan');
    assert.equal(fleetPlanRes.status, 200);
    const fleetPlanJson = await fleetPlanRes.json() as {
      local: { candidateCount: number };
      nodes: unknown[];
    };
    assert.equal(fleetPlanJson.local.candidateCount, 0);
    assert.equal(fleetPlanJson.nodes.length, 0);

    // Trace timeline exposes trusted parent/child relationships without task prompts.
    const traceId = 'web-trace-hierarchy-123456';
    const makeTraceRun = (runId: string, extra: Record<string, unknown> = {}) => store.createTask({
      runId, batchId: null, role: 'tool_runner', task: 'Private timeline prompt', requestJson: '{}',
      affinityKey: 'base:tool_runner:live', priority: 0, maxRetries: 0, timeoutSeconds: 30,
      sourceWorkspace: tmpDir,
      auditContext: { traceId, correlationId: `${runId}-corr`, initiator: 'web_api' as const,
        initiatorId: 'web-trace-test', originNodeId: 'kdk-hub', parentRunId: null, ...extra },
    });
    makeTraceRun('run_web_trace_root');
    makeTraceRun('run_web_trace_child', { parentRunId: 'run_web_trace_root', workflowId: 'wf_web_trace', workflowNodeId: 'build' });
    store.appendEvent('run_web_trace_root', 'trace_root_event', { detail: 'root' });
    store.appendEvent('run_web_trace_child', 'trace_child_event', { detail: 'child' });
    const timelineResponse = await fetch(`${url}/api/traces/${traceId}/timeline?limit=10`);
    assert.equal(timelineResponse.status, 200);
    const timeline = await timelineResponse.json() as {
      runs: Array<{ run_id: string; parent_run_id: string | null; kind: string; workflow_id: string | null; workflow_node_id: string | null }>;
      root_run_ids: string[]; events: Array<{ run_id: string; eventType: string }>;
    };
    assert.deepEqual(timeline.root_run_ids, ['run_web_trace_root']);
    assert.equal(timeline.runs.find((run) => run.run_id === 'run_web_trace_child')?.parent_run_id, 'run_web_trace_root');
    assert.equal(timeline.runs.find((run) => run.run_id === 'run_web_trace_child')?.kind, 'workflow_node');
    assert.equal(timeline.runs.find((run) => run.run_id === 'run_web_trace_child')?.workflow_node_id, 'build');
    assert.ok(timeline.events.some((event) => event.run_id === 'run_web_trace_child' && event.eventType === 'trace_child_event'));
    assert.ok(!JSON.stringify(timeline).includes('Private timeline prompt'));
    const invalidTimelineResponse = await fetch(`${url}/api/traces/bad/timeline`);
    assert.equal(invalidTimelineResponse.status, 400);

    // 3. GET /api/tasks & /api/tasks/:runId
    const listRes = await fetch(`${url}/api/tasks`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { tasks: Array<{ run_id: string }> };
    assert.ok(listJson.tasks.some((t) => t.run_id === task.run_id));

    const detailRes = await fetch(`${url}/api/tasks/${task.run_id}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      task: { run_id: string };
      events: unknown[];
    };
    assert.equal(detailJson.task.run_id, task.run_id);
    assert.ok(detailJson.events.length >= 2);

    // 4. GET /api/tasks/:runId/artifacts/repo-snapshot.md + binary download endpoint
    const artRes = await fetch(`${url}/api/tasks/${task.run_id}/artifacts/repo-snapshot.md`);
    assert.equal(artRes.status, 200);
    const artJson = (await artRes.json()) as { content: string };
    assert.ok(artJson.content.includes('README.md'));

    const dlRes = await fetch(`${url}/api/tasks/${task.run_id}/artifacts/repo-snapshot.md/download`);
    assert.equal(dlRes.status, 200);
    assert.ok((dlRes.headers.get('content-disposition') ?? '').includes('attachment'));
    assert.ok((await dlRes.text()).includes('README.md'));

    // 4b. Remote Gateway pairing, Nodes CRUD, and Quick Dispatch APIs
    const gwRes = await fetch(`${url}/api/gateway`);
    assert.equal(gwRes.status, 200);
    const gwJson = (await gwRes.json()) as {
      node_id: string;
      has_master_token: boolean;
      device: { device_fingerprint: string };
      oauth_clients: unknown[];
    };
    assert.ok(gwJson.node_id.length > 0);
    assert.equal(gwJson.has_master_token, true);
    assert.equal(gwJson.device.device_fingerprint.length, 8);
    assert.ok(Array.isArray(gwJson.oauth_clients));

    // OAuth Client ID & Secret Web API CRUD
    const createClientRes = await fetch(`${url}/api/gateway/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-gemini', read_only: false }),
    });
    assert.equal(createClientRes.status, 201);
    const createdClient = (await createClientRes.json()) as { client_id: string; client_secret: string };
    assert.ok(createdClient.client_id.startsWith('kdk_web-gemini_'));
    assert.ok(createdClient.client_secret.startsWith('kdk_sec_'));

    const delClientRes = await fetch(
      `${url}/api/gateway/clients/${encodeURIComponent(createdClient.client_id)}`,
      { method: 'DELETE' },
    );
    assert.equal(delClientRes.status, 200);

    const pairRes = await fetch(`${url}/api/gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_only: true }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as { code: string; read_only: boolean };
    assert.match(pairJson.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(pairJson.read_only, true);

    const putNodeRes = await fetch(`${url}/api/nodes/test-peer`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Test Peer',
        url: 'https://test-peer.tailxxxx.ts.net',
        trust_zone: 'private_lan',
        priority: 5,
      }),
    });
    assert.equal(putNodeRes.status, 200);

    const nodesListRes = await fetch(`${url}/api/nodes`);
    assert.equal(nodesListRes.status, 200);
    const nodesListJson = (await nodesListRes.json()) as { nodes: Array<{ id: string }> };
    assert.ok(nodesListJson.nodes.some((n) => n.id === 'test-peer'));

    const delNodeRes = await fetch(`${url}/api/nodes/test-peer`, { method: 'DELETE' });
    assert.equal(delNodeRes.status, 200);

    const dispRes = await fetch(`${url}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'web-idempotency-key-2026-12' },
      body: JSON.stringify({
        agent_requirements: {
          task_class: 'general/tool_runner',
          required_tools: ['repo_snapshot'],
          verify: false,
        },
        task_difficulty: 'high',
        task: 'Quick dispatch test',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(dispRes.status, 201);
    const dispJson = (await dispRes.json()) as {
      task: { status: string; run_id: string; agent_id: string | null; agent_route_status: string | null; audit_context: { initiator: string; initiatorId: string; correlationId: string } | null };
    };
    assert.equal(dispJson.task.status, 'succeeded');
    assert.equal(dispJson.task.agent_id, 'builtin:general/tool_runner');
    assert.equal(dispJson.task.agent_route_status, 'exact');
    assert.equal(dispJson.task.audit_context?.initiator, 'web_api');
    assert.equal(dispJson.task.audit_context?.initiatorId, 'local-dashboard');
    assert.equal(dispJson.task.audit_context?.correlationId, 'web-idempotency-key-2026-12');
    const retryRes = await fetch(`${url}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'web-idempotency-key-2026-12' },
      body: JSON.stringify({
        agent_requirements: {
          task_class: 'general/tool_runner',
          required_tools: ['repo_snapshot'],
          verify: false,
        },
        task_difficulty: 'high',
        task: 'Quick dispatch test',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(retryRes.status, 201);
    const retryJson = (await retryRes.json()) as { task: { run_id: string } };
    assert.equal(retryJson.task.run_id, dispJson.task.run_id, 'same Idempotency-Key must return the original task');

    const auditResponse = await fetch(`${url}/api/tasks/${encodeURIComponent(dispJson.task.run_id)}/events?limit=2&after_id=0`);
    assert.equal(auditResponse.status, 200);
    const auditPage = (await auditResponse.json()) as { audit_context: { correlationId: string }; events: Array<{ id: number }>; next_after_id: number; has_more: boolean };
    assert.equal(auditPage.audit_context.correlationId, dispJson.task.audit_context!.correlationId);
    assert.ok(auditPage.events.length <= 2);
    assert.ok(auditPage.has_more);
    const auditPage2Response = await fetch(`${url}/api/tasks/${encodeURIComponent(dispJson.task.run_id)}/events?limit=100&after_id=${auditPage.next_after_id}`);
    assert.equal(auditPage2Response.status, 200);
    const auditPage2 = (await auditPage2Response.json()) as { events: Array<{ id: number }> };
    assert.ok(auditPage2.events.every((event) => event.id > auditPage.next_after_id));

    const qualityResponse = await fetch(`${url}/api/agents/quality?days=30&agent_id=builtin%3Ageneral%2Ftool_runner&task_class=general%2Ftool_runner&difficulty_band=high&min_sample_size=5`);
    assert.equal(qualityResponse.status, 200);
    const qualityReport = await qualityResponse.json() as {
      scope: string;
      ranking: null;
      cohorts: Array<{
        cohort: { agent_id: string; difficulty_band: string; difficulty_source: string };
        sample_size: number;
        success_rate: number | null;
        cost_usd: { value: number | null; status: string };
        resource_usage: { status: string };
      }>;
    };
    assert.equal(qualityReport.scope, 'local_task_store');
    assert.equal(qualityReport.ranking, null);
    const quickDispatchCohort = qualityReport.cohorts.find((cohort) =>
      cohort.cohort.agent_id === 'builtin:general/tool_runner' && cohort.cohort.difficulty_band === 'high',
    );
    assert.ok(quickDispatchCohort);
    assert.equal(quickDispatchCohort.cohort.difficulty_source, 'caller_declared');
    assert.ok(quickDispatchCohort.sample_size >= 1);
    assert.equal(quickDispatchCohort.success_rate, null, 'rates are suppressed below min_sample_size');
    assert.equal(quickDispatchCohort.cost_usd.value, null);
    assert.equal(quickDispatchCohort.cost_usd.status, 'unavailable_no_rate_card');
    assert.equal(quickDispatchCohort.resource_usage.status, 'unavailable_no_task_level_attribution');

    const invalidQualityResponse = await fetch(`${url}/api/agents/quality?min_sample_size=1`);
    assert.equal(invalidQualityResponse.status, 400);

    // 5. POST /api/tasks/:runId/cancel on a queued task
    store.createTask({
      runId: 'run_web_cancel_1',
      batchId: null,
      role: 'scout',
      task: 'Queued placeholder',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: PROJECT_ROOT,
    });
    const cancelRes = await fetch(`${url}/api/tasks/run_web_cancel_1/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { task: { status: string } };
    assert.equal(cancelJson.task.status, 'cancelled');

    // 6. SSE /api/stream delivers initial snapshot event
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}/api/stream`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') ?? '').includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('event: snapshot')) break;
    }
    sseController.abort();
    assert.ok(received.includes('event: snapshot'));
  });

  it('serves storage growth and snapshot APIs backed by StorageSnapshotStore', async () => {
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
            userRolesDir: path.join(tmpDir, 'roles'),
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await Promise.all([
      fsp.mkdir(path.join(tmpDir, 'runs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'outputs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'conversations'), { recursive: true }),
    ]);
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();

    // 1. GET /api/storage/growth with no history: explicit empty status, no writes.
    const emptyRes = await fetch(url + '/api/storage/growth');
    assert.equal(emptyRes.status, 200);
    const emptyJson = await emptyRes.json() as {
      status: string;
      days: number;
      points: unknown[];
    };
    assert.equal(emptyJson.status, 'empty');
    assert.equal(emptyJson.days, 30);
    assert.deepEqual(emptyJson.points, []);

    // Fleet growth is read-only and reports local coverage even with no peer nodes.
    const fleetEmptyRes = await fetch(url + '/api/storage/fleet/growth');
    assert.equal(fleetEmptyRes.status, 200);
    const fleetEmptyJson = await fleetEmptyRes.json() as {
      status: string;
      expectedNodeCount: number;
      reportedNodeCount: number;
      points: unknown[];
      forecast: { status: string; horizonDays: number; sampleCount: number };
    };
    assert.equal(fleetEmptyJson.status, 'empty');
    assert.equal(fleetEmptyJson.expectedNodeCount, 1);
    assert.equal(fleetEmptyJson.reportedNodeCount, 0);
    assert.deepEqual(fleetEmptyJson.points, []);
    assert.equal(fleetEmptyJson.forecast.status, 'insufficient');
    assert.equal(fleetEmptyJson.forecast.horizonDays, 30);
    assert.equal(fleetEmptyJson.forecast.sampleCount, 0);
    const fleetBadDaysRes = await fetch(url + '/api/storage/fleet/growth?days=0');
    assert.equal(fleetBadDaysRes.status, 400);
    const fleetBadHorizonRes = await fetch(url + '/api/storage/fleet/growth?horizonDays=0');
    assert.equal(fleetBadHorizonRes.status, 400);

    // The GET must not write a snapshot file.
    await assert.rejects(() => fsp.access(path.join(tmpDir, 'storage-snapshots.jsonl')));

    // 2. Invalid days values are rejected with 400 JSON.
    for (const bad of ['0', '366', 'abc', '1.5', '-5']) {
      const badRes = await fetch(url + '/api/storage/growth?days=' + encodeURIComponent(bad));
      assert.equal(badRes.status, 400, 'days=' + bad + ' should be rejected');
      const badJson = await badRes.json() as { error: unknown };
      assert.ok(badJson.error);
    }

    // 3. POST /api/storage/snapshot captures today's snapshot.
    const postRes = await fetch(url + '/api/storage/snapshot', { method: 'POST' });
    assert.equal(postRes.status, 201);
    const postJson = await postRes.json() as {
      written: boolean;
      snapshot: {
        localDate: string;
        nodeId: string;
        capturedAt: string;
        totals: { files: number; bytes: number };
      };
    };
    assert.equal(postJson.written, true);
    assert.equal(postJson.snapshot.localDate, new Date().toLocaleDateString('sv-SE'));
    assert.equal(postJson.snapshot.nodeId, dispatcher.nodeFederation.localNodeId);
    assert.ok(postJson.snapshot.totals.bytes >= 0);

    // 4. Repeated POST on the same day is idempotent: no new record, written=false.
    const dupRes = await fetch(url + '/api/storage/snapshot', { method: 'POST' });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json() as { written: boolean; snapshot: { capturedAt: string } };
    assert.equal(dupJson.written, false);
    assert.equal(dupJson.snapshot.capturedAt, postJson.snapshot.capturedAt);
    const lines = (await fsp.readFile(path.join(tmpDir, 'storage-snapshots.jsonl'), 'utf8'))
      .split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);

    // 5. GET /api/storage/growth now returns the real snapshot.
    const growthRes = await fetch(url + '/api/storage/growth?days=7');
    assert.equal(growthRes.status, 200);
    const growthJson = await growthRes.json() as {
      status: string;
      days: number;
      points: Array<{ localDate: string; totalBytes: number; deltaBytes: number | null }>;
    };
    assert.equal(growthJson.status, 'ok');
    assert.equal(growthJson.days, 7);
    assert.equal(growthJson.points.length, 1);
    assert.equal(growthJson.points[0]?.localDate, postJson.snapshot.localDate);
    assert.equal(growthJson.points[0]?.totalBytes, postJson.snapshot.totals.bytes);
    assert.equal(growthJson.points[0]?.deltaBytes, null);

    const fleetGrowthRes = await fetch(url + '/api/storage/fleet/growth?days=7');
    assert.equal(fleetGrowthRes.status, 200);
    const fleetGrowthJson = await fleetGrowthRes.json() as {
      status: string;
      expectedNodeCount: number;
      reportedNodeCount: number;
      points: Array<{
        observedManagedBytes: number;
        observedNodeCount: number;
        complete: boolean;
      }>;
      forecast: { status: string; horizonDays: number; sampleCount: number };
    };
    assert.equal(fleetGrowthJson.status, 'ok');
    assert.equal(fleetGrowthJson.expectedNodeCount, 1);
    assert.equal(fleetGrowthJson.reportedNodeCount, 1);
    assert.equal(fleetGrowthJson.points.length, 1);
    assert.equal(fleetGrowthJson.points[0]?.observedManagedBytes, postJson.snapshot.totals.bytes);
    assert.equal(fleetGrowthJson.points[0]?.observedNodeCount, 1);
    assert.equal(fleetGrowthJson.points[0]?.complete, true);
    assert.equal(fleetGrowthJson.forecast.status, 'insufficient');
    assert.equal(fleetGrowthJson.forecast.horizonDays, 30);
    assert.equal(fleetGrowthJson.forecast.sampleCount, 1);
  });
});
