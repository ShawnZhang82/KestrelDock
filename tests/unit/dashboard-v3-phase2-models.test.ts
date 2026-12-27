import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      throw new Error(`Unexpected runtime import in pure module: ${id}`);
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('shouldReturnProbeBody passes ok-flagged failure bodies without swallowing real HTTP errors', () => {
  const { shouldReturnProbeBody } = loadPureTsModule('web/src/lib/api-error.ts');
  assert.equal(shouldReturnProbeBody({ ok: false, error: 'timeout', latencyMs: 120 }, 400), true);
  assert.equal(shouldReturnProbeBody({ ok: true }, 200), false);
  assert.equal(shouldReturnProbeBody({ error: { message: 'bad name' } }, 400), false);
  assert.equal(shouldReturnProbeBody(null, 500), false);
});
