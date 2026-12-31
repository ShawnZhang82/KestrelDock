import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createZipBuffer, readZipEntries } from '../../dispatcher/adapters/office-ooxml.js';
import { executeWorkspaceTool } from '../../dispatcher/adapters/workspace-tools.js';
import { ProjectManager } from '../../dispatcher/core/project-manager.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const PROJECT_ROOT = process.cwd();

test('BUG-135: readZipEntries rejects forged-header ZIP bombs exceeding 50 MiB total actual inflated bytes', () => {
  // 4 entries x 15 MiB zeros = 60 MiB actual (> 50 MiB cap), compresses to ~60 KB
  const payload15M = Buffer.alloc(15 * 1024 * 1024, 0x41);
  const zip = createZipBuffer([
    { name: 'a.xml', data: payload15M },
    { name: 'b.xml', data: payload15M },
    { name: 'c.xml', data: payload15M },
    { name: 'd.xml', data: payload15M },
  ]);

  // Forge every Central Directory entry's declared uncompressedSize to 1 byte
  const forged = Buffer.from(zip);
  let eocdPos = -1;
  for (let i = forged.length - 22; i >= Math.max(0, forged.length - 22 - 65535); i -= 1) {
    if (forged.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  assert.ok(eocdPos >= 0);
  const totalEntries = forged.readUInt16LE(eocdPos + 10);
  let pos = forged.readUInt32LE(eocdPos + 16);
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(forged.readUInt32LE(pos), 0x02014b50);
    forged.writeUInt32LE(1, pos + 24); // forged uncompressedSize = 1
    const nameLen = forged.readUInt16LE(pos + 28);
    const extraLen = forged.readUInt16LE(pos + 30);
    const commentLen = forged.readUInt16LE(pos + 32);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  assert.throws(
    () => readZipEntries(forged),
    /exceeds total uncompressed size limit/i,
    'Forged ZIP headers must NOT bypass the 50 MiB total decompressed budget',
  );

  // Legitimate small ZIP still works
  const normal = createZipBuffer([{ name: 'hello.txt', data: 'ok' }]);
  const entries = readZipEntries(normal);
  assert.equal(entries.get('hello.txt')?.toString('utf8'), 'ok');
});

test('BUG-136: workspace-tools blocks >10 MiB read/edit, skips symlinks in find, and sanitizes rg env', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug136-'));
  const wsDir = path.join(tmp, 'ws');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'normal.txt'), 'hello world\n', 'utf8');
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(wsDir, 'link_secret.txt'));
  fs.symlinkSync(outsideDir, path.join(wsDir, 'link_outside_dir'));

  // Create sparse 11 MiB file (> 10 MiB cap)
  const hugePath = path.join(wsDir, 'huge.log');
  await fsp.writeFile(hugePath, '');
  await fsp.truncate(hugePath, 11 * 1024 * 1024);

  const role = {
    id: 'coding/writer',
    tools: ['read', 'edit', 'find', 'grep'],
    write_access: 'workspace_direct',
  } as never;
  const workspace = { workdir: wsDir } as never;

  try {
    // find must skip symlinks
    const found = await executeWorkspaceTool('find', { path: '.' }, {
      role,
      workspace,
      stateStore: {} as never,
      runId: 'run_136',
    });
    assert.equal(found.ok, true);
    assert.ok(found.text.includes('normal.txt'));
    assert.ok(!found.text.includes('link_secret.txt'));
    assert.ok(!found.text.includes('secret.txt'));

    // read & edit reject >10 MiB files before loading into memory
    const readRes = await executeWorkspaceTool('read', { path: 'huge.log' }, {
      role,
      workspace,
      stateStore: {} as never,
      runId: 'run_136',
    });
    assert.equal(readRes.ok, false);
    assert.match(readRes.text, /exceeds maximum readable size/i);

    const editRes = await executeWorkspaceTool('edit', { path: 'huge.log', old_text: 'a', new_text: 'b' }, {
      role,
      workspace,
      stateStore: {} as never,
      runId: 'run_136',
    });
    assert.equal(editRes.ok, false);
    assert.match(editRes.text, /exceeds maximum editable size/i);

    // Source guard: rg uses buildSafeSubprocessEnv()
    const src = fs.readFileSync(path.join(PROJECT_ROOT, 'dispatcher/adapters/workspace-tools.ts'), 'utf8');
    assert.ok(src.includes('env: buildSafeSubprocessEnv()'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-137: ProjectManager blocks symlink escapes on deleteProject(deleteFiles) and mirrorCompletedTaskToProject', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug137-'));
  const projectsDir = path.join(tmp, 'projects');
  const outsideDir = path.join(tmp, 'outside_precious');
  const outsideSecret = path.join(tmp, 'outside_secret.txt');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'DO_NOT_DELETE', 'utf8');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_FILE', 'utf8');

  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const pm = new ProjectManager(path.join(tmp, 'projects.yaml'), projectsDir, { localNodeId: 'local' });

    // 1. deleteProject refuses to rm a symlinked managed project directory pointing outside projectsDir
    const p1 = await pm.createProject({ title: 'Symlink Delete Test', allowedWorkspaces: [projectsDir] });
    fs.rmSync(p1.root_path, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, p1.root_path);
    const delRes = await pm.deleteProject(p1.id, { deleteFiles: true });
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.files_removed, false, 'Symlinked root_path must NOT be recursively deleted');
    assert.equal(fs.readFileSync(path.join(outsideDir, 'precious.txt'), 'utf8'), 'DO_NOT_DELETE');

    // 2. mirrorCompletedTaskToProject skips symlink artifacts escaping runDir while copying legit artifacts
    const p2 = await pm.createProject({ title: 'Mirror Test', allowedWorkspaces: [projectsDir] });
    const runId = 'run_mirror_137';
    store.createTask({
      runId,
      batchId: null,
      role: 'general/researcher',
      task: 'mirror test',
      requestJson: '{}',
      affinityKey: 'k137',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: p2.root_path,
    });
    const artDir = path.join(store.getRunDir(runId), 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'legit.txt'), 'LEGIT_CONTENT', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(artDir, 'stolen.txt'));

    store.transitionStatus(runId, 'succeeded', {
      summary: 'done',
      artifacts: [
        { name: 'legit.txt', relativePath: 'artifacts/legit.txt', sizeBytes: 13, mimeType: 'text/plain', sha256: 'a'.repeat(64) },
        { name: 'stolen.txt', relativePath: 'artifacts/stolen.txt', sizeBytes: 15, mimeType: 'text/plain', sha256: 'b'.repeat(64) },
      ],
    });
    const taskRow = store.getTask(runId)!;
    const mirrored = pm.mirrorCompletedTaskToProject(p2, taskRow, store);
    assert.equal(mirrored.outputFiles.length, 1);
    assert.ok(mirrored.outputFiles[0]!.endsWith(`${runId}_legit.txt`));
    assert.equal(fs.existsSync(path.join(p2.root_path, 'outputs', `${runId}_stolen.txt`)), false);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
