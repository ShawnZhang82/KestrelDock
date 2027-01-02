import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OpenAICompatBackend } from '../../dispatcher/backends/openai-compat.js';
import { LiveTextStreamBus } from '../../dispatcher/core/live-text-stream.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import {
  formatProjectExtensionsPromptBlock,
  loadProjectExtensions,
} from '../../dispatcher/core/project-extensions.js';
import {
  captureBeforeFileMutation,
  computeUnifiedDiff,
  executeRunRollback,
  previewRunRollback,
  recordAfterFileMutation,
} from '../../dispatcher/core/run-file-journal.js';
import {
  diffArtifactVersions,
  restoreArtifactVersion,
  snapshotTargetVersion,
} from '../../dispatcher/core/group-artifact-store.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P58.1b: LiveTextStreamBus strips split <think> tags, redacts secrets, replays on subscribe, and resets cleanly', () => {
  const bus = new LiveTextStreamBus({ coalesceMs: 0 });
  const received: Array<{ text: string; reset?: boolean }> = [];
  const unsub = bus.subscribe('run_stream_1', (chunk) => {
    received.push({ text: chunk.text, ...(chunk.reset ? { reset: true } : {}) });
  });

  bus.pushDelta('run_stream_1', 'Hello <thi');
  bus.pushDelta('run_stream_1', 'nk>secret reasoning');
  bus.pushDelta('run_stream_1', ' still thinking</thi');
  bus.pushDelta('run_stream_1', 'nk> world! token=sk-ant-api03-1234567890abcdefghij');

  assert.equal(bus.getSnapshot('run_stream_1').includes('secret reasoning'), false);
  assert.equal(bus.getSnapshot('run_stream_1').includes('sk-ant-api03'), false);
  assert.match(bus.getSnapshot('run_stream_1'), /^Hello  world!/);

  // Late subscriber receives accumulated snapshot replay
  const late: Array<{ text: string; reset?: boolean }> = [];
  const unsubLate = bus.subscribe('run_stream_1', (c) => late.push({ text: c.text, reset: c.reset }));
  assert.equal(late.length, 1);
  assert.equal(late[0]?.reset, true);
  assert.equal(late[0]?.text, bus.getSnapshot('run_stream_1'));

  // Reset clears buffer and broadcasts reset
  bus.reset('run_stream_1');
  assert.equal(bus.getSnapshot('run_stream_1'), '');
  assert.equal(received[received.length - 1]?.reset, true);

  unsub();
  unsubLate();
  bus.complete('run_stream_1');
  bus.close();
});

