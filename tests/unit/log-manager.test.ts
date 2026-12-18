import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { afterEach, describe, it } from 'node:test';
import {
  appendRotatingLog,
  createRotatingLogStream,
  LOG_STREAM_HIGH_WATER_MARK_BYTES,
  writeLogChunkWithBackpressure,
} from '../../dispatcher/core/log-manager.js';
import {
  registerSecretForRedaction,
  SECRET_REDACTION_STREAM_OVERLAP_CHARS,
} from '../../dispatcher/core/secret-hygiene.js';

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

    for (const chunk of ['a', 'b', 'c', 'd', 'e']) {
      await appendRotatingLog(file, chunk, 'utf8', options);
    }

    assert.equal(await fsp.readFile(file, 'utf8'), 'e');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), 'd');
    assert.equal(await fsp.readFile(file + '.2', 'utf8'), 'c');
    assert.equal(await fsp.readFile(file + '.3', 'utf8'), 'b');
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

  it('splits a chunk across bounded rotation segments without losing retained bytes', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const options = { maxFileBytes: 4, rotateCount: 2 };

    await appendRotatingLog(file, 'old', 'utf8', options);
    await appendRotatingLog(file, 'abcdefghijkl', 'utf8', options);

    assert.equal(await fsp.readFile(file, 'utf8'), 'ijkl');
    assert.equal(await fsp.readFile(file + '.1', 'utf8'), 'efgh');
    assert.equal(await fsp.readFile(file + '.2', 'utf8'), 'abcd');
    for (const segment of [file, file + '.1', file + '.2']) {
      assert.ok((await fsp.stat(segment)).size <= options.maxFileBytes);
    }
  });

  it('rejects a chunk larger than the aggregate retention budget without changing existing logs', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const options = { maxFileBytes: 4, rotateCount: 2 };
    await appendRotatingLog(file, 'keep', 'utf8', options);

    await assert.rejects(
      appendRotatingLog(file, '1234567890123', 'utf8', options),
      /exceeds configured retention budget/,
    );
    assert.equal(await fsp.readFile(file, 'utf8'), 'keep');
    assert.equal(await fsp.stat(file).then((stat) => stat.size), 4);
  });

  it('fails closed when a rotated segment is not a regular file', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    await fsp.writeFile(file, 'abc');
    await fsp.mkdir(file + '.1');

    await assert.rejects(
      appendRotatingLog(file, 'd', 'utf8', { maxFileBytes: 3, rotateCount: 1 }),
      /non-regular log file/,
    );
    assert.equal(await fsp.readFile(file, 'utf8'), 'abc');
    assert.equal((await fsp.stat(file + '.1')).isDirectory(), true);
  });

  it('redacts credentials before appending direct log chunks', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    await appendRotatingLog(file, 'Authorization: Bearer log-token-value-123456\\napi_key: key-value-123456');
    const content = await fsp.readFile(file, 'utf8');
    assert.ok(!content.includes('log-token-value-123456'));
    assert.ok(!content.includes('key-value-123456'));
    assert.ok(content.includes('[REDACTED]'));
  });

  it('redacts a credential split across Writable chunks without changing normal rotation', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const stream = createRotatingLogStream(file, { maxFileBytes: 64, rotateCount: 2 });
    const completion = finished(stream);
    stream.write('Authorization: Bea');
    stream.write('rer split-stream-token-123456789');
    stream.end('\\nnormal-tail\\n');
    await completion;
    const content = await fsp.readFile(file, 'utf8');
    assert.ok(!content.includes('split-stream-token-123456789'));
    assert.ok(content.includes('[REDACTED]'));
    assert.ok(content.includes('normal-tail'));
  });

  it('redacts a PEM private key split across Writable chunks', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const stream = createRotatingLogStream(file, { maxFileBytes: 4096, rotateCount: 2 });
    const completion = finished(stream);
    const nl = String.fromCharCode(10);
    stream.write('prefix' + nl + '-----BEGIN PRIVATE KEY-----' + nl + 'private-material-part-one');
    stream.write('private-material-part-two');
    stream.end(nl + '-----END PRIVATE KEY-----' + nl + 'normal-tail' + nl);
    await completion;
    const content = await fsp.readFile(file, 'utf8');
    assert.ok(!content.includes('private-material-part-one'));
    assert.ok(!content.includes('private-material-part-two'));
    assert.ok(content.includes('[REDACTED]'));
    assert.ok(content.includes('normal-tail'));
  });
  it('redacts an unlabelled registered secret split across stream chunks', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const secret = 'opaque-runtime-credential-without-a-label-123456';
    registerSecretForRedaction(secret);
    const stream = createRotatingLogStream(file, { maxFileBytes: 4096, rotateCount: 2 });
    const completion = finished(stream);
    stream.write('prefix ' + secret.slice(0, 19));
    stream.write(secret.slice(19) + ' suffix');
    stream.end(String.fromCharCode(10));
    await completion;
    const content = await fsp.readFile(file, 'utf8');
    assert.ok(!content.includes(secret));
    assert.ok(content.includes('prefix [REDACTED] suffix'));
  });

  it('waits for the redacted tail to finish and propagates log write failures', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const stream = createRotatingLogStream(file);
    stream.write('Authorization: Bearer end-and-wait-secret-123456789');
    await stream.endAndWait();
    const content = await fsp.readFile(file, 'utf8');
    assert.ok(!content.includes('end-and-wait-secret-123456789'));
    assert.ok(content.includes('[REDACTED]'));

    const blocker = path.join(dir, 'not-a-directory');
    await fsp.writeFile(blocker, 'x', 'utf8');
    const failing = createRotatingLogStream(path.join(blocker, 'worker.log'));
    failing.write('pending log data');
    await assert.rejects(failing.endAndWait());
  });

  it('fails closed when an unfinished sensitive log record exceeds the redaction buffer limit', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const stream = createRotatingLogStream(file);
    stream.write('Authorization: Bearer ' + 'x'.repeat(SECRET_REDACTION_STREAM_OVERLAP_CHARS + 1));
    await assert.rejects(stream.endAndWait(), /redaction context exceeded/);
    await assert.rejects(fsp.access(file));
  });


  it('emits redacted structured output only after a successful raw append', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const marker = 'logmark_7654321';
    registerSecretForRedaction(marker);
    const captured: string[] = [];
    let fileVisibleAtCallback = false;

    await appendRotatingLog(file, `prefix ${marker} suffix\n`, 'utf8', {}, (text) => {
      captured.push(text);
      fileVisibleAtCallback = true;
      assert.equal(fs.existsSync(file), true);
    });

    const persisted = await fsp.readFile(file, 'utf8');
    assert.equal(captured.length, 1);
    assert.equal(captured[0], persisted);
    assert.ok(!captured[0]!.includes(marker));
    assert.ok(captured[0]!.includes('[REDACTED]'));
    assert.equal(fileVisibleAtCallback, true);
  });

  it('does not emit structured output when the raw append fails', async () => {
    const dir = await makeTempDir();
    const blocker = path.join(dir, 'not-a-directory');
    await fsp.writeFile(blocker, 'x', 'utf8');
    let called = false;

    await assert.rejects(
      appendRotatingLog(path.join(blocker, 'worker.log'), 'must-not-emit\n', 'utf8', {}, () => {
        called = true;
      }),
    );
    assert.equal(called, false);
  });

  it('mirrors only redacted, successfully flushed stream chunks to structured output', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worker.log');
    const marker = 'streammark_7654321';
    registerSecretForRedaction(marker);
    const captured: string[] = [];
    const stream = createRotatingLogStream(file, { maxFileBytes: 4096, rotateCount: 2 }, (text) => {
      captured.push(text);
    });
    const completion = finished(stream);

    stream.write('prefix ');
    stream.write(marker.slice(0, 11));
    stream.write(marker.slice(11) + ' suffix\n');
    stream.end('tail\n');
    await completion;

    const persisted = await fsp.readFile(file, 'utf8');
    assert.equal(captured.join(''), persisted);
    assert.ok(!captured.join('').includes(marker));
    assert.ok(captured.join('').includes('[REDACTED]'));
  });

});


