import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

// The ops-autonomy wrappers are exercised through their runtime presence first
// (see P44 task 2 TDD flow), so they are typed structurally here.
interface OpsLedgerLike {
  ledgerId: string;
  idempotencyKey: string;
  actionKind: string;
  targetNodeId: string | null;
  decision: string;
  status: string;
  reasons: string[];
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  verification: Record<string, unknown> | null;
  workflowRunId: string | null;
  approvalNodeId: string | null;
  initiator: string;
  actor: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

type OpsStore = StateStore & {
  opsGetLedgerByIdempotencyKey: (key: string) => OpsLedgerLike | null;
  opsInsertLedger: (rec: Record<string, unknown>) => void;
  opsGetLedger: (ledgerId: string) => OpsLedgerLike | null;
  opsClaimLedgerForExecution: (ledgerId: string) => boolean;
  opsFinishLedger: (
    ledgerId: string,
    status: 'succeeded' | 'failed' | 'blocked',
    resultJson: unknown,
    verificationJson: unknown,
  ) => void;
  opsReopenFailedLedger: (ledgerId: string) => void;
  opsReapStaleExecutingLedger: (olderThanIso: string, nowIso?: string) => number;
  opsListRecentLedger: (limit: number, actionKind?: string) => OpsLedgerLike[];
  opsListRecentTerminalByAction: (
    actionKind: string,
    sinceIso: string,
    limit: number,
  ) => Array<{ status: 'succeeded' | 'failed'; finishedAt: string | null }>;
  opsCountAutoAttemptsSince: (actionKind: string, targetNodeId: string, sinceIso: string) => number;
  opsGetCircuit: (actionKind: string) => { openUntil: string | null; consecutiveFailures: number } | null;
  opsUpsertCircuit: (actionKind: string, openUntil: string | null, consecutiveFailures: number) => void;
};

const asOps = (store: StateStore): OpsStore => store as unknown as OpsStore;

async function makeDir(t: import('node:test').TestContext): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ops-autonomy-'));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function openStore(dir: string): StateStore {
  return new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
}

let seq = 0;
function ledgerInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  seq += 1;
  return {
    ledgerId: `led_${seq}`,
    idempotencyKey: `idem_${seq}`,
    actionKind: 'node.restart',
    targetNodeId: 'node-a',
    decision: 'auto',
    status: 'pending_decision',
    reasons: ['policy says restart'],
    params: {},
    result: null,
    verification: null,
    workflowRunId: null,
    approvalNodeId: null,
    initiator: 'ops-agent',
    actor: 'ops-agent@local',
    ...overrides,
  };
}

test('schema initializes idempotently across sequential StateStore instances on the same DB file', async (t) => {
  const dir = await makeDir(t);
  const storeA = openStore(dir);
  asOps(storeA).opsInsertLedger(ledgerInput({ idempotencyKey: 'idem_persist', ledgerId: 'led_persist' }));
  storeA.close();

  const storeB = openStore(dir);
  const reloaded = asOps(storeB).opsGetLedger('led_persist');
  assert.equal(reloaded?.idempotencyKey, 'idem_persist');
  assert.equal(reloaded?.actionKind, 'node.restart');
  storeB.close();

  // A third open on the same file must not fail on existing tables.
  const storeC = openStore(dir);
  assert.equal(asOps(storeC).opsListRecentLedger(10).length, 1);
  storeC.close();
});

test('insertLedger + getLedgerByIdempotencyKey roundtrip and duplicate idempotency key throws', async (t) => {
  const dir = await makeDir(t);
  const store2 = openStore(dir);
  t.after(() => store2.close());
  const rec = ledgerInput({
    reasons: ['cpu throttle', 'memory pressure'],
    params: { restartMode: 'graceful', delaySeconds: 5 },
  });
  asOps(store2).opsInsertLedger(rec);

  const loaded = asOps(store2).opsGetLedgerByIdempotencyKey(String(rec['idempotencyKey']));
  assert.equal(loaded?.ledgerId, rec['ledgerId']);
  assert.deepEqual(loaded?.reasons, ['cpu throttle', 'memory pressure']);
  assert.deepEqual(loaded?.params, { restartMode: 'graceful', delaySeconds: 5 });
  assert.equal(loaded?.status, 'pending_decision');
  assert.equal(typeof loaded?.createdAt, 'string');

  assert.throws(
    () => asOps(store2).opsInsertLedger(ledgerInput({ idempotencyKey: String(rec['idempotencyKey']) })),
    /UNIQUE|constraint/i,
  );
});

