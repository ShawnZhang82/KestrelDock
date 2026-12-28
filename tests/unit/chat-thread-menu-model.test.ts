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

test('buildThreadMenuItems adapts to archived/project state and marks delete danger', () => {
  const m = loadPure('web/src/lib/chat-thread-menu.ts');
  const normal = m.buildThreadMenuItems({ archived: false, projectId: null }, true);
  const actions = Array.from(normal, (it: any) => it.action);
  assert.ok(actions.includes('rename') && actions.includes('archive') && actions.includes('link_project') && actions.includes('convert_project') && actions.includes('delete'));
  assert.ok(!actions.includes('unarchive') && !actions.includes('unlink_project'));
  assert.equal(normal.find((it: any) => it.action === 'delete').danger, true);

  const archived = m.buildThreadMenuItems({ archived: true, projectId: 'p1' }, false);
  const aActions = Array.from(archived, (it: any) => it.action);
  assert.ok(aActions.includes('unarchive') && !aActions.includes('archive'));
  assert.ok(aActions.includes('unlink_project'));
});

test('computeThreadMenuPosition keeps menu inside viewport at edges', () => {
  const m = loadPure('web/src/lib/chat-thread-menu.ts');
  const vp = { width: 1200, height: 800 };
  const normal = m.computeThreadMenuPosition({ top: 100, bottom: 130, left: 220, right: 260 }, { width: 190, height: 260 }, vp);
  assert.equal(normal.left, 220);
  assert.equal(normal.top, 134);

  const edge = m.computeThreadMenuPosition({ top: 740, bottom: 770, left: 1080, right: 1120 }, { width: 190, height: 280 }, vp);
  assert.ok(edge.left >= 8 && edge.left + 190 <= vp.width - 7, `left clamped: ${JSON.stringify(edge)}`);
  assert.ok(edge.top >= 8 && edge.top + 280 <= vp.height - 7, `top clamped above anchor: ${JSON.stringify(edge)}`);
});

test('filterSidebarThreads separates active vs archived and filters by query/project', () => {
  const m = loadPure('web/src/lib/chat-thread-menu.ts');
  const list = [
    { threadId: 't1', title: '代码重构', archived: false, projectId: 'p1' },
    { threadId: 't2', title: '天气闲聊', archived: false, projectId: null },
    { threadId: 't3', title: '归档的代码讨论', archived: true, projectId: 'p1' },
  ];
  assert.deepEqual(Array.from(m.filterSidebarThreads(list, { showArchived: false, query: '' }), (x: any) => x.threadId), ['t1', 't2']);
  assert.deepEqual(Array.from(m.filterSidebarThreads(list, { showArchived: true, query: '' }), (x: any) => x.threadId), ['t3']);
  assert.deepEqual(Array.from(m.filterSidebarThreads(list, { showArchived: false, query: '代码' }), (x: any) => x.threadId), ['t1']);
  assert.deepEqual(Array.from(m.filterSidebarThreads(list, { showArchived: false, query: '', projectId: 'p2' }), (x: any) => x.threadId), []);
  assert.deepEqual(Array.from(m.filterSidebarThreads(list, { showArchived: false, query: '', projectId: 'p1' }), (x: any) => x.threadId), ['t1']);
});
