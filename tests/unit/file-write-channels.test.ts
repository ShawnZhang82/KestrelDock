import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  validateProposeFileWriteInput,
  buildFileWriteChannelItems,
  readAndVerifyStagedContent,
  cleanupStagedContent,
} from '../../dispatcher/core/file-write-channels.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function loadRoles(tmp: string) {
  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  return RoleRegistry.load(PROJECT_ROOT, cfg.paths.rolesRegistry, {
    userRolesDir: path.join(tmp, 'user-roles'),
  });
}

test('validateProposeFileWriteInput rejects invalid path or empty content/brief', () => {
  for (const bad of [
    { path: '../evil.html', content: '<html/>', brief: 'x' },
    { path: '/tmp/a.html', content: '<html/>', brief: 'x' },
    { path: 'a/../b.html', content: '<html/>', brief: 'x' },
    { path: 'a.html', content: '   ', brief: 'x' },
    { path: 'a.html', content: '', brief: 'x' },
    { path: 'a.html', content: '<html/>', brief: '' },
  ]) {
    assert.equal(validateProposeFileWriteInput(bad).ok, false, JSON.stringify(bad));
  }
  const good = validateProposeFileWriteInput({ path: 'pelican-biking.html', content: '<!DOCTYPE html><html></html>', brief: '鹈鹕骑车页面' });
  assert.equal(good.ok, true);
});

test('buildFileWriteChannelItems stages exact content and filters channels by workspace/data policy', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-channels-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const roles = loadRoles(tmp);
  const workdir = path.join(tmp, 'chat-workspace');
  fs.mkdirSync(workdir, { recursive: true });
  const stagingDir = path.join(tmp, 'staging');

  const content = '<script>const apiToken = "sk-test1234567890abcdef";</script><!DOCTYPE html><html></html>';
  const items = buildFileWriteChannelItems({
    input: { path: 'pelican-biking.html', content, brief: '鹈鹕骑车页面' },
    originalRequest: '帮我做一个html的鹈鹕骑车',
    workspaceWorkdir: workdir,
    parentDataPolicy: 'cloud_allowed',
    roleRegistry: roles,
    isGitWorkTree: () => false,
    stagingDir,
    proposalId: 'sp_test_chan1',
  });

  assert.equal(items.length, 2);
  const direct = items[0]!;
  assert.equal(direct.channelId, 'direct_write');
  assert.deepEqual(direct.inputs, { tool: 'fs_write', tool_args: { path: 'pelican-biking.html' } });
  assert.ok(direct.fileContentRef);
  assert.equal(direct.fileContentRef.bytes, Buffer.byteLength(content, 'utf8'));

  assert.equal(items[1]!.channelId, 'kimi_code_write');
  assert.equal(items[1]!.role, 'general/kimi_code_writer');

  assert.equal(await readAndVerifyStagedContent(direct.fileContentRef!), content);
  fs.writeFileSync(direct.fileContentRef!.stagedPath, 'tampered', 'utf8');
  await assert.rejects(() => readAndVerifyStagedContent(direct.fileContentRef!), /integrity check failed/);
  await cleanupStagedContent(direct.fileContentRef!);
  assert.equal(fs.existsSync(direct.fileContentRef!.stagedPath), false);

  const localOnly = buildFileWriteChannelItems({
    input: { path: 'a.html', content, brief: 'b' },
    originalRequest: 'q',
    workspaceWorkdir: workdir,
    parentDataPolicy: 'local_only',
    roleRegistry: roles,
    isGitWorkTree: () => false,
    stagingDir,
    proposalId: 'sp_test_chan2',
  });
  assert.deepEqual(localOnly.map((i) => i.channelId), ['direct_write']);

  const gitItems = buildFileWriteChannelItems({
    input: { path: 'a.html', content, brief: 'b' },
    originalRequest: 'q',
    workspaceWorkdir: workdir,
    parentDataPolicy: 'cloud_allowed',
    roleRegistry: roles,
    isGitWorkTree: () => true,
    stagingDir,
    proposalId: 'sp_test_chan3',
  });
  assert.deepEqual(gitItems.map((i) => i.channelId), ['direct_write', 'kimi_code_write', 'worktree_writer']);
  for (const it of [...localOnly, ...gitItems]) {
    if (it.fileContentRef) fs.rmSync(it.fileContentRef.stagedPath, { force: true });
  }
});

test('built-in role general/kimi_code_writer is registered with expected write permissions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-role-kw-'));
  try {
    const roles = loadRoles(tmp);
    const role = roles.get('general/kimi_code_writer');
    assert.ok(role, 'role general/kimi_code_writer must exist');
    assert.equal(role.enabled, true);
    assert.equal(role.write_access, 'workspace_direct');
    assert.equal(role.permission_tier, 'execute');
    assert.equal(role.data_policy, 'cloud_allowed');
    assert.ok(role.allowed_workers?.includes('kimi_code'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
