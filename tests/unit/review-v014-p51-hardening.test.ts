import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  resolveChromeExecutable,
  verifyHtmlArtifactInBrowser,
} from '../../dispatcher/core/html-artifact-verifier.js';
import {
  loadProjectVerificationSpec,
  saveProjectVerificationSpec,
  scaffoldVerificationSpecFromWorkspace,
} from '../../dispatcher/core/project-verification.js';
import {
  MAX_ARTIFACT_SNAPSHOT_BYTES,
  snapshotTargetVersion,
  writeSpecVersion,
} from '../../dispatcher/core/group-artifact-store.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { handleTeamsRoutes } from '../../dispatcher/web/routes/teams.js';

const REPO_ROOT = process.cwd();

test('BUG-091: html-artifact-verifier blocks outbound HTTP/WS SSRF requests from untrusted HTML pages', async (t) => {
  const chrome = resolveChromeExecutable();
  if (!chrome) {
    t.skip('Chrome/Chromium binary not available on this host');
    return;
  }
  let serverHits = 0;
  const server = http.createServer((_req, res) => {
    serverHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('SECRET_LOCAL_SERVICE');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-bug091-ssrf-'));
  try {
    const htmlPath = path.join(tmp, 'ssrf.html');
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><h1>SSRF Probe</h1><p>Testing network isolation</p>
      <img src="http://127.0.0.1:${port}/pixel.png" />
      <script>
        fetch('http://127.0.0.1:${port}/api/secret').catch(() => {});
      </script></body></html>`,
      'utf8',
    );
    const res = await verifyHtmlArtifactInBrowser(htmlPath, { expectMotion: false, chromePath: chrome });
    assert.equal(res.skipped, undefined, `verification should run cleanly: ${JSON.stringify(res)}`);
    assert.equal(serverHits, 0, 'untrusted HTML artifact must NEVER reach localhost HTTP services');
    assert.ok((res.blockedRequests ?? 0) >= 1, `expected blockedRequests >= 1, got: ${JSON.stringify(res)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-092: project-verification rejects dangling symlinks on .kdk and verification.yaml before writing', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-bug092-sym-'));
  const projectDir = path.join(tmp, 'project');
  const outsideFile = path.join(tmp, 'outside-escaped.yaml');
  const outsideDir = path.join(tmp, 'outside-kdk-dir');
  fs.mkdirSync(path.join(projectDir, '.kdk'), { recursive: true });
  try {
    const validSpec = scaffoldVerificationSpecFromWorkspace(projectDir, 'demo');
    // 1. Dangling symlink at .kdk/verification.yaml pointing outside project root
    fs.symlinkSync(outsideFile, path.join(projectDir, '.kdk', 'verification.yaml'));
    assert.throws(
      () => saveProjectVerificationSpec(projectDir, validSpec),
      /symlink|escapes/i,
    );
    assert.equal(fs.existsSync(outsideFile), false, 'dangling symlink target outside projectRoot must not be created');
    assert.throws(() => loadProjectVerificationSpec(projectDir), /symlink|escapes/i);

    // 2. Dangling symlink at .kdk directory itself
    fs.rmSync(path.join(projectDir, '.kdk'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(projectDir, '.kdk'));
    assert.throws(
      () => saveProjectVerificationSpec(projectDir, validSpec),
      /symlink|escapes/i,
    );
    assert.equal(fs.existsSync(outsideDir), false, 'dangling .kdk symlink directory must not be created');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-093: federation directory restricts refresh to platformWide, artifact-file supports HEAD and blocks backslash, snapshotTargetVersion enforces file type and size cap', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-bug093-'));
  const store = new StateStore(path.join(tmp, 's.sqlite'), path.join(tmp, 'runs'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    // 1. Non-platform tenant cannot force federation RPC fanout via ?refresh=1
    const refreshCalls: boolean[] = [];
    const callDir = async (platformWide: boolean) => {
      let status = 0;
      const req = Readable.from([]) as any;
      req.method = 'GET';
      req.url = '/api/federation/agent-directory?refresh=1';
      const res = {
        writeHead(s: number) { status = s; return this; },
        setHeader() {},
        end() {},
      } as any;
      const ctx = {
        req,
        res,
        method: 'GET',
        url: new URL('http://localhost/api/federation/agent-directory?refresh=1'),
        pathname: '/api/federation/agent-directory',
        apiPrincipal: { platformWide, tenantId: platformWide ? null : 'tenant-a' },
        dispatcher: {
          nodeFederation: { localNodeId: 'hub' },
          federationAgentDirectoryCache: {
            defaultTtlMs: 30_000,
            getAllPeerDirectories: async (opts: { forceRefresh?: boolean }) => {
              refreshCalls.push(Boolean(opts.forceRefresh));
              return [];
            },
          },
        },
      } as any;
      await handleTeamsRoutes(ctx);
      return status;
    };
    assert.equal(await callDir(false), 200);
    assert.equal(await callDir(true), 200);
    assert.deepEqual(refreshCalls, [false, true], 'forceRefresh must be ignored for non-platform tenants and allowed for platformWide');

    // 2. HEAD on artifact-file returns 200 with Content-Length and empty body; backslash path returns 400
    writeSpecVersion(ws, '# Plan v1\n\nHello', 1);
    store.appendChatMessage({ threadId: 'gth_h', targetKind: 'team', targetId: 'team_h', senderRole: 'user', content: 'hi', tenantId: 'tenant-a' });
    store.setThreadArtifact('gth_h', { path: 'plan.md', version: 1, stage: 'discussion', workspaceDir: ws }, 'tenant-a');

    const callArt = async (method: 'GET' | 'HEAD', queryPath: string) => {
      let status = 0;
      let headers: Record<string, string> = {};
      let body: Buffer = Buffer.alloc(0);
      const req = Readable.from([]) as any;
      req.method = method;
      req.url = `/api/agent-chat/threads/gth_h/artifact-file?path=${encodeURIComponent(queryPath)}`;
      const res = {
        writeHead(s: number, h?: Record<string, string>) { status = s; if (h) headers = h; return this; },
        setHeader() {},
        end(c?: unknown) { if (c) body = Buffer.isBuffer(c) ? c : Buffer.from(String(c)); },
      } as any;
      const ctx = {
        req,
        res,
        method,
        url: new URL('http://localhost' + req.url),
        pathname: '/api/agent-chat/threads/gth_h/artifact-file',
        apiPrincipal: { platformWide: false, tenantId: 'tenant-a' },
        dispatcher: {
          stateStore: store,
          agentTeams: { getGroupConfig: () => ({ members: [], policy: 'all_discuss' }) },
        },
      } as any;
      const handled = await handleTeamsRoutes(ctx);
      return { handled, status, headers, bodyLen: body.byteLength };
    };

    const headRes = await callArt('HEAD', 'versions/plan-v1.md');
    assert.equal(headRes.handled, true);
    assert.equal(headRes.status, 200);
    assert.equal(headRes.bodyLen, 0, 'HEAD response body must be empty');
    assert.ok(Number(headRes.headers['Content-Length']) > 0, 'HEAD must include Content-Length');

    const badSlash = await callArt('GET', 'versions\\plan-v1.md');
    assert.equal(badSlash.status, 400);

    // 3. snapshotTargetVersion rejects directories and files exceeding MAX_ARTIFACT_SNAPSHOT_BYTES
    fs.mkdirSync(path.join(ws, 'subdir.html'), { recursive: true });
    assert.throws(() => snapshotTargetVersion(ws, 'subdir.html', 2), /not a regular file/i);

    const hugePath = path.join(ws, 'huge.html');
    fs.writeFileSync(hugePath, 'x');
    fs.truncateSync(hugePath, MAX_ARTIFACT_SNAPSHOT_BYTES + 1024);
    assert.throws(() => snapshotTargetVersion(ws, 'huge.html', 3), /snapshot limit/i);
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('BUG-094: federation local agent directory resolves explicit model_backend for isLocal and drops dead memo field', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'dispatcher/core/dispatcher.ts'), 'utf8');
  assert.equal(src.includes('localAgentDirMemo'), false, 'dead localAgentDirMemo field should be removed');
  assert.ok(
    src.includes('const backendName = agent.model_backend || binding?.backend;'),
    'getLocalFederationAgentDirectory must resolve agent.model_backend when computing isLocal',
  );
});

test('BUG-095 to BUG-097: Dashboard lazy-loads heavy modals and guards async state races + sticky modal errors', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/App.tsx'), 'utf8');
  assert.equal(appSrc.includes("import { TaskDetailModal }"), false, 'TaskDetailModal must be lazy-loaded');
  assert.equal(appSrc.includes("import { WorkflowRunDetailModal }"), false, 'WorkflowRunDetailModal must be lazy-loaded');
  assert.equal(appSrc.includes("import { ArenaRunDetailModal }"), false, 'ArenaRunDetailModal must be lazy-loaded');
  assert.ok(appSrc.includes("import('./features/work/TaskDetailModal')"));
  assert.ok(appSrc.includes("import('./features/workflows/WorkflowRunDetailModal')"));
  assert.ok(appSrc.includes("import('./components/ArenaRunDetailModal')"));

  const groupBarSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/chat/GroupChatBar.tsx'), 'utf8');
  assert.equal(groupBarSrc.includes("import { GroupMembersModal }"), false, 'GroupMembersModal must be lazy-loaded');
  assert.ok(groupBarSrc.includes("import('./GroupMembersModal')"));

  const pvSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/work/ProjectVerificationSection.tsx'), 'utf8');
  assert.ok(pvSrc.includes('reqSeqRef'), 'ProjectVerificationSection must guard stale projectId switches');

  const schedSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/agents/SchedulesPanel.tsx'), 'utf8');
  assert.ok(schedSrc.includes('artifactReqSeqRef'), 'ScheduleTaskOutputPanel must guard stale artifact loads');
  assert.ok(schedSrc.includes('setError(null);\n    setActiveArtifact(null);'), 'ScheduleTaskOutputPanel must reset error/artifact state on runId change');

  const wfSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/workflows/WorkflowsWorkbench.tsx'), 'utf8');
  assert.ok(wfSrc.includes('versionsReqSeqRef'), 'WorkflowsWorkbench must guard stale loadVersions calls');

  const arenaSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/components/ArenaRunDetailModal.tsx'), 'utf8');
  assert.ok(arenaSrc.includes('reqSeqRef'), 'ArenaRunDetailModal must guard stale runId loads');
  assert.ok(arenaSrc.includes('error={error}'), 'ArenaRunDetailModal must pass error to ModalDialog sticky slot');
  assert.ok(arenaSrc.includes('showToast('), 'ArenaRunDetailModal should provide toast feedback');

  const gmSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/chat/GroupMembersModal.tsx'), 'utf8');
  assert.ok(gmSrc.includes('error={error}'), 'GroupMembersModal must pass error to ModalDialog sticky slot');
});