test('claimLedgerForExecution is atomic: first claim wins, later claims return false', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const rec = ledgerInput();
  asOps(store).opsInsertLedger(rec);
  const ledgerId = String(rec['ledgerId']);

  assert.equal(asOps(store).opsClaimLedgerForExecution(ledgerId), true);
  assert.equal(asOps(store).opsClaimLedgerForExecution(ledgerId), false);
  const claimed = asOps(store).opsGetLedger(ledgerId);
  assert.equal(claimed?.status, 'executing');
  assert.equal(typeof claimed?.startedAt, 'string');

  asOps(store).opsFinishLedger(ledgerId, 'succeeded', { summary: 'ok' }, { checks: [] });
  assert.equal(asOps(store).opsClaimLedgerForExecution(ledgerId), false);
});

test('finishLedger stores result/verification; reopenFailedLedger resets failed rows only', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const ok = ledgerInput({ ledgerId: 'led_ok', idempotencyKey: 'idem_ok' });
  asOps(store).opsInsertLedger(ok);
  asOps(store).opsClaimLedgerForExecution('led_ok');
  asOps(store).opsFinishLedger('led_ok', 'succeeded', { summary: 'restarted' }, { check: 'ping ok' });
  const finished = asOps(store).opsGetLedger('led_ok');
  assert.equal(finished?.status, 'succeeded');
  assert.deepEqual(finished?.result, { summary: 'restarted' });
  assert.deepEqual(finished?.verification, { check: 'ping ok' });
  assert.equal(typeof finished?.finishedAt, 'string');

  const failed = ledgerInput({ ledgerId: 'led_fail', idempotencyKey: 'idem_fail' });
  asOps(store).opsInsertLedger(failed);
  asOps(store).opsClaimLedgerForExecution('led_fail');
  asOps(store).opsFinishLedger('led_fail', 'failed', { error: 'node unreachable' }, null);
  assert.equal(asOps(store).opsGetLedger('led_fail')?.status, 'failed');

  asOps(store).opsReopenFailedLedger('led_fail');
  const reopened = asOps(store).opsGetLedger('led_fail');
  assert.equal(reopened?.status, 'pending_decision');
  assert.equal(reopened?.finishedAt, null);
  assert.equal(reopened?.result, null);
  assert.equal(reopened?.verification, null);

  // Terminal succeeded rows are untouched by reopen.
  asOps(store).opsReopenFailedLedger('led_ok');
  assert.equal(asOps(store).opsGetLedger('led_ok')?.status, 'succeeded');
});

test('opsCountAutoAttemptsSince counts auto executing/succeeded/failed rows for the node since cutoff', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const since = '2026-12-27T00:00:00.000Z';
  const insert = (overrides: Record<string, unknown>) =>
    asOps(store).opsInsertLedger(ledgerInput(overrides));

  insert({ ledgerId: 'led_c1', idempotencyKey: 'idem_c1', status: 'executing', createdAt: '2026-12-27T01:00:00.000Z' });
  insert({ ledgerId: 'led_c2', idempotencyKey: 'idem_c2', status: 'succeeded', createdAt: '2026-12-27T02:00:00.000Z' });
  insert({ ledgerId: 'led_c3', idempotencyKey: 'idem_c3', status: 'failed', createdAt: '2026-12-27T03:00:00.000Z' });
  // require_approval rows never count toward the auto budget.
  insert({ ledgerId: 'led_c4', idempotencyKey: 'idem_c4', decision: 'require_approval', status: 'failed', createdAt: '2026-12-27T03:30:00.000Z' });
  // Other nodes do not count.
  insert({ ledgerId: 'led_c5', idempotencyKey: 'idem_c5', targetNodeId: 'node-b', status: 'succeeded', createdAt: '2026-12-27T04:00:00.000Z' });
  // Rows older than the cutoff do not count.
  insert({ ledgerId: 'led_c6', idempotencyKey: 'idem_c6', status: 'succeeded', createdAt: '2026-12-26T23:00:00.000Z' });
  // Still-pending rows are not attempts yet.
  insert({ ledgerId: 'led_c7', idempotencyKey: 'idem_c7', status: 'pending_decision', createdAt: '2026-12-27T05:00:00.000Z' });

  assert.equal(asOps(store).opsCountAutoAttemptsSince('node.restart', 'node-a', since), 3);
  assert.equal(asOps(store).opsCountAutoAttemptsSince('node.restart', 'node-b', since), 1);
  assert.equal(asOps(store).opsCountAutoAttemptsSince('node.update', 'node-a', since), 0);
});

