import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadHelper(): Record<string, any> {
  const filename = path.resolve(process.cwd(), 'web/src/lib/chat-workflow-launch.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  new vm.Script(output).runInContext(vm.createContext({ module, exports: module.exports }));
  return module.exports;
}

test('parseWorkflowInputs parses JSON objects, empty defaults, and rejects malformed JSON', () => {
  const { parseWorkflowInputs } = loadHelper();
  assert.deepEqual(JSON.parse(JSON.stringify(parseWorkflowInputs('', 'zh'))), { ok: true, inputs: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(parseWorkflowInputs('{"node_id":"vps-a"}', 'zh'))), {
    ok: true,
    inputs: { node_id: 'vps-a' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(parseWorkflowInputs('巡检一下', 'zh'))), {
    ok: true,
    inputs: { topic: '巡检一下' },
  });
  const bad = parseWorkflowInputs('{broken', 'zh');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /JSON/);
  const arr = parseWorkflowInputs('[1,2]', 'zh');
  assert.equal(arr.ok, true, 'non-object array text is treated as plain topic text');
  const objArr = parseWorkflowInputs('{', 'zh');
  assert.equal(objArr.ok, false);
});

test('extractToolProgressFromEvents tracks active parallel tools and switches to next model turn when done', () => {
  const { extractToolProgressFromEvents, formatWorkingProgressDetail } = loadHelper();
  const events = [
    { eventType: 'worker_log', payload: { type: 'worker_log', message: '[generic_agent] turn=1/20 model=m finish=tool_calls' } },
    { eventType: 'tool_call_state_changed', payload: { eventType: 'tool_call_state_changed', details: { state: 'waiting_tool', tool: 'ops_node_status' } } },
    { eventType: 'tool_call_state_changed', payload: { eventType: 'tool_call_state_changed', details: { state: 'waiting_tool', tool: 'ops_storage_overview' } } },
  ];
  const during = extractToolProgressFromEvents(events);
  assert.equal(during.phase, 'tool');
  assert.equal(during.activeTools, 2);
  assert.equal(formatWorkingProgressDetail('zh', during, 'fallback'), '正在调用工具 ops_storage_overview（并发 2 个工具调用）…');
  assert.equal(formatWorkingProgressDetail('en', during, 'fallback'), 'Calling tool ops_storage_overview (2 parallel tool calls)…');

  const afterResults = [
    ...events,
    { eventType: 'collaboration_tool_result', payload: { type: 'collaboration_tool_result', tool: 'ops_node_status', status: 'succeeded' } },
    { eventType: 'collaboration_tool_result', payload: { type: 'collaboration_tool_result', tool: 'ops_storage_overview', status: 'succeeded' } },
    { eventType: 'worker_log', payload: { type: 'worker_log', message: '[generic_agent] turn=2/20 model=m finish=stop' } },
  ];
  const thinking = extractToolProgressFromEvents(afterResults);
  assert.equal(thinking.phase, 'thinking');
  assert.equal(thinking.turn, 3);
  assert.equal(formatWorkingProgressDetail('zh', thinking, 'fallback'), '模型正在推理与规划（第 3 轮）…');
});
