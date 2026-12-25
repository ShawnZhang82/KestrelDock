import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const INSTALLER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../install.sh');

function runOfflineInstall(t, { appleDouble = false, danglingShims = false } = {}) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bootstrap-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

  const source = path.join(fixture, 'source');
  const cli = path.join(source, 'package', 'dist', 'dispatcher', 'cli', 'index.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify({ name: 'kestreldock', version: '9.9.9' }));
  fs.writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("v9.9.9");\n');

  const members = ['package'];
  if (appleDouble) {
    fs.mkdirSync(path.join(source, '._package'), { recursive: true });
    fs.writeFileSync(path.join(source, '._package', 'metadata'), 'AppleDouble');
    members.push('._package');
  }
  const artifact = path.join(fixture, 'kestreldock-v9.9.9-universal.tar.gz');
  const tar = spawnSync('tar', ['-czf', artifact, '-C', source, ...members], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  fs.writeFileSync(path.join(fixture, 'SHA256SUMS.txt'), `${sha256}  ${path.basename(artifact)}\n`);

  let env = process.env;
  if (appleDouble) {
    const wrapperDir = path.join(fixture, 'tar-wrapper');
    fs.mkdirSync(wrapperDir);
    const tarWrapper = path.join(wrapperDir, 'tar');
    fs.writeFileSync(tarWrapper, `#!/bin/sh
/usr/bin/tar "$@" || exit $?
if [ "$1" = "-xzf" ]; then
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "-C" ]; then
      shift
      mkdir -p "$1/._package"
      exit 0
    fi
    shift
  done
fi
`);
    fs.chmodSync(tarWrapper, 0o755);
    env = { ...process.env, PATH: `${wrapperDir}:${process.env.PATH}` };
  }

  const installRoot = path.join(fixture, 'root');
  const binDir = path.join(fixture, 'bin');
  if (danglingShims) {
    fs.mkdirSync(binDir, { recursive: true });
    const missing = path.join(fixture, 'missing', 'cli.js');
    fs.symlinkSync(missing, path.join(binDir, 'kdk'));
    fs.symlinkSync(missing, path.join(binDir, 'kestreldock'));
  }
  const result = spawnSync('bash', [
    INSTALLER,
    '--from-dir', fixture,
    '--version', 'v9.9.9',
    '--install-root', installRoot,
    '--bin-dir', binDir,
    '--no-auto-node',
  ], { encoding: 'utf8', env });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(installRoot, 'active-release.json'), 'utf8')).active, 'v9.9.9');
  assert.ok(fs.existsSync(path.join(installRoot, 'releases', 'v9.9.9', 'dist', 'dispatcher', 'cli', 'index.js')));
  return { binDir };
}

test('offline managed install accepts a package beside an AppleDouble directory', (t) => {
  runOfflineInstall(t, { appleDouble: true });
});

test('offline managed install replaces dangling CLI symlinks', (t) => {
  const { binDir } = runOfflineInstall(t, { danglingShims: true });
  assert.equal(fs.lstatSync(path.join(binDir, 'kdk')).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(path.join(binDir, 'kestreldock')).isSymbolicLink(), false);
});