test('opsListRecentLedger orders by created_at DESC then rowid DESC and clamps limit', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const insert = (overrides: Record<string, unknown>) =>
    asOps(store).opsInsertLedger(ledgerInput(overrides));

  insert({ ledgerId: 'led_r1', idempotencyKey: 'idem_r1', createdAt: '2026-12-27T01:00:00.000Z' });
  insert({ ledgerId: 'led_r2', idempotencyKey: 'idem_r2', createdAt: '2026-12-27T03:00:00.000Z' });
  insert({ ledgerId: 'led_r3', idempotencyKey: 'idem_r3', createdAt: '2026-12-27T03:00:00.000Z' });
  insert({ ledgerId: 'led_r4', idempotencyKey: 'idem_r4', actionKind: 'node.update', createdAt: '2026-12-27T04:00:00.000Z' });

  const all = asOps(store).opsListRecentLedger(50);
  assert.deepEqual(all.map((r) => r.ledgerId), ['led_r4', 'led_r3', 'led_r2', 'led_r1']);

  const filtered = asOps(store).opsListRecentLedger(50, 'node.restart');
  assert.deepEqual(filtered.map((r) => r.ledgerId), ['led_r3', 'led_r2', 'led_r1']);

  // limit clamps to >= 1: 0 becomes 1 row, huge values are capped at 200.
  assert.equal(asOps(store).opsListRecentLedger(0).length, 1);
  assert.equal(asOps(store).opsListRecentLedger(9999).length, 4);
});

test('opsListRecentTerminalByAction returns only succeeded/failed rows finished at or after cutoff', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const insertFinish = (
    ledgerId: string,
    idempotencyKey: string,
    status: 'succeeded' | 'failed' | 'blocked',
    createdAt: string,
  ) => {
    asOps(store).opsInsertLedger(ledgerInput({ ledgerId, idempotencyKey, status: 'pending_decision', createdAt }));
    asOps(store).opsClaimLedgerForExecution(ledgerId);
    asOps(store).opsFinishLedger(ledgerId, status, null, null);
  };

  insertFinish('led_t1', 'idem_t1', 'succeeded', '2026-12-27T01:00:00.000Z');
  insertFinish('led_t2', 'idem_t2', 'failed', '2026-12-27T02:00:00.000Z');
  insertFinish('led_t3', 'idem_t3', 'succeeded', '2026-12-27T03:00:00.000Z');
  // blocked rows are terminal but not listed as succeeded/failed for circuit stats.
  insertFinish('led_t4', 'idem_t4', 'blocked', '2026-12-27T03:30:00.000Z');
  // A pending row that never finished.
  asOps(store).opsInsertLedger(ledgerInput({ ledgerId: 'led_t5', idempotencyKey: 'idem_t5', createdAt: '2026-12-27T04:00:00.000Z' }));

  const since = new Date(Date.now() - 60_000).toISOString();
  const rows = asOps(store).opsListRecentTerminalByAction('node.restart', since, 50);
  assert.deepEqual(
    rows.map((r) => r.status),
    ['succeeded', 'failed', 'succeeded'],
  );
  assert.ok(rows.every((r) => r.finishedAt !== null && r.finishedAt >= since));
});

test('opsGetCircuit/opsUpsertCircuit upsert, update, and clear openUntil', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());

  assert.equal(asOps(store).opsGetCircuit('node.restart'), null);

  asOps(store).opsUpsertCircuit('node.restart', '2026-12-28T01:00:00.000Z', 3);
  assert.deepEqual(asOps(store).opsGetCircuit('node.restart'), {
    openUntil: '2026-12-28T01:00:00.000Z',
    consecutiveFailures: 3,
  });

  asOps(store).opsUpsertCircuit('node.restart', null, 0);
  assert.deepEqual(asOps(store).opsGetCircuit('node.restart'), { openUntil: null, consecutiveFailures: 0 });

  // Other action kinds are independent.
  assert.equal(asOps(store).opsGetCircuit('node.update'), null);
});

