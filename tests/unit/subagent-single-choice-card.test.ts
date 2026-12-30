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

test('single-choice pure helpers identify single mode, default selection and badges', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(m.isSingleChoiceProposal({ selectionMode: 'single' }), true);
  assert.equal(m.isSingleChoiceProposal({ selectionMode: 'multi' }), false);
  assert.equal(m.isSingleChoiceProposal({}), false);

  assert.equal(m.defaultSingleChoiceItemId([{ itemId: 'it_a' }, { itemId: 'it_b' }]), 'it_a');
  assert.equal(m.defaultSingleChoiceItemId([]), '');

  assert.match(m.subagentChannelBadgeLabel('direct_write', 'zh'), /零模型/);
  assert.match(m.subagentChannelBadgeLabel('kimi_code_write', 'zh'), /Kimi/);
  assert.match(m.subagentChannelBadgeLabel('worktree_writer', 'zh'), /worktree/);
  assert.equal(m.subagentChannelBadgeLabel(undefined, 'zh'), '');
});

test('hasProposalCompletionMessage detects assistant reply carrying matching proposalId metadata', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(typeof m.hasProposalCompletionMessage, 'function');
  assert.equal(m.hasProposalCompletionMessage('sp_1', [{ senderRole: 'user', content: 'hi' }]), false);
  assert.equal(m.hasProposalCompletionMessage('sp_1', [{ senderRole: 'assistant', content: 'ok', metadata: { proposalId: 'sp_other' } }]), false);
  assert.equal(m.hasProposalCompletionMessage('sp_1', [{ role: 'assistant', content: 'done', metadata: { proposalId: 'sp_1' } }]), true);
});

test('visibleSubagentProposalItems hides unexecuted alternatives on completed single-choice approve cards only', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  assert.equal(typeof m.visibleSubagentProposalItems, 'function');
  const items = [
    { itemId: 'a', runId: 'run_a' },
    { itemId: 'b', runId: null },
  ];
  const doneSingle = m.visibleSubagentProposalItems({ status: 'completed', decision: 'approve', selectionMode: 'single', items });
  assert.equal(doneSingle.length, 1);
  assert.equal(doneSingle[0].itemId, 'a');

  // While pending user still sees all options.
  assert.equal(m.visibleSubagentProposalItems({ status: 'pending', decision: null, selectionMode: 'single', items }).length, 2);
  // Cancel / inline keep context visible.
  assert.equal(m.visibleSubagentProposalItems({ status: 'cancelled', decision: 'cancel', selectionMode: 'single', items }).length, 2);
  // Multi-mode untouched.
  assert.equal(m.visibleSubagentProposalItems({ status: 'completed', decision: 'approve', selectionMode: 'multi', items }).length, 2);
});

test('SubagentProposalCard renders radio single-choice actions and hides session-multi approve in single mode', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/chat/SubagentProposalCard.tsx'), 'utf8');
  assert.match(src, /data-subagent-decision="approve_single"/);
  assert.match(src, /type="radio"/);
  assert.match(src, /只在对话中给出代码（不写文件）/);
  assert.match(src, /!isSingle/);
  assert.match(src, /visibleSubagentProposalItems/);
});
