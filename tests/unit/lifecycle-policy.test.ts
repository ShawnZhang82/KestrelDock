import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { LifecycleConfig } from '../../dispatcher/core/config.js';
import {
  applyLifecyclePolicy,
  clearLifecyclePolicy,
  readLifecyclePolicy,
  readLifecyclePolicySync,
  setLifecyclePolicy,
} from '../../dispatcher/core/lifecycle-policy.js';

const tempRoots: string[] = [];
const baseConfig: LifecycleConfig = {
  enabled: true,
  dry_run: true,
  scan_interval_hours: 24,
  quarantine_days: 7,
  worker_logs: { max_file_mb: 5, rotate_count: 3, retention_days: 7 },
  events: { max_file_mb: 5, rotate_count: 3, retention_days: 30, compress: true },
  metrics: { retention_days: 30, max_samples: 100_000, gauge_sample_interval_seconds: 60 },
  conversations: { retention_days: 90 },
  task_records: { retention_days: 180 },
  task_artifacts: { retention_days: 30 },
  outputs: { retention_days: 30 },
  protection: {
    running: true,
    pending_approval: true,
    pinned_artifacts: true,
    active_projects: true,
    failed_tasks_days: 14,
  },
  disk: { warning_percent: 70, cleanup_percent: 85, emergency_percent: 92 },
  alerts: { enabled: true, hysteresis_percent: 5, sustained_samples: 2, sample_cooldown_seconds: 300, growth_anomaly_multiplier: 3, minimum_growth_bytes_per_day: 1073741824, dedupe_window_minutes: 60 },
};

async function makeDataRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-lifecycle-policy-'));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) =>
    fs.rm(root, { recursive: true, force: true }),
  ));
});

describe('Lifecycle policy store', () => {
  it('atomically stores and merges whitelisted retention overrides', async () => {
    const root = await makeDataRoot();
    assert.equal(readLifecyclePolicySync(root), null);

    const first = await setLifecyclePolicy(root, {
      worker_logs: { retention_days: 11 },
      outputs: { retention_days: 40 },
    }, 'hub-node');
    assert.equal(first.updatedByNodeId, 'hub-node');
    assert.equal(first.policy.worker_logs?.retention_days, 11);

    const second = await setLifecyclePolicy(root, {
      events: { retention_days: 45 },
    }, 'hub-node');
    assert.equal(second.policy.worker_logs?.retention_days, 11);
    assert.equal(second.policy.outputs?.retention_days, 40);
    assert.equal(second.policy.events?.retention_days, 45);

    const stored = await readLifecyclePolicy(root);
    assert.deepEqual(stored?.policy, second.policy);
    const effective = applyLifecyclePolicy(baseConfig, stored?.policy ?? null);
    assert.equal(effective.worker_logs.retention_days, 11);
    assert.equal(effective.events.retention_days, 45);
    assert.equal(effective.outputs.retention_days, 40);
    assert.equal(effective.dry_run, true);
    assert.equal(effective.protection.running, true);
    assert.equal(effective.protection.pending_approval, true);
  });

  it('rejects attempts to weaken safety fields or inject unknown configuration', async () => {
    const root = await makeDataRoot();
    await assert.rejects(
      setLifecyclePolicy(root, { dry_run: false }, 'hub-node'),
      /Unrecognized key|At least one lifecycle policy override/,
    );
    await assert.rejects(
      setLifecyclePolicy(root, { protection: { running: false } }, 'hub-node'),
      /Unrecognized key|At least one lifecycle policy override/,
    );
    await assert.rejects(
      setLifecyclePolicy(root, { worker_logs: { max_file_mb: 500 } }, 'hub-node'),
      /Unrecognized key|At least one lifecycle policy override/,
    );
    await assert.rejects(
      setLifecyclePolicy(root, { outputs: { retention_days: 0 } }, 'hub-node'),
      /too_small|Too small|greater than or equal to/,
    );
    await assert.rejects(
      setLifecyclePolicy(root, { outputs: { retention_days: 20 } }, '../outside'),
      /Invalid policy source node ID/,
    );
    assert.equal(readLifecyclePolicySync(root), null);
  });

  it('clears the local override and reverts to system defaults', async () => {
    const root = await makeDataRoot();
    await setLifecyclePolicy(root, { quarantine_days: 21 }, 'hub-node');
    assert.equal(readLifecyclePolicySync(root)?.policy.quarantine_days, 21);

    assert.deepEqual(await clearLifecyclePolicy(root), { cleared: true });
    assert.equal(await readLifecyclePolicy(root), null);
    assert.deepEqual(await clearLifecyclePolicy(root), { cleared: false });
    assert.equal(applyLifecyclePolicy(baseConfig, null), baseConfig);
  });

  it('rejects a symlinked lifecycle policy file', async () => {
    const root = await makeDataRoot();
    const outside = path.join(root, 'outside.json');
    const policy = path.join(root, 'lifecycle-policy.json');
    await fs.writeFile(outside, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedByNodeId: 'hub-node',
      policy: { outputs: { retention_days: 99 } },
    }));
    await fs.symlink(outside, policy);

    assert.throws(() => readLifecyclePolicySync(root), /regular file/);
    await assert.rejects(readLifecyclePolicy(root), /regular file/);
    await assert.rejects(
      setLifecyclePolicy(root, { outputs: { retention_days: 30 } }, 'hub-node'),
      /regular file/,
    );
    await assert.rejects(clearLifecyclePolicy(root), /non-regular lifecycle policy file/);
    assert.equal(JSON.parse(await fs.readFile(outside, 'utf8')).policy.outputs.retention_days, 99);
  });
});
