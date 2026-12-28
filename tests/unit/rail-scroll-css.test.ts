import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('sidebar rail scrolls as one outer column and thread list has no inner scrollbar', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  const threadsRule = css.match(/\.rail-threads\s*\{([^}]+)\}/)?.[1] ?? '';
  const railRule = css.match(/\.kdk-rail\s*\{([^}]+)\}/)?.[1] ?? '';

  assert.ok(threadsRule.length > 0 && railRule.length > 0, 'both rail and thread list CSS rules must exist');
  assert.ok(!/overflow-y\s*:\s*(auto|scroll)/.test(threadsRule), '.rail-threads must NOT have its own vertical scrollbar');
  assert.ok(!/scrollbar-gutter\s*:/.test(threadsRule), '.rail-threads must not reserve permanent scrollbar gutter');
  assert.ok(/overflow-y\s*:\s*auto/.test(railRule), '.kdk-rail outer sidebar must handle vertical scrolling');

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/App.tsx'), 'utf8');
  assert.ok(!appSrc.includes('filteredThreads.slice(0,'), 'sidebar must render all filtered threads without arbitrary slice truncation');
});
