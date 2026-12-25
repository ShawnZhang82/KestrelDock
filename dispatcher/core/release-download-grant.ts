import { createHmac, timingSafeEqual } from 'node:crypto';
import net from 'node:net';

export interface ReleaseDownloadGrantV1 {
  version: 1;
  node_id: string;
  release_id: string;
  artifact_name: string;
  sha256: string;
  download_origin: string;
  exp: number;
}

export interface CreateReleaseDownloadGrantInput {
  nodeId: string;
  releaseId: string;
  artifactName: string;
  sha256: string;
  downloadOrigin: string;
}

const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const RELEASE_ID_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/;

export function formatReleaseId(version: string, manifestSha256: string): string {
  const trimmed = version.trim();
  const normalizedVersion = trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
  const releaseId = `${normalizedVersion}-${manifestSha256.trim().slice(0, 16)}`;
  if (!RELEASE_ID_RE.test(releaseId) || releaseId.includes('..')) {
    throw new Error(`Invalid canonical release_id: ${releaseId}`);
  }
  return releaseId;
}
const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_TOKEN_LENGTH = 4096;
const DEFAULT_TTL_SECONDS = 600;
const MAX_TTL_SECONDS = 1800;

function credentialBytes(value: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  if (bytes.length < 32) throw new Error('Release download signing credential must contain at least 32 bytes.');
  return bytes;
}

export function isLoopbackOrTailscaleHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (normalized === '::1') return true;
  if (net.isIP(normalized) !== 4) return false;
  if (normalized === '127.0.0.1') return true;
  const parts = normalized.split('.').map(Number);
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function normalizeOrigin(value: string): string {
  const trimmed = value.trim();
  const url = new URL(trimmed);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== trimmed || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Release download origin must be an exact HTTP(S) origin without path/query.');
  }
  if (url.protocol === 'http:' && !isLoopbackOrTailscaleHostname(url.hostname)) {
    throw new Error('Plain HTTP Release download origin must use loopback or Tailscale CGNAT.');
  }
  return url.origin;
}

function assertInput(input: CreateReleaseDownloadGrantInput): void {
  if (!NODE_ID_RE.test(input.nodeId)) throw new Error('Invalid Release download node_id.');
  if (!RELEASE_ID_RE.test(input.releaseId) || input.releaseId.includes('..')) throw new Error('Invalid Release download release_id.');
  if (!input.artifactName || input.artifactName.length > 255
    || input.artifactName === '.' || input.artifactName === '..'
    || input.artifactName.includes('/') || input.artifactName.includes('\\')
    || input.artifactName.includes('\0')) {
    throw new Error('Invalid Release download artifact_name.');
  }
  if (!SHA256_RE.test(input.sha256)) throw new Error('Invalid Release download sha256.');
  normalizeOrigin(input.downloadOrigin);
}

function sign(payload: string, credential: Buffer): Buffer {
  return createHmac('sha256', credential).update(payload, 'utf8').digest();
}

export function releaseDownloadPath(token: string): string {
  if (!/^[A-Za-z0-9_.-]{16,4096}$/.test(token)) throw new Error('Invalid Release download grant path.');
  return `/dl/release/${token}`;
}

export function createReleaseDownloadGrant(
  input: CreateReleaseDownloadGrantInput,
  credentialValue: string | Buffer,
  options: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  assertInput(input);
  const credential = credentialBytes(credentialValue);
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(1, Math.floor(options.ttlSeconds ?? DEFAULT_TTL_SECONDS)));
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const claims: ReleaseDownloadGrantV1 = {
    version: 1,
    node_id: input.nodeId,
    release_id: input.releaseId,
    artifact_name: input.artifactName,
    sha256: input.sha256.toLowerCase(),
    download_origin: normalizeOrigin(input.downloadOrigin),
    exp: nowSeconds + ttl,
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${payload}.${sign(payload, credential).toString('base64url')}`;
}

export function verifyReleaseDownloadGrant(
  token: string,
  credentialValue: string | Buffer,
  options: { nowMs?: number } = {},
): ReleaseDownloadGrantV1 {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid Release download grant.');
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('Invalid Release download grant.');
  const expected = sign(parts[0], credentialBytes(credentialValue));
  const actual = Buffer.from(parts[1], 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('Invalid Release download grant signature.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid Release download grant payload.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Release download grant payload.');
  const claims = raw as Partial<ReleaseDownloadGrantV1>;
  assertInput({
    nodeId: claims.node_id ?? '',
    releaseId: claims.release_id ?? '',
    artifactName: claims.artifact_name ?? '',
    sha256: claims.sha256 ?? '',
    downloadOrigin: claims.download_origin ?? '',
  });
  if (claims.version !== 1 || !Number.isSafeInteger(claims.exp)) throw new Error('Unsupported Release download grant claims.');
  if (claims.exp! <= Math.floor((options.nowMs ?? Date.now()) / 1000)) throw new Error('Release download grant has expired.');
  return claims as ReleaseDownloadGrantV1;
}
