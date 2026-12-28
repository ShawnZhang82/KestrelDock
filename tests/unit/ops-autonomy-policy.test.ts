import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { redactSensitiveText } from '../../dispatcher/core/secret-hygiene.js';

// Dynamic imports use runtime-computed paths so the suite compiles before the
// modules under test exist (TDD RED), then exercises them at runtime (GREEN).
const CORE = '../../dispatcher/core/';

interface PreviewLike {
  decision: string;
  reasons: string[];
  circuit_open_until: string | null;
  effective_limits: Record<string, number>;
  empty: boolean;
}

const NOW = Date.parse('2026-12-28T12:00:00.000Z');

const MAC_M5_TARGET = {
  id: 'mac-m5',
  online: false,
  managed: false,
  purpose: 'development',
  deploy_enabled: false,
  is_hub: false,
};

const HUB_TARGET = {
  id: 'kdk-hub',
  online: true,
  managed: true,
  purpose: 'hub',
  deploy_enabled: true,
  is_hub: true,
};

const MANAGED_TARGET = {
  id: 'node-1',
  online: true,
  managed: true,
  purpose: 'worker',
  deploy_enabled: true,
  is_hub: false,
};

function clearAggregates(overrides: Record<string, unknown> = {}) {
  return {
    consecutiveFailures: 0,
    circuitOpenUntil: null,
    restartAttemptsLast24h: 0,
    lastAttemptAtMs: null,
    ...overrides,
  };
}

