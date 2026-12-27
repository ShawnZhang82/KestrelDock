import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

test('working indicator text states message sent and target working in zh and en', () => {
  const filename = path.resolve(process.cwd(), 'web/src/lib/chat-status.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  new vm.Script(output).runInContext(vm.createContext({ module, exports: module.exports }));
  const { getWorkingIndicatorText } = module.exports;
  assert.deepEqual(JSON.parse(JSON.stringify(getWorkingIndicatorText('zh', '通用助手'))), {
    title: '消息已发送',
    detail: '通用助手 正在处理，请稍候…',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(getWorkingIndicatorText('en', 'General Assistant'))), {
    title: 'Message sent',
    detail: 'General Assistant is working on your request…',
  });
  assert.equal(getWorkingIndicatorText('zh', '').detail, 'Agent 正在处理，请稍候…');
});
