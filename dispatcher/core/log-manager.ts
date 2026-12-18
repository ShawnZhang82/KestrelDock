import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  getRegisteredSecretPrefixStart,
  redactSensitiveText,
  SECRET_REDACTION_STREAM_OVERLAP_CHARS,
} from './secret-hygiene.js';

export interface LogRotationOptions {
  maxFileBytes?: number;
  rotateCount?: number;
}

export type LogStructuredOutputCallback = (redactedText: string) => void;

/** Maximum queued bytes accepted by one worker log Writable before backpressure. */
export const LOG_STREAM_HIGH_WATER_MARK_BYTES = 8 * 1024;

const pausedSourcesByWritable = new WeakMap<Writable, Set<Readable>>();

/**
 * Write one log chunk and pause its upstream Readable when the bounded Writable
 * buffer is full. All sources feeding the same destination resume together on
 * `drain`; a terminal stream error/close destroys paused sources so a child
 * process cannot remain blocked on a full pipe after its log sink has failed.
 */
export function writeLogChunkWithBackpressure(
  destination: Writable,
  source: Readable,
  chunk: string | Uint8Array,
): boolean {
  const canContinue = destination.write(chunk);
  if (canContinue) return true;

  let pausedSources = pausedSourcesByWritable.get(destination);
  if (!pausedSources) {
    pausedSources = new Set<Readable>();
    pausedSourcesByWritable.set(destination, pausedSources);

    const cleanup = () => {
      destination.off('drain', onDrain);
      destination.off('error', onTerminal);
      destination.off('close', onTerminal);
      if (pausedSourcesByWritable.get(destination) === pausedSources) {
        pausedSourcesByWritable.delete(destination);
      }
    };
    const onDrain = () => {
      const sources = [...pausedSources!];
      cleanup();
      for (const readable of sources) {
        if (!readable.destroyed) readable.resume();
      }
    };
    const onTerminal = () => {
      const sources = [...pausedSources!];
      cleanup();
      for (const readable of sources) {
        if (!readable.destroyed) readable.destroy();
      }
    };

    destination.once('drain', onDrain);
    destination.once('error', onTerminal);
    destination.once('close', onTerminal);
  }

  pausedSources.add(source);
  source.pause();
  return false;
}

let defaultMaxFileBytes = 5 * 1024 * 1024;
let defaultRotateCount = 3;
const pathTails = new Map<string, Promise<void>>();

export function configureDefaultLogRotation(options: LogRotationOptions): void {
  const normalized = normalizedOptions(options);
  defaultMaxFileBytes = normalized.maxFileBytes;
  defaultRotateCount = normalized.rotateCount;
}

function normalizedOptions(options: LogRotationOptions = {}) {
  const maxFileBytes = options.maxFileBytes ?? defaultMaxFileBytes;
  const rotateCount = options.rotateCount ?? defaultRotateCount;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new RangeError('maxFileBytes must be a positive safe integer');
  }
  if (!Number.isSafeInteger(rotateCount) || rotateCount < 0 || rotateCount > 32) {
    throw new RangeError('rotateCount must be an integer between 0 and 32');
  }
  return { maxFileBytes, rotateCount };
}

async function withPathLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const previous = pathTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  pathTails.set(key, tail);

  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (pathTails.get(key) === tail) pathTails.delete(key);
  }
}

