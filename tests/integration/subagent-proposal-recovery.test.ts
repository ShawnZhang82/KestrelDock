import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { SubagentProposalService } from '../../dispatcher/core/subagent-proposal-service.js';

async function makeSharedStores(t: import('node:test').TestContext) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-subagent-recovery-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const runsDir = path.join(dir, 'runs');
  const storeA = new StateStore(dbPath, runsDir);
  const storeB = new StateStore(dbPath, runsDir);
  t.after(async () => {
    storeB.close();
    storeA.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return { storeA, storeB };
}

function createProposal(store: StateStore, proposalId: string, threadId = 'chat_recovery') {
  return store.createSubagentProposal({
    proposalId,
    threadId,
    parentRunId: `run_parent_${proposalId}`,
    parentAgentId: 'general-assistant',
    parentRole: 'general/researcher',
    policy: 'auto_review',
    reason: 'test',
    items: [{ itemId: `it_${proposalId}`, kind: 'agent', agentId: 'builtin:general/tool_runner', instanceId: null, role: 'general/tool_runner', label: 'tool_runner', task: 'check', runId: null }],
    originalRequest: 'list online nodes',
  });
}

function makeService(store: StateStore, dispatchTask?: ConstructorParameters<typeof SubagentProposalService>[0]['dispatchTask']) {
  return new SubagentProposalService({
    stateStore: store,
    roleRegistry: { resolve: () => ({ timeout_seconds: 300 }) } as never,
    dispatchTask: dispatchTask ?? (async () => ({ run_id: 'unused', status: 'succeeded' })),
  });
}

function withMockTasks(store: StateStore, getTask: (runId: string) => Record<string, unknown> | null): StateStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'getTask') return getTask;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function deadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => {
      try {
        process.kill(child.pid!, 0);
        resolve(child.pid!);
      } catch {
        resolve(child.pid!);
      }
    });
  });
}

test('constructing a second SubagentProposalService on the same DB does not kill running proposals', async (t) => {
  const { storeA, storeB } = await makeSharedStores(t);
  createProposal(storeA, 'sp_live_ctor');
  storeA.claimSubagentProposalDecision('sp_live_ctor', 'approve');
  assert.equal(storeA.getSubagentProposal('sp_live_ctor')?.status, 'running');

  makeService(storeB);

  assert.equal(storeB.getSubagentProposal('sp_live_ctor')?.status, 'running');
});

test('claim records ownerPid and recovery only fails proposals whose owner PID is dead', async (t) => {
  const { storeA, storeB } = await makeSharedStores(t);
  createProposal(storeA, 'sp_live');
  createProposal(storeA, 'sp_dead');
  const dead = await deadPid();

  (storeA.claimSubagentProposalDecision as (...args: unknown[]) => unknown)('sp_live', 'approve', process.pid);
  (storeA.claimSubagentProposalDecision as (...args: unknown[]) => unknown)('sp_dead', 'approve', dead);

  assert.equal((storeA.getSubagentProposal('sp_live') as any)?.ownerPid, process.pid);

  const serviceB = makeService(storeB);
  assert.equal(typeof (serviceB as any).recoverInterruptedProposals, 'function');
  (serviceB as any).recoverInterruptedProposals();

  assert.equal(storeB.getSubagentProposal('sp_live')?.status, 'running');
  const failed = storeB.getSubagentProposal('sp_dead');
  assert.equal(failed?.status, 'failed');
  assert.match(failed?.error ?? '', /interrupted/i);
});

test('approved proposal still runs synthesis when a CLI-like service starts during child execution', async (t) => {
  const { storeA, storeB } = await makeSharedStores(t);
  createProposal(storeA, 'sp_e2e', 'chat_e2e_recovery');

  const taskStatuses = new Map<string, { status: string; summary: string | null }>();
  const proxiedStore = withMockTasks(storeA, (runId) => {
    const s = taskStatuses.get(runId);
    return s ? { runId, ...s, timeoutSeconds: 300, maxRetries: 0 } : null;
  });

  const dispatchTask = async (req: Record<string, unknown>) => {
    const runId = String(req['task']).includes('[SubagentSynthesis]') ? 'run_synth_e2e' : 'run_child_e2e';
    taskStatuses.set(runId, { status: 'succeeded', summary: runId === 'run_synth_e2e' ? 'synthesized answer' : 'child output' });
    if (runId === 'run_child_e2e') {
      // Simulates `tool_runner` spawning `kdk node list`, which builds its own dispatcher/service on the same DB.
      makeService(storeB);
      await new Promise((r) => setTimeout(r, 20));
    }
    return { run_id: runId, status: 'succeeded' };
  };

  const serviceA = makeService(proxiedStore, dispatchTask);
  await serviceA.decide('sp_e2e', 'approve');
  await serviceA.waitForIdle('sp_e2e', 10_000);

  const final = storeA.getSubagentProposal('sp_e2e');
  assert.equal(final?.status, 'completed');
  assert.equal(final?.synthesisRunId, 'run_synth_e2e');
});
