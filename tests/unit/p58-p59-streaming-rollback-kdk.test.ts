import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OpenAICompatBackend } from '../../dispatcher/backends/openai-compat.js';
import {
  estimateStreamTokens,
  estimateTokenCostUsd,
  LiveTextStreamBus,
} from '../../dispatcher/core/live-text-stream.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import {
  formatProjectExtensionsPromptBlock,
  loadProjectExtensions,
  scaffoldProjectExtensions,
} from '../../dispatcher/core/project-extensions.js';
import { handleGatewayProjectsSessionsRoutes } from '../../dispatcher/web/routes/gateway-projects-sessions.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';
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

test('P58.1b: LiveTextStreamBus tracks estimatedOutputTokens & cumulative usage/cost across turn resets', () => {
  assert.ok(estimateStreamTokens('你好世界 hello world') >= 4);
  assert.equal(estimateTokenCostUsd({ model: 'ollama/qwen3-coder', promptTokens: 2000, completionTokens: 500 }), 0);
  assert.equal(estimateTokenCostUsd({ model: 'qwen2.5-coder:14b', promptTokens: 2000, completionTokens: 500 }), 0, 'Ollama size-tagged local model must be $0');
  assert.equal(estimateTokenCostUsd({ model: 'deepseek-r1:32b', promptTokens: 2000, completionTokens: 500 }), 0, 'local deepseek-r1:32b must be $0');
  assert.equal(estimateTokenCostUsd({ model: 'Qwen3-Coder-30B-4bit', promptTokens: 2000, completionTokens: 500 }), 0, 'quantized 4bit local model must be $0');
  assert.equal(estimateTokenCostUsd({ model: 'gpt-4o', isLocal: true, promptTokens: 2000, completionTokens: 500 }), 0, 'explicit isLocal=true overrides cloud pricing');
  const cloudUsd = estimateTokenCostUsd({ model: 'gpt-4o-mini', promptTokens: 1_000_000, completionTokens: 1_000_000, cachedTokens: 500_000 });
  assert.ok(typeof cloudUsd === 'number' && cloudUsd > 0.7 && cloudUsd < 0.72);
  assert.equal(estimateTokenCostUsd({ model: 'mystery-custom-model-xyz', promptTokens: 100, completionTokens: 50 }), null);

  const bus = new LiveTextStreamBus({ coalesceMs: 0 });
  const chunks: Array<{ text: string; estimatedOutputTokens?: number; totalTokens?: number; usage?: unknown; cost?: number | null }> = [];
  const unsub = bus.subscribe('run_usage_1', (c) => {
    chunks.push({
      text: c.text,
      estimatedOutputTokens: c.estimatedOutputTokens,
      totalTokens: c.usage?.totalTokens,
      usage: c.usage,
      cost: c.usage?.estimatedCostUsd,
    });
  });

  bus.pushDelta('run_usage_1', '正在分析代码结构并准备修改方案');
  assert.ok((chunks[chunks.length - 1]?.estimatedOutputTokens ?? 0) > 0, 'streamed delta carries live estimatedOutputTokens');

  bus.pushUsage('run_usage_1', {
    promptTokens: 1200,
    completionTokens: 300,
    cachedTokens: 200,
    totalTokens: 1500,
    modelCalls: 1,
    model: 'deepseek-chat',
  });
  const usageChunk = chunks[chunks.length - 1];
  assert.equal(usageChunk?.totalTokens, 1500);
  assert.ok(typeof usageChunk?.cost === 'number' && usageChunk.cost > 0);

  // Turn reset clears text buffer while preserving cumulative usage for multi-turn runs
  bus.reset('run_usage_1');
  assert.equal(bus.getSnapshot('run_usage_1'), '');
  assert.equal(bus.getUsage('run_usage_1')?.totalTokens, 1500);

  // Late subscriber still receives cumulative usage replay even right after a turn reset
  const late: Array<{ totalTokens?: number }> = [];
  const unsubLate = bus.subscribe('run_usage_1', (c) => late.push({ totalTokens: c.usage?.totalTokens }));
  assert.equal(late[0]?.totalTokens, 1500);

  // Retry reset with clearUsage=true clears stale failed-attempt usage and broadcasts usage: null
  bus.reset('run_usage_1', { clearUsage: true });
  assert.equal(bus.getUsage('run_usage_1'), null);
  assert.equal(chunks[chunks.length - 1]?.usage, null);

  unsub();
  unsubLate();
  bus.complete('run_usage_1');
  bus.close();
});

