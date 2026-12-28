import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import type { InferenceBackend, RoleDefinition } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { buildSubagentSynthesisPrompt } from '../../dispatcher/core/subagent-proposal-service.js';

const PROJECT_ROOT = path.resolve(process.cwd());

async function routeCall(
  dispatcher: KestrelDockDispatcher,
  method: string,
  pathname: string,
  body?: unknown,
  apiPrincipal: Record<string, unknown> | null = null,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload: { status: number; text: string } = { status: 0, text: '' };
  const chunks = body !== undefined ? [JSON.stringify(body)] : [];
  const url = new URL(`http://localhost${pathname}`);
  const req = Readable.from(chunks) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathname;
  const res = {
    writeHead(status: number) { payload.status = status; },
    setHeader() { /* noop */ },
    end(chunk?: string) { if (chunk) payload.text += String(chunk); },
  } as unknown as ServerResponse;
  const ctx = { req, res, method, url, pathname: url.pathname, apiPrincipal, dispatcher } as unknown as WebRouteContext;
  const handled = await handleTeamsRoutes(ctx);
  assert.equal(handled, true, `route must handle ${method} ${pathname}`);
  return { status: payload.status, json: payload.text ? JSON.parse(payload.text) as Record<string, unknown> : {} };
}

test('P42 end-to-end subagent proposals lifecycle via dispatcher and routes', async () => {
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-p42-e2e-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    agentsFile: path.join(tmpDir, 'agents.yaml'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };

  const baseRoles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(tmpDir, 'user-roles'),
    userSkillsDir: path.join(tmpDir, 'user-skills'),
  });
  const customRo: RoleDefinition = {
    ...baseRoles.requireEnabled('coding/scout'),
    id: 'test/ro_scout', name: 'ro_scout', group: 'test', adapter: 'generic_agent', allowed_workers: ['builtin:generic_agent'], default_worker: 'builtin:generic_agent', capability: 'general_research',
    pre_pipeline: [], tools: [], skills: [], skillContents: [], mcp_tools: [], max_turns: 2, timeout_seconds: 60, max_retries: 0,
  };
  const customRw: RoleDefinition = {
    ...baseRoles.requireEnabled('general/tool_runner'),
    id: 'test/rw_writer', name: 'rw_writer', group: 'test', adapter: 'generic_agent', allowed_workers: ['builtin:generic_agent'], default_worker: 'builtin:generic_agent', capability: 'general_research',
    pre_pipeline: [], tools: [], skills: [], skillContents: [], mcp_tools: [], max_turns: 2, timeout_seconds: 60, max_retries: 0,
    data_policy: 'local_only', write_access: 'workspace_direct',
  };
  const rolesMap = new Map<string, RoleDefinition>();
  for (const r of baseRoles.listAll()) rolesMap.set(r.id, r);
  rolesMap.set(customRo.id, customRo);
  rolesMap.set(customRw.id, customRw);
  const schemasMap = new Map<string, Record<string, unknown>>();
  for (const r of baseRoles.listAll()) {
    const s = baseRoles.getSchema(r.id);
    if (s) schemasMap.set(r.id, s);
  }
  const genericSchema = JSON.parse(fsSync.readFileSync(path.join(PROJECT_ROOT, 'schemas/generic-report.json'), 'utf8')) as Record<string, unknown>;
  schemasMap.set(customRo.id, genericSchema);
  schemasMap.set(customRw.id, genericSchema);
  const registry = new RoleRegistry(rolesMap, schemasMap, 'p42-test');