async function assertRegularRotationFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Refusing to rotate non-regular log file: ' + filePath);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function rotateFiles(filePath: string, rotateCount: number): Promise<void> {
  // Preflight every segment before changing any path. This makes permission,
  // lock and path-type failures fail closed rather than deleting an older
  // segment before discovering that a later rename cannot proceed.
  await assertRegularRotationFile(filePath);
  for (let index = 1; index <= rotateCount; index += 1) {
    await assertRegularRotationFile(filePath + '.' + index);
  }

  if (rotateCount === 0) {
    await fs.truncate(filePath, 0);
    return;
  }

  await fs.unlink(filePath + '.' + rotateCount).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });

  for (let index = rotateCount; index >= 1; index -= 1) {
    const source = index === 1 ? filePath : filePath + '.' + (index - 1);
    const destination = filePath + '.' + index;
    await fs.rename(source, destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/**
 * Append a text or binary chunk to a rotating log file.
 * Operations for the same path are serialized so rotation cannot race an append.
 */
export async function appendRotatingLog(
  filePath: string,
  data: string | Buffer | Uint8Array,
  encoding: BufferEncoding = 'utf8',
  options: LogRotationOptions = {},
  onStructuredOutput?: LogStructuredOutputCallback,
): Promise<void> {
  const { maxFileBytes, rotateCount } = normalizedOptions(options);
  const rawChunk = Buffer.isBuffer(data)
    ? data
    : typeof data === 'string'
      ? Buffer.from(data, encoding)
      : Buffer.from(data);
  const redactedText = encoding === 'utf8'
    ? redactSensitiveText(rawChunk.toString('utf8'))
    : null;
  const chunk = redactedText !== null ? Buffer.from(redactedText, 'utf8') : rawChunk;
  const retainedBudgetBytes = Math.min(
    Number.MAX_SAFE_INTEGER,
    maxFileBytes * (rotateCount + 1),
  );
  if (chunk.length > retainedBudgetBytes) {
    throw new RangeError(
      'Log chunk exceeds configured retention budget (' + retainedBudgetBytes + ' bytes)',
    );
  }

  await withPathLock(filePath, async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    let currentSize = 0;
    try {
      const current = await fs.lstat(filePath);
      if (current.isSymbolicLink() || !current.isFile()) {
        throw new Error('Refusing to append to non-regular log file: ' + filePath);
      }
      currentSize = current.size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }

    const retainedBudgetBytes = maxFileBytes * (rotateCount + 1);
    if (currentSize > 0 && currentSize + chunk.length > retainedBudgetBytes) {
      // Make room for the complete incoming chunk before splitting it across
      // the ring; otherwise the first part of a max-sized chunk could be
      // evicted by later rotations in the same append operation.
      await rotateFiles(filePath, rotateCount);
      currentSize = 0;
    }

    let offset = 0;
    while (offset < chunk.length) {
      if (currentSize >= maxFileBytes) {
        await rotateFiles(filePath, rotateCount);
        currentSize = 0;
      }

      const writableBytes = Math.min(maxFileBytes - currentSize, chunk.length - offset);
      await fs.appendFile(filePath, chunk.subarray(offset, offset + writableBytes));
      currentSize += writableBytes;
      offset += writableBytes;

      if (offset < chunk.length) {
        await rotateFiles(filePath, rotateCount);
        currentSize = 0;
      }
    }
  });

  // Mirror only bytes that were successfully persisted; the callback sees the same
  // secret-redacted UTF-8 text as the raw worker log.
  if (redactedText !== null && onStructuredOutput) {
    try {
      onStructuredOutput(redactedText);
    } catch {
      // Structured mirroring is best-effort: it must not turn a durable raw-log
      // append into a failed worker write. The raw redacted log remains available.
    }
  }
}

export class RotatingLogWritable extends Writable {
  private readonly filePath: string;
  private readonly options: LogRotationOptions;
  private readonly onStructuredOutput?: LogStructuredOutputCallback;
  private readonly decoder = new StringDecoder('utf8');
  private pendingText = '';
  private readonly completion: Promise<void>;

  constructor(
    filePath: string,
    options: LogRotationOptions = {},
    onStructuredOutput?: LogStructuredOutputCallback,
  ) {
    super({ decodeStrings: true, highWaterMark: LOG_STREAM_HIGH_WATER_MARK_BYTES });
    normalizedOptions(options);
    this.filePath = filePath;
    this.options = options;
    this.onStructuredOutput = onStructuredOutput;
    // Attach lifecycle handlers immediately so asynchronous file-write failures cannot
    // become unhandled stream errors before the owning worker reaches its close callback.
    this.completion = new Promise<void>((resolve, reject) => {
      this.once('finish', resolve);
      this.once('error', reject);
    });
    void this.completion.catch(() => undefined);
  }

  /** End the stream and wait until its final redacted tail is durably appended. */
  public async endAndWait(): Promise<void> {
    if (!this.writableEnded) this.end();
    await this.completion;
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.pendingText += this.decoder.write(chunk);
    const keyBegin = this.pendingText.lastIndexOf('-----BEGIN ');
    const keyEnd = this.pendingText.lastIndexOf('-----END ');
    let boundary = this.pendingText.length;

    // Keep a PEM block intact across chunks so its body is never flushed before redaction.
    if (keyBegin > keyEnd) {
      const isPrivateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(this.pendingText.slice(keyBegin));
      if (isPrivateKey) boundary = keyBegin;
    }

    if (boundary === this.pendingText.length) {
      const lastNewline = this.pendingText.lastIndexOf(String.fromCharCode(10));
      const trailingStart = lastNewline + 1;
      const trailingLine = this.pendingText.slice(trailingStart).toLowerCase();
      const credentialMarkers = [
        'authorization', 'bearer', 'basic', 'api_key', 'api-key', 'access_token', 'access-token',
        'refresh_token', 'refresh-token', 'client_secret', 'client-secret', 'password', 'passwd',
        'secret', 'token', 'private_key', 'private-key', 'private key', '-----begin', '-----beg',
        'http://', 'https://', 'eyj', 'sk-', 'ghp_',
      ];
      if (credentialMarkers.some((marker) => trailingLine.includes(marker))) {
        boundary = trailingStart;
      }
      const registeredPrefixStart = getRegisteredSecretPrefixStart(this.pendingText);
      if (registeredPrefixStart !== null) boundary = Math.min(boundary, registeredPrefixStart);
    }

    const prefix = this.pendingText.slice(0, boundary);
    const tail = this.pendingText.slice(boundary);
    if (tail.length > SECRET_REDACTION_STREAM_OVERLAP_CHARS) {
      this.pendingText = '';
      callback(new Error(
        `Log redaction context exceeded ${SECRET_REDACTION_STREAM_OVERLAP_CHARS} characters; refusing to persist an incomplete sensitive record`,
      ));
      return;
    }
    this.pendingText = tail;
    if (!prefix) {
      // Defer completion until after write() has returned. A chunk held entirely
      // in the redaction tail may be larger than highWaterMark; completing
      // synchronously would suppress Writable's drain event and strand paused
      // upstream producers even though writableLength has returned to zero.
      queueMicrotask(() => callback());
      return;
    }
    void appendRotatingLog(this.filePath, prefix, 'utf8', this.options, this.onStructuredOutput).then(
      () => callback(),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }

  async flush(): Promise<void> {
    await withPathLock(this.filePath, async () => undefined);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.pendingText += this.decoder.end();
    const tail = this.pendingText;
    this.pendingText = '';
    void appendRotatingLog(this.filePath, tail, 'utf8', this.options, this.onStructuredOutput)
      .then(() => this.flush())
      .then(
        () => callback(),
        (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
      );
  }
}

export function createRotatingLogStream(
  filePath: string,
  options: LogRotationOptions = {},
  onStructuredOutput?: LogStructuredOutputCallback,
): RotatingLogWritable {
  return new RotatingLogWritable(filePath, options, onStructuredOutput);
}
