import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { LifecycleConfig } from './config.js';

const LifecyclePolicySchema = z.object({
  quarantine_days: z.number().int().min(1).max(90).optional(),
  worker_logs: z.object({
    retention_days: z.number().int().min(1).max(3650).optional(),
  }).strict().optional(),
  events: z.object({
    retention_days: z.number().int().min(1).max(3650).optional(),
  }).strict().optional(),
  conversations: z.object({
    retention_days: z.number().int().min(1).max(3650).optional(),
  }).strict().optional(),
  outputs: z.object({
    retention_days: z.number().int().min(1).max(3650).optional(),
  }).strict().optional(),
}).strict().refine((policy) => Object.keys(policy).length > 0, {
  message: 'At least one lifecycle policy override is required',
});

export type LifecyclePolicy = z.infer<typeof LifecyclePolicySchema>;

export interface LifecyclePolicyEnvelope {
  version: 1;
  updatedAt: string;
  updatedByNodeId: string;
  policy: LifecyclePolicy;
}

function policyPath(userDataDir: string): string {
  return path.join(path.resolve(userDataDir), 'lifecycle-policy.json');
}

function assertDataRootSync(userDataDir: string): string {
  const absolute = path.resolve(userDataDir);
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('User data directory must be a real directory');
  }
  return fs.realpathSync(absolute);
}

function parseEnvelope(raw: string): LifecyclePolicyEnvelope {
  const parsed = JSON.parse(raw) as Partial<LifecyclePolicyEnvelope>;
  if (
    parsed.version !== 1 ||
    typeof parsed.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(parsed.updatedAt)) ||
    typeof parsed.updatedByNodeId !== 'string'
  ) {
    throw new Error('Invalid lifecycle policy envelope');
  }
  return {
    version: 1,
    updatedAt: parsed.updatedAt,
    updatedByNodeId: parsed.updatedByNodeId,
    policy: LifecyclePolicySchema.parse(parsed.policy),
  };
}

export function readLifecyclePolicySync(userDataDir: string): LifecyclePolicyEnvelope | null {
  assertDataRootSync(userDataDir);
  const filePath = policyPath(userDataDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Lifecycle policy path must be a regular file');
  }
  return parseEnvelope(fs.readFileSync(filePath, 'utf8'));
}

export async function readLifecyclePolicy(userDataDir: string): Promise<LifecyclePolicyEnvelope | null> {
  const dataReal = assertDataRootSync(userDataDir);
  const filePath = policyPath(userDataDir);
  let stat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    stat = await fsp.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Lifecycle policy path must be a regular file');
  }
  const parentReal = await fsp.realpath(path.dirname(filePath));
  if (parentReal !== dataReal) throw new Error('Lifecycle policy path escaped user_data_dir');
  return parseEnvelope(await fsp.readFile(filePath, 'utf8'));
}

function mergePolicy(base: LifecyclePolicy, patch: LifecyclePolicy): LifecyclePolicy {
  return LifecyclePolicySchema.parse({
    ...base,
    ...patch,
    worker_logs: { ...base.worker_logs, ...patch.worker_logs },
    events: { ...base.events, ...patch.events },
    conversations: { ...base.conversations, ...patch.conversations },
    outputs: { ...base.outputs, ...patch.outputs },
  });
}

export async function setLifecyclePolicy(
  userDataDir: string,
  patch: unknown,
  updatedByNodeId: string,
): Promise<LifecyclePolicyEnvelope> {
  const dataReal = assertDataRootSync(userDataDir);
  if (!/^[a-z][a-z0-9_-]{0,47}$/.test(updatedByNodeId)) {
    throw new Error('Invalid policy source node ID');
  }
  const parsedPatch = LifecyclePolicySchema.parse(patch);
  const existing = await readLifecyclePolicy(userDataDir);
  const policy = existing
    ? mergePolicy(existing.policy, parsedPatch)
    : parsedPatch;
  const envelope: LifecyclePolicyEnvelope = {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedByNodeId,
    policy,
  };

  const filePath = policyPath(userDataDir);
  const current = await fsp.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current && (current.isSymbolicLink() || !current.isFile())) {
    throw new Error('Refusing to replace non-regular lifecycle policy file');
  }
  const parentReal = await fsp.realpath(path.dirname(filePath));
  if (parentReal !== dataReal) throw new Error('Lifecycle policy path escaped user_data_dir');

  const tempPath = filePath + '.tmp-' + randomUUID();
  try {
    await fsp.writeFile(tempPath, JSON.stringify(envelope, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await fsp.rename(tempPath, filePath);
  } catch (error) {
    await fsp.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return envelope;
}

export async function clearLifecyclePolicy(
  userDataDir: string,
): Promise<{ cleared: boolean }> {
  const dataReal = assertDataRootSync(userDataDir);
  const filePath = policyPath(userDataDir);
  const stat = await fsp.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return { cleared: false };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing to remove non-regular lifecycle policy file');
  }
  const parentReal = await fsp.realpath(path.dirname(filePath));
  if (parentReal !== dataReal) throw new Error('Lifecycle policy path escaped user_data_dir');
  await fsp.unlink(filePath);
  return { cleared: true };
}

export function applyLifecyclePolicy(
  base: LifecycleConfig,
  policy: LifecyclePolicy | null,
): LifecycleConfig {
  if (!policy) return base;
  return {
    ...base,
    quarantine_days: policy.quarantine_days ?? base.quarantine_days,
    worker_logs: {
      ...base.worker_logs,
      retention_days: policy.worker_logs?.retention_days ?? base.worker_logs.retention_days,
    },
    events: {
      ...base.events,
      retention_days: policy.events?.retention_days ?? base.events.retention_days,
    },
    conversations: {
      ...base.conversations,
      retention_days: policy.conversations?.retention_days ?? base.conversations.retention_days,
    },
    outputs: {
      ...base.outputs,
      retention_days: policy.outputs?.retention_days ?? base.outputs.retention_days,
    },
  };
}
