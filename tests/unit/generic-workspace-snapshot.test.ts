import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';
import { GitWorktreeWorkspaceProvider } from '../../dispatcher/platforms/generic.js';

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

async function createRepo(): Promise<{ root: string; workspaces: string; initialRevision: string }> {
  const tmpBase = process.env['TMPDIR'] || os.tmpdir();
  const root = await fs.mkdtemp(path.join(tmpBase, 'kdk-worktree-snapshot-'));
  tempRoots.push(root);
  await fs.mkdir(root, { recursive: true });
  await git(root, ['init']);
  await git(root, ['config', 'user.name', 'KDK Test']);
  await git(root, ['config', 'user.email', 'kdk-test@example.invalid']);
  await fs.writeFile(path.join(root, 'tracked.txt'), 'base\n', 'utf8');
  await git(root, ['add', 'tracked.txt']);
  await git(root, ['commit', '-m', 'initial']);
  const initialRevision = await git(root, ['rev-parse', 'HEAD']);
  return { root, workspaces: path.join(root, '.workspaces'), initialRevision };
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) =>
    fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  ));
});

describe('GitWorktreeWorkspaceProvider dirty snapshots', () => {
  it('carries tracked staged/unstaged changes and explicitly selected untracked files', async () => {
    const { root, workspaces } = await createRepo();
    const provider = new GitWorktreeWorkspaceProvider();
    let prepared: Awaited<ReturnType<typeof provider.prepare>> | undefined;
    try {
      await fs.writeFile(path.join(root, 'tracked.txt'), 'staged change\n', 'utf8');
      await git(root, ['add', 'tracked.txt']);
      await fs.writeFile(path.join(root, 'tracked.txt'), 'staged plus unstaged\n', 'utf8');
      await fs.writeFile(path.join(root, 'new.test.mjs'), 'export {};\n', 'utf8');
      prepared = await provider.prepare({
        runId: 'snapshot-includes-dirty',
        sourcePath: root,
        writeAccess: 'isolated_worktree',
        workspacesDir: workspaces,
        snapshotDirtyWorktree: true,
        snapshotUntrackedPaths: ['new.test.mjs'],
      });
      assert.equal(await fs.readFile(path.join(prepared.workdir, 'tracked.txt'), 'utf8'), 'staged plus unstaged\n');
      assert.equal(await fs.readFile(path.join(prepared.workdir, 'new.test.mjs'), 'utf8'), 'export {};\n');
      assert.equal(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8'), 'staged plus unstaged\n');
      assert.equal(prepared.isDirty, true);
    } finally {
      await prepared?.cleanup();
    }
    await assert.rejects(fs.access(path.join(workspaces, 'wt-snapshot-includes-dirty')));
  });

  it('rejects sensitive untracked paths and removes the partially created worktree', async () => {
    const { root, workspaces } = await createRepo();
    const provider = new GitWorktreeWorkspaceProvider();
    await fs.writeFile(path.join(root, '.env.local'), 'DO_NOT_COPY=1\n', 'utf8');
    await assert.rejects(
      provider.prepare({
        runId: 'snapshot-rejects-secret',
        sourcePath: root,
        writeAccess: 'isolated_worktree',
        workspacesDir: workspaces,
        snapshotDirtyWorktree: true,
        snapshotUntrackedPaths: ['.env.local'],
      }),
      /not allowed/,
    );
    await assert.rejects(fs.access(path.join(workspaces, 'wt-snapshot-rejects-secret')));
  });

  it('refuses to apply a dirty snapshot to a base revision other than current HEAD', async () => {
    const { root, workspaces, initialRevision } = await createRepo();
    const provider = new GitWorktreeWorkspaceProvider();
    await fs.writeFile(path.join(root, 'tracked.txt'), 'second commit\n', 'utf8');
    await git(root, ['add', 'tracked.txt']);
    await git(root, ['commit', '-m', 'second']);
    await fs.writeFile(path.join(root, 'tracked.txt'), 'uncommitted\n', 'utf8');
    await assert.rejects(
      provider.prepare({
        runId: 'snapshot-wrong-base',
        sourcePath: root,
        writeAccess: 'isolated_worktree',
        baseRevision: initialRevision,
        workspacesDir: workspaces,
        snapshotDirtyWorktree: true,
      }),
      /match the current HEAD/,
    );
    await assert.rejects(fs.access(path.join(workspaces, 'wt-snapshot-wrong-base')));
  });

  it('keeps the default isolated worktree pinned to HEAD without source dirty changes', async () => {
    const { root, workspaces } = await createRepo();
    const provider = new GitWorktreeWorkspaceProvider();
    let prepared: Awaited<ReturnType<typeof provider.prepare>> | undefined;
    try {
      await fs.writeFile(path.join(root, 'tracked.txt'), 'uncommitted source change\n', 'utf8');
      prepared = await provider.prepare({
        runId: 'snapshot-default-clean',
        sourcePath: root,
        writeAccess: 'isolated_worktree',
        workspacesDir: workspaces,
      });
      assert.equal(await fs.readFile(path.join(prepared.workdir, 'tracked.txt'), 'utf8'), 'base\n');
      assert.equal(prepared.isDirty, false);
    } finally {
      await prepared?.cleanup();
    }
  });
});
