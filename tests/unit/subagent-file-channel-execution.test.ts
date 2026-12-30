import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import {
  SubagentProposalService,
  buildSubagentSynthesisPrompt,
} from '../../dispatcher/core/subagent-proposal-service.js';
import { buildFileWriteChannelItems } from '../../dispatcher/core/file-write-channels.js';
import type { SubagentProposalItem } from '../../dispatcher/core/store/subagent-proposal-repository.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-svc6-'));
  const workdir = path.join(dir, 'workspace');
  fs.mkdirSync(workdir, { recursive: true });
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const roleRegistry = RoleRegistry.load(PROJECT_ROOT, cfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
  });
  const fakeTasks = new Map<string, any>();
  const messages: any[] = [];
  const fakeStore = {
    getSubagentProposal: store.getSubagentProposal.bind(store),
    listSubagentProposals: store.listSubagentProposals.bind(store),
    claimSubagentProposalDecision: store.claimSubagentProposalDecision.bind(store),
    updateSubagentProposalProgress: store.updateSubagentProposalProgress.bind(store),
    finishSubagentProposal: store.finishSubagentProposal.bind(store),
    upsertSessionApprovalGrant: store.upsertSessionApprovalGrant.bind(store),
    getTask: (id: string) => fakeTasks.get(id) ?? null,
    appendChatMessage: (m: any) => { messages.push(m); return m; },
  };

  let runSeq = 0;
  const dispatched: any[] = [];
  let childBehavior: 'succeed' | 'fail' = 'succeed';
  const dispatchTask = async (req: any) => {
    runSeq += 1;
    const runId = `fake_run_${runSeq}`;
    dispatched.push({ runId, req });
    if (req.role === 'general/tool_runner') {
      const rel = req.inputs?.tool_args?.path as string;
      const content = req.inputs?.tool_args?.content as string;
      if (childBehavior === 'succeed') {
        fs.mkdirSync(path.dirname(path.join(workdir, rel)), { recursive: true });
        fs.writeFileSync(path.join(workdir, rel), content, 'utf8');
        const bytes = Buffer.byteLength(content, 'utf8');
        fakeTasks.set(runId, { runId, status: 'succeeded', summary: `Wrote '${rel}' (${bytes} bytes).`, errorMessage: null, metricsJson: null, resultJson: null, maxRetries: 0, timeoutSeconds: 60 });
      } else {
        fakeTasks.set(runId, { runId, status: 'failed', summary: null, errorMessage: 'simulated disk failure', metricsJson: null, resultJson: null, maxRetries: 0, timeoutSeconds: 60 });
      }
    } else {
      fakeTasks.set(runId, { runId, status: 'succeeded', summary: '子代理汇总完成', errorMessage: null, metricsJson: null, resultJson: null, maxRetries: 0, timeoutSeconds: 60 });
    }
    return { run_id: runId, status: fakeTasks.get(runId).status, summary: fakeTasks.get(runId).summary };
  };

  const service = new SubagentProposalService({
    stateStore: fakeStore as never,
    roleRegistry,
    dispatchTask: dispatchTask as never,
  });

  t.after(() => {
    try { store.close(); } catch { /* noop */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const makeProposal = (proposalId: string, content: string, itemCount = 2) => {
    const allItems = buildFileWriteChannelItems({
      input: { path: 'pelican-biking.html', content, brief: '鹈鹕骑车测试' },
      originalRequest: '帮我做一个html的鹈鹕骑车',
      workspaceWorkdir: workdir,
      parentDataPolicy: 'cloud_allowed',
      roleRegistry,
      isGitWorkTree: () => false,
      stagingDir: path.join(dir, 'staging'),
      proposalId,
    }).slice(0, itemCount);
    store.createSubagentProposal({
      proposalId,
      threadId: `chat_${proposalId}`,
      parentRunId: `parent_${proposalId}`,
      parentAgentId: 'general-assistant',
      parentRole: 'general/researcher',
      policy: 'auto_review',
      reason: 'choose one',
      items: allItems,
      originalRequest: '帮我做一个html的鹈鹕骑车',
      workspace: workdir,
      selectionMode: 'single',
    });
    return allItems;
  };

  return {
    workdir, dir, store, service, messages, dispatched, makeProposal, fakeTasks,
    setChildBehavior: (b: 'succeed' | 'fail') => { childBehavior = b; },
  };
}

test('single-choice proposal rejects 0 or 2 selected items before claiming and preserves staged file', async (t) => {
  const env = setup(t);
  const content = '<html><body>hello</body></html>';
  const items = env.makeProposal('sp_guard', content);
  const stagedPath = items[0]!.fileContentRef!.stagedPath;

  for (const ids of [[], [items[0]!.itemId, items[1]!.itemId]]) {
    await assert.rejects(
      () => env.service.decide('sp_guard', 'approve', { selectedItemIds: ids }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'subagent_proposal_invalid_selection',
    );
    assert.equal(env.store.getSubagentProposal('sp_guard')?.status, 'pending');
  }
  assert.equal(fs.existsSync(stagedPath), true);
});

test('direct_write channel writes exact unredacted bytes, cleans staging and reports deterministically without synthesis or docx', async (t) => {
  const env = setup(t);
  const content = '<!DOCTYPE html>\n<script>const apiToken = "sk-live1234567890abcdef";</script>\n<html><body>鹈鹕</body></html>\n';
  const items = env.makeProposal('sp_direct_ok', content);
  const stagedPath = items[0]!.fileContentRef!.stagedPath;

  await env.service.decide('sp_direct_ok', 'approve', { selectedItemIds: [items[0]!.itemId] });
  await env.service.waitForIdle('sp_direct_ok', 15_000);

  const writtenPath = path.join(env.workdir, 'pelican-biking.html');
  assert.equal(fs.existsSync(writtenPath), true, 'HTML file must exist on disk');
  assert.equal(fs.readFileSync(writtenPath, 'utf8'), content, 'written file must equal original content byte-for-byte (no redaction)');
  assert.equal(fs.readdirSync(env.workdir).some((f) => f.endsWith('.docx')), false, 'no docx substitute in workspace');
  assert.equal(fs.existsSync(stagedPath), false, 'staging file cleaned up');
  assert.equal(env.dispatched.length, 1, 'only the tool_runner task should run (no LLM synthesis)');

  const p = env.store.getSubagentProposal('sp_direct_ok')!;
  assert.equal(p.status, 'completed');
  assert.equal(env.messages.length, 1);
  assert.match(env.messages[0]!.content, /pelican-biking\.html/);
  assert.match(env.messages[0]!.content, new RegExp(String(Buffer.byteLength(content, 'utf8'))));
});

test('direct_write child failure marks proposal failed, cleans staging and reports failure honestly', async (t) => {
  const env = setup(t);
  env.setChildBehavior('fail');
  const items = env.makeProposal('sp_direct_fail', '<html></html>');
  const stagedPath = items[0]!.fileContentRef!.stagedPath;

  await env.service.decide('sp_direct_fail', 'approve', { selectedItemIds: [items[0]!.itemId] });
  await env.service.waitForIdle('sp_direct_fail', 15_000);

  assert.equal(env.store.getSubagentProposal('sp_direct_fail')?.status, 'failed');
  assert.equal(fs.existsSync(stagedPath), false);
  assert.equal(fs.existsSync(path.join(env.workdir, 'pelican-biking.html')), false);
  assert.equal(env.messages.length, 1);
  assert.match(env.messages[0]!.content, /未能完成|失败|simulated disk failure/);
});

test('kimi_code_write channel dispatches role-only without agent_id or tool inputs and synthesizes with honesty rules', async (t) => {
  const env = setup(t);
  const items = env.makeProposal('sp_kimi_chan', '<html>draft</html>', 2);
  const kimiItem = items.find((it) => it.channelId === 'kimi_code_write')!;

  await env.service.decide('sp_kimi_chan', 'approve', { selectedItemIds: [kimiItem.itemId] });
  await env.service.waitForIdle('sp_kimi_chan', 15_000);

  const childCalls = env.dispatched.filter((d) => d.req.role === 'general/kimi_code_writer');
  assert.equal(childCalls.length, 1, 'selected kimi_code_write child must run once');
  assert.equal(childCalls[0]!.req.agent_id, undefined, 'role-only dispatch must not carry agent_id');
  assert.equal('agent_id' in childCalls[0]!.req, false);
  assert.ok(!childCalls[0]!.req.inputs || !('tool' in childCalls[0]!.req.inputs), 'LLM child must not receive inputs.tool');
  assert.match(String(childCalls[0]!.req.task), /pelican-biking\.html/);
  assert.equal(env.dispatched.filter((d) => d.req.role === 'general/tool_runner').length, 0, 'unselected direct_write must not run');

  const synthCall = env.dispatched.find((d) => d.req.role === 'general/researcher');
  assert.ok(synthCall, 'non-direct channel flows through synthesis');
  assert.match(String(synthCall.req.task), /通道交付诚实规则/);
  assert.match(String(synthCall.req.task), /\.docx/);
  assert.equal(env.store.getSubagentProposal('sp_kimi_chan')?.status, 'completed');
  const unselectedStaged = items.find((it) => it.channelId === 'direct_write')!.fileContentRef!.stagedPath;
  assert.equal(fs.existsSync(unselectedStaged), false, 'unselected channel staged file must be cleaned once proposal finishes');
});

test('single-mode inline synthesis prompt forbids docx masquerade and states file not written', async (t) => {
  const prompt = buildSubagentSynthesisPrompt({
    decision: 'inline',
    originalRequest: '帮我做一个html的鹈鹕骑车',
    parentSummary: null,
    items: [],
    selectionMode: 'single',
  });
  assert.match(prompt, /尚未写入工作区/);
  assert.match(prompt, /\.docx/);

  const synthPrompt = buildSubagentSynthesisPrompt({
    decision: 'approve',
    originalRequest: '帮我做一个html的鹈鹕骑车',
    parentSummary: null,
    items: [{ label: 'Kimi', role: 'general/kimi_code_writer', status: 'failed', summary: 'boom' }],
    selectionMode: 'single',
    channelIds: ['kimi_code_write'],
  });
  assert.match(synthPrompt, /\.docx/);
  assert.match(synthPrompt, /回读|验证/);

  const env = setup(t);
  env.makeProposal('sp_inline', '<html></html>');
  await env.service.decide('sp_inline', 'inline');
  await env.service.waitForIdle('sp_inline', 15_000);
  const synthCall = env.dispatched.find((d) => d.req.role !== 'general/tool_runner');
  assert.ok(synthCall, 'inline dispatches continuation synthesis run');
  assert.match(String(synthCall.req.task), /尚未写入工作区/);
});

test('proposal LLM synthesis inherits reasoning_mode from parent request', async (t) => {
  const env = setup(t);
  const items = env.makeProposal('sp_rm_synth', '<html>x</html>', 2);
  env.fakeTasks.set('parent_sp_rm_synth', {
    runId: 'parent_sp_rm_synth', status: 'succeeded', summary: 'parent',
    requestJson: JSON.stringify({ reasoning_mode: 'high' }),
    metricsJson: null, resultJson: null, maxRetries: 0, timeoutSeconds: 600,
  });
  const kimiItem = items.find((it) => it.channelId === 'kimi_code_write')!;
  await env.service.decide('sp_rm_synth', 'approve', { selectedItemIds: [kimiItem.itemId] });
  await env.service.waitForIdle('sp_rm_synth', 15_000);
  const synthCall = env.dispatched.find((d) => d.req.role === 'general/researcher');
  assert.ok(synthCall, 'LLM synthesis should be dispatched');
  assert.equal(synthCall.req.reasoning_mode, 'high');
});
