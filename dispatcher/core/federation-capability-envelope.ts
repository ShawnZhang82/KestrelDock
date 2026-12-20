import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  validateNodeCapabilityRequirementSetV1,
  type NodeCapabilityRequirementSetV1,
} from './node-capability-requirements.js';

export interface FederationCapabilityEnvelopeClaims {
  version: 1;
  origin_node_id: string;
  principal_id: string;
  tenant_id: string | null;
  tool_name: 'dispatch_task';
  arguments_sha256: string;
  requirements: NodeCapabilityRequirementSetV1;
  exp: number;
}

const NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_TOKEN_LENGTH = 16_384;

function getSecret(secret: string | Buffer): Buffer {
  const value = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  if (value.length < 32) throw new Error('Federation capability signing key must contain at least 32 bytes.');
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  if (isPlainRecord(value)) {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + canonicalJson(value[key]),
    ).join(',') + '}';
  }
  throw new Error('Federation capability request arguments must be JSON-compatible.');
}

function requestDigest(toolName: string, args: unknown): string {
  if (toolName !== 'dispatch_task') throw new Error('Federation capability envelope only permits dispatch_task.');
  return createHash('sha256')
    .update(canonicalJson({ tool_name: toolName, arguments: args }), 'utf8')
    .digest('hex');
}

function sign(payload: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(payload, 'utf8').digest();
}

export function createFederationCapabilityEnvelope(
  claims: Omit<FederationCapabilityEnvelopeClaims, 'version' | 'exp' | 'arguments_sha256'> & {
    arguments: unknown;
  },
  secretValue: string | Buffer,
  options: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  if (!NODE_PATTERN.test(claims.origin_node_id)) throw new Error('Invalid federation capability origin node.');
  if (!PRINCIPAL_PATTERN.test(claims.principal_id)) throw new Error('Invalid federation capability principal.');
  if (claims.tenant_id !== null && !TENANT_PATTERN.test(claims.tenant_id)) {
    throw new Error('Invalid federation capability tenant_id.');
  }
  if (claims.tool_name !== 'dispatch_task') throw new Error('Invalid federation capability tool name.');
  if (!validateNodeCapabilityRequirementSetV1(claims.requirements)) {
    throw new Error('Invalid federation capability requirements.');
  }

  const key = getSecret(secretValue);
  const ttl = Math.min(Math.max(Math.floor(options.ttlSeconds ?? 90), 1), 300);
  const now = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    origin_node_id: claims.origin_node_id,
    principal_id: claims.principal_id,
    tenant_id: claims.tenant_id,
    tool_name: claims.tool_name,
    arguments_sha256: requestDigest(claims.tool_name, claims.arguments),
    requirements: claims.requirements,
    exp: now + ttl,
  } satisfies FederationCapabilityEnvelopeClaims), 'utf8').toString('base64url');
  return payload + '.' + sign(payload, key).toString('base64url');
}

export function verifyFederationCapabilityEnvelope(
  token: string,
  secretValue: string | Buffer,
  expected: { toolName: string; arguments: unknown; nowMs?: number },
): FederationCapabilityEnvelopeClaims {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid federation capability envelope.');
  }
  const [payload, providedSignature, ...extra] = token.split('.');
  if (!payload || !providedSignature || extra.length) throw new Error('Invalid federation capability envelope.');
  const expectedSignature = sign(payload, getSecret(secretValue));
  const receivedSignature = Buffer.from(providedSignature, 'base64url');
  if (receivedSignature.length !== expectedSignature.length
    || !timingSafeEqual(receivedSignature, expectedSignature)) {
    throw new Error('Invalid federation capability envelope signature.');
  }

  let value: unknown;
  try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new Error('Invalid federation capability envelope payload.'); }
  if (!isPlainRecord(value)) throw new Error('Invalid federation capability envelope payload.');
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== [
    'arguments_sha256', 'exp', 'origin_node_id', 'principal_id', 'requirements',
    'tenant_id', 'tool_name', 'version',
  ].join(',')) throw new Error('Invalid federation capability envelope fields.');

  const claims = value as unknown as FederationCapabilityEnvelopeClaims;
  if (claims.version !== 1 || !Number.isInteger(claims.exp)
    || typeof claims.origin_node_id !== 'string' || !NODE_PATTERN.test(claims.origin_node_id)
    || typeof claims.principal_id !== 'string' || !PRINCIPAL_PATTERN.test(claims.principal_id)
    || !(claims.tenant_id === null || (typeof claims.tenant_id === 'string' && TENANT_PATTERN.test(claims.tenant_id)))
    || claims.tool_name !== 'dispatch_task'
    || typeof claims.arguments_sha256 !== 'string' || !SHA256_PATTERN.test(claims.arguments_sha256)
    || !validateNodeCapabilityRequirementSetV1(claims.requirements)) {
    throw new Error('Invalid federation capability envelope claims.');
  }
  if (claims.exp <= Math.floor((expected.nowMs ?? Date.now()) / 1000)) {
    throw new Error('Federation capability envelope expired.');
  }
  const actualDigest = requestDigest(expected.toolName, expected.arguments);
  if (actualDigest !== claims.arguments_sha256) {
    throw new Error('Federation capability envelope request binding mismatch.');
  }
  return claims;
}
