import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { afterEach, describe, it } from 'node:test';
import {
  appendRotatingLog,
  createRotatingLogStream,
} from '../../dispatcher/core/log-manager.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-log-manager-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('Rotating log manager', () => {
  it('rotates before an append would exceed the configured size', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');

    await appendRotatingLog(file, '12345', 'utf8', { maxFileBytes: 5, rotateCount: 3 });
    await appendRotatingLog(file, '6', 'utf8', { maxFileBytes: 5, rotateCount: 3 });

    assert.equal(await fsp.readFile(file, 'utf8'), '6');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), '12345');
  });

  it('keeps no more than the configured number of historical files', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const options = { maxFileBytes: 1, rotateCount: 3 };

    for (const chunk of ['aa', 'bb', 'cc', 'dd', 'ee']) {
      await appendRotatingLog(file, chunk, 'utf8', options);
    }

    assert.equal(await fsp.readFile(file, 'utf8'), 'ee');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), 'dd');
    assert.equal(await fsp.readFile(file + '.2', 'utf8'), 'cc');
    assert.equal(await fsp.readFile(file + '.3', 'utf8'), 'bb');
    await assert.rejects(fsp.stat(file + '.4'), { code: 'ENOENT' });
  });

  it('serializes concurrent appends without dropping lines', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const lines = Array.from({ length: 150 }, (_, index) => 'line-' + index + '\n');

    await Promise.all(lines.map((line) =>
      appendRotatingLog(file, line, 'utf8', { maxFileBytes: 1024 * 1024, rotateCount: 2 }),
    ));

    const actual = (await fsp.readFile(file, 'utf8')).trimEnd().split('\n');
    assert.equal(actual.length, lines.length);
    assert.deepEqual(new Set(actual), new Set(lines.map((line) => line.trimEnd())));
  });

  it('continues writing through a rotating Writable and flushes on end', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const stream = createRotatingLogStream(file, { maxFileBytes: 4, rotateCount: 2 });
    const completion = finished(stream);

    stream.write('1111');
    stream.write('2222');
    stream.end('3333');

    await completion;
    await stream.flush();

    assert.equal(await fsp.readFile(file, 'utf8'), '3333');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), '2222');
    assert.equal(await fsp.readFile(file + '.2', 'utf8'), '1111');
  });

  it('allows a single oversized chunk without splitting it', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const options = { maxFileBytes: 4, rotateCount: 2 };

    await appendRotatingLog(file, 'oversized-message', 'utf8', options);
    assert.equal(await fsp.readFile(file, 'utf8'), 'oversized-message');

    await appendRotatingLog(file, 'next', 'utf8', options);
    assert.equal(await fsp.readFile(file, 'utf8'), 'next');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), 'oversized-message');
  });
});
