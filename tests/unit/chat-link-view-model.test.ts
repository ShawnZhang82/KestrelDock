import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadPure(relPath: string): Record<string, any> {
  const file = path.resolve(process.cwd(), relPath);
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m, exports: m.exports,
    require: (id: string) => { throw new Error('Unexpected import: ' + id); },
  });
  return m.exports;
}

test('canConfirmChatThreadDeletion gates blockers without requiring title typing', () => {
  const m = loadPure('web/src/lib/chat-thread-menu.ts');
  const fn = m.canConfirmChatThreadDeletion;
  assert.equal(typeof fn, 'function');
  const base = { preview: { blockers: [] }, threadTitle: '标题甲', typedTitle: '' };
  assert.equal(fn({ ...base, mode: 'chat_only' }), true);
  assert.equal(fn({ ...base, mode: 'cleanup' }), true);
  assert.equal(fn({ ...base, mode: 'all', typedTitle: '标题乙' }), true, 'no title typing needed');
  assert.equal(fn({ ...base, mode: 'all', typedTitle: '' }), true, 'empty title input allowed');
  assert.equal(fn({ ...base, mode: 'all', preview: { blockers: [{ code: 'active_task' }] } }), false, 'blockers still block all');
  assert.equal(fn({ ...base, mode: 'cleanup', preview: { blockers: [{ code: 'active_task' }] } }), false);
  assert.equal(fn({ ...base, mode: 'chat_only', preview: { blockers: [{ code: 'active_task' }] } }), true, 'chat_only allowed despite active tasks');
  assert.equal(fn({ ...base, mode: 'cleanup', previewLoading: true }), false);
  assert.equal(fn({ ...base, mode: 'chat_only', busy: true }), false);
});

test('sessionDeletePath supports optional includeChat flag', () => {
  const m = loadPure('web/src/features/work/work-models.ts');
  assert.equal(m.sessionDeletePath('s1', 'cleanup'), '/api/sessions/s1?mode=cleanup');
  assert.equal(m.sessionDeletePath('s1', 'all', true), '/api/sessions/s1?mode=all&include_chat=1');
});
