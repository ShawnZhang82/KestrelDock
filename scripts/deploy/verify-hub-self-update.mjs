#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runHubSelfUpdateVerification } from '../../dist/dispatcher/core/hub-self-update-verifier.js';

async function main() {
  const idx = process.argv.indexOf('--spec');
  const specPath = idx >= 0 ? process.argv[idx + 1] : null;
  if (!specPath) throw new Error('Usage: node verify-hub-self-update.mjs --spec <spec.json>');
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const result = await runHubSelfUpdateVerification(spec);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((err) => {
    console.error(err?.message ?? String(err));
    process.exitCode = 1;
  });
}
