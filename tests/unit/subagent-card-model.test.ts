import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadPure(relPath: string): Record<string, any> {
  const file = path.resolve(process.cwd(), relPath);
  assert.ok(fs.existsSync(file), `${relPath} must exist`);
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import in pure module: ${id}`); },
  });
  return m.exports;
}

test('subagent-cards pure model formats labels and decision payloads', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(m.subagentProposalStatusLabel('pending', 'zh'), '待确认');
  assert.equal(m.subagentProposalStatusLabel('running', 'zh'), '子代理执行中');
  assert.equal(m.subagentProposalStatusLabel('completed', 'en'), 'Completed');
  assert.equal(m.subagentRunStatusLabel('running', 'zh'), '运行中');
  assert.equal(m.subagentRunStatusLabel('succeeded', 'zh'), '已完成');
  assert.equal(m.subagentRunStatusLabel(undefined, 'en'), '—');

  const approveBody = m.buildSubagentDecisionPayload('approve', ['it_1', 'it_2']);
  assert.equal(approveBody.decision, 'approve');
  assert.deepEqual(Array.from(approveBody.selected_item_ids), ['it_1', 'it_2']);
  const inlineBody = m.buildSubagentDecisionPayload('inline', ['it_1']);
  assert.equal(inlineBody.decision, 'inline');
  assert.equal(inlineBody.selected_item_ids, undefined);
  assert.equal(m.isSubagentProposalRunning({ status: 'running' }), true);
  assert.equal(m.isSubagentProposalRunning({ status: 'pending' }), false);
});

test('subagent-cards partition matches proposals to messages and keeps orphans once', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  const proposals = [
    { proposalId: 'sp_a', status: 'pending', originMessageId: 10, items: [{ itemId: 'it1', runId: 'r1', run_status: 'running' }] },
    { proposalId: 'sp_b', status: 'completed', originMessageId: 99, items: [] },
    { proposalId: 'sp_c', status: 'pending', originMessageId: null, items: [] },
    { proposalId: 'sp_a', status: 'pending', originMessageId: 10, items: [] },
  ];
  const messages = [{ id: 10, role: 'assistant', content: 'a' }, { id: 20, role: 'user', content: 'b' }];
  const part = m.partitionSubagentProposals(proposals, messages);
  assert.ok(part.byMessageId.get('10').length === 1);
  assert.equal(part.byMessageId.get('10')[0].proposalId, 'sp_a');
  assert.deepEqual(Array.from(part.orphan.map((p: any) => p.proposalId)).sort(), ['sp_b', 'sp_c']);

  const sig1 = m.subagentProposalSignature(proposals.slice(0, 2));
  const sig2 = m.subagentProposalSignature([
    { ...proposals[0], items: [{ itemId: 'it1', runId: 'r1', run_status: 'succeeded' }] },
    proposals[1],
  ]);
  assert.notEqual(sig1, sig2, 'signature changes when child run_status changes');
  assert.equal(sig1, m.subagentProposalSignature(proposals.slice(0, 2)));
});

test('subagent-cards polling guard keeps polling completed proposals with non-terminal items until settled', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(typeof m.shouldPollSubagentProposals, 'function');
  assert.equal(m.isTerminalSubagentRunStatus('succeeded'), true);
  assert.equal(m.isTerminalSubagentRunStatus('timed_out'), true);
  assert.equal(m.isTerminalSubagentRunStatus('retry_wait'), false);
  assert.equal(m.isTerminalSubagentRunStatus('running'), false);

  assert.equal(m.shouldPollSubagentProposals([
    { status: 'completed', items: [{ itemId: 'i1', runId: 'r1', run_status: 'running' }] },
  ] as any), true, 'must keep polling if a completed proposal still has a running child item');
  assert.equal(m.shouldPollSubagentProposals([
    { status: 'completed', items: [{ itemId: 'i1', runId: 'r1', run_status: 'succeeded' }] },
  ] as any), false, 'stop polling once proposal and all child items are terminal');
  assert.equal(m.shouldPollSubagentProposals([
    { status: 'running', items: [] },
  ] as any), true);
});

test('subagent-cards formats reviewed tool summary for tool_worker approval transparency', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(typeof m.formatSubagentToolSummary, 'function');
  assert.equal(m.formatSubagentToolSummary({ tool: 'fs_read' }), 'fs_read');
  const shellSum = m.formatSubagentToolSummary({ tool: 'shell_exec', tool_args: { command: 'npm run build' } });
  assert.ok(shellSum.includes('shell_exec') && shellSum.includes('npm run build'));
  assert.equal(m.formatSubagentToolSummary(undefined), null);
  assert.equal(m.formatSubagentToolSummary({}), null);
});
