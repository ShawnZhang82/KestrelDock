import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('dashboard brand mark renders the README kestrel icon asset instead of a placeholder letter K', () => {
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/App.tsx'), 'utf8');
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  const iconSvg = fs.readFileSync(path.resolve(process.cwd(), 'assets/kestreldock-icon.svg'), 'utf8');
  const readme = fs.readFileSync(path.resolve(process.cwd(), 'README.md'), 'utf8');

  assert.ok(readme.includes('assets/kestreldock-icon.svg'), 'README logo reference exists');
  assert.ok(iconSvg.includes('viewBox="0 0 64 64"'), 'icon svg has expected viewBox');
  assert.ok(appSrc.includes("import kestreldockIconUrl from '../../assets/kestreldock-icon.svg'"), 'App imports the README icon asset');
  assert.ok(!/<div class="brand-mark"[^>]*>\s*K\s*<\/div>/.test(appSrc), 'brand mark must not be the placeholder letter K');
  assert.ok(/class="brand-logo-img"[^>]*src=\{kestreldockIconUrl\}/.test(appSrc), 'brand mark renders the imported icon img');

  const imgRule = css.match(/\.brand-logo-img\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/inline-size\s*:\s*28px/.test(imgRule) && /block-size\s*:\s*28px/.test(imgRule), 'brand logo image sized to 28x28');
});