test('opsReapStaleExecutingLedger fails only stale executing rows and lets them be re-claimed', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());

  // Row A: executing and claimed 2h ago (created_at is the fallback when
  // started_at is NULL, so an old created_at models a crash between insert
  // and claim).
  asOps(store).opsInsertLedger(ledgerInput({
    ledgerId: 'led_reap_old',
    idempotencyKey: 'idem_reap_old',
    status: 'executing',
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  }));
  // Row B: claimed just now — must survive the reaper.
  asOps(store).opsInsertLedger(ledgerInput({ ledgerId: 'led_reap_new', idempotencyKey: 'idem_reap_new' }));
  assert.equal(asOps(store).opsClaimLedgerForExecution('led_reap_new'), true);
  // Row C: still pending — never touched by the reaper.
  asOps(store).opsInsertLedger(ledgerInput({ ledgerId: 'led_reap_pend', idempotencyKey: 'idem_reap_pend' }));
  // Row D: already terminal — never touched by the reaper.
  asOps(store).opsInsertLedger(ledgerInput({ ledgerId: 'led_reap_done', idempotencyKey: 'idem_reap_done' }));
  asOps(store).opsClaimLedgerForExecution('led_reap_done');
  asOps(store).opsFinishLedger('led_reap_done', 'succeeded', null, null);

  const cutoff = new Date(Date.now() - 60 * 60_000).toISOString();
  const reaped = asOps(store).opsReapStaleExecutingLedger(cutoff);
  assert.equal(reaped, 1, 'exactly the stale executing row is reaped');

  const old = asOps(store).opsGetLedger('led_reap_old');
  assert.equal(old?.status, 'failed');
  assert.deepEqual(old?.result, { error: 'ops_stale_executing_reaped' });
  assert.deepEqual(old?.verification, { verified: false, reaped: true });
  assert.equal(typeof old?.finishedAt, 'string');

  const fresh = asOps(store).opsGetLedger('led_reap_new');
  assert.equal(fresh?.status, 'executing', 'recent executing row survives');
  assert.equal(asOps(store).opsGetLedger('led_reap_pend')?.status, 'pending_decision');
  assert.equal(asOps(store).opsGetLedger('led_reap_done')?.status, 'succeeded');

  // The reaped row reopens and re-claims cleanly — no permanent
  // ops_remediate_in_progress for the same idempotency key.
  asOps(store).opsReopenFailedLedger('led_reap_old');
  assert.equal(asOps(store).opsGetLedger('led_reap_old')?.status, 'pending_decision');
  assert.equal(asOps(store).opsClaimLedgerForExecution('led_reap_old'), true);
});

test('dispatcher init() shouldRecover block reaps stale executing ledger rows (source pin)', async () => {
  const dispatcherSrc = await fsp.readFile(
    path.join(process.cwd(), 'dispatcher', 'core', 'dispatcher.ts'),
    'utf8',
  );
  const initStart = dispatcherSrc.indexOf('public async init(');
  assert.ok(initStart > 0, 'dispatcher.init source must exist');
  const initBody = dispatcherSrc.slice(initStart, initStart + 6000);
  assert.match(
    initBody,
    /shouldRecover[\s\S]*recoverInterruptedProposals\(\);[\s\S]*opsReapStaleExecutingLedger\(new Date\(Date\.now\(\) - 60 \* 60_000\)\.toISOString\(\)\)/,
    'init() shouldRecover must reap stale executing ledger rows at a 60-minute threshold',
  );
});

test('stored text and JSON fields are redacted before persistence', async (t) => {
  const dir = await makeDir(t);
  const store = openStore(dir);
  t.after(() => store.close());

  asOps(store).opsInsertLedger(ledgerInput({
    ledgerId: 'led_red',
    idempotencyKey: 'idem_red',
    reasons: ['Authorization: Bearer abcdef1234567890'],
    params: { apiToken: 'sk-live-abcdef1234567890', note: 'restart gracefully' },
    actor: 'Bearer actorabcdef1234567890',
  }));

  const loaded = asOps(store).opsGetLedger('led_red');
  assert.equal(loaded?.params['apiToken'], '[REDACTED]');
  assert.equal(loaded?.params['note'], 'restart gracefully');
  assert.ok(!JSON.stringify(loaded?.params).includes('abcdef1234567890'));
  assert.ok(!JSON.stringify(loaded?.reasons).includes('abcdef1234567890'));
  assert.ok(JSON.stringify(loaded?.reasons).includes('[REDACTED]'));
});
