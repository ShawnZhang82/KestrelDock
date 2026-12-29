import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadModel(): Record<string, any> {
  const file = path.resolve(process.cwd(), 'web/src/lib/json-view-model.ts');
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

const m = loadModel();
const host = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;

test('parseEmbeddedJson parses JSON objects/arrays and JSONL, ignores ordinary text or bare numbers', () => {
  const obj = m.parseEmbeddedJson('  {"a": 1, "b": [true, null]}  ');
  assert.equal(obj.kind, 'json');
  assert.deepEqual(host(obj.value), { a: 1, b: [true, null] });
  assert.match(obj.formatted, /\n  "a": 1/);

  const arr = m.parseEmbeddedJson('[1,2,3]');
  assert.equal(arr.kind, 'json');
  assert.deepEqual(host(arr.value), [1, 2, 3]);

  const jsonl = m.parseEmbeddedJson('{"ts":"t1","ev":"start"}\n{"ts":"t2","ev":"done"}\n');
  assert.equal(jsonl.kind, 'jsonl');
  assert.equal(jsonl.value.length, 2);

  assert.equal(m.parseEmbeddedJson('普通中文说明文字'), null);
  assert.equal(m.parseEmbeddedJson('123'), null);
  assert.equal(m.parseEmbeddedJson('true'), null);
  assert.equal(m.parseEmbeddedJson('"{not json}"'), null);
  assert.equal(m.parseEmbeddedJson('{"broken": '), null);
});

test('safeJsonStringify handles BigInt, circular references, and undefined without throwing', () => {
  const circular: Record<string, unknown> = { a: 1n, u: undefined };
  circular.self = circular;
  const text = m.safeJsonStringify(circular, 2);
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.equal(parsed.a, '1');
  assert.equal(parsed.self, '[Circular]');
  assert.equal(m.safeJsonStringify(undefined), 'null');
});

test('normalizeJsonInput turns JSON strings into structured values and keeps plain strings verbatim', () => {
  const fromStr = m.normalizeJsonInput('{"x":[1,2]}');
  assert.equal(fromStr.sourceWasJsonText, true);
  assert.deepEqual(host(fromStr.value), { x: [1, 2] });
  assert.equal(fromStr.plainText, null);

  const plain = m.normalizeJsonInput('just plain text\nsecond line');
  assert.equal(plain.sourceWasJsonText, false);
  assert.equal(plain.plainText, 'just plain text\nsecond line');

  const direct = m.normalizeJsonInput({ ok: true, n: 3 });
  assert.deepEqual(direct.value, { ok: true, n: 3 });
  assert.equal(direct.formatted, '{\n  "ok": true,\n  "n": 3\n}');
});

test('summarizeJsonValue reports kind, child count and byte length', () => {
  assert.deepEqual(m.summarizeJsonValue({ a: 1, b: 2 }).kind, 'object');
  assert.equal(m.summarizeJsonValue({ a: 1, b: 2 }).itemCount, 2);
  assert.equal(m.summarizeJsonValue([1, 2, 3]).kind, 'array');
  assert.equal(m.summarizeJsonValue([1, 2, 3]).itemCount, 3);
  assert.equal(m.summarizeJsonValue('hello').kind, 'string');
  assert.equal(m.summarizeJsonValue('hello').itemCount, null);
});

test('collectExpandablePaths and flattenJsonTree support default depth, collapse-all, expand-all and path stability', () => {
  const data = { user: { name: 'Alice', tags: ['x', 'y'] }, items: [{ id: 1 }] };
  // levels=1 expands root's immediate child containers (shows 2 levels of keys)
  const exp1 = new Set(m.collectExpandablePaths(data, 1));
  const rows1 = m.flattenJsonTree(data, exp1).rows as Array<Record<string, any>>;
  const paths = rows1.map((r) => r.id);
  assert.ok(paths.includes('$.user'));
  assert.ok(paths.includes('$.user.name'));
  assert.ok(!paths.includes('$.items[0].id'), 'nested array items at deeper level stay collapsed at levels=1');
  const userRow = rows1.find((r) => r.id === '$.user')!;
  assert.equal(userRow.keyText, 'user');
  assert.equal(userRow.kind, 'object');
  assert.equal(userRow.childCount, 2);
  assert.equal(userRow.expandable, true);
  assert.equal(userRow.expanded, true);

  // Collapse all
  const rows0 = m.flattenJsonTree(data, new Set()).rows as Array<Record<string, any>>;
  assert.deepEqual(host(rows0.map((r) => r.keyText)), ['user', 'items']);
  assert.equal(rows0[0]!.expanded, false);
  assert.ok(rows0[0]!.collapsedPreview.length > 0);

  // Expand all reveals leaf at any depth
  const all = new Set(m.collectExpandablePaths(data, Number.POSITIVE_INFINITY));
  const rowsAll = m.flattenJsonTree(data, all).rows as Array<Record<string, any>>;
  assert.ok(rowsAll.some((r) => r.id === '$.items[0].id' && r.valueText.includes('1')));
});

test('flattenJsonTree keeps keys with special characters unambiguous and expands long strings without slicing', () => {
  const longStr = '长文本'.repeat(100);
  const data = { 'a.b': { 'quote"k': longStr }, arr: [true, null] };
  const exp = new Set(m.collectExpandablePaths(data, 1));
  const collapsed: Array<Record<string, any>> = m.flattenJsonTree(data, exp).rows;
  const specialKey = collapsed.find((r) => r['kind'] === 'string' && String(r['valueText']).includes('长文本'))!;
  assert.ok(specialKey);
  assert.equal(specialKey.expandable, true);
  assert.equal(specialKey.expanded, false);
  assert.ok(specialKey.valueText.length < 160, 'long string preview is shortened while collapsed');
  assert.equal(specialKey.truncated, true);

  exp.add(specialKey.id);
  const expanded = m.flattenJsonTree(data, exp).rows;
  const fullRow = expanded.find((r: { id: string }) => r.id === specialKey.id);
  assert.equal(fullRow.expanded, true);
  assert.ok(fullRow.valueText.includes(longStr), 'expanded long string shows full content');
});

test('flattenJsonTree caps rendered rows for huge arrays without losing code/copy data', () => {
  const big = { arr: Array.from({ length: 500 }, (_, i) => ({ i })) };
  const exp = new Set(m.collectExpandablePaths(big, Number.POSITIVE_INFINITY));
  const out = m.flattenJsonTree(big, exp, 200);
  assert.equal(out.truncated, true);
  assert.ok(out.rows.length <= 201);
});

test('longText string rows expose unescaped multi-line rawPreview with full rawString available on expand', () => {
  const report = '## 标题\n第一行正文内容\n第二行正文内容\n' + '补充段落'.repeat(120);
  const data = { summary: report };
  const collapsed = m.flattenJsonTree(data, new Set()).rows;
  const row = collapsed.find((r: Record<string, any>) => r['id'] === '$.summary');
  assert.ok(row);
  assert.equal(row.longText, true);
  assert.equal(row.rawString, report);
  assert.ok(String(row.rawPreview).includes('\n'), 'rawPreview must contain real newline characters');
  assert.ok(!String(row.rawPreview).includes('\\n'), 'rawPreview must NOT show escaped backslash-n');
  assert.ok(String(row.rawPreview).length < report.length);

  const exp = new Set([row.id]);
  const expandedRow = m.flattenJsonTree(data, exp).rows.find((r: Record<string, any>) => r['id'] === '$.summary');
  assert.equal(expandedRow.expanded, true);
  assert.equal(expandedRow.rawPreview, report, 'expanded long text shows complete unescaped text');
});
