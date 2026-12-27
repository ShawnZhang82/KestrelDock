import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadPure(relPath: string): Record<string, any> | null {
  const file = path.resolve(process.cwd(), relPath);
  if (!fs.existsSync(file)) return null;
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

const loadMd = () => {
  const m = loadPure('web/src/lib/markdown-ast.ts');
  assert.ok(m, 'web/src/lib/markdown-ast.ts must exist');
  return m;
};

const inlineText = (nodes: any[]): string =>
  nodes.map((n) => {
    if (n.type === 'text' || n.type === 'code') return n.text;
    if (n.type === 'br') return '\n';
    if (n.type === 'image') return n.alt ?? '';
    return n.children ? inlineText(n.children) : '';
  }).join('');

const findInline = (nodes: any[], type: string): any[] =>
  nodes.flatMap((n) => n.type === type ? [n] : n.children ? findInline(n.children, type) : []);

test('markdown-ast parses ATX headings, inline emphasis/code/del and soft line breaks', () => {
  const m = loadMd();
  assert.equal(typeof m.parseMarkdown, 'function');
  const blocks = m.parseMarkdown('# 标题一\n## 标题二 ##\n#### 四级\n#tag 不是标题\n\n**加粗** 和 *斜体* 和 ***粗斜*** 与 ~~删除~~ 以及 `const a=1`、snake_case_name、_em_\n第二行换行') as any[];
  const heads = blocks.filter((b) => b.type === 'heading');
  assert.deepEqual(Array.from(heads, (h: any) => h.level), [1, 2, 4]);
  assert.equal(inlineText(heads[1].children), '标题二');

  const para = blocks.find((b) => b.type === 'paragraph' && inlineText(b.children).includes('加粗'))!;
  assert.ok(findInline(para.children, 'strong').some((s) => inlineText(s.children) === '加粗' || inlineText(s.children).includes('粗斜')));
  assert.ok(findInline(para.children, 'em').some((s) => inlineText(s.children) === '斜体' || inlineText(s.children) === 'em'));
  assert.ok(!findInline(para.children, 'em').some((s) => inlineText(s.children) === 'case'));
  assert.ok(findInline(para.children, 'del').length >= 1);
  assert.ok(findInline(para.children, 'code').some((c) => c.text === 'const a=1'));
  assert.ok(findInline(para.children, 'br').length >= 1);
  assert.ok(blocks.some((b) => b.type === 'paragraph' && inlineText(b.children).includes('#tag')));
});

test('markdown-ast parses nested lists, GFM task items, ordered start and standalone hr', () => {
  const m = loadMd();
  const blocks = m.parseMarkdown('---\n\n- parent\n  - child A\n  - child B\n- [ ] todo\n- [x] done\n\n3. third\n4. fourth') as any[];
  assert.equal(blocks[0].type, 'hr');
  const ul = blocks.find((b) => b.type === 'list' && !b.ordered);
  assert.ok(ul && ul.items.length >= 3);
  const nestedList = ul.items[0].children.find((c: any) => c.type === 'list');
  assert.ok(nestedList, 'first item must contain nested list block');
  assert.equal(nestedList.items.length, 2);
  const tasks = ul.items.filter((it: any) => it.checked !== undefined);
  assert.deepEqual(Array.from(tasks, (t: any) => t.checked), [false, true]);
  const taskText = inlineText(tasks[0].children[0].children);
  assert.ok(!taskText.includes('[ ]'), 'task marker stripped from text');
  const ol = blocks.find((b) => b.type === 'list' && b.ordered);
  assert.equal(ol.start, 3);
});

test('markdown-ast parses fenced code (closed, unclosed, tilde) and blockquote and setext', () => {
  const m = loadMd();
  const blocks = m.parseMarkdown('```ts\nconst x = 1;\nconst y = 2;\n```\n\n> 引用 **重点**\n> 续行\n\nSetext 标题\n---\n\n~~~python\nprint(1)\n~~~\n\n```bash\nunclosed_cmd --flag') as any[];
  const codes = blocks.filter((b) => b.type === 'code');
  assert.equal(codes.length, 3);
  assert.equal(codes[0].lang, 'ts');
  assert.equal(codes[0].text, 'const x = 1;\nconst y = 2;');
  assert.equal(codes[1].lang, 'python');
  assert.equal(codes[2].lang, 'bash');
  assert.equal(codes[2].text, 'unclosed_cmd --flag');
  const bq = blocks.find((b) => b.type === 'blockquote');
  assert.ok(bq && findInline(bq.children.flatMap((c: any) => c.children ?? []), 'strong').length >= 1);
  assert.ok(blocks.some((b) => b.type === 'heading' && b.level === 2 && inlineText(b.children) === 'Setext 标题'));
});

test('markdown-ast parses GFM tables with alignment, escaped pipes, cell normalization and inline code', () => {
  const m = loadMd();
  const md = '| 名称 | 数值 | 说明 |\n| :--- | :---: | ---: |\n| **A** | `10` | 正常 |\n| B\\|pipe | 20 |\n| C | 30 | x | y |';
  const blocks = m.parseMarkdown(md) as any[];
  const tbl = blocks.find((b) => b.type === 'table');
  assert.ok(tbl, 'table block must be parsed');
  assert.deepEqual(Array.from(tbl.align), ['left', 'center', 'right']);
  assert.equal(tbl.header.length, 3);
  assert.equal(tbl.rows.length, 3);
  assert.ok(tbl.rows.every((r: any[]) => r.length === 3));
  assert.equal(inlineText(tbl.rows[0][0]), 'A');
  assert.ok(findInline(tbl.rows[0][0], 'strong').length === 1 || findInline(tbl.header[0], 'text').length >= 0);
  // row[0] is bold A — check inline structure directly
  assert.equal(tbl.rows[0][0][0].type, 'strong');
  assert.equal(inlineText(tbl.rows[1][0]), 'B|pipe');

  const nonTbl = m.parseMarkdown('foo | bar\nbaz | qux') as any[];
  assert.ok(!nonTbl.some((b) => b.type === 'table'), 'pipe lines without delimiter row are not tables');
});

test('markdown-ast enforces URL safety for links/images and strips punctuation from bare URLs', () => {
  const m = loadMd();
  const safe = m.isSafeMarkdownUrl;
  assert.equal(typeof safe, 'function');
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', '  javascript:alert(1)', 'data:text/html,<script>x</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', 'blob:https://x/1', '//evil.com/x', 'data:image/svg+xml;base64,PHN2Zz4=']) {
    assert.equal(safe(bad, 'link'), false, `link must reject ${bad}`);
    assert.equal(safe(bad, 'image'), false, `image must reject ${bad}`);
  }
  assert.equal(safe('https://example.com/a', 'link'), true);
  assert.equal(safe('http://example.com/a', 'link'), true);
  assert.equal(safe('mailto:a@b.com', 'link'), true);
  assert.equal(safe('/api/artifacts/1?download=1', 'link'), true);
  assert.equal(safe('https://example.com/a.png', 'image'), true);
  assert.equal(safe('data:image/png;base64,AAAA', 'image'), false);

  const blocks = m.parseMarkdown('[好](https://example.com) [坏](javascript:alert(1)) ![图](https://x.com/a.png) ![坏图](data:image/png;base64,AAAA) 来源：https://pypi.org/project/foo/，参考 (https://example.com/a(b))') as any[];
  const p = blocks[0];
  const links = findInline(p.children, 'link');
  const hrefs = links.map((l) => l.href);
  assert.ok(hrefs.includes('https://example.com'));
  assert.ok(!hrefs.some((h: string) => h.startsWith('javascript:')));
  assert.ok(hrefs.includes('https://pypi.org/project/foo/'));
  assert.ok(hrefs.includes('https://example.com/a(b)'));
  const imgs = findInline(p.children, 'image');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].src, 'https://x.com/a.png');
});

