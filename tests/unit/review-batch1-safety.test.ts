import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { runBoundedSubprocess } from '../../dispatcher/core/custom-tools.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { TaskLifecycleRunner } from '../../dispatcher/core/dispatcher/execution/task-lifecycle-runner.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStore(tmp: string): StateStore {
  return new StateStore(path.join(tmp, 'state.db'), path.join(tmp, 'runs'));
}

function createTask(store: StateStore, runId: string) {
  store.createTask({
    runId,
    batchId: null,
    role: 'coding/writer',
    task: 'task ' + runId,
    requestJson: '{}',
    affinityKey: 'k',
    priority: 50,
    maxRetries: 0,
    timeoutSeconds: 60,
    sourceWorkspace: process.cwd(),
  });
}

test('BUG-052: runBoundedSubprocess survives child early-exit EPIPE in an unguarded Node process', async () => {
  const script = [
    `import { runBoundedSubprocess } from ${JSON.stringify(path.join(process.cwd(), 'dist/dispatcher/core/custom-tools.js'))};`,
    `const r = await runBoundedSubprocess({ command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: process.cwd(), stdin: 'x'.repeat(5 * 1024 * 1024), timeoutMs: 5000 });`,
    `if (typeof r.ok !== 'boolean') process.exit(9);`,
  ].join('\n');
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    timeout: 15_000,
  });
  assert.equal(stderr, '');
  assert.equal(stdout, '');
});

