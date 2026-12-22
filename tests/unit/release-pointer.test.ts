import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ACTIVE_RELEASE_POINTER_FILE,
  getReleaseEntrypointPath,
  initReleasePointer,
  isSafeReleaseDirName,
  promotePendingRelease,
  readReleasePointer,
  selectLaunchRelease,
  stagePendingRelease,
} from '../../dispatcher/core/release-pointer.js';

describe('P26.2 active-release.json atomic pointer & Watchdog self-healing', () => {
  it('validates safe release directory names and rejects traversal or shell metacharacters', () => {
    assert.equal(isSafeReleaseDirName('v0.9.1'), true);
    assert.equal(isSafeReleaseDirName('v0.9.2-abcdef123456'), true);
    assert.equal(isSafeReleaseDirName('v1.2.3-migrated'), true);
    assert.equal(isSafeReleaseDirName('../v0.9.2'), false);
    assert.equal(isSafeReleaseDirName('v0.9.2/../../etc'), false);
    assert.equal(isSafeReleaseDirName('v0.9.2;calc.exe'), false);
    assert.equal(isSafeReleaseDirName('global-npm'), false);
    assert.equal(isSafeReleaseDirName(''), false);
  });

  it('promotes a staged pending release to active upon successful startup', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-release-ptr-promote-'));
    try {
      const initial = initReleasePointer(root, 'v0.9.1-aaa111', () => '2026-12-22T10:00:00.000Z');
      assert.equal(initial.active, 'v0.9.1-aaa111');
      assert.equal(initial.pending, null);
      assert.equal(initial.last_switch_status, 'none');
      assert.equal(fs.existsSync(path.join(root, ACTIVE_RELEASE_POINTER_FILE)), true);

      const staged = stagePendingRelease(root, 'v0.9.2-bbb222', {
        maxAttempts: 2,
        reason: 'hub_upgrade',
        now: () => '2026-12-22T10:01:00.000Z',
      });
      assert.equal(staged.pending, 'v0.9.2-bbb222');
      assert.equal(staged.pending_attempts, 0);
      assert.equal(staged.last_switch_status, 'pending');

      // Watchdog picks pending release on attempt 1
      const launch1 = selectLaunchRelease(root, { now: () => '2026-12-22T10:01:05.000Z' });
      assert.equal(launch1.targetRelease, 'v0.9.2-bbb222');
      assert.equal(launch1.isPending, true);
      assert.equal(launch1.pointer.pending_attempts, 1);

      // Mismatched running release name must not promote
      const wrongPromote = promotePendingRelease(root, 'v0.9.1-aaa111');
      assert.equal(wrongPromote.promoted, false);

      // New kdk serve binds cleanly and promotes pending -> active
      const promoted = promotePendingRelease(root, 'v0.9.2-bbb222', {
        now: () => '2026-12-22T10:01:10.000Z',
      });
      assert.equal(promoted.promoted, true);
      assert.equal(promoted.previousActive, 'v0.9.1-aaa111');
      assert.equal(promoted.pointer?.active, 'v0.9.2-bbb222');
      assert.equal(promoted.pointer?.previous, 'v0.9.1-aaa111');
      assert.equal(promoted.pointer?.pending, null);
      assert.equal(promoted.pointer?.pending_attempts, 0);
      assert.equal(promoted.pointer?.last_switch_status, 'promoted');

      // Subsequent Watchdog boot launches active cleanly
      const launch2 = selectLaunchRelease(root);
      assert.equal(launch2.targetRelease, 'v0.9.2-bbb222');
      assert.equal(launch2.isPending, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('autonomously rolls back to previous active release after pending startup crashes exhaust budget', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-release-ptr-rollback-'));
    try {
      initReleasePointer(root, 'v0.9.1-good', () => '2026-12-22T10:00:00.000Z');
      stagePendingRelease(root, 'v0.9.2-bad', { maxAttempts: 2 });

      // Attempt 1 crashes before promotePendingRelease() is reached
      const attempt1 = selectLaunchRelease(root);
      assert.equal(attempt1.targetRelease, 'v0.9.2-bad');
      assert.equal(attempt1.isPending, true);
      assert.equal(attempt1.pointer.pending_attempts, 1);

      // Attempt 2 crashes before promotePendingRelease() is reached
      const attempt2 = selectLaunchRelease(root);
      assert.equal(attempt2.targetRelease, 'v0.9.2-bad');
      assert.equal(attempt2.isPending, true);
      assert.equal(attempt2.pointer.pending_attempts, 2);

      // Attempt 3: Watchdog autonomously rolls back without Hub RPC
      const recovery = selectLaunchRelease(root, { now: () => '2026-12-22T10:02:00.000Z' });
      assert.equal(recovery.targetRelease, 'v0.9.1-good');
      assert.equal(recovery.isPending, false);
      assert.equal(recovery.rolledBackFrom, 'v0.9.2-bad');
      assert.equal(recovery.pointer.active, 'v0.9.1-good');
      assert.equal(recovery.pointer.pending, null);
      assert.equal(recovery.pointer.pending_attempts, 0);
      assert.equal(recovery.pointer.last_switch_status, 'rolled_back');
      assert.ok(recovery.pointer.last_switch_reason?.includes('v0.9.2-bad'));

      // Persisted state reflects rollback
      const reloaded = readReleasePointer(root);
      assert.equal(reloaded?.active, 'v0.9.1-good');
      assert.equal(reloaded?.pending, null);
      assert.equal(reloaded?.last_switch_status, 'rolled_back');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('immediately rolls back when pending entrypoint is missing on disk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-release-ptr-missing-'));
    try {
      initReleasePointer(root, 'v0.9.1-good');
      stagePendingRelease(root, 'v0.9.2-missing', { maxAttempts: 2 });

      const activeEntry = getReleaseEntrypointPath(root, 'v0.9.1-good');
      fs.mkdirSync(path.dirname(activeEntry), { recursive: true });
      fs.writeFileSync(activeEntry, '// ok\n');

      const recovery = selectLaunchRelease(root, { verifyEntrypointExists: true });
      assert.equal(recovery.targetRelease, 'v0.9.1-good');
      assert.equal(recovery.isPending, false);
      assert.equal(recovery.rolledBackFrom, 'v0.9.2-missing');
      assert.equal(recovery.pointer.last_switch_status, 'rolled_back');
      assert.ok(recovery.pointer.last_switch_reason?.startsWith('pending_entrypoint_missing:'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses UTF-8 BOM-prefixed active-release.json written by Windows PowerShell 5.1 and rewrites without BOM', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-release-ptr-bom-'));
    try {
      const pointerPath = path.join(root, ACTIVE_RELEASE_POINTER_FILE);
      const bomPayload = {
        schema_version: 1,
        active: 'v0.9.1-good',
        pending: 'v0.9.2-bom',
        pending_attempts: 0,
        max_pending_attempts: 2,
        previous: null,
        updated_at: '2026-12-22T15:00:00.000Z',
        last_switch_status: 'pending',
        last_switch_reason: 'ps51_bom_test',
        last_switch_at: '2026-12-22T15:00:00.000Z',
      };
      const bytesWithBom = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify(bomPayload, null, 2), 'utf8'),
      ]);
      fs.writeFileSync(pointerPath, bytesWithBom);

      const loaded = readReleasePointer(root);
      assert.equal(loaded?.active, 'v0.9.1-good');
      assert.equal(loaded?.pending, 'v0.9.2-bom');
      assert.equal(loaded?.last_switch_status, 'pending');

      const launch = selectLaunchRelease(root, { now: () => '2026-12-22T15:00:05.000Z' });
      assert.equal(launch.targetRelease, 'v0.9.2-bom');
      assert.equal(launch.pointer.pending_attempts, 1);

      const promoted = promotePendingRelease(root, 'v0.9.2-bom', {
        now: () => '2026-12-22T15:00:10.000Z',
      });
      assert.equal(promoted.promoted, true);
      assert.equal(promoted.pointer?.active, 'v0.9.2-bom');
      assert.equal(promoted.pointer?.previous, 'v0.9.1-good');
      assert.equal(promoted.pointer?.pending, null);

      const rewrittenBytes = fs.readFileSync(pointerPath);
      assert.notDeepEqual(
        Array.from(rewrittenBytes.subarray(0, 3)),
        [0xef, 0xbb, 0xbf],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