test('P58.1b: OpenAICompatBackend parses SSE text_delta + tool_calls streams and falls back gracefully on non-SSE / 400 stream_options', async () => {
  let mode: 'sse' | 'retry_no_stream_opts' | 'plain_json' = 'sse';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      if (mode === 'retry_no_stream_opts' && body['stream_options']) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown field: stream_options' } }));
        return;
      }
      if (mode === 'plain_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'mock-m',
          choices: [{ message: { content: 'Non-stream fallback' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ model: 'mock-stream', choices: [{ delta: { content: 'Hi ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'there!' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"path":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const backend = new OpenAICompatBackend('test_stream', {
    driver: 'openai_compat',
    base_url: `http://127.0.0.1:${addr.port}/v1`,
    api_key: 'test',
    is_local: true,
    health_check: '/v1/models',
    capabilities: {
      continuous_batching: false,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
  });

  try {
    // 1. Standard SSE streaming
    const deltas: string[] = [];
    const r1 = await backend.chatCompletion({
      model: 'mock-stream',
      messages: [{ role: 'user', content: 'hi' }],
      onTextDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['Hi ', 'there!']);
    assert.equal(r1.content, 'Hi there!');
    assert.equal(r1.toolCalls?.[0]?.function.name, 'read');
    assert.equal(r1.toolCalls?.[0]?.function.arguments, '{"path":"a.txt"}');
    assert.equal(r1.usage.totalTokens, 20);

    // 2. Retry cleanly when upstream rejects stream_options with 400
    mode = 'retry_no_stream_opts';
    const deltas2: string[] = [];
    const r2 = await backend.chatCompletion({
      model: 'mock-stream',
      messages: [{ role: 'user', content: 'hi' }],
      onTextDelta: (d) => deltas2.push(d),
    });
    assert.equal(r2.content, 'Hi there!');
    assert.deepEqual(deltas2, ['Hi ', 'there!']);

    // 3. Fallback seamlessly when upstream ignores stream=true and returns plain JSON
    mode = 'plain_json';
    const r3 = await backend.chatCompletion({
      model: 'mock-m',
      messages: [{ role: 'user', content: 'hi' }],
      onTextDelta: () => {},
    });
    assert.equal(r3.content, 'Non-stream fallback');
  } finally {
    server.close();
  }
});

test('P58.2b: RunFileJournal computes unified diff, detects external conflicts, and safely rolls back workspace edits', () => {
  const ws = makeTmpDir('kdk-p582b-ws-');
  const runDir = makeTmpDir('kdk-p582b-run-');
  try {
    const existingFile = path.join(ws, 'app.txt');
    const createdFile = path.join(ws, 'new.txt');
    fs.writeFileSync(existingFile, 'line1\nline2\nline3\n', 'utf8');

    // Edit existing file twice + create new file
    captureBeforeFileMutation({ runDir, workspaceRoot: ws, relativePath: 'app.txt' });
    fs.writeFileSync(existingFile, 'line1\nline2-mid\nline3\n', 'utf8');
    recordAfterFileMutation({ runDir, workspaceRoot: ws, relativePath: 'app.txt' });

    captureBeforeFileMutation({ runDir, workspaceRoot: ws, relativePath: 'app.txt' });
    fs.writeFileSync(existingFile, 'line1\nline2-final\nline3\n', 'utf8');
    recordAfterFileMutation({ runDir, workspaceRoot: ws, relativePath: 'app.txt' });

    captureBeforeFileMutation({ runDir, workspaceRoot: ws, relativePath: 'new.txt' });
    fs.writeFileSync(createdFile, 'brand new\n', 'utf8');
    recordAfterFileMutation({ runDir, workspaceRoot: ws, relativePath: 'new.txt' });

    const diffPath = path.join(runDir, 'artifacts', 'changes.diff');
    assert.ok(fs.existsSync(diffPath), 'expected changes.diff artifact');
    const diffText = fs.readFileSync(diffPath, 'utf8');
    assert.match(diffText, /-line2/);
    assert.match(diffText, /\+line2-final/);
    assert.match(diffText, /\+brand new/);

    const pvClean = previewRunRollback(runDir);
    assert.equal(pvClean.available, true);
    assert.equal(pvClean.conflict_count, 0);
    assert.deepEqual(pvClean.changed_files, ['app.txt', 'new.txt']);

    // Simulate external manual edit after task -> conflict blocks non-force rollback
    fs.writeFileSync(existingFile, 'user manual edit\n', 'utf8');
    const pvConflict = previewRunRollback(runDir);
    assert.equal(pvConflict.conflict_count, 1);
    assert.throws(
      () => executeRunRollback(runDir, { force: false }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'rollback_conflict',
    );

    // Force rollback succeeds: restores original pre-run content & removes newly created file
    const rolled = executeRunRollback(runDir, { force: true });
    assert.equal(rolled.ok, true);
    assert.deepEqual(rolled.restored, ['app.txt']);
    assert.deepEqual(rolled.deleted, ['new.txt']);
    assert.equal(fs.readFileSync(existingFile, 'utf8'), 'line1\nline2\nline3\n');
    assert.equal(fs.existsSync(createdFile), false);

    // Second rollback without force refused
    assert.throws(
      () => executeRunRollback(runDir, { force: false }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'already_rolled_back',
    );

    // Directory replacing journaled file is detected safely as non-regular-file conflict (never crashes with EISDIR)
    const dirFile = path.join(ws, 'replaced.txt');
    fs.writeFileSync(dirFile, 'v1\n', 'utf8');
    const runDir2 = makeTmpDir('kdk-journal-dir-');
    try {
      captureBeforeFileMutation({ runDir: runDir2, workspaceRoot: ws, relativePath: 'replaced.txt' });
      fs.writeFileSync(dirFile, 'v2\n', 'utf8');
      recordAfterFileMutation({ runDir: runDir2, workspaceRoot: ws, relativePath: 'replaced.txt' });
      fs.unlinkSync(dirFile);
      fs.mkdirSync(dirFile);
      const dirPreview = previewRunRollback(runDir2);
      assert.equal(dirPreview.conflict_count, 1);
      assert.equal(dirPreview.files[0]?.reason, 'not_regular_file');
      assert.throws(() => executeRunRollback(runDir2, { force: true }), /Refusing to overwrite non-file path/);
    } finally {
      fs.rmSync(runDir2, { recursive: true, force: true });
    }

    // Uncommitted pre-capture journal entries are never rollbackable, and recreated-after-delete files trigger conflict
    const runDir3 = makeTmpDir('kdk-journal-uncommitted-');
    try {
      const delFile = path.join(ws, 'will-delete.txt');
      fs.writeFileSync(delFile, 'orig\n', 'utf8');
      captureBeforeFileMutation({ runDir: runDir3, workspaceRoot: ws, relativePath: 'will-delete.txt' });
      assert.equal(previewRunRollback(runDir3).available, false, 'uncommitted journal must not appear rollbackable');
      fs.unlinkSync(delFile);
      recordAfterFileMutation({ runDir: runDir3, workspaceRoot: ws, relativePath: 'will-delete.txt' });
      assert.equal(previewRunRollback(runDir3).conflict_count, 0);
      // Recreating the deleted file externally must flag conflict
      fs.writeFileSync(delFile, 'external-recreated\n', 'utf8');
      const recreatedPreview = previewRunRollback(runDir3);
      assert.equal(recreatedPreview.conflict_count, 1);
      assert.equal(recreatedPreview.files[0]?.reason, 'file_recreated_after_delete');
    } finally {
      fs.rmSync(runDir3, { recursive: true, force: true });
    }

    // Group artifact version diff & non-destructive restore
    const gWs = makeTmpDir('kdk-p582b-group-');
    try {
      fs.writeFileSync(path.join(gWs, 'page.html'), '<h1>v1</h1>\n', 'utf8');
      snapshotTargetVersion(gWs, 'page.html', 1);
      fs.writeFileSync(path.join(gWs, 'page.html'), '<h1>v2</h1>\n', 'utf8');
      snapshotTargetVersion(gWs, 'page.html', 2);

      const vDiff = diffArtifactVersions(gWs, 'page.html', 1, 2);
      assert.match(vDiff.diff, /-<h1>v1<\/h1>/);
      assert.match(vDiff.diff, /\+<h1>v2<\/h1>/);

      const restoredV3 = restoreArtifactVersion(gWs, 'page.html', 1, 3);
      assert.equal(restoredV3.restoredFromVersion, 1);
      assert.equal(restoredV3.snapshotRelPath, 'versions/page-v3.html');
      assert.equal(fs.readFileSync(path.join(gWs, 'page.html'), 'utf8'), '<h1>v1</h1>\n');
      assert.ok(fs.existsSync(path.join(gWs, 'versions/page-v2.html')), 'v2 history preserved');
    } finally {
      fs.rmSync(gWs, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('P59.2: .kdk/ project extension loader is non-disruptive, blocks symlinks, isolates malformed YAML, and formats bounded context', () => {
  const proj = makeTmpDir('kdk-p592-proj-');
  const outside = makeTmpDir('kdk-p592-outside-');
  try {
    // 1. Missing .kdk/ -> empty summary and empty prompt block (zero impact on existing projects)
    const empty = loadProjectExtensions(proj);
    assert.equal(empty.hasKdkDir, false);
    assert.equal(formatProjectExtensionsPromptBlock(empty, 'anything'), '');

    // 2. Populate valid instructions, skill, workflow + malformed workflow + escaping symlink
    fs.mkdirSync(path.join(proj, '.kdk', 'skills', 'deploy-guide'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.kdk', 'skills', 'evil-link'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.kdk', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.kdk', 'PROJECT.md'), '# My Repo\n', 'utf8');
    fs.writeFileSync(path.join(proj, '.kdk', 'instructions.md'), 'Always run npm test before commit.\n', 'utf8');
    fs.writeFileSync(
      path.join(proj, '.kdk', 'skills', 'deploy-guide', 'SKILL.md'),
      '---\nname: Deploy Guide\ndescription: Blue-green deploy checklist\n---\nCheck health before switch.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proj, '.kdk', 'workflows', 'release.yaml'),
      'workflowId: repo.release\nname: Repo Release\ndescription: Run repo checks\n',
      'utf8',
    );
    fs.writeFileSync(path.join(proj, '.kdk', 'workflows', 'broken.yaml'), ':::invalid: [yaml', 'utf8');

    const secretOutside = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretOutside, 'TOP_SECRET_HOST_DATA', 'utf8');
    fs.symlinkSync(secretOutside, path.join(proj, '.kdk', 'skills', 'evil-link', 'SKILL.md'));

    const loaded = loadProjectExtensions(proj);
    assert.equal(loaded.hasKdkDir, true);
    assert.equal(loaded.hasProjectMd, true);
    assert.equal(loaded.instructions?.present, true);
    assert.match(loaded.instructions?.content ?? '', /Always run npm test/);
    assert.equal(loaded.skills.length, 1, 'symlinked skill must be ignored');
    assert.equal(loaded.skills[0]?.name, 'Deploy Guide');
    assert.equal(loaded.workflows.length, 1, 'malformed workflow must not crash or block valid workflows');
    assert.equal(loaded.workflows[0]?.id, 'repo.release');
    assert.ok(loaded.warnings.some((w) => w.includes('broken.yaml')));

    const promptBlock = formatProjectExtensionsPromptBlock(loaded, 'please deploy this service');
    assert.match(promptBlock, /<project_instructions/);
    assert.match(promptBlock, /Always run npm test/);
    assert.match(promptBlock, /Deploy Guide/);
    assert.equal(promptBlock.includes('TOP_SECRET_HOST_DATA'), false);

    // Quick unified diff sanity check
    assert.equal(computeUnifiedDiff('same.txt', 'a\n', 'a\n'), '');
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