test('BUG-052: runBoundedSubprocess honors an already-aborted signal without spawning', async () => {
  const tmp = makeTempDir('kdk-b052-');
  try {
    const marker = path.join(tmp, 'should-not-exist');
    const ac = new AbortController();
    ac.abort();
    const t0 = Date.now();
    const res = await runBoundedSubprocess({
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`],
      cwd: tmp,
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    assert.ok(Date.now() - t0 < 500);
    assert.equal(res.ok, false);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-053: two GatewayAuthStore instances do not lose each other issued tokens and preserve hub cache fields', () => {
  const tmp = makeTempDir('kdk-b053-');
  try {
    const gw = path.join(tmp, 'gateway.yaml');
    const a = new GatewayAuthStore(gw);
    const b = new GatewayAuthStore(gw);
    a.ensureInitialized();

    // Seed hub cache settings directly in gateway.yaml, then issue tokens via both stores.
    const raw = parseYaml(fs.readFileSync(gw, 'utf8')) as Record<string, unknown>;
    raw.release_download_base_url = 'http://100.104.252.87:8790';
    raw.release_download_hosts = ['cache.example.internal'];
    raw.require_hub_cache = true;
    fs.writeFileSync(gw, JSON.stringify(raw, null, 2), 'utf8');
    const masterBefore = a.getEffectiveMasterToken();

    const tokens = Array.from({ length: 40 }, (_, i) =>
      (i % 2 === 0 ? a : b).issueAccessToken({ clientId: 'client_' + i, readOnly: false }));
    for (const t of tokens) {
      assert.equal(a.verifyBearerToken(t.access_token).valid, true);
      assert.equal(b.verifyBearerToken(t.access_token).valid, true);
    }

    // Master token unchanged and hub cache fields preserved across issuePairingCode/issueAccessToken writes.
    assert.equal(a.getEffectiveMasterToken(), masterBefore);
    const reloadedRaw = parseYaml(fs.readFileSync(gw, 'utf8')) as Record<string, unknown>;
    assert.equal(reloadedRaw.release_download_base_url, 'http://100.104.252.87:8790');
    assert.deepEqual(reloadedRaw.release_download_hosts, ['cache.example.internal']);
    assert.equal(reloadedRaw.require_hub_cache, true);
    assert.equal((reloadedRaw.issued_tokens as unknown[]).length, 40);
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock')).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-053: cross-process concurrent token issuance loses zero tokens', async () => {
  const tmp = makeTempDir('kdk-b053-mp-');
  try {
    const gw = path.join(tmp, 'gateway.yaml');
    const store = new GatewayAuthStore(gw);
    store.ensureInitialized();
    const moduleUrl = JSON.stringify(path.join(process.cwd(), 'dist/dispatcher/core/remote-server.js'));
    const outFile = path.join(tmp, 'tokens.jsonl');
    const workerScript = [
      `import fs from 'node:fs';`,
      `import { GatewayAuthStore } from ${moduleUrl};`,
      `const s = new GatewayAuthStore(${JSON.stringify(gw)});`,
      `const out = [];`,
      `for (let i = 0; i < 25; i++) out.push(s.issueAccessToken({ clientId: 'w' + process.pid + '_' + i, readOnly: false }).access_token);`,
      `fs.appendFileSync(${JSON.stringify(outFile)}, out.join('\\n') + '\\n');`,
    ].join('\n');
    await Promise.all(
      Array.from({ length: 4 }, () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], { stdio: 'pipe' });
          let err = '';
          child.stderr.on('data', (c) => { err += String(c); });
          child.on('close', (code) => code === 0 ? resolve() : reject(new Error('child exit ' + code + ': ' + err)));
        })),
    );
    const tokens = fs.readFileSync(outFile, 'utf8').trim().split('\n');
    assert.equal(tokens.length, 100);
    for (const tok of tokens) assert.equal(store.verifyBearerToken(tok).valid, true, tok.slice(0, 12));
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock')).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-053: empty or corrupt gateway.yaml fails closed and never regenerates master_token over it', () => {
  const tmp = makeTempDir('kdk-b053-empty-');
  try {
    const gw = path.join(tmp, 'gateway.yaml');
    const store = new GatewayAuthStore(gw);
    store.ensureInitialized();
    fs.writeFileSync(gw, '', 'utf8');
    const freshStore = new GatewayAuthStore(gw);
    assert.throws(() => freshStore.getEffectiveMasterToken(), /empty/i);
    assert.equal(fs.readFileSync(gw, 'utf8'), '');

    fs.writeFileSync(gw, 'master_token: "unclosed', 'utf8');
    assert.throws(() => new GatewayAuthStore(gw).getEffectiveMasterToken());
    assert.equal(fs.readFileSync(gw, 'utf8'), 'master_token: "unclosed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-054: transitionStatus never overwrites terminal status or moves finished_at', () => {
  const tmp = makeTempDir('kdk-b054-');
  const store = makeStore(tmp);
  try {
    createTask(store, 'run_term1');
    store.transitionStatus('run_term1', 'cancelled', { errorCode: 'cancelled_by_user' });
    const cancelled = store.getTask('run_term1')!;
    assert.equal(cancelled.status, 'cancelled');

    store.transitionStatus('run_term1', 'succeeded', { summary: 'late write' });
    store.transitionStatus('run_term1', 'running');
    const after = store.getTask('run_term1')!;
    assert.equal(after.status, 'cancelled');
    assert.equal(after.finishedAt, cancelled.finishedAt);
    assert.equal(after.summary, cancelled.summary);

    const outcomes = store.getEvents('run_term1', 500, 0).filter((e) => e.eventType === 'task_outcome');
    assert.equal(outcomes.length, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-055: listProtectedSandboxRunIds returns every queued and approval-blocked run beyond page limits', () => {
  const tmp = makeTempDir('kdk-b055-');
  const store = makeStore(tmp);
  try {
    for (let i = 0; i < 230; i++) {
      const runId = `run_q_${i}`;
      createTask(store, runId);
    }
    for (let i = 0; i < 215; i++) {
      const runId = `run_ap_${i}`;
      createTask(store, runId);
      store.transitionStatus(runId, 'succeeded');
      store.updateApproval(runId, 'pending_approval', null);
      store.updateWorktreePath(runId, path.join(tmp, 'worktrees', runId));
    }
    const protectedIds = store.listProtectedSandboxRunIds();
    for (let i = 0; i < 230; i++) assert.ok(protectedIds.has(`run_q_${i}`), `missing run_q_${i}`);
    for (let i = 0; i < 215; i++) assert.ok(protectedIds.has(`run_ap_${i}`), `missing run_ap_${i}`);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-069: repository limit parameters tolerate NaN without throwing datatype mismatch', () => {
  const tmp = makeTempDir('kdk-b069-');
  const store = makeStore(tmp);
  try {
    assert.doesNotThrow(() => store.listTasks({ limit: NaN }));
    assert.doesNotThrow(() => store.listSessions({ limit: NaN }));
    assert.doesNotThrow(() => store.listWorkflowRuns({ limit: NaN }));
    assert.doesNotThrow(() => store.listSchedules({ limit: NaN }));
    assert.doesNotThrow(() => store.listChatThreads(undefined, NaN));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-067: retry backoff timer is unref-ed so CLI processes can exit', () => {
  const retryTimers = new Map<string, NodeJS.Timeout>();
  const fake = {
    retryTimers,
    isClosed: () => false,
    stateStore: {
      getTask: () => ({ status: 'running', maxRetries: 3, priority: 50 }),
      transitionStatus: () => ({}),
      appendEvent: () => ({}),
    },
    config: { dispatcher: { retryBaseDelayMs: 1000 } },
    scheduler: { enqueue: () => Promise.resolve() },
  };
  const runner = new TaskLifecycleRunner(fake as never, {
    formatTaskView: () => ({} as never),
    dispatchTask: () => Promise.reject(new Error('unused')),
    cancelTask: () => Promise.resolve(null),
  });
  const ok = runner.tryScheduleRetry({
    runId: 'run_retry_unref',
    role: { id: 'r', name: 'r', idempotent: true, max_concurrent_tasks: 1 } as never,
    adapter: { id: 'a', kind: 'model' } as never,
    request: { inputs: {} } as never,
    workspacePath: process.cwd(),
    timeoutMs: 1000,
    attempt: 1,
    errorCode: 'worker_error',
    errorMessage: 'x',
  });
  assert.equal(ok, true);
  const timer = retryTimers.get('run_retry_unref');
  assert.ok(timer);
  assert.equal(timer.hasRef(), false);
  clearTimeout(timer);
});
