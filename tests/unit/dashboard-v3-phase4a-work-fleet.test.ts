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

test('normalizeOpenIncidentSummaries unwraps {items:[{id, incident}]} and flat legacy incidents', () => {
  const { normalizeOpenIncidentSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const items = normalizeOpenIncidentSummaries({
    items: [{
      id: 7,
      incident: {
        id: 7, titleCode: 'disk_full', category: 'system', severity: 'critical', status: 'open',
        nodeId: 'n1', occurrenceCount: 3, lastSeenAt: '2026-12-27T00:00:00Z', resource: { kind: 'disk', id: '/' },
      },
    }],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'disk_full');
  assert.equal(items[0].id, 7);
  assert.equal(items[0].updatedAt, '2026-12-27T00:00:00Z');
  assert.equal(items[0].nodeId, 'n1');
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeOpenIncidentSummaries({}))), []);
  const legacy = normalizeOpenIncidentSummaries({ incidents: [{ id: 2, category: 'node', severity: 'warning', status: 'open' }] });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].id, 2);
});

test('normalizeReleaseCheckPayload unwraps {release} envelope and passes through flat object', () => {
  const { normalizeReleaseCheckPayload } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const unwrapped = normalizeReleaseCheckPayload({ release: { latest_tag: 'v0.12.0', update_available: true } });
  assert.equal(unwrapped.latest_tag, 'v0.12.0');
  assert.equal(unwrapped.update_available, true);
  const flat = normalizeReleaseCheckPayload({ latest_tag: 'v1.0.0' });
  assert.equal(flat.latest_tag, 'v1.0.0');
});