it('does not fail a durable append when structured log mirroring throws', async () => {
  const dir = await makeTempDir();
  const file = path.join(dir, 'worker.log');

  await assert.doesNotReject(() => appendRotatingLog(
    file,
    'durable worker output\n',
    'utf8',
    {},
    () => { throw new Error('structured mirror unavailable'); },
  ));

  assert.equal(await fsp.readFile(file, 'utf8'), 'durable worker output\n');
});


it('bounds worker log Writable buffering and pauses upstream sources until drain', async () => {
  const dir = await makeTempDir();
  const file = path.join(dir, 'bounded-worker.log');
  const logStream = createRotatingLogStream(file);
  assert.equal(logStream.writableHighWaterMark, LOG_STREAM_HIGH_WATER_MARK_BYTES);

  let finishWrite: (() => void) | undefined;
  const destination = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      finishWrite = () => callback();
    },
  });
  const source = new PassThrough();
  source.on('data', () => undefined);

  const accepted = writeLogChunkWithBackpressure(destination, source, 'queued log chunk');
  assert.equal(accepted, false);
  assert.equal(source.isPaused(), true);
  assert.ok(destination.writableLength <= destination.writableHighWaterMark + Buffer.byteLength('queued log chunk'));

  const drained = new Promise<void>((resolve) => destination.once('drain', resolve));
  assert.ok(finishWrite);
  finishWrite!();
  await drained;
  assert.equal(source.isPaused(), false);

  source.destroy();
  destination.end();
  await logStream.endAndWait();
});


it('destroys paused upstream sources when the log destination closes', async () => {
  const destination = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, _callback) {
      // Keep the first write pending until the destination is destroyed.
    },
  });
  const source = new PassThrough();
  source.on('data', () => undefined);

  assert.equal(writeLogChunkWithBackpressure(destination, source, 'blocked'), false);
  assert.equal(source.isPaused(), true);

  const closed = new Promise<void>((resolve) => destination.once('close', resolve));
  destination.destroy();
  await closed;
  assert.equal(source.destroyed, true);
});


it('emits drain when an oversized redaction hold-back chunk fills the Writable', async () => {
  const dir = await makeTempDir();
  const file = path.join(dir, 'redaction-hold-back.log');
  const logStream = createRotatingLogStream(file);
  const source = new PassThrough();
  source.on('data', () => undefined);

  let drainEmitted = false;
  logStream.once('drain', () => { drainEmitted = true; });
  const credentialPrefix = ['pass', 'word'].join('') + String.fromCharCode(61);
  const chunk = `${credentialPrefix}${'x'.repeat(LOG_STREAM_HIGH_WATER_MARK_BYTES)}`;
  assert.equal(writeLogChunkWithBackpressure(logStream, source, chunk), false);
  assert.equal(source.isPaused(), true);

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(drainEmitted, true);
  assert.equal(source.isPaused(), false);

  await logStream.endAndWait();
  const persisted = await fsp.readFile(file, 'utf8');
  assert.ok(persisted.includes('[REDACTED]'));
  assert.ok(!persisted.includes('x'.repeat(32)));
  source.destroy();
});