describe('ops autonomy policy', () => {
  it('blocks restart on unmanaged development target even with auto:true', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    assert.equal(config.actions.restart_managed_node_service.auto, true);
    const preview: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'restart_managed_node_service',
      target: MAC_M5_TARGET,
      params: { consecutive_probe_failures: 5, offline_seconds: 600 },
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.equal(preview.decision, 'blocked');
    assert.equal(preview.empty, false);
    assert.deepEqual(preview.reasons, ['protected_or_unmanaged_target']);
  });

  it('blocks restart on hub node; requires hub_service_restart kind instead', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const preview: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'restart_managed_node_service',
      target: HUB_TARGET,
      params: { consecutive_probe_failures: 5, offline_seconds: 600 },
      aggregates: clearAggregates(),
      config: defaultOpsAutonomyConfig(),
      nowMs: NOW,
    });
    assert.equal(preview.decision, 'blocked');
    assert.deepEqual(preview.reasons, ['hub_node_requires_hub_restart_kind']);
  });

  it('blocks restart when target is unknown', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const preview: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'restart_managed_node_service',
      target: null,
      params: { consecutive_probe_failures: 5, offline_seconds: 600 },
      aggregates: clearAggregates(),
      config: defaultOpsAutonomyConfig(),
      nowMs: NOW,
    });
    assert.equal(preview.decision, 'blocked');
    assert.deepEqual(preview.reasons, ['target_unknown']);
  });

  it('requires approval for hard-floor kinds even with valid defaults', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    for (const actionKind of [
      'set_role_concurrency_limit',
      'release_rollout',
      'hub_service_restart',
    ]) {
      const preview: PreviewLike = evaluateOpsActionAutonomy({
        actionKind,
        target: MANAGED_TARGET,
        aggregates: clearAggregates(),
        config,
        nowMs: NOW,
      });
      assert.equal(preview.decision, 'require_approval', actionKind);
      assert.equal(preview.empty, false, actionKind);
      assert.deepEqual(preview.reasons, ['hard_floor_requires_approval'], actionKind);
    }
  });

  it('schema refuses auto:true for hard-floor actions', async () => {
    const { OpsAutonomyConfigSchema, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-config.js'
    );
    const defaults = defaultOpsAutonomyConfig();
    for (const action of ['release_rollout', 'hub_service_restart', 'set_role_concurrency_limit']) {
      const mutated = {
        ...defaults,
        actions: { ...defaults.actions, [action]: { auto: true } },
      };
      const result = OpsAutonomyConfigSchema.safeParse(mutated);
      assert.equal(result.success, false, `${action} with auto:true must fail safeParse`);
    }
  });

  it('blocks none and unknown action kinds as empty', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    const none: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'none',
      target: null,
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.deepEqual(none, {
      decision: 'blocked',
      reasons: ['no_action_suggested'],
      circuit_open_until: null,
      effective_limits: {},
      empty: true,
    });
    const unknown: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'delete_everything',
      target: null,
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.equal(unknown.decision, 'blocked');
    assert.equal(unknown.empty, true);
    assert.deepEqual(unknown.reasons, ['unknown_action_kind']);
  });

  it('requires approval when circuit is open', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    const futureIso = new Date(NOW + 30 * 60_000).toISOString();
    const preview: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'hygiene_temp_cleanup',
      target: MANAGED_TARGET,
      preview: { items: 5, bytes: 1024 },
      aggregates: clearAggregates({ circuitOpenUntil: futureIso }),
      config,
      nowMs: NOW,
    });
    assert.equal(preview.decision, 'require_approval');
    assert.deepEqual(preview.reasons, ['circuit_open']);
    assert.equal(preview.circuit_open_until, futureIso);

    const byFailures: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'hygiene_temp_cleanup',
      target: MANAGED_TARGET,
      preview: { items: 5, bytes: 1024 },
      aggregates: clearAggregates({ consecutiveFailures: config.circuit_breaker.max_consecutive_failures }),
      config,
      nowMs: NOW,
    });
    assert.equal(byFailures.decision, 'require_approval');
    assert.deepEqual(byFailures.reasons, ['circuit_open']);
  });

  it('requires approval when whitelist disabled or config disabled', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    config.actions.hygiene_temp_cleanup.auto = false;
    const preview: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'hygiene_temp_cleanup',
      target: MANAGED_TARGET,
      preview: { items: 5, bytes: 1024 },
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.equal(preview.decision, 'require_approval');
    assert.deepEqual(preview.reasons, ['whitelist_disabled']);

    const disabled = defaultOpsAutonomyConfig();
    disabled.enabled = false;
    const previewDisabled: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'hygiene_temp_cleanup',
      target: MANAGED_TARGET,
      preview: { items: 5, bytes: 1024 },
      aggregates: clearAggregates(),
      config: disabled,
      nowMs: NOW,
    });
    assert.deepEqual(previewDisabled.reasons, ['whitelist_disabled']);
  });

  it('enforces restart anomaly thresholds, daily cap, and cooldown', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    assert.equal(config.actions.restart_managed_node_service.max_per_node_per_day, 2);
    assert.equal(config.actions.restart_managed_node_service.cooldown_minutes, 45);
    const restart = (params: Record<string, unknown>, aggregates = clearAggregates()) =>
      evaluateOpsActionAutonomy({
        actionKind: 'restart_managed_node_service',
        target: MANAGED_TARGET,
        params,
        aggregates,
        config,
        nowMs: NOW,
      }) as PreviewLike;

    const twoFailures = restart({ consecutive_probe_failures: 2, offline_seconds: 600 });
    assert.equal(twoFailures.decision, 'require_approval');
    assert.deepEqual(twoFailures.reasons, ['anomaly_threshold_not_met']);

    const shortOffline = restart({ consecutive_probe_failures: 3, offline_seconds: 120 });
    assert.equal(shortOffline.decision, 'require_approval');
    assert.deepEqual(shortOffline.reasons, ['anomaly_threshold_not_met']);

    const clean = restart({ consecutive_probe_failures: 3, offline_seconds: 180 });
    assert.equal(clean.decision, 'auto');
    assert.equal(clean.empty, false);
    assert.deepEqual(clean.reasons, ['whitelist_auto_allowed']);
    assert.equal(clean.effective_limits.min_consecutive_probe_failures, 3);
    assert.equal(clean.effective_limits.min_offline_seconds, 180);
    assert.equal(clean.effective_limits.cooldown_minutes, 45);
    assert.equal(clean.effective_limits.max_per_node_per_day, 2);

    const dailyCap = restart(
      { consecutive_probe_failures: 3, offline_seconds: 180 },
      clearAggregates({ restartAttemptsLast24h: 2 }),
    );
    assert.equal(dailyCap.decision, 'require_approval');
    assert.deepEqual(dailyCap.reasons, ['daily_cap_reached']);

    const cooldown = restart(
      { consecutive_probe_failures: 3, offline_seconds: 180 },
      clearAggregates({ lastAttemptAtMs: NOW - 40 * 60_000 }),
    );
    assert.equal(cooldown.decision, 'require_approval');
    assert.deepEqual(cooldown.reasons, ['cooldown_active']);
  });

  it('enforces cleanup caps and marks empty previews', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    const cleanup = (preview: { items?: number; bytes?: number }) =>
      evaluateOpsActionAutonomy({
        actionKind: 'hygiene_temp_cleanup',
        target: MANAGED_TARGET,
        preview,
        aggregates: clearAggregates(),
        config,
        nowMs: NOW,
      }) as PreviewLike;

    const overCap = cleanup({ items: 60, bytes: 100 });
    assert.equal(overCap.decision, 'require_approval');
    assert.deepEqual(overCap.reasons, ['over_cleanup_cap']);
    assert.equal(overCap.effective_limits.max_items_per_run, 30);
    assert.equal(overCap.effective_limits.max_bytes_per_run, 5 * 1024 ** 3);

    const empty = cleanup({ items: 0, bytes: 0 });
    assert.equal(empty.empty, true);
    assert.equal(empty.decision, 'require_approval');

    const ok = cleanup({ items: 30, bytes: 1024 });
    assert.equal(ok.decision, 'auto');
  });

  it('requires approval for blind cleanup without preview or estimate', async () => {
    const { evaluateOpsActionAutonomy, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-policy.js'
    );
    const config = defaultOpsAutonomyConfig();
    const noEstimate: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'hygiene_temp_cleanup',
      target: MANAGED_TARGET,
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.equal(noEstimate.decision, 'require_approval');
    assert.deepEqual(noEstimate.reasons, ['missing_cleanup_estimate']);
    assert.equal(noEstimate.empty, false);

    const paramsEstimate: PreviewLike = evaluateOpsActionAutonomy({
      actionKind: 'retention_quarantine_apply',
      target: MANAGED_TARGET,
      params: { bytes: 2048 },
      aggregates: clearAggregates(),
      config,
      nowMs: NOW,
    });
    assert.equal(paramsEstimate.decision, 'auto', 'numeric params fallback counts as estimate');
  });

  it('computes trailing failures within window, stopping at first success', async () => {
    const { computeTrailingFailures } = await import(CORE + 'ops-autonomy-policy.js');
    const t1 = new Date(NOW - 5 * 60_000).toISOString();
    const t0 = new Date(NOW - 10 * 60_000).toISOString();
    const tPrev = new Date(NOW - 90 * 60_000).toISOString();
    const count = computeTrailingFailures(
      [
        { status: 'failed', finishedAt: t1 },
        { status: 'failed', finishedAt: t0 },
        { status: 'succeeded', finishedAt: tPrev },
      ],
      3600_000,
      NOW,
    );
    assert.equal(count, 2);

    const outsideWindow = computeTrailingFailures(
      [{ status: 'failed', finishedAt: new Date(NOW - 2 * 3600_000).toISOString() }],
      3600_000,
      NOW,
    );
    assert.equal(outsideWindow, 0);

    const skipsUnparseable = computeTrailingFailures(
      [
        { status: 'failed', finishedAt: null },
        { status: 'failed', finishedAt: 'not-a-date' },
        { status: 'failed', finishedAt: t1 },
      ],
      3600_000,
      NOW,
    );
    assert.equal(skipsUnparseable, 1);
  });

  it('exposes exactly the 7 documented action kinds in order', async () => {
    const { OPS_ACTION_KINDS } = await import(CORE + 'ops-types.js');
    assert.deepEqual([...OPS_ACTION_KINDS], [
      'hygiene_temp_cleanup',
      'retention_quarantine_apply',
      'restart_managed_node_service',
      'hub_cache_warm',
      'set_role_concurrency_limit',
      'release_rollout',
      'hub_service_restart',
    ]);
  });
});

