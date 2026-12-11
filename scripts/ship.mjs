#!/usr/bin/env node
/**
 * Automated safe commit + push helper:
 *   npm run ship -- "feat: your commit message"
 *   npm run ship -- --no-push "chore: local commit only"
 *
 * Runs typecheck -> test -> npm pack --dry-run -> git add -A -> git commit -> git push.
 */
import { execFileSync } from 'node:child_process';

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

const rawArgs = process.argv.slice(2);
let noPush = false;
const messageParts = [];

for (const arg of rawArgs) {
  if (arg === '--no-push') {
    noPush = true;
  } else {
    messageParts.push(arg);
  }
}

const message = messageParts.join(' ').trim();
if (!message) {
  console.error('Usage: npm run ship -- [--no-push] "<commit message>"');
  process.exit(1);
}

const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
if (!status) {
  console.log('Working tree is clean; nothing to commit.');
  process.exit(0);
}

run('npm', ['run', 'typecheck']);
run('npm', ['test']);
run('npm', ['pack', '--dry-run']);
run('git', ['add', '-A']);
run('git', ['commit', '-m', message]);

if (!noPush) {
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  run('git', ['push', 'origin', branch]);
}

console.log('\n[kestreldock ship] Done!');
