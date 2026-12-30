import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

async function tempStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-group-store-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  return { dir, store, cleanup: async () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) };
}

test('group members replace preserves fields, normalizes single coordinator and respects 1..8 bounds', async () => {
  const { dir, store, cleanup } = await tempStore();
  try {
    store.appendChatMessage({ threadId: 'gth_1', targetKind: 'team', targetId: 'team_a', senderRole: 'user', content: 'hi' });
    const initial = store.getGroupConfig('gth_1');
    assert.deepEqual(initial.members, []);
    assert.equal(initial.policy, 'smart_host');

    const saved = store.replaceGroupMembers('gth_1', {
      members: [
        { memberKey: 'm1', agentId: 'a1', roleId: 'coding/reviewer', label: '审查员', responsibility: '审代码', workerRef: 'kimi_code' },
        { agentId: null, roleId: 'coding/writer', label: '写手', responsibility: null, workerRef: null },
      ],
      policy: 'all_discuss',
    });
    assert.equal(saved.members.length, 2);
    assert.equal(saved.members.filter((m) => m.isCoordinator).length, 1);
    assert.equal(saved.members[0]!.isCoordinator, true, 'defaults first member as coordinator when none flagged');
    assert.equal(saved.members[0]!.workerRef, 'kimi_code');
    assert.ok(saved.members[1]!.memberKey.length > 3, 'auto generates memberKey for member missing one');
    assert.equal(saved.policy, 'all_discuss');

    // Zero coordinator flagged on second call
    const saved2 = store.replaceGroupMembers('gth_1', {
      members: [
        { memberKey: 'm2', agentId: 'a2', roleId: 'r/a', label: 'B', isCoordinator: false },
        { memberKey: 'm1', agentId: 'a1', roleId: 'r/a', label: 'A', isCoordinator: false },
      ],
    });
    assert.equal(saved2.members[0]!.isCoordinator, true);
    assert.equal(saved2.policy, 'all_discuss', 'policy preserved when omitted in update');

    assert.throws(() => store.replaceGroupMembers('gth_1', { members: [] }), /1|at least/i);
    assert.throws(
      () => store.replaceGroupMembers('gth_1', { members: Array.from({ length: 9 }, (_, i) => ({ roleId: 'r/a', label: `m${i}` })) }),
      /8/,
    );

    // Rename thread via normal meta upsert must not clobber group_policy
    store.upsertChatThreadMeta({ threadId: 'gth_1', title: '新群名' });
    assert.equal(store.getGroupConfig('gth_1').policy, 'all_discuss');
  } finally {
    await cleanup();
  }
  void dir;
});

test('group turn CRUD tracks active turn, mention ids and recovers only dead-owner running turns', async () => {
  const { store, cleanup } = await tempStore();
  try {
    store.appendChatMessage({ threadId: 'gth_2', targetKind: 'team', targetId: 'team_a', senderRole: 'user', content: 'hi' });
    const t1 = store.createGroupTurn({ threadId: 'gth_2', prompt: 'do X', mentionMemberIds: ['m1'], mode: 'direct_mentions' });
    assert.equal(t1.status, 'running');
    assert.deepEqual(t1.mentionMemberIds, ['m1']);
    assert.equal(store.getActiveGroupTurnForThread('gth_2')?.turnId, t1.turnId);

    // Live owner -> not interrupted
    store.failStaleGroupTurns(() => true);
    assert.equal(store.getActiveGroupTurnForThread('gth_2')?.turnId, t1.turnId);

    // Dead owner -> marked failed and released
    store.failStaleGroupTurns(() => false);
    assert.equal(store.getActiveGroupTurnForThread('gth_2'), null);
    assert.equal(store.getGroupTurn(t1.turnId)?.status, 'failed');

    const t2 = store.createGroupTurn({ threadId: 'gth_2', prompt: 'do Y', mode: 'host_plan' });
    const updated = store.updateGroupTurn(t2.turnId, { status: 'succeeded', stage: 'done', finishedAt: new Date().toISOString() });
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.stage, 'done');
    assert.equal(store.getActiveGroupTurnForThread('gth_2'), null);
  } finally {
    await cleanup();
  }
});


test('group discussionRounds defaults to 2, persists 1..3, validates bounds, and preserves policy', async () => {
  const { store, cleanup } = await tempStore();
  try {
    store.replaceGroupMembers('gth_rounds', {
      members: [{ memberKey: 'm1', agentId: 'a1', roleId: 'general/researcher', label: 'A' }],
      policy: 'all_discuss',
    });
    assert.equal(store.getGroupConfig('gth_rounds').discussionRounds, 2, 'default discussionRounds is 2');
    assert.equal(store.getDiscussionRounds('gth_rounds'), 2);

    const saved = store.replaceGroupMembers('gth_rounds', {
      members: [{ memberKey: 'm1', agentId: 'a1', roleId: 'general/researcher', label: 'A' }],
      discussionRounds: 3,
    });
    assert.equal(saved.discussionRounds, 3);
    assert.equal(saved.policy, 'all_discuss', 'updating rounds without policy preserves policy');

    store.setDiscussionRounds('gth_rounds', 1, null);
    assert.equal(store.getGroupConfig('gth_rounds').discussionRounds, 1);
    assert.equal(store.getGroupConfig('gth_rounds').policy, 'all_discuss', 'setDiscussionRounds does not clobber policy');

    assert.throws(() => store.setDiscussionRounds('gth_rounds', 0, null), /1.*3|between 1 and 3/i);
    assert.throws(() => store.setDiscussionRounds('gth_rounds', 4, null), /1.*3|between 1 and 3/i);
    assert.throws(() => store.setDiscussionRounds('gth_rounds', 1.5, null), /1.*3|between 1 and 3/i);
    assert.equal(store.getDiscussionRounds('gth_rounds'), 1);
  } finally {
    await cleanup();
  }
});
