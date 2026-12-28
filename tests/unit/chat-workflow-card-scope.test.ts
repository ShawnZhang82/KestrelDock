import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadScopeHelper() {
  const repoRoot = path.resolve(process.cwd());
  const srcPath = path.join(repoRoot, 'web/src/lib/chat-workflow-scope.ts');
  const src = fs.readFileSync(srcPath, 'utf8');
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const sandbox = { module: mod, exports: mod.exports };
  vm.runInNewContext(js, sandbox);
  return mod.exports as { filterWorkflowRunsForChatStage: (runs: unknown[], activeThreadId: string | null | undefined) => Array<{ runId: string }> };
}

test('empty or new chat never renders unrelated global workflow cards; only current thread runs match', () => {
  const { filterWorkflowRunsForChatStage } = loadScopeHelper();
  const runs = [
    { runId: 'wfr_other', chatThreadId: 'chat_A' },
    { runId: 'wfr_manual', chatThreadId: null },
    { runId: 'wfr_legacy' },
    { runId: 'wfr_mine', chatThreadId: 'chat_B' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(filterWorkflowRunsForChatStage(runs, null))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(filterWorkflowRunsForChatStage(runs, ''))), []);
  const mine = filterWorkflowRunsForChatStage(runs, 'chat_B');
  assert.deepEqual(JSON.parse(JSON.stringify(mine)), [{ runId: 'wfr_mine', chatThreadId: 'chat_B' }]);
});
