import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('standard .field-input and .field-select share exact 36px height and 20px line-height', () => {
  const css = read('web/src/styles/shell.css');
  const unified = /\.field-input,\s*\.field-select,\s*select\.field-input\s*\{([^}]+)\}/.exec(css);
  assert.ok(unified, 'expected unified .field-input + .field-select height rule in shell.css');
  assert.match(unified[1]!, /block-size:\s*36px/);
  assert.match(unified[1]!, /line-height:\s*20px/);
  assert.match(unified[1]!, /box-sizing:\s*border-box/);
});

test('compact toolbar controls use deterministic 34px height and pagination select avoids inline padding overrides', () => {
  const css = read('web/src/styles/shell.css');
  const compact = /\.compact-select\s*\{[^}]*block-size:\s*34px[^}]*\}/.exec(css);
  assert.ok(compact, 'expected .compact-select fixed block-size: 34px rule');
  const sm = /\.field-select-sm\s*\{([^}]+)\}/.exec(css);
  assert.ok(sm && /block-size:\s*34px/.test(sm[1]!));

  const pagination = read('web/src/components/PaginationBar.tsx');
  assert.ok(pagination.includes('class="field-select field-select-sm"'));
  assert.equal(pagination.includes('padding: \'2px 6px\''), false);
});

test('filter rows pairing selects with .field-input use standard field-select rather than compact-select', () => {
  for (const rel of [
    'web/src/features/workflows/WorkflowsWorkbench.tsx',
    'web/src/features/workflows/WorkflowFleetPanel.tsx',
    'web/src/features/workflows/WorkflowStudio.tsx',
    'web/src/features/agents/MemoryPanel.tsx',
  ]) {
    const src = read(rel);
    assert.equal(src.includes('class="compact-select"'), false, `${rel} filter row should use field-select`);
  }
});