test('markdown-ast tolerates malformed markdown and preserves plain text without loss', () => {
  const m = loadMd();
  for (const bad of ['**unclosed bold', '`unclosed code', '[unclosed](http://x.com', '```\ncode without close', '||||\nnot delimiter']) {
    const b = m.parseMarkdown(bad);
    assert.ok(Array.isArray(b) && b.length >= 1, `must parse to non-empty blocks: ${bad}`);
  }
  const plain = m.parseMarkdown('普通中文文本 with words and 123 符号 % & *单独星号') as any[];
  assert.equal(inlineText(plain[0].children).replace(/\n/g, ''), '普通中文文本 with words and 123 符号 % & *单独星号');
});

test('code-highlight returns exact concatenation tokens for all languages and highlights TS/bash/python/diff tokens', () => {
  const h = loadPure('web/src/lib/code-highlight.ts');
  assert.ok(h, 'web/src/lib/code-highlight.ts must exist');
  const samples: Record<string, string> = {
    ts: 'import { x } from "m";\n// 注释\nexport function foo(a: number) { const s = `tpl ${a}`; return a * 42; }\n',
    js: 'const ok = true; const no = null; /* multi\nline */ let s = \'str\';',
    python: 'def greet(name):\n    # 注释\n    s = """多行\n字符串"""\n    return name\n',
    bash: '#!/bin/bash\n# comment\nif [ -f "$HOME/a.txt" ]; then\n  echo "$HOME" && ls\nfi\n',
    json: '{"name": "kdk", "count": 3, "ok": true, "nothing": null, "arr": [1.5, -2]}',
    yaml: 'name: kdk\nenabled: true\ncount: 5\nlist:\n  - item # comment\n',
    sql: "SELECT id, name FROM users WHERE age >= 18 AND active = TRUE; -- comment\n",
    go: 'package main\nfunc main() {\n  x := 10 // comment\n  _ = x\n}\n',
    rust: 'fn main() {\n  let x: i32 = 5; // comment\n}\n',
    java: 'public class A { int x = 1; // c\n}\n',
    cpp: '#include <stdio.h>\nint main() { return 0; }\n',
    css: '.a { color: #fff; content: "x"; } /* c */',
    html: '<!-- c --><div class="box" id="a">hi</div>',
    diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old line\n+new line\n ctx\n',
    text: 'plain text\nsecond line',
  };
  for (const [lang, code] of Object.entries(samples)) {
    const toks: any[] = h.highlightCode(code as string, lang);
    assert.ok(Array.isArray(toks) && toks.length > 0, `${lang} must return tokens`);
    const joined: string = toks.map((t: any) => t.text).join('');
    assert.equal(joined, code, `${lang} token concatenation must equal exact input code`);
  }

  const tsToks = h.highlightCode(samples['ts']!, 'typescript');
  const kindsFor = (txt: string) => tsToks.filter((t: any) => t.text.includes(txt)).map((t: any) => t.kind);
  assert.ok(tsToks.some((t: any) => t.kind === 'kw' && t.text === 'const'));
  assert.ok(tsToks.some((t: any) => t.kind === 'str' && t.text === '"m"'));
  assert.ok(tsToks.some((t: any) => t.kind === 'com' && t.text.includes('注释')));
  assert.ok(tsToks.some((t: any) => t.kind === 'num' && t.text === '42'));
  void kindsFor;

  const shToks = h.highlightCode(samples['bash']!, 'sh');
  assert.ok(shToks.some((t: any) => t.kind === 'com' && t.text.includes('comment')));
  assert.ok(shToks.some((t: any) => t.text.includes('$HOME') && t.kind));

  const pyToks = h.highlightCode('x = """hello\nworld"""', 'py');
  assert.ok(pyToks.some((t: any) => t.kind === 'str' && t.text === '"""hello\nworld"""'));

  const diffToks = h.highlightCode(samples['diff']!, 'diff');
  assert.ok(diffToks.some((t: any) => t.kind === 'add' && t.text.startsWith('+new line')));
  assert.ok(diffToks.some((t: any) => t.kind === 'del' && t.text.startsWith('-old line')));
  assert.ok(diffToks.some((t: any) => t.kind === 'hunk' && t.text.startsWith('@@')));
});
