import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadNormalizers(): Record<string, any> {
  const file = path.resolve(process.cwd(), 'web/src/lib/domain-normalizers.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  return m.exports;
}

test('projectWorkspacePath and normalizeProjectSummary prefer root_path and backfill legacy path/name fields', () => {
  const m = loadNormalizers();
  assert.equal(typeof m.projectWorkspacePath, 'function', 'projectWorkspacePath must be exported');
  assert.equal(typeof m.normalizeProjectSummaries, 'function', 'normalizeProjectSummaries must be exported');

  assert.equal(m.projectWorkspacePath({ root_path: '/Volumes/Data/Workspace/hikyuu-strategy' }), '/Volumes/Data/Workspace/hikyuu-strategy');
  assert.equal(m.projectWorkspacePath({ root_path: '  /Volumes/A  ', path: '/fallback' }), '/Volumes/A');
  assert.equal(m.projectWorkspacePath({ root_path: '   ', path: '/legacy/dir' }), '/legacy/dir');
  assert.equal(m.projectWorkspacePath({ path: '/legacy/dir' }), '/legacy/dir');
  assert.equal(m.projectWorkspacePath({ root_path: null, path: null }), '');
  assert.equal(m.projectWorkspacePath({}), '');

  const raw = [
    { id: 'hikyuu-strategy', title: 'hikyuu-strategy', root_path: '/Volumes/Data/Workspace/hikyuu-strategy', mode: 'attached' },
    { id: 'kestreldock', title: 'KestrelDock 框架开发 (kestreldock)', root_path: '/Users/z/kestreldock' },
    { id: 'legacy_one', path: '/legacy/one', name: 'Legacy One' },
  ];
  const out = m.normalizeProjectSummaries(raw);
  assert.equal(out.length, 3);
  assert.equal(out[0].path, '/Volumes/Data/Workspace/hikyuu-strategy');
  assert.equal(out[0].root_path, '/Volumes/Data/Workspace/hikyuu-strategy');
  assert.equal(out[0].name, 'hikyuu-strategy');
  assert.equal(out[1].path, '/Users/z/kestreldock');
  assert.equal(out[1].name, 'KestrelDock 框架开发 (kestreldock)');
  assert.equal(out[2].path, '/legacy/one');
  assert.equal(out[2].root_path, '/legacy/one');
  assert.equal(out[2].name, 'Legacy One');
  // Never mutate raw input objects
  assert.equal('path' in raw[0]!, false);
});

test('buildComposerProjectOptions returns real non-empty workspace paths and title labels, excluding archived/pathless', () => {
  const m = loadNormalizers();
  assert.equal(typeof m.buildComposerProjectOptions, 'function', 'buildComposerProjectOptions must be exported');
  const projects = [
    { id: 'hikyuu-strategy', title: 'hikyuu-strategy', root_path: '/Volumes/Data/Workspace/hikyuu-strategy' },
    { id: 'kestreldock', title: 'KestrelDock 框架开发 (kestreldock)', root_path: '/Users/z/Workspace/KestrelDock' },
    { id: 'arch_proj', title: 'Archived', root_path: '/Users/z/arch', archived: true },
    { id: 'no_path_proj', title: 'No Path Project' },
    { id: 'legacy_proj', name: 'Legacy Proj', path: '/Users/z/legacy' },
  ];
  const opts = m.buildComposerProjectOptions(projects);
  assert.equal(opts.length, 3);
  for (const opt of opts) {
    assert.ok(typeof opt.id === 'string' && opt.id.startsWith('/'), `option value must be absolute path, got ${JSON.stringify(opt.id)}`);
    assert.notEqual(opt.id, 'null');
    assert.notEqual(opt.id, 'undefined');
    assert.ok(!opt.id.startsWith('#'), `option value must never fall back to label text: ${opt.id}`);
    assert.ok(typeof opt.label === 'string' && opt.label.length > 0);
    assert.equal(opt.sub, opt.id);
  }
  assert.equal(opts[1].label, 'KestrelDock 框架开发 (kestreldock)');
  assert.equal(opts[2].label, 'Legacy Proj');
  assert.equal(opts[2].id, '/Users/z/legacy');
});
