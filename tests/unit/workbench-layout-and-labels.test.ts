import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadLabels(): { statusLabel: (v: string | undefined | null, zh: boolean) => string; statusTone: (v: string | undefined | null) => string } {
  const filename = path.resolve(process.cwd(), 'web/src/lib/labels.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  new vm.Script(output).runInContext(vm.createContext({ module, exports: module.exports }));
  return module.exports as any;
}

test('statusLabel translates common status codes cleanly per language with fallback', () => {
  const { statusLabel, statusTone } = loadLabels();
  assert.equal(statusLabel('succeeded', true), '成功');
  assert.equal(statusLabel('awaiting_approval', true), '待审批');
  assert.equal(statusLabel('succeeded', false), 'Done');
  assert.equal(statusLabel('custom_code', true), 'custom_code');
  assert.equal(statusLabel(null, true), '—');
  assert.equal(statusTone('succeeded'), 'ok');
  assert.equal(statusTone('failed'), 'err');
  assert.equal(statusTone('running'), 'accent');
});

test('all five workbench shells use unified WorkbenchHeader and WorkbenchTabs instead of right-corner mode-tabs', () => {
  const files = [
    'web/src/features/work/WorkWorkbench.tsx',
    'web/src/features/workflows/WorkflowsWorkbench.tsx',
    'web/src/features/agents/AgentsWorkbench.tsx',
    'web/src/features/settings/SettingsWorkbench.tsx',
    'web/src/features/fleet/FleetWorkbench.tsx',
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.resolve(process.cwd(), f), 'utf8');
    assert.ok(src.includes('WorkbenchHeader'), `${f} must use WorkbenchHeader`);
    assert.ok(src.includes('WorkbenchTabs'), `${f} must use WorkbenchTabs`);
    assert.ok(!src.includes('class="mode-tabs"'), `${f} must not use composer mode-tabs for primary navigation`);
  }
});

test('unified workbench CSS defines prominent tab typography and separated entity tabs', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  const tabRule = css.match(/\.wb-tab\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/font-size:\s*14px/.test(tabRule), 'primary workbench tab font size is 14px');
  const activeRule = css.match(/\.wb-tab\.active\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/border-bottom-color:\s*var\(--accent\)/.test(activeRule), 'active tab uses accent underline');
  assert.ok(css.includes('.entity-tab.active'), 'entity selector tabs styled separately from navigation tabs');
  const frameRule = css.match(/\.workbench-frame\s*\{[^}]*max-inline-size:\s*1440px[^}]*\}/);
  assert.ok(frameRule, 'workbench frame uses wide 1440px container');
});

test('left rail workbench group and footer pin to rail bottom via auto top margin without flex shrink', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  const wbRule = css.match(/\.rail-workbenches\s*\{([^}]+)\}/)?.[1] ?? '';
  const footerRule = css.match(/\.rail-footer\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/margin-top\s*:\s*auto/.test(wbRule), 'workbench group uses margin-top: auto to sit at bottom');
  assert.ok(/flex-shrink\s*:\s*0/.test(wbRule), 'workbench group never shrinks');
  assert.ok(/flex-shrink\s*:\s*0/.test(footerRule), 'rail footer never shrinks');
});
