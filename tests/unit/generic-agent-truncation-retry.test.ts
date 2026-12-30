import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'yaml';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { createSubagentProposalViaHook } from '../../dispatcher/core/dispatcher/task-execution-engine.js';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });

function makeHarness(t: test.TestContext, script: Array<{ content: string; toolCalls?: any[]; finishReason?: string }>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-trunc-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const roles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
  });
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const agentRegistry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'));
  t.after(() => {
    try { store.close(); } catch { /* noop */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const runId = 'run_trunc_test';
  const { hook } = createRuntimeDelegationHook({
    runId,
    agentRegistry,
    roleRegistry: roles,
    stateStore: store as never,
    mode: 'subagents_only',
    parentDataPolicy: 'cloud_allowed',
    threadId: 'chat_trunc',
    subagentPolicy: 'auto_review',
    workspaceWorkdir: ws,
    proposalStagingDir: path.join(dir, 'staging'),
    isGitWorkTree: () => false,
    createProposal: (input: Parameters<typeof createSubagentProposalViaHook>[0]) => createSubagentProposalViaHook(input, {
      listPendingByParent: () => store.listSubagentProposals({ parentRunId: runId }),
      appendItems: (id, items) => {
        const u = store.appendItemsToPendingSubagentProposal(id, items, 6);
        return u ? { proposalId: u.proposalId } : null;
      },
      create: (row) => store.createSubagentProposal(row),
      defaultContext: {
        threadId: 'chat_trunc', parentRunId: runId, parentAgentId: 'general-assistant',
        parentRole: 'general/researcher', originalRequest: '帮我做一个html的鹈鹕骑车', workspace: ws,
      },
    }),
  });

  let idx = 0;
  const seenRequests: any[] = [];
  const fakeBackend = {
    name: 'mock', isLocal: true,
    chatCompletion: async (req: any) => {
      seenRequests.push(req);
      const s = script[Math.min(idx, script.length - 1)]!;
      idx += 1;
      return {
        content: s.content,
        toolCalls: s.toolCalls ?? [],
        finishReason: s.finishReason ?? (s.toolCalls?.length ? 'tool_calls' : 'stop'),
        model: 'mock',
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, reasoningTokens: 0 },
      };
    },
  };

  const execute = () => new GenericAgentAdapter(store).execute({
    runId,
    role: {
      id: 'general/researcher', name: 'researcher', group: 'general', description: 'r',
      permission_tier: 'read', data_policy: 'cloud_allowed', capability: 'general_research',
      max_turns: 6, soulContent: 'assist', skillContents: [], tools: [], mcp_tools: [], skills: [], enabled: true,
    } as unknown as RoleDefinition,
    request: { role: 'general/researcher', task: '帮我做一个html的鹈鹕骑车' },
    workspace: { workdir: ws, mode: 'read_only', baseRevision: 'HEAD', isDirty: false, cleanup: async () => {} } as never,
    runDir: ws, artifactsDir: ws, prePipelineArtifacts: [], prePipelineSummaryText: '',
    backend: fakeBackend,
    capability: { capability: 'general_research', backend: 'mock', model_id: 'mock-model', adapter: 'generic_agent', reasoning_mode: 'off', max_context_tokens: 65536, max_output_tokens: 8192 } as never,
    structuredOutputMode: 'json_schema',
    resultSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    delegation: hook,
    delegationSubagentsOnly: true,
    delegationCandidates: [],
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    onPid: () => {},
    onEvent: () => {},
  } as never);

  return { execute, seenRequests, store, runId };
}

test('truncated empty tool-call turn retries tool call once instead of immediate plain-text synthesis fallback', async (t) => {
  const validArgs = JSON.stringify({ path: 'pelican-biking.html', content: '<html><body>pelican</body></html>', brief: '鹈鹕骑车' });
  const h = makeHarness(t, [
    { content: '', toolCalls: [], finishReason: 'length' },
    { content: '', toolCalls: [{ id: 'ok1', type: 'function', function: { name: 'propose_file_write', arguments: validArgs } }], finishReason: 'tool_calls' },
    { content: JSON.stringify({ summary: '请在卡片中选择执行方式' }), finishReason: 'stop' },
  ]);
  await h.execute();

  assert.equal(h.seenRequests.length, 3, 'expected turn1 truncated + turn2 tool retry + turn3 summary, without early synth fallback');
  const turn2Msgs = h.seenRequests[1]!.messages as Array<{ role: string; content: string }>;
  const lastUser = [...turn2Msgs].reverse().find((m) => m.role === 'user');
  assert.ok(lastUser && /truncated/i.test(lastUser.content), 'retry prompt must explain previous output was truncated');
  const proposals = h.store.listSubagentProposals({ parentRunId: h.runId });
  assert.equal(proposals.length, 1, 'retried tool call must create proposal card');
});

test('repeated truncation after one retry still terminates safely via synthesis fallback', async (t) => {
  const h = makeHarness(t, [
    { content: '', toolCalls: [], finishReason: 'length' },
    { content: '', toolCalls: [], finishReason: 'length' },
    { content: JSON.stringify({ summary: '已直接给出精简方案' }), finishReason: 'stop' },
  ]);
  await h.execute();
  assert.equal(h.seenRequests.length, 3, 'only one truncation retry before fallback');
  assert.equal(h.store.listSubagentProposals({ parentRunId: h.runId }).length, 0);
});

test('mac-m5max-128g-omlx profile allows 16384 output tokens for general_research file tool calls', () => {
  const profile = yaml.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'dispatcher/config/profiles/mac-m5max-128g-omlx.yaml'), 'utf8'));
  assert.ok(profile.capability_bindings.general_research.max_output_tokens >= 16384, `got ${profile.capability_bindings.general_research.max_output_tokens}`);
});
