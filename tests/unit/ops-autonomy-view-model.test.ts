import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadModel(): Record<string, any> {
  const file = path.resolve(process.cwd(), 'web/src/features/ops/ops-autonomy-model.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  return m.exports;
}

test('validateAutonomyDraftLocal returns [] for server defaults', () => {
  const m = loadModel();
  assert.equal(typeof m.getDefaultAutonomyDraft, 'function');
  assert.equal(typeof m.validateAutonomyDraftLocal, 'function');
  assert.equal(m.validateAutonomyDraftLocal(m.getDefaultAutonomyDraft()).length, 0);
});

test('validateAutonomyDraftLocal flags every out-of-range field', () => {
  const m = loadModel();
  const base = m.getDefaultAutonomyDraft();

  const cases: Array<[string, (d: any) => void, RegExp]> = [
    ['min_offline_seconds below 180', (d) => { d.actions.restart_managed_node_service.min_offline_seconds = 60; }, /180/],
    ['max_items_per_run above 50', (d) => { d.actions.hygiene_temp_cleanup.max_items_per_run = 100; }, /50/],
    ['cooldown_minutes below 30', (d) => { d.actions.restart_managed_node_service.cooldown_minutes = 10; }, /30/],
    ['max_per_node_per_day above 2', (d) => { d.actions.restart_managed_node_service.max_per_node_per_day = 5; }, /2/],
    ['min_consecutive_probe_failures below 3', (d) => { d.actions.restart_managed_node_service.min_consecutive_probe_failures = 1; }, /3/],
    ['max_bytes_per_run above 5 GiB', (d) => { d.actions.hygiene_temp_cleanup.max_bytes_per_run = 6 * 1024 ** 3; }, /5368709120|5 GiB|字节/],
    ['circuit_breaker.max_consecutive_failures above 5', (d) => { d.circuit_breaker.max_consecutive_failures = 10; }, /5/],
    ['min_age_hours below 24', (d) => { d.actions.hygiene_temp_cleanup.min_age_hours = 2; }, /24/],
  ];

  for (const [label, mutate, pattern] of cases) {
    const draft = JSON.parse(JSON.stringify(base));
    mutate(draft);
    const errors = m.validateAutonomyDraftLocal(draft);
    assert.ok(errors.length > 0, `${label} must produce errors`);
    assert.ok(
      errors.some((e: string) => pattern.test(e)),
      `${label} must mention bound ${pattern}: got ${JSON.stringify(errors)}`,
    );
  }

  // Non-finite values are also rejected
  const nanDraft = JSON.parse(JSON.stringify(base));
  nanDraft.actions.hygiene_temp_cleanup.max_bytes_per_run = Number.NaN;
  assert.ok(m.validateAutonomyDraftLocal(nanDraft).length > 0);
});

test('mergeAutonomyDraft fills defaults for partial/malformed input and forces hard-floor auto=false', () => {
  const m = loadModel();
  assert.equal(typeof m.mergeAutonomyDraft, 'function');

  const merged = m.mergeAutonomyDraft({ actions: { release_rollout: { auto: true } } });
  assert.equal(merged.actions.release_rollout.auto, false, 'hard-floor auto forced false');
  assert.equal(merged.actions.hub_service_restart.auto, false);
  assert.equal(merged.actions.set_role_concurrency_limit.auto, false);
  assert.equal(merged.actions.hygiene_temp_cleanup.max_items_per_run, 30, 'defaults filled');
  assert.equal(merged.actions.hygiene_temp_cleanup.min_age_hours, 24);
  assert.equal(merged.circuit_breaker.max_consecutive_failures, 2);
  assert.equal(merged.enabled, true);

  const malformed = m.mergeAutonomyDraft(null);
  assert.equal(malformed.actions.hygiene_temp_cleanup.max_bytes_per_run, 5368709120);
  assert.equal(m.validateAutonomyDraftLocal(malformed).length, 0);

  const badTypes = m.mergeAutonomyDraft({
    enabled: 'yes',
    actions: { hygiene_temp_cleanup: { max_items_per_run: 'many', min_age_hours: 48 } },
  });
  assert.equal(badTypes.enabled, true, 'non-boolean enabled falls back to default');
  assert.equal(badTypes.actions.hygiene_temp_cleanup.max_items_per_run, 30, 'non-number falls back to default');
  assert.equal(badTypes.actions.hygiene_temp_cleanup.min_age_hours, 48, 'valid number merged');
});

test('normalizeAutonomyDraftForSave forces hard floors and never mutates input', () => {
  const m = loadModel();
  assert.equal(typeof m.normalizeAutonomyDraftForSave, 'function');

  const draft = m.getDefaultAutonomyDraft();
  (draft as any).actions.release_rollout.auto = true;
  (draft as any).actions.hub_service_restart.auto = true;
  (draft as any).actions.set_role_concurrency_limit.auto = true;
  const snapshot = JSON.stringify(draft);

  const out = m.normalizeAutonomyDraftForSave(draft);
  assert.equal(out.actions.release_rollout.auto, false);
  assert.equal(out.actions.hub_service_restart.auto, false);
  assert.equal(out.actions.set_role_concurrency_limit.auto, false);
  assert.equal(JSON.stringify(draft), snapshot, 'input draft must not be mutated');
  assert.notEqual(out, draft, 'output must be a clone');
});

test('buildHubConnectionPayload trims and omits blank token/token_env', () => {
  const m = loadModel();
  assert.equal(typeof m.buildHubConnectionPayload, 'function');

  const blank = m.buildHubConnectionPayload({ hub_url: '  http://100.104.252.87:8790  ', token: '  ', token_env: '' });
  assert.equal(blank.hub_url, 'http://100.104.252.87:8790');
  assert.ok(!('token' in blank), 'blank token must be omitted so server preserves saved token');
  assert.ok(!('token_env' in blank), 'empty token_env must be omitted');

  const full = m.buildHubConnectionPayload({
    hub_url: ' http://hub.local:8790 ',
    hub_node_id: ' kdk-hub ',
    token_env: ' OPS_HUB_TOKEN ',
    token: ' secret ',
  });
  // Round-trip through JSON: objects from the VM realm carry a foreign
  // prototype, so compare plain data only.
  assert.deepEqual(JSON.parse(JSON.stringify(full)), {
    hub_url: 'http://hub.local:8790',
    hub_node_id: 'kdk-hub',
    token_env: 'OPS_HUB_TOKEN',
    token: 'secret',
  });

  const noNode = m.buildHubConnectionPayload({ hub_url: 'http://hub.local:8790' });
  assert.ok(!('hub_node_id' in noNode), 'hub_node_id omitted when not provided');
});

test('isAutoEditableActionKey whitelists exactly 4 actions', () => {
  const m = loadModel();
  assert.equal(typeof m.isAutoEditableActionKey, 'function');
  for (const key of ['hygiene_temp_cleanup', 'retention_quarantine_apply', 'restart_managed_node_service', 'hub_cache_warm']) {
    assert.equal(m.isAutoEditableActionKey(key), true, `${key} must be auto-editable`);
  }
  for (const key of ['release_rollout', 'hub_service_restart', 'set_role_concurrency_limit']) {
    assert.equal(m.isAutoEditableActionKey(key), false, `${key} must stay approval-only`);
  }
  assert.equal(m.isAutoEditableActionKey('unknown_action'), false);
});
