#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const runTestsPath = fileURLToPath(new URL('./run-tests.mjs', import.meta.url));
const result = spawnSync(process.execPath, [runTestsPath, '--security'], {
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error(`Failed to start security regression tests: ${result.error.message}`);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
