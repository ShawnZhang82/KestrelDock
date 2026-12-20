import { createHmac, timingSafeEqual } from 'node:crypto';

export interface FederationPrincipalClaims {
  version: 1;
  origin_node_id: string;
  principal_id: string;
  tenant_id: string | null;
  platform_operator?: boolean;
  exp: number;
}

const NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const MAX_TOKEN_LENGTH = 4096;

function getSecret(secret: string | Buffer): Buffer {
  const value = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  if (value.length < 32) throw new Error('Federation principal signing key must contain at least 32 bytes.');
  return value;
}

function signature(payload: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(payload, 'utf8').digest();
}

export function createFederationPrincipalAssertion(
  claims: Omit<FederationPrincipalClaims, 'version' | 'exp'>,
  secretValue: string | Buffer,
  options: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  if (!NODE_PATTERN.test(claims.origin_node_id)) throw new Error('Invalid federation principal origin node.');
  if (!PRINCIPAL_PATTERN.test(claims.principal_id)) throw new Error('Invalid federation principal subject.');
  if (claims.tenant_id !== null && !TENANT_PATTERN.test(claims.tenant_id)) {
    throw new Error('Invalid federation principal tenant_id.');
  }
  if (claims.platform_operator !== undefined && typeof claims.platform_operator !== 'boolean') {
    throw new Error('Invalid federation principal platform_operator.');
  }
  if (claims.platform_operator === true && claims.tenant_id !== null) {
    throw new Error('Invalid federation principal platform_operator.');
  }

  const key = getSecret(secretValue);
  const ttl = Math.min(Math.max(Math.floor(options.ttlSeconds ?? 90), 1), 300);
  const now = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const claimsPayload: FederationPrincipalClaims = {
    version: 1,
    origin_node_id: claims.origin_node_id,
    principal_id: claims.principal_id,
    tenant_id: claims.tenant_id,
    ...(claims.platform_operator === true ? { platform_operator: true } : {}),
    exp: now + ttl,
  };
  const payload = Buffer.from(JSON.stringify(claimsPayload), 'utf8').toString('base64url');
  return payload + '.' + signature(payload, key).toString('base64url');
}

export function verifyFederationPrincipalAssertion(
  token: string,
  secretValue: string | Buffer,
  options: { nowMs?: number } = {},
): FederationPrincipalClaims {
  if (typeof token !== 'string' || token.length < 16 || token.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid federation principal assertion.');
  }
  const [payload, providedSignature, ...extra] = token.split('.');
  if (!payload || !providedSignature || extra.length) throw new Error('Invalid federation principal assertion.');
  const expected = signature(payload, getSecret(secretValue));
  const received = Buffer.from(providedSignature, 'base64url');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new Error('Invalid federation principal assertion signature.');
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new Error('Invalid federation principal assertion payload.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid federation principal assertion payload.');
  }
  const claims = value as Partial<FederationPrincipalClaims>;
  const keys = Object.keys(value).sort().join(',');
  const baseKeys = ['exp', 'origin_node_id', 'principal_id', 'tenant_id', 'version'].join(',');
  const operatorKeys = ['exp', 'origin_node_id', 'platform_operator', 'principal_id', 'tenant_id', 'version'].join(',');
  if (keys !== baseKeys && keys !== operatorKeys) {
    throw new Error('Invalid federation principal assertion fields.');
  }
  if (claims.version !== 1 || !Number.isInteger(claims.exp)
    || typeof claims.origin_node_id !== 'string' || !NODE_PATTERN.test(claims.origin_node_id)
    || typeof claims.principal_id !== 'string' || !PRINCIPAL_PATTERN.test(claims.principal_id)
    || !(claims.tenant_id === null || (typeof claims.tenant_id === 'string' && TENANT_PATTERN.test(claims.tenant_id)))
    || (claims.platform_operator !== undefined && (claims.platform_operator !== true || claims.tenant_id !== null))) {
    throw new Error('Invalid federation principal assertion claims.');
  }
  if ((claims.exp as number) <= Math.floor((options.nowMs ?? Date.now()) / 1000)) {
    throw new Error('Federation principal assertion expired.');
  }
  return claims as FederationPrincipalClaims;
}
