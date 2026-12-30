import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

function makeItem(itemId: string) {
  return {
    itemId,
    kind: 'agent' as const,
    agentId: 'builtin:general/tool_runner',
    instanceId: null,
    role: 'general/tool_runner',
    label: '直接写入',
    task: '写入文件 a.html',
    inputs: { tool: 'fs_write', tool_args: { path: 'a.html' } },
    runId: null,
  };
}

test('subagent proposals persist selectionMode and channel metadata without merging', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-selmode-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const store = new StateStore(dbPath, path.join(dir, 'runs'));
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const multi = store.createSubagentProposal({
    proposalId: 'sp_multi1',
    threadId: 'chat_sel',
    parentRunId: 'run_parent_sel1',
    parentRole: 'general/researcher',
    policy: 'auto_review',
    reason: 'multi test',
    items: [makeItem('it_m1')],
    originalRequest: '原始请求1',
  });
  assert.equal(multi.selectionMode, 'multi');

  const ref = {
    stagedPath: path.join(dir, 'staged.tmp'),
    sha256: 'ab'.repeat(32),
    bytes: 120,
    preview: 'preview text',
  };
  const singleItem = { ...makeItem('it_s1'), channelId: 'direct_write' as const, fileContentRef: ref };
  store.createSubagentProposal({
    proposalId: 'sp_single1',
    threadId: 'chat_sel',
    parentRunId: 'run_parent_sel2',
    parentRole: 'general/researcher',
    policy: 'auto_review',
    reason: 'single test',
    items: [singleItem],
    originalRequest: '原始请求2',
    selectionMode: 'single',
  });

  const loaded = store.getSubagentProposal('sp_single1');
  assert.equal(loaded?.selectionMode, 'single');
  assert.equal(loaded?.items[0]?.channelId, 'direct_write');
  assert.deepEqual(loaded?.items[0]?.fileContentRef, ref);

  store.updateSubagentProposalProgress('sp_single1', { items: loaded!.items });
  const afterUpdate = store.getSubagentProposal('sp_single1');
  assert.equal(afterUpdate?.items[0]?.channelId, 'direct_write');
  assert.deepEqual(afterUpdate?.items[0]?.fileContentRef, ref);

  const appended = store.appendItemsToPendingSubagentProposal('sp_single1', [makeItem('it_s2')]);
  assert.equal(appended, null);
  assert.equal(store.getSubagentProposal('sp_single1')?.items.length, 1);

  // Simulate an older database whose table lacks selection_mode, then reopen via StateStore.
  store.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE subagent_proposals DROP COLUMN selection_mode');
  raw.close();
  const reopened = new StateStore(dbPath, path.join(dir, 'runs'));
  t.after(() => { try { reopened.close(); } catch { /* noop */ } });
  assert.equal(reopened.getSubagentProposal('sp_single1')?.selectionMode, 'multi');
});
