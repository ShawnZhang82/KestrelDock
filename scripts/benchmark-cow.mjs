#!/usr/bin/env node
/**
 * Disposable APFS copy-on-write benchmark.
 *
 * All generated files live in an OS temporary directory which is removed in
 * finally. It never reads, writes, or deletes KestrelDock user data.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { performance } from 'node:perf_hooks';

if (process.platform !== 'darwin') {
  console.error('This benchmark currently targets macOS APFS clonefile via /bin/cp -c.');
  process.exit(1);
}

const rounds = Number(process.env.KDK_COW_BENCH_ROUNDS ?? '3');
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) {
  throw new Error('KDK_COW_BENCH_ROUNDS must be an integer between 1 and 20');
}
const sizes = [
  { label: '64 KiB', bytes: 64 * 1024 },
  { label: '1 MiB', bytes: 1024 * 1024 },
  { label: '2 MiB', bytes: 2 * 1024 * 1024 },
  { label: '4 MiB', bytes: 4 * 1024 * 1024 },
  { label: '8 MiB', bytes: 8 * 1024 * 1024 },
  { label: '16 MiB', bytes: 16 * 1024 * 1024 },
  { label: '64 MiB', bytes: 64 * 1024 * 1024 },
];

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

async function sha256(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-cow-benchmark-'));
try {
  const results = [];
  for (const size of sizes) {
    const sourcePath = path.join(temporaryRoot, 'source-' + size.bytes + '.bin');
    await fs.writeFile(sourcePath, crypto.randomBytes(size.bytes));
    const sourceHash = await sha256(sourcePath);
    const normalCopyTimes = [];
    const cloneTimes = [];
    let normalBlocks512 = null;
    let cloneBlocks512 = null;
    let cloneHasDistinctInode = false;
    let sourcePathForIsolation = '';

    for (let round = 0; round < rounds; round += 1) {
      const normalPath = path.join(temporaryRoot, 'normal-' + size.bytes + '-' + round + '.bin');
      let started = performance.now();
      fsSync.copyFileSync(sourcePath, normalPath);
      normalCopyTimes.push(performance.now() - started);
      normalBlocks512 = fsSync.statSync(normalPath).blocks ?? null;

      const clonePath = path.join(temporaryRoot, 'clone-' + size.bytes + '-' + round + '.bin');
      started = performance.now();
      execFileSync('/bin/cp', ['-c', sourcePath, clonePath], { stdio: 'ignore' });
      cloneTimes.push(performance.now() - started);
      const sourceStat = fsSync.statSync(sourcePath);
      const cloneStat = fsSync.statSync(clonePath);
      cloneHasDistinctInode = sourceStat.ino !== cloneStat.ino;
      cloneBlocks512 = cloneStat.blocks ?? null;
      sourcePathForIsolation = clonePath;
    }

    const cloneHashBeforeWrite = await sha256(sourcePathForIsolation);
    const handle = await fs.open(sourcePathForIsolation, 'r+');
    try {
      await handle.write(Buffer.from([0x7f]), 0, 1, 0);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const writeIsolationVerified = (await sha256(sourcePath)) === sourceHash
      && cloneHashBeforeWrite === sourceHash;

    const normalMedianMs = median(normalCopyTimes);
    const cloneMedianMs = median(cloneTimes);
    results.push({
      size: size.label,
      sizeBytes: size.bytes,
      rounds,
      normalCopyMedianMs: Number(normalMedianMs.toFixed(3)),
      cloneMedianMs: Number(cloneMedianMs.toFixed(3)),
      speedup: Number((normalMedianMs / cloneMedianMs).toFixed(2)),
      sourceBlocks512: fsSync.statSync(sourcePath).blocks ?? null,
      normalCopyBlocks512: normalBlocks512,
      cloneBlocks512: cloneBlocks512,
      cloneHasDistinctInode,
      writeIsolationVerified,
    });
  }

  console.log(JSON.stringify({
    platform: process.platform,
    filesystem: 'filesystem containing OS temporary directory (validate APFS on target host)',
    rounds,
    results,
    caveat: 'st_blocks/blocks values are filesystem-reported allocation metadata, not a direct measurement of APFS container physical space saved.',
  }, null, 2));
} finally {
  await fs.rm(temporaryRoot, { recursive: true, force: true });
}
