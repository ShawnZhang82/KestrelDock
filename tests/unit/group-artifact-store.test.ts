import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import {
  classifyGroupArtifactIntent,
  writeSpecVersion,
  snapshotTargetVersion,
  readWorkspaceTextSafe,
  buildArtifactFileAttachment,
} from '../../dispatcher/core/group-artifact-store.js';

test('classifyGroupArtifactIntent separates fresh discussion, direct delivery, artifact CRUD and query', () => {
  assert.equal(classifyGroupArtifactIntent('我们来讨论一下如何设计俄罗斯方块，只出方案不要写代码', null), 'fresh_discussion');
  assert.equal(classifyGroupArtifactIntent('基于讨论结果生成html', null), 'direct_deliver');
  assert.equal(classifyGroupArtifactIntent('按上面方案生成可执行的html', 'discussion'), 'direct_deliver');
  assert.equal(classifyGroupArtifactIntent('把标准档 DAS 改成 115ms', 'discussion'), 'artifact_crud');
  assert.equal(classifyGroupArtifactIntent('把竞技档速度调快一点', 'delivery'), 'artifact_crud');
  assert.equal(classifyGroupArtifactIntent('当前标准档 DAS 是多少？', 'discussion'), 'artifact_query');
  assert.equal(classifyGroupArtifactIntent('重新讨论一个全新话题：区块链', 'discussion'), 'fresh_discussion');
});

test('versioned spec/target writers and thread artifact metadata keep immutable snapshots', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-gartifact-'));
  const store = new StateStore(path.join(tmp, 's.sqlite'), path.join(tmp, 'runs'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    store.replaceGroupMembers('gth_art', {
      members: [{ memberKey: 'm1', agentId: 'a1', roleId: 'general/researcher', label: 'A' }],
      policy: 'all_discuss',
      discussionRounds: 3,
    });
    assert.equal(store.getThreadArtifact('gth_art'), null);

    const spec1 = writeSpecVersion(ws, '# 方案 v1\n\n标准 DAS 120ms', 1);
    assert.equal(spec1.relPath, 'plan.md');
    assert.equal(spec1.snapshotRelPath, 'versions/plan-v1.md');
    assert.ok(spec1.sizeBytes > 0);
    assert.equal(readWorkspaceTextSafe(ws, 'plan.md'), '# 方案 v1\n\n标准 DAS 120ms');

    store.setThreadArtifact('gth_art', { path: 'plan.md', version: 1, stage: 'discussion', workspaceDir: ws });
    assert.deepEqual(store.getThreadArtifact('gth_art'), { path: 'plan.md', version: 1, stage: 'discussion', workspaceDir: ws });
    assert.equal(store.getGroupConfig('gth_art').policy, 'all_discuss');
    assert.equal(store.getGroupConfig('gth_art').discussionRounds, 3, 'artifact update must preserve discussionRounds');

    const spec2 = writeSpecVersion(ws, '# 方案 v2\n\n标准 DAS 115ms', 2);
    assert.equal(spec2.snapshotRelPath, 'versions/plan-v2.md');
    assert.equal(readWorkspaceTextSafe(ws, 'versions/plan-v1.md'), '# 方案 v1\n\n标准 DAS 120ms', 'v1 snapshot immutable');

    fs.writeFileSync(path.join(ws, 'tetris.html'), '<html>v3 html</html>');
    const snap = snapshotTargetVersion(ws, 'tetris.html', 3);
    assert.equal(snap.snapshotRelPath, 'versions/tetris-v3.html');
    assert.throws(() => snapshotTargetVersion(ws, '../outside.html', 4), /outside|relative|invalid|workspace/i);
    assert.throws(() => snapshotTargetVersion(ws, 'missing.html', 4), /not found|exist|missing/i);
    assert.throws(() => writeSpecVersion(ws, '   ', 4), /empty|non-empty/i);
    assert.throws(() => readWorkspaceTextSafe(ws, '../../etc/hosts'), /outside|invalid/i);

    const card = buildArtifactFileAttachment('gth_art', spec2.snapshotRelPath, spec2.sizeBytes);
    assert.equal(card.name, 'plan-v2.md');
    assert.equal(card.source, 'workspace');
    assert.ok(card.downloadUrl.startsWith(`/api/agent-chat/threads/${encodeURIComponent('gth_art')}/artifact-file?path=`));
    assert.ok(card.previewUrl?.includes('inline=1'));
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});


test('thread artifact download route serves versioned snapshot safely and rejects traversal/unlisted paths', async () => {
  const { Readable } = await import('node:stream');
  const { handleTeamsRoutes } = await import('../../dispatcher/web/routes/teams.js');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-gartifact-route-'));
  const store = new StateStore(path.join(tmp, 's.sqlite'), path.join(tmp, 'runs'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    writeSpecVersion(ws, '# 定稿 v1\n\n参数 123', 1);
    fs.writeFileSync(path.join(tmp, 'outside-secret.txt'), 'SHOULD_NOT_LEAK');
    store.appendChatMessage({ threadId: 'gth_rt', targetKind: 'team', targetId: 'team_rt', senderRole: 'user', content: 'hi', tenantId: 'tenant-a' });
    store.setThreadArtifact('gth_rt', { path: 'plan.md', version: 1, stage: 'discussion', workspaceDir: ws }, 'tenant-a');

    const call = async (queryPath: string, tenantId: string | null = 'tenant-a') => {
      const payload: { status: number; body: Buffer } = { status: 0, body: Buffer.alloc(0) };
      const req = Readable.from([]) as any;
      req.method = 'GET';
      req.url = '/api/agent-chat/threads/gth_rt/artifact-file?path=' + encodeURIComponent(queryPath);
      const res = {
        writeHead(s: number) { payload.status = s; return this; },
        setHeader() {},
        end(c?: unknown) { if (c) payload.body = Buffer.isBuffer(c) ? c : Buffer.from(String(c)); },
      } as any;
      const url = new URL('http://localhost' + req.url);
      const ctx = {
        req, res, method: 'GET', url, pathname: '/api/agent-chat/threads/gth_rt/artifact-file',
        apiPrincipal: tenantId ? { platformWide: false, tenantId } : null,
        dispatcher: {
          stateStore: store,
          agentTeams: { getGroupConfig: (tid: string, ten?: string) => ({ members: [], policy: 'all_discuss', tenantId: ten }) },
        },
      } as any;
      const handled = await handleTeamsRoutes(ctx);
      return { handled, status: payload.status, text: payload.body.toString('utf8') };
    };

    const ok = await call('versions/plan-v1.md');
    assert.equal(ok.handled, true);
    assert.equal(ok.status, 200, ok.text);
    assert.ok(ok.text.includes('参数 123'));

    const bad1 = await call('../../../etc/hosts');
    assert.notEqual(bad1.status, 200);
    const bad2 = await call('../outside-secret.txt');
    assert.notEqual(bad2.status, 200);
    assert.ok(!bad2.text.includes('SHOULD_NOT_LEAK'));
    const bad3 = await call('package.json');
    assert.notEqual(bad3.status, 200);
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
