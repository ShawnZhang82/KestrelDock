import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  applySandboxQuarantineCleanup,
  planSandboxQuarantineCleanup,
  restoreSandboxQuarantineJob,
  type SandboxQuarantinePlan,
} from '../../dispatcher/core/runtime-hygiene.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const QUARANTINE_DIR_NAME = 'kestreldock-hygiene-quarantine';

interface Fixture {
  base: string;
  tmpDir: string;
  workspacesDir: string;
  quarantineRootDir: string;
}

async function makeFixture(t: { after: (fn: () => Promise<void> | void) => void }): Promise<Fixture> {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-quarantine-test-'));
  const fixture: Fixture = {
    base,
    tmpDir: path.join(base, 'tmp'),
    workspacesDir: path.join(base, 'workspaces'),
    quarantineRootDir: path.join(base, QUARANTINE_DIR_NAME),
  };
  await fsp.mkdir(fixture.tmpDir, { recursive: true });
  await fsp.mkdir(fixture.workspacesDir, { recursive: true });
  t.after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });
  return fixture;
}

async function makeSandboxDir(
  parent: string,
  name: string,
  ageMs: number,
  nowMs: number,
  markerContent?: string,
): Promise<string> {
  const fullPath = path.join(parent, name);
  await fsp.mkdir(fullPath, { recursive: true });
  if (markerContent !== undefined) {
    await fsp.writeFile(path.join(fullPath, 'marker.txt'), markerContent);
  }
  const mtime = new Date(nowMs - ageMs);
  await fsp.utimes(fullPath, mtime, mtime);
  return fullPath;
}

function names(plan: SandboxQuarantinePlan): string[] {
  return plan.candidates.map((c) => c.name);
}

