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

test('P4B v3 frontend has zero /legacy links, legacy i18n keys, and Settings exposes current tabs without legacy projects', () => {
  const forbidden = ['/legacy', 'legacyLink', 'phasePreviewNote', 'openLegacyWorkbench'];
  for (const file of walkFiles('web/src', /\.(ts|tsx)$/)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const token of forbidden) {
      assert.ok(!src.includes(token), `${file} must not contain ${token}`);
    }
  }

  const settingsSrc = fs.readFileSync('web/src/features/settings/SettingsWorkbench.tsx', 'utf8');
  assert.ok(settingsSrc.includes("export type SettingsTab = 'models' | 'mcp' | 'routing' | 'workers' | 'roles';"), 'SettingsTab must expose current tabs and exclude legacy projects');
  assert.ok(!settingsSrc.includes("['projects',"), 'Settings must not render legacy projects tab entry');
  assert.ok(!settingsSrc.includes('projects: ProjectSummary[]'), 'SettingsWorkbench props must not require legacy projects prop');

  const i18nSrc = fs.readFileSync('web/src/lib/i18n.ts', 'utf8');
  assert.ok(i18nSrc.includes("wbFleet: '节点与运维'"), 'zh wbFleet label must match spec 节点与运维');

  const appSrc = fs.readFileSync('web/src/App.tsx', 'utf8');
  const swTag = appSrc.slice(appSrc.indexOf('<SettingsWorkbench'), appSrc.indexOf('/>', appSrc.indexOf('<SettingsWorkbench')));
  assert.ok(!swTag.includes('projects={projects}'), 'App must not pass legacy projects prop to SettingsWorkbench');
});

test('P4B v3 renders without raw innerHTML and security allowlist has all compiled test files', () => {
  for (const file of walkFiles('web/src', /\.(ts|tsx)$/)) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!src.includes('dangerouslySetInnerHTML'), `${file} must not use dangerouslySetInnerHTML`);
    assert.ok(!/\.innerHTML\s*=/.test(src), `${file} must not assign innerHTML directly`);
  }

  const runnerSrc = fs.readFileSync('scripts/run-tests.mjs', 'utf8');
  const block = runnerSrc.slice(runnerSrc.indexOf('export const SECURITY_TEST_FILES = Object.freeze(['), runnerSrc.indexOf(']);'));
  assert.ok(!block.includes('web-ui-modularization'), 'security allowlist must not reference removed web-ui-modularization test');
  const entries = [...block.matchAll(/'([^']+\.test\.js)'/g)].map((m) => m[1]!);
  assert.ok(entries.includes('unit/dashboard-v3-retire-legacy.test.js'), 'retire-legacy test must be security-allowlisted');
  for (const rel of entries) {
    assert.ok(fs.existsSync(path.join('dist/tests', rel)), `Security allowlist compiled file missing: dist/tests/${rel}`);
  }
});
