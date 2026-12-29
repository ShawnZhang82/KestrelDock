import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadModel(): Record<string, any> {
  const file = path.resolve(process.cwd(), 'web/src/features/fleet/upgrade-job-model.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  vm.runInNewContext(`(function(exports, module){${js}\n})(exports, module);`, { exports: mod.exports, module: mod });
  return mod.exports;
}

const m = loadModel();
const repoRoot = process.cwd();

test('upgrade job view model labels translate states and steps into Chinese', () => {
  assert.equal(m.upgradeJobStateLabel('running', true), '运行中');
  assert.equal(m.upgradeJobStateLabel('succeeded', true), '成功');
  assert.equal(m.upgradeJobStateLabel('failed', true), '失败');
  assert.equal(m.upgradeJobStateLabel('cancelled', true), '已取消');
  assert.equal(m.upgradeJobStateLabel('interrupted', true), '已中断');
  assert.equal(m.upgradeJobStateLabel('running', false), 'Running');
  assert.equal(m.upgradeNodeStatusLabel('skipped', true), '跳过');
  assert.equal(m.upgradeStepLabel('verifying_hub_health', true), '核验 Hub 重启后健康状态');
  assert.equal(m.upgradeStepLabel('custom_step', true), 'custom_step');
});

test('upgrade scope policy & restart-hub option follow execution mode without contradiction', () => {
  assert.deepEqual([...m.allowedUpgradeScopes('local_hub')], ['nodes', 'hub', 'all']);
  assert.deepEqual([...m.allowedUpgradeScopes('hub_proxy')], ['nodes', 'hub', 'all']);
  assert.deepEqual([...m.allowedUpgradeScopes('local_non_hub')], ['nodes']);
  assert.equal(m.isRestartHubOptionEnabled('nodes'), false);
  assert.equal(m.isRestartHubOptionEnabled('hub'), true);
  assert.equal(m.isRestartHubOptionEnabled('all'), true);
});

test('format helpers for scope and duration support detail modal display', () => {
  assert.equal(m.formatUpgradeScope('nodes', true), '仅远端托管节点');
  assert.equal(m.formatUpgradeScope('hub', true), '仅 Hub 控制节点');
  assert.equal(m.formatUpgradeScope('all', true), 'Hub 与全部托管节点');
  assert.equal(m.formatUpgradeScope(null, true), '—');
  assert.equal(m.formatUpgradeDuration('2026-12-29T03:00:00.000Z', '2026-12-29T03:00:02.500Z'), '2.5s');
  assert.equal(m.formatUpgradeDuration('2026-12-29T03:00:00.000Z', '2026-12-29T03:01:05.000Z'), '1m 5s');
  assert.equal(m.formatUpgradeDuration(null, '2026-12-29T03:01:05.000Z'), '—');
});

test('banner surfaces backend error and hub failure message prominently on failed state', () => {
  const banner = m.describeUpgradeJobBanner(
    {
      job_id: 'upg_x',
      state: 'failed',
      current_step: 'failed',
      error: 'Refusing Hub git upgrade while working tree has uncommitted changes: ?? outputs/',
      hub_result: { status: 'failed', message: 'Refusing Hub git upgrade ...' },
    },
    { zh: true },
  );
  assert.equal(banner.tone, 'err');
  assert.ok(banner.detail.includes('?? outputs/'));
  assert.equal(banner.showLogTail, true);
});

test('banners cover interrupted, cancelled, tracking loss and poll errors; active flag stops on tracking loss', () => {
  assert.equal(m.describeUpgradeJobBanner({ state: 'interrupted', error: 'restarted' }, { zh: true }).tone, 'warn');
  assert.equal(m.describeUpgradeJobBanner({ state: 'cancelled' }, { zh: true }).tone, 'warn');
  assert.equal(m.describeUpgradeJobBanner({ state: 'succeeded' }, { zh: true }).tone, 'ok');

  const running = { job_id: 'upg_1', state: 'running' };
  assert.equal(m.isUpgradeJobActive(running, null), true);
  const pollBanner = m.describeUpgradeJobBanner(running, { zh: true, pollError: 'HTTP 502' });
  assert.equal(pollBanner.tone, 'warn');
  assert.ok(pollBanner.detail.includes('HTTP 502'));

  assert.equal(m.isUpgradeJobActive(running, '未找到任务记录'), false);
  assert.equal(m.describeUpgradeJobBanner(running, { zh: true, trackingLost: '未找到任务记录' }).tone, 'warn');
});

test('poll outcome rejects null or mismatched job_id; poll delay backs off on errors', () => {
  assert.deepEqual(
    JSON.parse(JSON.stringify(m.resolveUpgradePollOutcome('upg_a', { job: { job_id: 'upg_a', state: 'succeeded' } }))),
    { kind: 'ok', job: { job_id: 'upg_a', state: 'succeeded' } },
  );
  assert.equal(m.resolveUpgradePollOutcome('upg_a', { job: null }).kind, 'lost');
  assert.equal(m.resolveUpgradePollOutcome('upg_a', { job: { job_id: 'upg_b', state: 'running' } }).kind, 'lost');
  assert.equal(m.nextUpgradePollDelayMs(0), 2000);
  assert.equal(m.nextUpgradePollDelayMs(2), 5000);
});

test('FleetWorkbench polls via self-scheduling setTimeout (not interval starved by onRefresh) and never swallows errors', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'web/src/features/fleet/FleetWorkbench.tsx'), 'utf8');
  assert.equal(src.includes('setInterval('), false, 'upgrade polling must not use resettable setInterval');
  assert.ok(src.includes('setTimeout('), 'expected self-scheduling setTimeout polling');
  assert.ok(src.includes('refreshRef.current'), 'onRefresh must be read via ref rather than effect dependency');
  assert.equal(src.includes('.catch(() => {})'), false, 'poll errors must not be silently swallowed');
  assert.ok(src.includes('getUpgradeStatus(trackedJobId)'), 'polling must follow exact tracked job_id');
});

test('UpgradeSyncSection renders error banners, cancel control, and paginated history list', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'web/src/features/fleet/ops/UpgradeSyncSection.tsx'), 'utf8');
  assert.ok(src.includes('describeUpgradeJobBanner'));
  assert.ok(src.includes('data-cancel-upgrade'));
  assert.ok(src.includes('data-upgrade-history'));
  assert.ok(src.includes('data-upgrade-banner'));
  assert.ok(src.includes('升级 Hub 后重启服务并核验健康'));
  assert.ok(src.includes('isRestartHubOptionEnabled'));
  assert.ok(src.includes('allowedUpgradeScopes'));
  assert.ok(src.includes('hub_proxy'));
  assert.ok(src.includes('data-upgrade-detail-modal'), 'clicking history 查看 must open a visible detail modal');
  assert.ok(src.includes('viewingJobId'), 'history view button must show loading state per clicked job');
  assert.equal(src.includes('data-upgrade-job-panel'), false, 'inline duplicate job detail card above history must be removed');
});
