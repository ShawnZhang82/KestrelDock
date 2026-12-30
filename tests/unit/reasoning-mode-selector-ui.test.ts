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
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import in pure module: ${id}`); },
  });
  return m.exports;
}

test('normalizeReasoningModeSetting and reasoningModeBadgeLabel handle all levels and dirty storage safely', () => {
  const m = loadPure('web/src/lib/subagent-cards.ts');
  for (const ok of ['', 'off', 'low', 'medium', 'high'] as const) {
    assert.equal(m.normalizeReasoningModeSetting(ok), ok);
  }
  for (const bad of [null, undefined, 'ultra', 'HIGH', 123 as unknown as string]) {
    assert.equal(m.normalizeReasoningModeSetting(bad), '');
  }
  assert.equal(m.reasoningModeBadgeLabel('off', 'zh'), '思考：关闭');
  assert.equal(m.reasoningModeBadgeLabel('low', 'zh'), '思考：轻量');
  assert.equal(m.reasoningModeBadgeLabel('medium', 'zh'), '思考：均衡');
  assert.equal(m.reasoningModeBadgeLabel('high', 'zh'), '思考：深度');
  assert.equal(m.reasoningModeBadgeLabel(undefined, 'zh'), '');
  assert.equal(m.reasoningModeBadgeLabel('ultra', 'zh'), '');
});

test('composer, submit payload, API type and bubble wire reasoning depth selector', () => {
  const omni = fs.readFileSync('web/src/features/chat/OmniComposer.tsx', 'utf8');
  assert.match(omni, /data-reasoning-mode-select/);
  assert.match(omni, /localStorage/);
  assert.match(omni, /reasoningMode:/);

  const app = fs.readFileSync('web/src/App.tsx', 'utf8');
  assert.match(app, /reasoning_mode:\s*payload\.reasoningMode/);

  const api = fs.readFileSync('web/src/lib/api.ts', 'utf8');
  assert.match(api, /reasoning_mode\?: 'off' \| 'low' \| 'medium' \| 'high'/);

  const stage = fs.readFileSync('web/src/components/ConversationStage.tsx', 'utf8');
  assert.match(stage, /reasoningModeBadgeLabel/);
  assert.match(stage, /data-reasoning-badge/);

  const css = fs.readFileSync('web/src/styles/shell.css', 'utf8');
  assert.match(css, /\.composer-selectors\s*\{[^}]*min-width:\s*0/, 'composer-selectors must be allowed to shrink');
  assert.match(css, /\.composer-toolbar\s*>\s*button\s*\{[^}]*margin-left:\s*auto/, 'toolbar action buttons must align right when wrapping');
});
