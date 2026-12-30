import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { createSubagentProposalViaHook } from '../../dispatcher/core/dispatcher/task-execution-engine.js';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { readAndVerifyStagedContent } from '../../dispatcher/core/file-write-channels.js';
import { GENERAL_ASSISTANT_DEFAULT_SOUL } from '../../dispatcher/core/agent-effective-config.js';
import type { SubagentProposalRecord, SubagentProposalSelectionMode } from '../../dispatcher/core/store/subagent-proposal-repository.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });

function setupEnv(t: test.TestContext, workspaceDir: string, isGit = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pfw-'));
  const roles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
  });
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const agentRegistry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'));
  const stagingDir = path.join(dir, 'staging');
  t.after(async () => {
    try { store.close(); } catch { /* noop */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const makeHook = (runId: string, threadId: string, overrides: Record<string, unknown> = {}) => {
    const { hook } = createRuntimeDelegationHook({
      runId,
      agentRegistry,
      roleRegistry: roles,
      stateStore: store as never,
      mode: 'subagents_only',
      parentDataPolicy: 'cloud_allowed',
      threadId,
      subagentPolicy: 'auto_review',
      workspaceWorkdir: workspaceDir,
      proposalStagingDir: stagingDir,
      isGitWorkTree: () => isGit,
      createProposal: (input: Parameters<typeof createSubagentProposalViaHook>[0]) => createSubagentProposalViaHook(input, {
        listPendingByParent: () => store.listSubagentProposals({ parentRunId: runId }),
        appendItems: (id, items) => {
          const u = store.appendItemsToPendingSubagentProposal(id, items, 6);
          return u ? { proposalId: u.proposalId } : null;
        },
        create: (row) => store.createSubagentProposal(row),
        defaultContext: {
          threadId,
          parentRunId: runId,
          parentAgentId: 'general-assistant',
          parentRole: 'general/researcher',
          originalRequest: '帮我做一个html的鹈鹕骑车',
          workspace: workspaceDir,
        },
      }),
      ...overrides,
    } as never);
    return hook;
  };
  return { dir, store, roles, stagingDir, makeHook };
}

test('proposeFileWrite validates input and creates single-choice proposal with staged content', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pfw-ws-'));
  const { store, makeHook } = setupEnv(t, ws, false);
  const hook = makeHook('run_pfw_1', 'chat_pfw_1');

  for (const bad of [
    { path: '../x.html', content: '<html></html>', brief: 'b' },
    { path: 'x.html', content: '   ', brief: 'b' },
  ]) {
    const r = await hook.proposeFileWrite!(bad);
    assert.equal(r.ok, false);
    assert.equal(r.decision, 'denied');
    assert.equal(r.errorCode, 'invalid_file_request');
  }
  assert.equal(store.listSubagentProposals({ parentRunId: 'run_pfw_1' }).length, 0);

  const good = await hook.proposeFileWrite!({ path: 'pelican-biking.html', content: '<html><body>ok</body></html>', brief: '鹈鹕骑车' });
  assert.equal(good.ok, true);
  assert.equal(good.decision, 'proposed');
  const rec = store.getSubagentProposal(good.proposalId!)!;
  assert.equal(rec.selectionMode, 'single');
  assert.deepEqual(rec.items.map((i) => i.channelId), ['direct_write', 'kimi_code_write']);
  assert.equal(await readAndVerifyStagedContent(rec.items[0]!.fileContentRef!), '<html><body>ok</body></html>');
});

test('createSubagentProposalViaHook never merges single-mode proposals', () => {
  const rows: Array<{ proposalId: string }> = [];
  const appended: string[] = [];
  const pending: SubagentProposalRecord[] = [];
  let seq = 0;
  const deps = {
    listPendingByParent: () => pending.filter((p) => p.status === 'pending'),
    appendItems: (id: string) => { appended.push(id); return { proposalId: id }; },
    create: (row: { proposalId: string; selectionMode?: SubagentProposalSelectionMode }) => {
      seq += 1;
      const r = { ...row, proposalId: row.proposalId || `sp_auto_${seq}`, status: 'pending' as const };
      rows.push(r);
      pending.push({ ...r, selectionMode: r.selectionMode ?? 'multi' } as unknown as SubagentProposalRecord);
      return { proposalId: r.proposalId };
    },
    defaultContext: {},
  };
  const item = { itemId: 'i1', kind: 'agent' as const, agentId: null, instanceId: null, role: 'general/tool_runner', label: 'l', task: 't', runId: null };

  createSubagentProposalViaHook({ policy: 'auto_review', reason: 'r', items: [item], selectionMode: 'single' }, deps);
  createSubagentProposalViaHook({ policy: 'auto_review', reason: 'r', items: [item], selectionMode: 'single' }, deps);
  assert.equal(rows.length, 2, 'two single proposals must create two rows');
  assert.equal(appended.length, 0);

  // A multi proposal must not merge into an existing single proposal.
  createSubagentProposalViaHook({ policy: 'auto_review', reason: 'r', items: [item], selectionMode: 'multi' }, deps);
  assert.equal(rows.length, 3);
  assert.equal(appended.length, 0);

  // A multi proposal may merge into an existing multi pending proposal.
  pending.splice(0, pending.length, { proposalId: 'sp_multi_open', status: 'pending', selectionMode: 'multi' } as SubagentProposalRecord);
  createSubagentProposalViaHook({ policy: 'auto_review', reason: 'r', items: [item], selectionMode: 'multi' }, deps);
  assert.deepEqual(appended, ['sp_multi_open']);
});

test('generic-agent exposes propose_file_write and self-corrects bad params without consuming delegation quota', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pfw-ga-'));
  const { store, makeHook } = setupEnv(t, ws, false);
  const hook = makeHook('run_gen_pfw', 'chat_gen_pfw');

  let turn = 0;
  let sawProposeDef = false;
  const toolContents: string[] = [];
  const validContent = '<script>const k = "sk-live555666777888";</script><html><body>pelican</body></html>';
  const fakeBackend = {
    name: 'mock',
    isLocal: true,
    chatCompletion: async (req: { tools?: Array<{ function: { name: string } }>; messages?: Array<{ role: string; content?: string }> }) => {
      turn += 1;
      for (const m of req.messages ?? []) {
        if (m.role === 'tool' && typeof m.content === 'string') toolContents.push(m.content);
      }
      if (turn === 1) {
        sawProposeDef = (req.tools ?? []).some((d) => d.function.name === 'propose_file_write');
      }
      if (turn <= 6) {
        return {
          content: '',
          toolCalls: [{ id: `bad_${turn}`, type: 'function', function: { name: 'propose_file_write', arguments: JSON.stringify({ path: 'pelican-biking.html', content: '  ', brief: '鹈鹕骑车' }) } }],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      }
      if (turn === 7) {
        return {
          content: '',
          toolCalls: [{ id: 'good_7', type: 'function', function: { name: 'propose_file_write', arguments: JSON.stringify({ path: 'pelican-biking.html', content: validContent, brief: '鹈鹕骑车' }) } }],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      }
      return {
        content: JSON.stringify({ summary: '请在卡片中选择执行方式' }),
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      };
    },
  };

  const adapter = new GenericAgentAdapter(store);
  await adapter.execute({
    runId: 'run_gen_pfw',
    role: {
      id: 'general/researcher', name: 'researcher', group: 'general', description: 'r',
      permission_tier: 'read', data_policy: 'cloud_allowed', capability: 'general_research',
      max_turns: 12, soulContent: 'assist', skillContents: [], tools: [], mcp_tools: [], skills: [], enabled: true,
    } as unknown as RoleDefinition,
    request: { role: 'general/researcher', task: '帮我做一个html的鹈鹕骑车' },
    workspace: { workdir: ws, mode: 'read_only', baseRevision: 'HEAD', isDirty: false, cleanup: async () => {} } as never,
    runDir: ws, artifactsDir: ws, prePipelineArtifacts: [], prePipelineSummaryText: '',
    backend: fakeBackend,
    capability: { capability: 'general_research', backend: 'mock', model_id: 'mock-model', adapter: 'generic_agent', reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 2048 } as never,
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

  assert.equal(sawProposeDef, true, 'propose_file_write tool must be exposed');
  assert.ok(toolContents.some((c) => c.includes('invalid_file_request')), 'invalid args should return invalid_file_request to model');
  const proposals = store.listSubagentProposals({ parentRunId: 'run_gen_pfw' });
  assert.equal(proposals.length, 1, 'exactly one proposal after 6 failed attempts (quota not consumed by failures)');
  assert.equal(proposals[0]!.selectionMode, 'single');
  assert.equal(await readAndVerifyStagedContent(proposals[0]!.items[0]!.fileContentRef!), validContent);
});

test('GENERAL_ASSISTANT_DEFAULT_SOUL guides file creation to propose_file_write', () => {
  assert.match(GENERAL_ASSISTANT_DEFAULT_SOUL, /propose_file_write/);
  assert.match(GENERAL_ASSISTANT_DEFAULT_SOUL, /不读取 `task` 自动编写代码/);
});
