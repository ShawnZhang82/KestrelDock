#!/usr/bin/env node
/**
 * Automated version bump, tag, and push to trigger GitHub Release packaging:
 *   npm run release -- patch | minor | major | <x.y.z>
 *   npm run release -- --dry-run patch
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

function run(cmd, args) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit' });
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const bump = args.find((a) => !a.startsWith('-')) ?? 'patch';

const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
if (dirty) {
  console.error('Refusing to release with uncommitted changes. Commit or run `npm run ship` first.');
  process.exit(1);
}

run('npm', ['run', 'typecheck']);
run('npm', ['test']);

if (dryRun) {
  run('npm', ['pack', '--dry-run']);
  console.log(`\n[kestreldock release] Dry-run OK (would bump "${bump}" and push tag to origin).`);
  process.exit(0);
}

run('npm', ['version', bump, '-m', 'chore(release): v%s']);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const tag = `v${pkg.version}`;

const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
  encoding: 'utf8',
}).trim();
run('git', ['push', 'origin', branch, '--follow-tags']);

console.log(`\n[kestreldock release] Pushed ${tag}! GitHub Actions Release workflow will build & publish the package.`);