test('P59.2b: scaffoldProjectExtensions is non-destructive, rejects symlinks, wires HTTP route, and renders in ProjectExtensionsSection', async () => {
  const proj = makeTmpDir('kdk-scaffold-proj-');
  const outside = makeTmpDir('kdk-scaffold-out-');
  try {
    // 1. Fresh scaffold creates starter files
    const first = scaffoldProjectExtensions(proj, { projectTitle: 'Demo App' });
    assert.deepEqual(first.created, ['.kdk/instructions.md', '.kdk/skills/example-review/SKILL.md']);
    assert.deepEqual(first.skipped, []);
    assert.equal(first.extensions.hasKdkDir, true);
    assert.equal(first.extensions.instructions?.present, true);
    assert.equal(first.extensions.skills.length, 1);

    // 2. Customize instructions.md and re-scaffold: must never overwrite existing files
    fs.writeFileSync(path.join(proj, '.kdk', 'instructions.md'), '# Custom Rule Kept\n', 'utf8');
    const second = scaffoldProjectExtensions(proj, { projectTitle: 'Demo App' });
    assert.deepEqual(second.created, []);
    assert.deepEqual(second.skipped, ['.kdk/instructions.md', '.kdk/skills/example-review/SKILL.md']);
    assert.match(fs.readFileSync(path.join(proj, '.kdk', 'instructions.md'), 'utf8'), /Custom Rule Kept/);

    // 3. Symlinked .kdk directory must be rejected
    const symProj = makeTmpDir('kdk-scaffold-sym-');
    try {
      fs.symlinkSync(outside, path.join(symProj, '.kdk'));
      assert.throws(() => scaffoldProjectExtensions(symProj), /symlink_forbidden/);
    } finally {
      fs.rmSync(symProj, { recursive: true, force: true });
    }

    // 4. HTTP route POST /api/projects/:id/extensions/scaffold enforces tenant scope, workspace allowlist & local-only check
    assert.equal(isTenantScopedApiPath('GET', '/api/projects/p1/extensions'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/projects/p1/extensions/scaffold'), true);
    assert.equal(isTenantScopedApiPath('DELETE', '/api/projects/p1/extensions/scaffold'), false);

    const routeProj = makeTmpDir('kdk-route-proj-');
    try {
      const fakeReq = { on: (_ev: string, cb: () => void) => { if (_ev === 'end') cb(); } } as unknown as http.IncomingMessage;
      const invokeRoute = async (
        pathname: string,
        projectRecord: Record<string, unknown> | null,
        isLocal = true,
        allowedWorkspaces: string[] = [],
      ) => {
        let status = 0;
        let body = '';
        const fakeRes = {
          writeHead: (code: number) => { status = code; },
          end: (chunk?: string) => { if (chunk) body += chunk; },
        } as unknown as http.ServerResponse;
        const handled = await handleGatewayProjectsSessionsRoutes({
          req: fakeReq,
          res: fakeRes,
          method: 'POST',
          url: new URL(`http://127.0.0.1${pathname}`),
          pathname,
          apiPrincipal: { tenantId: 'tenant-a' } as any,
          dispatcher: {
            config: { security: { allowedWorkspaces } },
            projectManager: {
              getProject: (id: string, opts?: { tenantId?: string }) =>
                projectRecord && id === projectRecord['id'] && opts?.tenantId === 'tenant-a' ? projectRecord : null,
              isLocalProject: () => isLocal,
            },
          } as any,
        } as any);
        return { handled, status, json: body ? JSON.parse(body) : null };
      };

      const remoteResp = await invokeRoute('/api/projects/p_remote/extensions/scaffold', { id: 'p_remote', root_path: routeProj }, false);
      assert.equal(remoteResp.handled, true);
      assert.equal(remoteResp.status, 400);
      assert.equal(remoteResp.json?.error?.code, 'remote_project_unsupported');

      const blockedResp = await invokeRoute('/api/projects/p_blocked/extensions/scaffold', { id: 'p_blocked', root_path: routeProj }, true, [outside]);
      assert.equal(blockedResp.handled, true);
      assert.equal(blockedResp.status, 403, 'scaffold outside allowedWorkspaces must be rejected with 403');

      const localResp = await invokeRoute('/api/projects/p_local/extensions/scaffold', { id: 'p_local', title: 'Local\nRepo', root_path: routeProj }, true, [routeProj]);
      assert.equal(localResp.handled, true);
      assert.equal(localResp.status, 200);
      assert.equal(localResp.json?.has_kdk_dir, true);
      assert.deepEqual(localResp.json?.created, ['.kdk/instructions.md', '.kdk/skills/example-review/SKILL.md']);
      assert.match(fs.readFileSync(path.join(routeProj, '.kdk', 'instructions.md'), 'utf8'), /^# Local Repo Instructions/);
    } finally {
      fs.rmSync(routeProj, { recursive: true, force: true });
    }

    // 5. Frontend ProjectExtensionsSection behavioral contract via web-test-harness
    let currentExt = {
      project_id: 'p_ui',
      has_kdk_dir: false,
      has_project_md: false,
      has_verification_yaml: false,
      instructions: { present: false } as Record<string, unknown>,
      skills: [] as Array<Record<string, unknown>>,
      workflows: [] as Array<Record<string, unknown>>,
      warnings: [] as string[],
    };
    const loader = createWebModuleLoader({
      mocks: {
        'lib/api': {
          api: {
            getProjectExtensions: async () => currentExt,
            scaffoldProjectExtensions: async () => {
              currentExt = {
                project_id: 'p_ui',
                has_kdk_dir: true,
                has_project_md: false,
                has_verification_yaml: false,
                instructions: { present: true, relative_path: '.kdk/instructions.md', size_bytes: 256, truncated: false, preview: '# Demo Rules' },
                skills: [{ id: 'example-review', name: 'example-review', description: 'Checklist', relative_path: '.kdk/skills/example-review/SKILL.md', size_bytes: 180 }],
                workflows: [],
                warnings: ['sample warning'],
              };
              return { ...currentExt, created: ['.kdk/instructions.md'], skipped: [] };
            },
          },
        },
      },
    });
    const { ProjectExtensionsSection } = loader.load('web/src/features/work/ProjectExtensionsSection.tsx');
    const sec = loader.mount(ProjectExtensionsSection, { zh: true, projectId: 'p_ui' });
    await new Promise((r) => setTimeout(r, 10));
    sec.rerender();
    assert.ok(sec.query('[data-project-extensions-section="p_ui"]'));
    assert.ok(sec.text().includes('未初始化'), 'shows uninitialized badge before scaffolding');

    sec.click('[data-scaffold-kdk-extensions]');
    await new Promise((r) => setTimeout(r, 10));
    sec.rerender();
    assert.ok(sec.text().includes('已启用 .kdk/'), 'updates to enabled state after scaffolding');
    assert.ok(sec.query('[data-kdk-instructions-preview]'), 'renders collapsible instructions preview');
    assert.ok(sec.query('[data-kdk-skills-list]'), 'renders project skills list');
    assert.ok(sec.query('[data-kdk-warnings-list]'), 'renders warnings list');
    assert.ok(sec.query('[data-kdk-scaffold-feedback]'), 'renders non-blocking scaffold feedback');
    sec.rerender({ zh: true, projectId: 'p_remote', isRemote: true });
    assert.ok(sec.query('[data-kdk-remote-notice]'), 'remote project displays remote notice and disables scaffold button');
    assert.equal(sec.query('[data-scaffold-kdk-extensions]')?.props.disabled, true);
    sec.unmount();
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
