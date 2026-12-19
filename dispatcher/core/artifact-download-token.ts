import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ArtifactDownloadClaims {
  version: 1;
  node_id: string;
  run_id: string;
  artifact_name: string;
  sha256: string;
  exp: number;
}

export interface CreateArtifactDownloadTokenInput {
  nodeId: string;
  runId: string;
  artifactName: string;
  sha256: string;
}

const NODE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const MAX_TOKEN_LENGTH = 4096;
const DEFAULT_TTL_SECONDS = 30 * 60;

function assertSecret(secret: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  if (bytes.length < 32) throw new Error('Artifact download signing secret must contain at least 32 bytes.');
  return bytes;
}

function assertClaims(input: CreateArtifactDownloadTokenInput): void {
  if (!NODE_ID_PATTERN.test(input.nodeId)) throw new Error('Invalid artifact download node_id.');
  if (!RUN_ID_PATTERN.test(input.runId)) throw new Error('Invalid artifact download run_id.');
  if (!input.artifactName || input.artifactName.length > 255
    || input.artifactName === '.' || input.artifactName === '..'
    || input.artifactName.includes('/') || input.artifactName.includes(String.fromCharCode(92))
    || input.artifactName.includes(String.fromCharCode(0))) {
    throw new Error('Invalid artifact download artifact_name.');
  }
  if (!SHA256_PATTERN.test(input.sha256)) throw new Error('Invalid artifact download sha256.');
}

function signatureFor(payload: string, secret: Buffer): Buffer {
  return createHmac('sha256', secret).update(payload, 'utf8').digest();
}

export function createArtifactDownloadToken(
  input: CreateArtifactDownloadTokenInput,
  secretValue: string | Buffer,
  options: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  assertClaims(input);
  const secret = assertSecret(secretValue);
  const ttl = Math.min(Math.max(Math.floor(options.ttlSeconds ?? DEFAULT_TTL_SECONDS), 1), 30 * 60);
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const claims: ArtifactDownloadClaims = {
    version: 1,
    node_id: input.nodeId,
    run_id: input.runId,
    artifact_name: input.artifactName,
    sha256: input.sha256.toLowerCase(),
    exp: nowSeconds + ttl,
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = signatureFor(payload, secret).toString('base64url');
  return payload + '.' + signature;
}

export function verifyArtifactDownloadToken(
  token: string,
  secretValue: string | Buffer,
  options: { nowMs?: number } = {},
): ArtifactDownloadClaims {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid artifact download token.');
  }
  const secret = assertSecret(secretValue);
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Invalid artifact download token.');
  const expected = signatureFor(parts[0], secret);
  let actual: Buffer;
  try { actual = Buffer.from(parts[1], 'base64url'); }
  catch { throw new Error('Invalid artifact download token signature.'); }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('Invalid artifact download token signature.');
  }
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw new Error('Invalid artifact download token payload.'); }
  if (!raw || typeof raw !== 'object') throw new Error('Invalid artifact download token payload.');
  const value = raw as Partial<ArtifactDownloadClaims>;
  const input = {
    nodeId: value.node_id ?? '',
    runId: value.run_id ?? '',
    artifactName: value.artifact_name ?? '',
    sha256: value.sha256 ?? '',
  };
  if (value.version !== 1 || !Number.isInteger(value.exp)) {
    throw new Error('Unsupported artifact download token claims.');
  }
  assertClaims(input);
  if ((value.exp as number) <= Math.floor((options.nowMs ?? Date.now()) / 1000)) {
    throw new Error('Artifact download token has expired.');
  }
  return value as ArtifactDownloadClaims;
}

/**
 * Parses the payload without trusting its integrity. Callers must subsequently
 * verify the returned claims with verifyArtifactDownloadToken before use.
 */
export function decodeArtifactDownloadTokenClaims(token: string): ArtifactDownloadClaims {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid artifact download token.');
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Invalid artifact download token.');
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw new Error('Invalid artifact download token payload.'); }
  if (!raw || typeof raw !== 'object') throw new Error('Invalid artifact download token payload.');
  const claims = raw as Partial<ArtifactDownloadClaims>;
  if (claims.version !== 1 || !Number.isInteger(claims.exp)) {
    throw new Error('Unsupported artifact download token claims.');
  }
  assertClaims({
    nodeId: claims.node_id ?? '',
    runId: claims.run_id ?? '',
    artifactName: claims.artifact_name ?? '',
    sha256: claims.sha256 ?? '',
  });
  return claims as ArtifactDownloadClaims;
}
