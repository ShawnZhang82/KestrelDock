import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';

export interface LogRotationOptions {
  maxFileBytes?: number;
  rotateCount?: number;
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

async function rotateFiles(filePath: string, rotateCount: number): Promise<void> {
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
): Promise<void> {
  const { maxFileBytes, rotateCount } = normalizedOptions(options);
  const chunk = Buffer.isBuffer(data)
    ? data
    : typeof data === 'string'
      ? Buffer.from(data, encoding)
      : Buffer.from(data);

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

    if (currentSize > 0 && currentSize + chunk.length > maxFileBytes) {
      await rotateFiles(filePath, rotateCount);
    }

    await fs.appendFile(filePath, chunk);
  });
}

export class RotatingLogWritable extends Writable {
  private readonly filePath: string;
  private readonly options: LogRotationOptions;

  constructor(filePath: string, options: LogRotationOptions = {}) {
    super({ decodeStrings: true });
    normalizedOptions(options);
    this.filePath = filePath;
    this.options = options;
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    void appendRotatingLog(this.filePath, chunk, 'utf8', this.options).then(
      () => callback(),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }

  async flush(): Promise<void> {
    await withPathLock(this.filePath, async () => undefined);
  }

  override _final(callback: (error?: Error | null) => void): void {
    void this.flush().then(
      () => callback(),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    );
  }
}

export function createRotatingLogStream(
  filePath: string,
  options: LogRotationOptions = {},
): RotatingLogWritable {
  return new RotatingLogWritable(filePath, options);
}
