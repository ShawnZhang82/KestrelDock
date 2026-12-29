import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { assertSafeNodeUrl } from './node-federation.js';
import { registerSecretForRedaction } from './secret-hygiene.js';

const HUB_TOKEN_ENV_PATTERN = /^[A-Z][A-Z0-9_]*$/;

export const OpsHubConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    hub_url: z.string().url(),
    hub_node_id: z.string().min(1).default('kdk-hub'),
    token_env: z.string().regex(HUB_TOKEN_ENV_PATTERN).optional(),
    token_file: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.token_env && !value.token_file) {
      ctx.addIssue({
        code: 'custom',
        path: ['token_env'],
        message: 'either token_env or token_file must be configured',
      });
    }
    try {
      assertSafeOpsHubUrl(value.hub_url);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        path: ['hub_url'],
        message: err instanceof Error ? err.message : 'unsafe hub_url',
      });
    }
  });

export type OpsHubConfig = z.infer<typeof OpsHubConfigSchema>;

function ipv4ToInt(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function ipv4InCidr(host: string, base: string, prefix: number): boolean {
  const hostInt = ipv4ToInt(host);
  const baseInt = ipv4ToInt(base);
  if (hostInt === null || baseInt === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (hostInt & mask) === (baseInt & mask);
}

/**
 * Whether the hub URL host lives on a privately-trusted network (loopback,
 * Tailscale CGNAT 100.64.0.0/10, RFC1918 LAN, or local mDNS/DNS names).
 * Such hosts get `allowPrivateHttp=true`; everything else stays strict.
 */
function hubUrlAllowsPrivateHttp(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan')) {
    return true;
  }
  if (ipv4InCidr(host, '127.0.0.0', 8)) return true;
  if (ipv4InCidr(host, '100.64.0.0', 10)) return true;
  if (
    ipv4InCidr(host, '10.0.0.0', 8) ||
    ipv4InCidr(host, '172.16.0.0', 12) ||
    ipv4InCidr(host, '192.168.0.0', 16)
  ) {
    return true;
  }
  return net.isIP(host) === 6 && /^f[cd][0-9a-f]{2}:/i.test(host); // IPv6 ULA (fc00::/7)
}

export function assertSafeOpsHubUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) {
    throw new Error('hub_url must not contain embedded credentials');
  }
  assertSafeNodeUrl(rawUrl, hubUrlAllowsPrivateHttp(rawUrl));
  return parsed;
}

export interface SaveOpsHubConnectionInput {
  hub_url: string;
  hub_node_id?: string;
  token_env?: string;
  token?: string;
}

export function saveOpsHubConnection(userDataDir: string, input: SaveOpsHubConnectionInput): OpsHubConfig {
  const hubConfigPath = path.join(userDataDir, 'ops-hub.yaml');

  let tokenFile: string | undefined;
  let tokenEnv: string | undefined;

  const token = input.token?.trim();
  if (token) {
    // Token file wins: write the secret to disk and never store its value in
    // ops-hub.yaml; token_env is cleared so the file is the single source.
    const secretsDir = path.join(userDataDir, 'secrets');
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(secretsDir, 'hub-token');
    fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    fs.chmodSync(tokenPath, 0o600);
    tokenFile = tokenPath;
    tokenEnv = undefined;
  } else if (input.token_env?.trim()) {
    tokenEnv = input.token_env.trim();
    tokenFile = undefined;
  } else {
    // Blank token update (e.g. UI save without password): preserve whichever
    // token source the existing config already points at.
    try {
      const existingRaw = fs.readFileSync(hubConfigPath, 'utf8');
      const existing = OpsHubConfigSchema.safeParse(parseYaml(existingRaw));
      if (existing.success) {
        tokenFile = existing.data.token_file;
        tokenEnv = existing.data.token_env;
      }
    } catch {
      // No readable existing config — schema validation below will surface the
      // missing token source.
    }
  }

  const config = OpsHubConfigSchema.parse({
    version: 1,
    hub_url: input.hub_url,
    ...(input.hub_node_id?.trim() ? { hub_node_id: input.hub_node_id.trim() } : {}),
    ...(tokenFile ? { token_file: tokenFile } : {}),
    ...(tokenEnv ? { token_env: tokenEnv } : {}),
  });

  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(hubConfigPath, stringifyYaml(config), { mode: 0o600 });
  fs.chmodSync(hubConfigPath, 0o600);

  return config;
}

export function resolveOpsHubToken(cfg: OpsHubConfig): string {  let token: string | null = null;
  if (cfg.token_env) {
    token = (process.env[cfg.token_env] ?? '').trim() || null;
    if (!token) {
      throw new Error(`ops hub token env ${cfg.token_env} is not set or empty`);
    }
  } else if (cfg.token_file) {
    const expanded = cfg.token_file.startsWith('~/')
      ? path.join(os.homedir(), cfg.token_file.slice(2))
      : cfg.token_file;
    let raw: string;
    try {
      raw = fs.readFileSync(expanded, 'utf8');
    } catch (err) {
      throw new Error(
        `ops hub token file ${expanded} is not readable: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`,
      );
    }
    token = raw.trim() || null;
    if (!token) {
      throw new Error(`ops hub token file ${expanded} is empty`);
    }
  } else {
    throw new Error('ops hub token missing: configure token_env or token_file');
  }

  registerSecretForRedaction(token);
  return token;
}


/**
 * Reads `<userDataDir>/ops-hub.yaml`. Returns `null` when the file is absent
 * (single-node / Hub-direct mode); throws on unreadable files, YAML syntax
 * errors, or schema violations so invalid config is never silently treated
 * as "unconfigured".
 */
export function loadOpsHubConfig(userDataDir: string): OpsHubConfig | null {
  const hubConfigPath = path.join(userDataDir, 'ops-hub.yaml');
  let raw: string;
  try {
    raw = fs.readFileSync(hubConfigPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`ops-hub.yaml is not readable: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new Error(`ops-hub.yaml is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  const result = OpsHubConfigSchema.safeParse(parsed ?? {});
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
      .slice(0, 400);
    throw new Error(`ops-hub.yaml is invalid: ${detail}`);
  }
  return result.data;
}