describe('ops autonomy config loader', () => {
  it('pins operator-approved defaults: daily restart cap 2, cooldown 45 minutes', async () => {
    const { defaultOpsAutonomyConfig } = await import(CORE + 'ops-autonomy-config.js');
    const config = defaultOpsAutonomyConfig();
    assert.equal(config.actions.restart_managed_node_service.max_per_node_per_day, 2);
    assert.equal(config.actions.restart_managed_node_service.cooldown_minutes, 45);
  });

  it('returns defaults for a missing file without creating it', async () => {
    const { loadOpsAutonomyConfig, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-config.js'
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
    try {
      const filePath = path.join(dir, 'nested', 'ops-autonomy.yaml');
      const result = loadOpsAutonomyConfig(filePath);
      assert.equal(result.source, 'defaults');
      assert.deepEqual(result.config, defaultOpsAutonomyConfig());
      assert.equal(fs.existsSync(filePath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on invalid YAML and disables every auto action', async () => {
    const { loadOpsAutonomyConfig } = await import(CORE + 'ops-autonomy-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
    try {
      const filePath = path.join(dir, 'ops-autonomy.yaml');
      fs.writeFileSync(filePath, 'enabled: [broken\n  yaml: :', 'utf8');
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      };
      try {
        const result = loadOpsAutonomyConfig(filePath);
        assert.equal(result.source, 'invalid_fail_closed');
        assert.equal(result.config.enabled, true);
        assert.equal(result.config.actions.restart_managed_node_service.auto, false);
        assert.equal(result.config.actions.hygiene_temp_cleanup.auto, false);
        assert.equal(result.config.actions.retention_quarantine_apply.auto, false);
        assert.equal(result.config.actions.hub_cache_warm.auto, false);
        assert.equal(result.config.actions.release_rollout.auto, false);
        assert.ok(warnings.length > 0, 'expected a console.warn about fail-closed config');
      } finally {
        console.warn = originalWarn;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on schema violation (hard floor auto:true in file)', async () => {
    const { loadOpsAutonomyConfig } = await import(CORE + 'ops-autonomy-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
    try {
      const filePath = path.join(dir, 'ops-autonomy.yaml');
      fs.writeFileSync(
        filePath,
        [
          'version: 1',
          'enabled: true',
          'default_policy: require_approval',
          'actions:',
          '  release_rollout:',
          '    auto: true',
        ].join('\n'),
        'utf8',
      );
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        const result = loadOpsAutonomyConfig(filePath);
        assert.equal(result.source, 'invalid_fail_closed');
        assert.equal(result.config.actions.hygiene_temp_cleanup.auto, false);
      } finally {
        console.warn = originalWarn;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('roundtrips a saved config through save and load', async () => {
    const { loadOpsAutonomyConfig, saveOpsAutonomyConfig, defaultOpsAutonomyConfig } =
      await import(CORE + 'ops-autonomy-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
    try {
      const filePath = path.join(dir, 'ops-autonomy.yaml');
      const config = defaultOpsAutonomyConfig();
      const saved = saveOpsAutonomyConfig(filePath, config);
      assert.deepEqual(saved, config);
      const stat = fs.statSync(filePath);
      assert.equal(stat.mode & 0o777, 0o600, 'config file must be 0o600');
      const reloaded = loadOpsAutonomyConfig(filePath);
      assert.equal(reloaded.source, 'file');
      assert.deepEqual(reloaded.config, config);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects save of hard-floor violating config', async () => {
    const { saveOpsAutonomyConfig, defaultOpsAutonomyConfig } = await import(
      CORE + 'ops-autonomy-config.js'
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
    try {
      const defaults = defaultOpsAutonomyConfig();
      const mutated = {
        ...defaults,
        actions: { ...defaults.actions, hub_service_restart: { auto: true } },
      };
      assert.throws(() => saveOpsAutonomyConfig(path.join(dir, 'x.yaml'), mutated));
      assert.equal(fs.existsSync(path.join(dir, 'x.yaml')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ops hub config', () => {
  it('stores token in secrets file, never in YAML, and resolves + redacts it', async () => {
    const hubConfig = await import(CORE + 'ops-hub-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-hub-'));
    try {
      const cfg = hubConfig.saveOpsHubConnection(dir, {
        hub_url: 'http://100.104.252.87:8790',
        hub_node_id: 'kdk-hub',
        token: 'sekret-token-123',
      });
      assert.equal(cfg.hub_url, 'http://100.104.252.87:8790');
      assert.equal(cfg.hub_node_id, 'kdk-hub');
      assert.ok(cfg.token_file, 'expected token_file to be set');
      assert.equal(cfg.token_env, undefined);

      const yamlPath = path.join(dir, 'ops-hub.yaml');
      const yamlText = fs.readFileSync(yamlPath, 'utf8');
      assert.equal(
        yamlText.includes('sekret-token-123'),
        false,
        'token must never appear in ops-hub.yaml',
      );
      assert.equal(fs.existsSync(cfg.token_file!), true);
      const secretStat = fs.statSync(cfg.token_file!);
      assert.equal(secretStat.mode & 0o777, 0o600, 'secrets/hub-token must be 0o600');

      const resolved = hubConfig.resolveOpsHubToken(cfg);
      assert.equal(resolved, 'sekret-token-123');
      const redacted = redactSensitiveText('x sekret-token-123');
      assert.equal(redacted.includes('sekret-token-123'), false);
      assert.ok(redacted.includes('[REDACTED]'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves an existing token file when saving without a token', async () => {
    const hubConfig = await import(CORE + 'ops-hub-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-hub-'));
    try {
      const first = hubConfig.saveOpsHubConnection(dir, {
        hub_url: 'http://100.104.252.87:8790',
        token: 'preserved-token-456',
      });
      const second = hubConfig.saveOpsHubConnection(dir, {
        hub_url: 'https://hub.example.com',
      });
      assert.equal(second.hub_url, 'https://hub.example.com');
      assert.equal(second.token_file, first.token_file);
      assert.equal(hubConfig.resolveOpsHubToken(second), 'preserved-token-456');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses token_env when supplied without a token', async () => {
    const hubConfig = await import(CORE + 'ops-hub-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-hub-'));
    const originalEnv = process.env.KDK_HUB_TOKEN;
    process.env.KDK_HUB_TOKEN = 'env-token-789';
    try {
      const cfg = hubConfig.saveOpsHubConnection(dir, {
        hub_url: 'https://hub.example.com',
        token_env: 'KDK_HUB_TOKEN',
      });
      assert.equal(cfg.token_env, 'KDK_HUB_TOKEN');
      assert.equal(cfg.token_file, undefined);
      assert.equal(hubConfig.resolveOpsHubToken(cfg), 'env-token-789');
    } finally {
      if (originalEnv === undefined) delete process.env.KDK_HUB_TOKEN;
      else process.env.KDK_HUB_TOKEN = originalEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe hub URLs', async () => {
    const hubConfig = await import(CORE + 'ops-hub-config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-hub-'));
    try {
      assert.throws(() =>
        hubConfig.saveOpsHubConnection(dir, {
          hub_url: 'http://169.254.169.254/latest',
          token_env: 'KDK_HUB_TOKEN',
        }),
      );
      assert.throws(() =>
        hubConfig.saveOpsHubConnection(dir, {
          hub_url: 'file:///etc/passwd',
          token_env: 'KDK_HUB_TOKEN',
        }),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires at least one token source in schema', async () => {
    const hubConfig = await import(CORE + 'ops-hub-config.js');
    const result = hubConfig.OpsHubConfigSchema.safeParse({
      version: 1,
      hub_url: 'https://hub.example.com',
    });
    assert.equal(result.success, false);
  });
});
