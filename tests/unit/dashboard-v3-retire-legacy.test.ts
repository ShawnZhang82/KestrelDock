import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function walkFiles(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, ext, out);
    else if (entry.isFile() && ext.test(entry.name)) out.push(full);
  }
  return out;
}

test('P4B legacy v2 UI modules are deleted and server has no legacy shell dependency', () => {
  assert.equal(fs.existsSync('dispatcher/web/ui.ts'), false, 'dispatcher/web/ui.ts must be deleted');
  assert.equal(fs.existsSync('dispatcher/web/ui'), false, 'dispatcher/web/ui/ directory must be deleted');

  const serverSrc = fs.readFileSync('dispatcher/web/server.ts', 'utf8');
  assert.ok(!serverSrc.includes('./ui.js'), 'server.ts must not import ./ui.js');
  assert.ok(!serverSrc.includes('renderDashboardHtml'), 'server.ts must not reference renderDashboardHtml');

  const staticSrc = fs.readFileSync('dispatcher/web/static-assets.ts', 'utf8');
  assert.ok(staticSrc.includes('export const KESTRELDOCK_FAVICON_SVG'), 'static-assets.ts must export KESTRELDOCK_FAVICON_SVG');

  for (const file of walkFiles('dispatcher', /\.ts$/)) {
    if (file.includes(`${path.sep}web${path.sep}ui${path.sep}`) || file.endsWith(`web${path.sep}ui.ts`)) continue;
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!src.includes('web/ui/') && !src.includes('web/ui.js') && !src.includes("from './ui.js'"), `${file} must not import legacy dashboard ui modules`);
  }
});