fsSync.mkdirSync(path.join(tmpDir, 'clean-ws'), { recursive: true });

  const synthesisPrompts: string[] = [];
  const parentPrompts: string[] = [];
  let sawDelegateToolInReviewTurn = false;
  let nextDelegation: Record<string, unknown> | null = null;

  const mockBackend: InferenceBackend = {
    name: 'mock_p42_bk',
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
    healthCheck: async () => ({ ok: true, backend: 'mock_p42_bk', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:9/v1', latencyMs: 1, models: ['mock-model'] }),
    chatCompletion: async (req) => {
      const msgs = (req.messages ?? []) as Array<{ role: string; content?: unknown }>;
      const userMsg = msgs.find((m) => m.role === 'user');
      const userText = typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content ?? '');
      const taskSection = userText.includes('## Task\n') ? (userText.split('## Task\n')[1] ?? '').slice(0, 500) : userText.slice(0, 500);
      const hasToolResults = msgs.some((m) => m.role === 'tool');
      if (req.tools?.some((t) => t.function.name === 'delegate_subtask')) {
        if (userText.includes('Delegation Directive (Auto-Review Mode)')) sawDelegateToolInReviewTurn = true;
      }

      const reply = (content: string) => ({
        content,
        toolCalls: [],
        finishReason: 'stop',
        model: 'mock-model',
        usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0, totalTokens: 70 },
      });

      if (taskSection.includes('[SubagentSynthesis]')) {
        synthesisPrompts.push(userText);
        return reply('合成最终答复：已整合审查与处理结论。');
      }
      if (taskSection.includes('[InlineContinuation]')) {
        synthesisPrompts.push(userText);
        return reply('不用子代理的直接答复已完成。');
      }
      if (taskSection.startsWith('P42_CHILD_OBJECTIVE')) {
        return reply(JSON.stringify({ summary: '子代理执行完成结果摘要。', sections: [{ title: '详情', content: '子代理完成摘要正文' }], notes: [] }));
      }
      if (taskSection.includes('P42_REVIEW_INTENT')) {
        parentPrompts.push(userText);
        return reply('已完成代码审查答复。');
      }
      parentPrompts.push(userText);
      if (!hasToolResults && nextDelegation) {
        const args = JSON.stringify(nextDelegation);
        return {
          content: '',
          toolCalls: [{ id: `tc_${Date.now()}`, type: 'function', function: { name: 'delegate_subtask', arguments: args } }],
          finishReason: 'tool_calls',
          model: 'mock-model',
          usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0, totalTokens: 70 },
        };
      }
      return reply('父级初步方案：建议启动子代理，等待你的确认。');
    },
  };

  const baseCap = baseCfg.capabilityBindings['general_research']!;
  const capabilityBindings = {
    ...baseCfg.capabilityBindings,
    general_research: { ...baseCap, backend: 'mock_p42_bk', model_id: 'mock-model', reasoning_mode: 'off' as const },
  };
  const store = new StateStore(paths.sqliteDb, paths.runsDir);
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths, capabilityBindings, baseProfileCapabilityBindings: capabilityBindings },
      stateStore: store,
      registry,
      workflowPlatform: new ProWorkflowPlatformEngine(),
      platform: {
        ...createGenericPlatformProvider(),
        resources: { name: 'mock_normal', sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }) },
      },
      backends: new Map([['mock_p42_bk', mockBackend]]),
    },
  );
  await dispatcher.init();

  const waitProposalDone = async (proposalId: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const p = dispatcher.subagentProposals.getById(proposalId);
      if (p && (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled')) return p;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`proposal ${proposalId} did not settle within ${timeoutMs}ms`);
  };

  try {
    // 1. Write-capable agent_spec under default auto_review -> pending proposal, zero children before approval
    nextDelegation = {
      agent_spec: { role: 'test/rw_writer', label: '写入执行器', persona_overlay: 'Be careful' },
      task: 'P42_CHILD_OBJECTIVE 子任务A：执行写入操作',
    };
    const send1 = await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      targetKind: 'agent', targetId: 'general-assistant', message: '帮我修改几个文件',
    });
    const thread1 = send1.threadId;
    const parentRun1 = send1.task!.run_id;
    assert.equal(send1.task?.status, 'succeeded');

    const list1 = await routeCall(dispatcher, 'GET', `/api/agent-chat/subagent-proposals?thread_id=${encodeURIComponent(thread1)}`);
    assert.equal(list1.status, 200);
    const proposals1 = list1.json['proposals'] as Array<Record<string, unknown>>;
    assert.equal(proposals1.length, 1);
    const prop1Id = String(proposals1[0]!['proposalId']);
    assert.equal(proposals1[0]!['status'], 'pending');
    assert.equal(proposals1[0]!['originMessageId'], send1.assistantMessage.id);
    assert.equal(store.listChildTasks(parentRun1).length, 0, 'zero child tasks may run before user approval');

    const badDecision = await routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop1Id}/decision`, { decision: 'bogus' });
    assert.equal(badDecision.status, 400);
    const crossTenantGet = await routeCall(
      dispatcher, 'GET', `/api/agent-chat/subagent-proposals/${prop1Id}`, undefined,
      { tenantId: 'tenant_other', platformWide: false },
    );
    assert.equal(crossTenantGet.status, 404);

    const [approveA, approveB] = await Promise.all([
      routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop1Id}/decision`, { decision: 'approve' }),
      routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop1Id}/decision`, { decision: 'approve' }),
    ]);
    assert.deepEqual([approveA.status, approveB.status].sort((a, b) => a - b), [202, 409]);

    const done1 = await waitProposalDone(prop1Id);
    assert.equal(done1.status, 'completed', `proposal failed: ${done1.error ?? ''}`);
    assert.ok(done1.synthesisRunId);
    const childRunId = done1.items[0]?.runId;
    assert.ok(childRunId, 'child run id recorded on proposal item');
    const childTask = store.getTask(childRunId!);
    assert.equal(childTask?.status, 'succeeded', `child failed: ${childTask?.errorMessage ?? ''}`);
    assert.equal(JSON.parse(childTask!.requestJson)['agent_id'], done1.items[0]?.instanceId);

    const msgsAfter1 = await routeCall(dispatcher, 'GET', `/api/agent-chat/threads/${encodeURIComponent(thread1)}`);
    const thread1Msgs = msgsAfter1.json['messages'] as Array<Record<string, unknown>>;
    const synthMsg = thread1Msgs.find((m) => m['content'] === '合成最终答复：已整合审查与处理结论。');
    assert.ok(synthMsg, 'synthesis assistant reply appended to thread');
    assert.ok(synthesisPrompts[0]?.includes('子代理执行完成结果摘要'), 'synthesis prompt contains child summary');

    // 2. Inline decision -> no child runs, inline continuation reply
    nextDelegation = { agent_spec: { role: 'test/rw_writer', label: '写入器2' }, task: 'P42_CHILD_OBJECTIVE inline 不应执行' };
    const send2 = await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      threadId: thread1, targetKind: 'agent', targetId: 'general-assistant', message: '再改一些别的',
    });
    const list2 = await routeCall(dispatcher, 'GET', `/api/agent-chat/subagent-proposals?thread_id=${encodeURIComponent(thread1)}`);
    const pend2 = (list2.json['proposals'] as Array<Record<string, unknown>>).filter((p) => p['status'] === 'pending');
    assert.equal(pend2.length, 1);
    const prop2Id = String(pend2[0]!['proposalId']);
    const beforeInlineTasks = store.listChildTasks(parentRun1).length;
    const inlineDec = await routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop2Id}/decision`, { decision: 'inline' });
    assert.equal(inlineDec.status, 202);
    const done2 = await waitProposalDone(prop2Id);
    assert.equal(done2.status, 'completed');
    assert.equal(done2.items[0]?.runId, null, 'inline decision must not execute proposal items');
    assert.equal(store.listChildTasks(parentRun1).length, beforeInlineTasks);
    assert.ok(done2.synthesisRunId && store.getTask(done2.synthesisRunId)?.task.includes('[InlineContinuation]'));

    // 3. Cancel decision -> nothing runs, status cancelled, no new message
    nextDelegation = { agent_spec: { role: 'test/rw_writer', label: '写入器3' }, task: 'P42_CHILD_OBJECTIVE cancel 不应执行' };
    const send3 = await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      threadId: thread1, targetKind: 'agent', targetId: 'general-assistant', message: '再提一个方案',
    });
    const list3 = await routeCall(dispatcher, 'GET', `/api/agent-chat/subagent-proposals?thread_id=${encodeURIComponent(thread1)}`);
    const pend3 = (list3.json['proposals'] as Array<Record<string, unknown>>).filter((p) => p['status'] === 'pending');
    assert.equal(pend3.length, 1, `send3 task=${send3.task?.status} proposals=${store.listSubagentProposals({ parentRunId: send3.task?.run_id }).length}`);
    const prop3Id = String(pend3[0]!['proposalId']);
    const cancelRes = await routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop3Id}/decision`, { decision: 'cancel' });
    assert.equal(cancelRes.status, 200);
    assert.equal((cancelRes.json['proposal'] as Record<string, unknown>)['status'], 'cancelled');
    const againCancel = await routeCall(dispatcher, 'POST', `/api/agent-chat/subagent-proposals/${prop3Id}/decision`, { decision: 'cancel' });
    assert.equal(againCancel.status, 409);
    assert.equal((await dispatcher.subagentProposals.getById(prop3Id))?.synthesisRunId, null);

    // 4. Read-only local agent_spec auto-executes under default policy without a proposal
    nextDelegation = { agent_spec: { role: 'test/ro_scout', label: '只读侦察' }, task: 'P42_CHILD_OBJECTIVE 子任务B：只读探查代码' };
    const send4 = await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      targetKind: 'agent', targetId: 'general-assistant', message: '帮我定位代码入口',
    });
    const autoChildren = store.listChildTasks(send4.task!.run_id);
    assert.equal(autoChildren.length, 1, 'read-only local subagent should auto-execute under auto_review');
    assert.equal(autoChildren[0]?.status, 'succeeded');
    const autoAgentId = JSON.parse(autoChildren[0]!.requestJson)['agent_id'];
    assert.ok(String(autoAgentId).startsWith('sa_'));
    assert.equal(store.getSubagentInstance(autoAgentId)?.runCount, 1);
    const list4 = await routeCall(dispatcher, 'GET', `/api/agent-chat/subagent-proposals?thread_id=${encodeURIComponent(send4.threadId)}`);
    assert.equal((list4.json['proposals'] as unknown[]).length, 0);

    // 5. Review intent triggers delegation even when composer delegation flag false
    nextDelegation = null;
    await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      targetKind: 'agent', targetId: 'general-assistant', message: '请对当前代码做代码审查 P42_REVIEW_INTENT', allowRuntimeDelegation: false,
    });
    assert.equal(sawDelegateToolInReviewTurn, true, 'auto_review intent must enable delegate_subtask tool');
    assert.ok(parentPrompts.at(-1)?.includes('Delegation Directive (Auto-Review Mode)'));

    // 6. Explicit always_ask on agent forces proposal even for read-only
    await dispatcher.upsertAgent({ id: 'general-assistant', subagent_policy: 'always_ask' });
    nextDelegation = { agent_spec: { role: 'test/ro_scout' }, task: 'P42_CHILD_OBJECTIVE 子任务C' };
    const send6 = await dispatcher.agentTeams.sendChatMessage({
      workspace: path.join(tmpDir, 'clean-ws'),
      targetKind: 'agent', targetId: 'general-assistant', message: '只读探查一个模块',
    });
    assert.equal(store.listChildTasks(send6.task!.run_id).length, 0);
    const cfg6 = dispatcher.getAgentConfig('general-assistant') as { agent?: Record<string, unknown> } | null;
    assert.equal(cfg6?.agent?.['subagent_policy'], 'always_ask');
    await dispatcher.upsertAgent({ id: 'general-assistant', subagent_policy: null });

    // 7. Thread deletion cascades instances and proposals
    const del = await routeCall(dispatcher, 'DELETE', `/api/agent-chat/threads/${encodeURIComponent(thread1)}`);
    assert.equal(del.status, 200);
    assert.equal(store.listSubagentProposals({ threadId: thread1 }).length, 0);
    assert.equal(store.listSubagentInstancesByThread(thread1).length, 0);

    // Pure prompt builder bounded size
    const prompt = buildSubagentSynthesisPrompt({
      decision: 'approve',
      originalRequest: 'O'.repeat(10_000),
      parentSummary: 'P'.repeat(5_000),
      items: Array.from({ length: 6 }, (_, i) => ({ label: `L${i}`, role: 'test/rw', status: 'succeeded', summary: 'S'.repeat(5000), result: { blob: 'B'.repeat(20000) } })),
    });
    assert.ok(prompt.length < 25_000, `synthesis prompt must be bounded, got ${prompt.length}`);
    assert.ok(prompt.includes('O'.repeat(200)) && !prompt.includes('O'.repeat(6000)));
  } finally {
    dispatcher.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env['KDK_DISABLE_SCHEDULER'];
  }
});