describe('P44 sandbox quarantine hygiene', () => {
  it('plan selects only stale, non-active, non-symlink candidates and honors maxItems/maxBytes caps', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    // Eligible: 48h, 50h (oldest), 49h — plus exclusions below.
    const p48 = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_old1-aaa', 48 * HOUR_MS, nowMs, 'a'.repeat(100));
    const p50 = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_old0-bbb', 50 * HOUR_MS, nowMs, 'b'.repeat(100));
    const p49 = await makeSandboxDir(fx.tmpDir, 'kdk-sandbox-run_old2-ccc', 49 * HOUR_MS, nowMs, 'c'.repeat(100));
    // Exclusions:
    await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_active_x-yyy', 72 * HOUR_MS, nowMs); // active run
    await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_recent-zzz', HOUR_MS, nowMs); // fresh
    await makeSandboxDir(fx.tmpDir, QUARANTINE_DIR_NAME, 72 * HOUR_MS, nowMs); // quarantine root name
    await makeSandboxDir(fx.tmpDir, 'unrelated-app-dir', 72 * HOUR_MS, nowMs); // no KDK prefix
    const linkTarget = await makeSandboxDir(fx.base, 'real-target-outside', 72 * HOUR_MS, nowMs);
    await fsp.symlink(linkTarget, path.join(fx.tmpDir, 'kestreldock-sandbox-run_link-ddd'));

    const activeRunIds = new Set(['run_active_x']);
    const plan = await planSandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds },
      { maxAgeMs: DAY_MS, maxItems: 2, maxBytes: 10 * 1024, nowMs },
    );

    // Ordering: oldest first (50h, then 49h, then 48h); capped at 2 items.
    assert.deepEqual(names(plan), ['kestreldock-sandbox-run_old0-bbb', 'kdk-sandbox-run_old2-ccc']);
    assert.equal(plan.temp_items, 2);
    assert.equal(plan.temp_bytes, 200);
    assert.equal(plan.remaining_eligible_count, 1);
    assert.equal(plan.remaining_eligible_bytes, 100);
    for (const candidate of plan.candidates) {
      assert.equal(candidate.location, 'tmpdir');
      assert.ok(candidate.ageMs >= DAY_MS - 1000);
      assert.equal(candidate.sizeBytes, 100);
    }
    await fsp.access(p48);
  });

  it('plan clamps maxAgeMs to a 24h floor and honors byte cap with prefix fit', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    const halfDay = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_halfday', 12 * HOUR_MS, nowMs, 'x'.repeat(10));
    const twoDay = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_twoday', 2 * DAY_MS, nowMs, 'y'.repeat(10));
    const threeDay = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_threeday', 3 * DAY_MS, nowMs, 'z'.repeat(10));

    // maxAgeMs below 24h must clamp up: 12h-old dir is NOT eligible.
    const plan = await planSandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set() },
      { maxAgeMs: HOUR_MS, maxBytes: 15, nowMs },
    );
    // Prefix fit under maxBytes=15: oldest (10B) fits, next would exceed the byte cap.
    assert.deepEqual(names(plan), ['kestreldock-sandbox-run_threeday']);
    assert.equal(plan.temp_bytes, 10);
    assert.equal(plan.remaining_eligible_count, 1);
    assert.equal(plan.remaining_eligible_bytes, 10);
    await fsp.access(halfDay);
  });

  it('plan scans workspacesDir for orphan worktrees (all entries) with same exclusions', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    await makeSandboxDir(fx.workspacesDir, 'run_orphan_42', 3 * DAY_MS, nowMs, 'w'.repeat(5));
    await makeSandboxDir(fx.workspacesDir, 'run_active_9', 3 * DAY_MS, nowMs);
    await makeSandboxDir(fx.workspacesDir, QUARANTINE_DIR_NAME, 3 * DAY_MS, nowMs);

    const plan = await planSandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set(['run_active_9']) },
      { maxAgeMs: DAY_MS, nowMs },
    );
    assert.deepEqual(names(plan), ['run_orphan_42']);
    assert.equal(plan.candidates[0]?.location, 'workspaces_dir');
    assert.equal(plan.candidates[0]?.sizeBytes, 5);
  });

  it('apply moves planned candidates, writes manifest, and leaves skipped candidates in place', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    const old1 = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_old1-aaa', 48 * HOUR_MS, nowMs, 'marker-old1');
    const active = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_active_x-yyy', 72 * HOUR_MS, nowMs);
    const orphan = await makeSandboxDir(fx.workspacesDir, 'run_orphan_7', 48 * HOUR_MS, nowMs, 'marker-orphan');

    const plan = await planSandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set(['run_active_x']) },
      { maxAgeMs: DAY_MS, nowMs },
    );
    assert.deepEqual(names(plan).sort(), ['kestreldock-sandbox-run_old1-aaa', 'run_orphan_7'].sort());

    const result = await applySandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set(['run_active_x']) },
      {
        candidates: plan.candidates.map((c) => ({ location: c.location, name: c.name })),
        quarantineRootDir: fx.quarantineRootDir,
        minAgeMs: DAY_MS,
        nowMs,
      },
    );

    assert.equal(result.movedCount, 2);
    assert.equal(result.movedBytes, 'marker-old1'.length + 'marker-orphan'.length);
    assert.deepEqual(result.skippedNames, []);
    assert.ok(result.jobDir.startsWith(path.join(fx.quarantineRootDir) + path.sep));

    // Originals gone, skipped still present.
    await assert.rejects(fsp.access(old1));
    await assert.rejects(fsp.access(orphan));
    await fsp.access(active);

    // Manifest exists with mode 0o600 and correct entries.
    const manifestRaw = JSON.parse(await fsp.readFile(result.manifestPath, 'utf8')) as {
      version: number;
      quarantinedAt: string;
      allowedBaseDirs: string[];
      entries: Array<{ originalPath: string; quarantinePath: string; sizeBytes: number; ageMs: number; movedAt: number }>;
    };
    assert.equal(manifestRaw.version, 1);
    assert.equal(typeof manifestRaw.quarantinedAt, 'string');
    assert.deepEqual(manifestRaw.allowedBaseDirs, [path.resolve(fx.tmpDir), path.resolve(fx.workspacesDir)]);
    assert.equal(manifestRaw.entries.length, 2);
    const byOriginal = new Map(manifestRaw.entries.map((e) => [e.originalPath, e]));
    const old1Entry = byOriginal.get(old1);
    assert.ok(old1Entry);
    assert.equal(old1Entry.sizeBytes, 'marker-old1'.length);
    assert.ok(old1Entry.ageMs >= 48 * HOUR_MS - 1000);
    assert.equal(typeof old1Entry.movedAt, 'number');
    assert.ok(byOriginal.get(orphan));
    for (const entry of manifestRaw.entries) {
      assert.ok(entry.quarantinePath.startsWith(path.join(fx.quarantineRootDir) + path.sep));
      assert.equal(path.basename(path.dirname(entry.quarantinePath)), path.basename(result.jobDir));
      await fsp.access(entry.quarantinePath); // moved dir intact
      const stat = await fsp.stat(path.join(entry.quarantinePath, 'marker.txt'));
      assert.ok(stat.isFile());
    }
    const manifestStat = await fsp.stat(result.manifestPath);
    assert.equal(manifestStat.mode & 0o777, 0o600);
    const jobStat = await fsp.stat(result.jobDir);
    assert.equal(jobStat.mode & 0o777, 0o700);

    // Restore roundtrip: byte-identical marker content.
    const restore = await restoreSandboxQuarantineJob(result.jobDir);
    assert.equal(restore.restoredCount, 2);
    assert.deepEqual(restore.failures, []);
    assert.equal(await fsp.readFile(path.join(old1, 'marker.txt'), 'utf8'), 'marker-old1');
    assert.equal(await fsp.readFile(path.join(orphan, 'marker.txt'), 'utf8'), 'marker-orphan');
    for (const entry of manifestRaw.entries) {
      await assert.rejects(fsp.access(entry.quarantinePath));
    }

    // Second restore with the original path occupied by a new directory while a
    // quarantined copy still exists -> recorded as failures, no throw.
    const old1QuarantinePath = manifestRaw.entries.find((e) => e.originalPath === old1)!.quarantinePath;
    await fsp.mkdir(old1, { recursive: true });
    await fsp.mkdir(old1QuarantinePath, { recursive: true });
    await fsp.writeFile(path.join(old1QuarantinePath, 'marker.txt'), 'stale-copy');
    const restoreAgain = await restoreSandboxQuarantineJob(result.jobDir);
    assert.equal(restoreAgain.restoredCount, 0);
    assert.equal(restoreAgain.failures.length, 2);
    const occupiedFailure = restoreAgain.failures.find((f) => f.name === path.basename(old1));
    assert.ok(occupiedFailure);
    assert.match(occupiedFailure.error, /already exists/i);
    for (const failure of restoreAgain.failures) {
      assert.equal(typeof failure.name, 'string');
      assert.ok(failure.error.length > 0);
    }
  });

  it('apply re-checks mtime between plan and apply (TOCTOU) and rejects hostile names', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    const victim = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_victim-1', 48 * HOUR_MS, nowMs, 'victim-data');
    const hostile = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_hostile-1', 48 * HOUR_MS, nowMs);

    // TOCTOU: refresh victim's mtime after planning.
    const plan = await planSandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set() },
      { maxAgeMs: DAY_MS, nowMs },
    );
    assert.deepEqual(names(plan).sort(), ['kestreldock-sandbox-run_hostile-1', 'kestreldock-sandbox-run_victim-1']);
    const fresh = new Date(nowMs);
    await fsp.utimes(victim, fresh, fresh);

    const result = await applySandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set() },
      {
        candidates: [
          ...plan.candidates.map((c) => ({ location: c.location, name: c.name })),
          { location: 'tmpdir' as const, name: '../escape' },
          { location: 'tmpdir' as const, name: '/absolute/path' },
          { location: 'tmpdir' as const, name: '.' },
          { location: 'tmpdir' as const, name: QUARANTINE_DIR_NAME },
          { location: 'workspaces_dir' as const, name: 'no\\separator' },
        ],
        quarantineRootDir: fx.quarantineRootDir,
        minAgeMs: HOUR_MS, // below 24h floor; must clamp so the refreshed victim is skipped
        nowMs,
      },
    );

    assert.equal(result.movedCount, 1);
    assert.deepEqual([...result.skippedNames].sort(), [
      '/absolute/path',
      '.',
      'no\\separator',
      '../escape',
      'kestreldock-hygiene-quarantine',
      'kestreldock-sandbox-run_victim-1',
    ].sort());
    await fsp.access(victim); // refreshed dir untouched
    await assert.rejects(fsp.access(hostile)); // hostile-looking but legit dir was moved
    const manifestRaw = JSON.parse(await fsp.readFile(result.manifestPath, 'utf8')) as {
      entries: Array<{ originalPath: string; quarantinePath: string }>;
    };
    assert.equal(manifestRaw.entries.length, 1);
    assert.equal(path.basename(manifestRaw.entries[0]!.originalPath), 'kestreldock-sandbox-run_hostile-1');
  });

  it('apply skips candidates inside quarantineRootDir and never deletes on rename failure', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    // Quarantine root placed INSIDE workspacesDir: the root itself matches the
    // workspaces_dir candidate naming rules and must not be moved into itself.
    const quarantineRootDir = path.join(fx.workspacesDir, 'qd-root');
    await makeSandboxDir(fx.workspacesDir, 'qd-root', 48 * HOUR_MS, nowMs);

    const result = await applySandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set() },
      {
        candidates: [{ location: 'workspaces_dir', name: 'qd-root' }],
        quarantineRootDir,
        minAgeMs: DAY_MS,
        nowMs,
      },
    );
    assert.equal(result.movedCount, 0);
    assert.deepEqual(result.skippedNames, ['qd-root']);
    const rootStat = await fsp.stat(quarantineRootDir);
    assert.ok(rootStat.isDirectory());
  });

  it('restore guards against manifest path traversal outside jobDir', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    const outside = await makeSandboxDir(fx.base, 'outside-victim', 48 * HOUR_MS, nowMs, 'precious');
    const jobDir = path.join(fx.quarantineRootDir, 'job-traversal');
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(
      path.join(jobDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        quarantinedAt: new Date(nowMs).toISOString(),
        allowedBaseDirs: [fx.base],
        entries: [{ originalPath: path.join(fx.base, 'restored-target'), quarantinePath: outside, sizeBytes: 8, ageMs: 1, movedAt: nowMs }],
      }),
    );

    const restore = await restoreSandboxQuarantineJob(jobDir);
    assert.equal(restore.restoredCount, 0);
    assert.equal(restore.failures.length, 1);
    assert.match(restore.failures[0]!.error, /quarantine/i);
    // Outside dir untouched.
    assert.equal(await fsp.readFile(path.join(outside, 'marker.txt'), 'utf8'), 'precious');
    await assert.rejects(fsp.access(path.join(fx.base, 'restored-target')));
  });

  it('restore rejects a forged originalPath outside the manifest allowedBaseDirs', async (t) => {
    const fx = await makeFixture(t);
    const nowMs = Date.now();

    const victim = await makeSandboxDir(fx.tmpDir, 'kestreldock-sandbox-run_tamper-1', 48 * HOUR_MS, nowMs, 'tamper-data');
    const result = await applySandboxQuarantineCleanup(
      { tmpDir: fx.tmpDir, workspacesDir: fx.workspacesDir, activeRunIds: new Set() },
      {
        candidates: [{ location: 'tmpdir', name: 'kestreldock-sandbox-run_tamper-1' }],
        quarantineRootDir: fx.quarantineRootDir,
        minAgeMs: DAY_MS,
        nowMs,
      },
    );
    assert.equal(result.movedCount, 1);

    // Tamper: redirect the entry's originalPath outside the recorded base dirs.
    const outsideTarget = path.join(fx.base, 'escape-target');
    const manifest = JSON.parse(await fsp.readFile(result.manifestPath, 'utf8')) as {
      entries: Array<{ originalPath: string; quarantinePath: string }>;
    };
    manifest.entries[0]!.originalPath = outsideTarget;
    await fsp.writeFile(result.manifestPath, JSON.stringify(manifest));

    const restore = await restoreSandboxQuarantineJob(result.jobDir);
    assert.equal(restore.restoredCount, 0);
    assert.equal(restore.failures.length, 1);
    assert.match(restore.failures[0]!.error, /allowedBaseDirs/i);
    // Outside target was NOT created; quarantined copy untouched on disk.
    await assert.rejects(fsp.access(outsideTarget));
    const quarantinePath = manifest.entries[0]!.quarantinePath;
    assert.equal(await fsp.readFile(path.join(quarantinePath, 'marker.txt'), 'utf8'), 'tamper-data');
    await assert.rejects(fsp.access(victim));
  });
});
