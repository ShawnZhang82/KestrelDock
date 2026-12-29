import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const PROJECT_ROOT = process.cwd();

async function makeDispatcher(allowedWorkspaces: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-chat-ws-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const managedWsDir = path.join(dir, 'managed-workspaces');
  const config = {
    ...baseCfg,
    paths: {
      ...baseCfg.paths,
      userDataDir: dir,
      runsDir: path.join(dir, 'runs'),
      outputsDir: path.join(dir, 'outputs'),
      conversationsDir: path.join(dir, 'conversations'),
      workspacesDir: managedWsDir,
      agentsFile: path.join(dir, 'agents.yaml'),
      nodesFile: path.join(dir, 'nodes.yaml'),
      gatewayFile: path.join(dir, 'gateway.yaml'),
      sqliteDb: path.join(dir, 'state.sqlite'),
    },
    security: { ...baseCfg.security, allowedWorkspaces },
  };
  const store = new StateStore(config.paths.sqliteDb, config.paths.runsDir);
  const d = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, { config: config as never, stateStore: store });
  await d.init();
  return {
    d, store, dir, managedWsDir,
    cleanup: () => {
      d.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeInputs(fileName: string, content: string, workspace?: string) {
  return { tool: 'fs_write', tool_args: { path: fileName, content }, ...(workspace ? { workspace } : {}) };
}

test('unbound chat tasks default to per-thread managed workspace under workspacesDir, never projectRoot', async () => {
  const ctx = await makeDispatcher([]);
  const probeName = `red_ws_probe_${Date.now()}.txt`;
  const repoProbe = path.join(PROJECT_ROOT, probeName);
  try {
    const r1 = await ctx.d.dispatchTask(
      { role: 'general/tool_runner', wait_seconds: 20, task: 'write probe', inputs: writeInputs(probeName, 'first') },
      { auditContext: { chatThreadId: 'chat_ws_iso_1' } },
    );
    assert.equal(r1.status, 'succeeded');
    assert.equal(fs.existsSync(repoProbe), false, `must NOT write ${probeName} into source repo root`);
    const expectedDir = path.join(ctx.managedWsDir, 'chats', 'chat_ws_iso_1');
    assert.equal(fs.readFileSync(path.join(expectedDir, probeName), 'utf8'), 'first');
    assert.equal(ctx.store.getTask(r1.run_id)?.sourceWorkspace, expectedDir);

    // Same thread keeps same workspace (follow-up edits find prior files)
    const r2 = await ctx.d.dispatchTask(
      { role: 'general/tool_runner', wait_seconds: 20, task: 'write second', inputs: writeInputs('second.txt', 'second') },
      { auditContext: { chatThreadId: 'chat_ws_iso_1' } },
    );
    assert.equal(r2.status, 'succeeded');
    assert.equal(ctx.store.getTask(r2.run_id)?.sourceWorkspace, expectedDir);

    // Different thread gets isolated workspace
    const r3 = await ctx.d.dispatchTask(
      { role: 'general/tool_runner', wait_seconds: 20, task: 'write other', inputs: writeInputs('other.txt', 'other') },
      { auditContext: { chatThreadId: 'chat_ws_iso_2' } },
    );
    assert.equal(r3.status, 'succeeded');
    const dir2 = path.join(ctx.managedWsDir, 'chats', 'chat_ws_iso_2');
    assert.equal(ctx.store.getTask(r3.run_id)?.sourceWorkspace, dir2);
    assert.notEqual(dir2, expectedDir);
    assert.equal(fs.existsSync(path.join(dir2, probeName)), false, 'other thread must not see thread 1 files');

    // Explicit workspace still overrides default
    const explicitDir = path.join(ctx.dir, 'explicit-ws');
    fs.mkdirSync(explicitDir, { recursive: true });
    const r4 = await ctx.d.dispatchTask(
      { role: 'general/tool_runner', wait_seconds: 20, task: 'explicit', inputs: writeInputs('explicit.txt', 'ex', explicitDir) },
      { auditContext: { chatThreadId: 'chat_ws_iso_1' } },
    );
    assert.equal(r4.status, 'succeeded');
    assert.equal(fs.readFileSync(path.join(explicitDir, 'explicit.txt'), 'utf8'), 'ex');
  } finally {
    if (fs.existsSync(repoProbe)) fs.rmSync(repoProbe, { force: true });
    ctx.cleanup();
  }
});

test('per-thread default workspace stays allowed when security.allowedWorkspaces is a non-empty external list', async () => {
  const restrictedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-restricted-root-'));
  const ctx = await makeDispatcher([restrictedRoot]);
  try {
    const r = await ctx.d.dispatchTask(
      { role: 'general/tool_runner', wait_seconds: 20, task: 'write in restricted config', inputs: writeInputs('allowed.txt', 'ok') },
      { auditContext: { chatThreadId: 'chat_restricted_1' } },
    );
    assert.equal(r.status, 'succeeded');
    assert.equal(ctx.store.getTask(r.run_id)?.sourceWorkspace, path.join(ctx.managedWsDir, 'chats', 'chat_restricted_1'));
  } finally {
    ctx.cleanup();
    fs.rmSync(restrictedRoot, { recursive: true, force: true });
  }
});
