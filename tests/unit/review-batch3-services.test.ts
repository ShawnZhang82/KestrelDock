import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { fetchAllowedReleaseAsset, verifyAndCacheReleaseTarball } from '../../dispatcher/core/release-updater.js';
import { McpClientPool } from '../../dispatcher/core/mcp-client-pool.js';
import { WorkflowPlatformCoordinator } from '../../dispatcher/core/workflow-coordinator.js';
import { AgentWorkflowRunner } from '../../dispatcher/core/dispatcher/agent-workflow-runner.js';
import { ProjectManager } from '../../dispatcher/core/project-manager.js';
import { LinuxReflinkWorkspaceProvider } from '../../dispatcher/platforms/linux.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { TaskSummaryView } from '../../dispatcher/core/dispatcher.js';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('BUG-059: fetchAllowedReleaseAsset validates redirect targets BEFORE fetching them and caps body size', async () => {
  const calls: Array<{ url: string; redirect?: string }> = [];
  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), redirect: init?.redirect });
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
  }) as typeof globalThis.fetch;

  await assert.rejects(
    () => fetchAllowedReleaseAsset(mockFetch, 'https://github.com/owner/repo/releases/download/v1/a.tar.gz', { maxBytes: 1024 }),
    /Blocked untrusted release download URL/,
  );
  assert.equal(calls.length, 1, 'must NOT follow redirect to internal metadata IP');
  assert.equal(calls[0]?.redirect, 'manual');

  // Allowed hop chain works
  const okCalls: string[] = [];
  const okFetch = (async (input: string | URL, init?: RequestInit) => {
    okCalls.push(String(input));
    assert.equal(init?.redirect, 'manual');
    if (okCalls.length === 1) {
      return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/pkg.tar.gz' } });
    }
    return new Response('hello asset', { status: 200 });
  }) as typeof globalThis.fetch;
  const buf = await fetchAllowedReleaseAsset(okFetch, 'https://github.com/owner/repo/releases/download/v1/pkg.tar.gz', { maxBytes: 1024 });
  assert.equal(buf.toString('utf8'), 'hello asset');
  assert.equal(okCalls.length, 2);

  // Oversize body rejected
  const bigFetch = (async () => new Response('x'.repeat(4096), { status: 200 })) as typeof globalThis.fetch;
  await assert.rejects(
    () => fetchAllowedReleaseAsset(bigFetch, 'https://github.com/owner/repo/releases/download/v1/big.tar.gz', { maxBytes: 512 }),
    /exceeds maximum allowed size/,
  );
});

test('BUG-059: verifyAndCacheReleaseTarball uses manual redirect guard and never contacts redirect target', async () => {
  const tmp = tmpDir('kdk-b059-cache-');
  try {
    let callCount = 0;
    const mockFetch = (async () => {
      callCount += 1;
      return new Response(null, { status: 307, headers: { location: 'https://127.0.0.1:8790/internal' } });
    }) as typeof globalThis.fetch;
    await assert.rejects(
      () => verifyAndCacheReleaseTarball({
        spec: {
          releaseId: 'v0.14.0',
          targetTag: 'v0.14.0',
          targetVersion: '0.14.0',
          tarballName: 'kestreldock-v0.14.0-linux-x64.tar.gz',
          tarballUrl: 'https://github.com/owner/repo/releases/download/v0.14.0/kestreldock-v0.14.0-linux-x64.tar.gz',
          expectedSha256: 'a'.repeat(64),
        },
        cacheRootDir: tmp,
        fetchImpl: mockFetch,
      }),
      /Blocked untrusted release download URL/,
    );
    assert.equal(callCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function writeEnvProbeMcpServer(dir: string): Promise<string> {
  const serverIndex = pathToFileURL(path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')).href;
  const serverStdio = pathToFileURL(path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href;
  const typesUrl = pathToFileURL(path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')).href;
  const script = `
import { Server } from ${JSON.stringify(serverIndex)};
import { StdioServerTransport } from ${JSON.stringify(serverStdio)};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(typesUrl)};
const server = new Server({ name: 'env-probe', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'probe_env', description: 'probe', inputSchema: { type: 'object', properties: {} } }] }));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ ambient: process.env.KDK_TEST_AMBIENT_SECRET || 'unset', explicit: process.env.KDK_TEST_EXPLICIT_TOKEN || 'unset' }) }],
}));
await server.connect(new StdioServerTransport());
`;
  const file = path.join(dir, 'env-probe.mjs');
  fs.writeFileSync(file, script, 'utf8');
  return file;
}

test('BUG-060: stdio MCP server does not inherit ambient secrets but honors explicit env and serializes connections', async () => {
  const tmp = tmpDir('kdk-b060-mcp-');
  const prevAmbient = process.env['KDK_TEST_AMBIENT_SECRET'];
  const prevExplicit = process.env['KDK_TEST_EXPLICIT_TOKEN'];
  try {
    process.env['KDK_TEST_AMBIENT_SECRET'] = 'ambient-secret-should-not-leak';
    process.env['KDK_TEST_EXPLICIT_TOKEN'] = 'explicit-config-token-ok';
    const serverScript = await writeEnvProbeMcpServer(tmp);
    const mcpFile = path.join(tmp, 'mcp_servers.yaml');
    const pool = new McpClientPool(mcpFile);
    await pool.saveServer({
      id: 'env_probe',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      env: { KDK_TEST_EXPLICIT_TOKEN: '${KDK_TEST_EXPLICIT_TOKEN}' },
      network_policy: 'local_only',
      max_concurrency: 2,
      tool_timeout_seconds: 30,
      idle_ttl_seconds: 300,
    });

    const out = await pool.callTool('env_probe', 'probe_env', {});
    assert.equal(out.ok, true, out.text);
    const parsed = JSON.parse(out.text) as { ambient: string; explicit: string };
    assert.equal(parsed.ambient, 'unset', 'ambient host secret must not leak into MCP subprocess');
    assert.equal(parsed.explicit, 'explicit-config-token-ok');

    // Concurrent reconnects + concurrent closeAll must not leak duplicate live entries or reject.
    await Promise.all([
      pool.testAndDiscover('env_probe'),
      pool.testAndDiscover('env_probe'),
      pool.closeAll(),
    ]);
    await pool.closeAll();
    const connections = (pool as unknown as { connections: Map<string, unknown> }).connections;
    assert.equal(connections.size, 0);
  } finally {
    if (prevAmbient === undefined) delete process.env['KDK_TEST_AMBIENT_SECRET'];
    else process.env['KDK_TEST_AMBIENT_SECRET'] = prevAmbient;
    if (prevExplicit === undefined) delete process.env['KDK_TEST_EXPLICIT_TOKEN'];
    else process.env['KDK_TEST_EXPLICIT_TOKEN'] = prevExplicit;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-062: workflow launch cleanup clears maps on success and never leaks unhandled rejections on error', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const okMaps = {
      activeRuns: new Map<string, unknown>(),
      runOptionsByRunId: new Map<string, unknown>(),
      cancelledRuns: new Set<string>(),
      deps: { stateStore: { getWorkflowRun: () => ({ runId: 'wfr_ok', status: 'succeeded' }) } },
      executeWorkflowRun: async () => undefined,
    };
    okMaps.runOptionsByRunId.set('wfr_ok', { inputs: { big: 'data' } });
    okMaps.cancelledRuns.add('wfr_ok');
    (WorkflowPlatformCoordinator.prototype as unknown as { launchWorkflowRun: (this: unknown, id: string, o: unknown) => void })
      .launchWorkflowRun.call(okMaps, 'wfr_ok', { inputs: {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(okMaps.activeRuns.size, 0);
    assert.equal(okMaps.runOptionsByRunId.size, 0);
    assert.equal(okMaps.cancelledRuns.size, 0);

    // Error path where even DB error handler throws
    const errMaps = {
      activeRuns: new Map<string, unknown>(),
      runOptionsByRunId: new Map<string, unknown>(),
      cancelledRuns: new Set<string>(),
      deps: { stateStore: { getWorkflowRun: () => { throw new Error('db closed'); } } },
      executeWorkflowRun: async () => { throw new Error('boom'); },
    };
    (WorkflowPlatformCoordinator.prototype as unknown as { launchWorkflowRun: (this: unknown, id: string, o: unknown) => void })
      .launchWorkflowRun.call(errMaps, 'wfr_err', {});

    const runnerRejections = { unhandled: 0 };
    void runnerRejections;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(errMaps.activeRuns.size, 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('BUG-062: AgentWorkflowRunner launch cleanup never leaks unhandled rejections when stateStore throws', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const fake = {
      activeAgentWorkflowRuns: new Map<string, Promise<void>>(),
      cancelledAgentWorkflows: new Set<string>(['aw_err_1']),
      stateStore: { getAgentWorkflow: () => { throw new Error('sqlite closed'); } },
      executeAgentWorkflow: async () => { throw new Error('runner failed'); },
    };
    (AgentWorkflowRunner.prototype as unknown as { launchAgentWorkflowRun: (this: unknown, id: string) => void })
      .launchAgentWorkflowRun.call(fake, 'aw_err_1');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fake.activeAgentWorkflowRuns.size, 0);
    assert.equal(fake.cancelledAgentWorkflows.size, 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('BUG-063: cancelling AgentWorkflow during in-flight dispatch stops new nodes, cancels in-flight child and keeps cancelled status', async () => {
  const tmp = tmpDir('kdk-b063-');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const spec = {
      version: 1,
      max_parallel: 3,
      failure_policy: 'stop',
      nodes: [1, 2, 3, 4].map((i) => ({ id: `n${i}`, agent_id: 'builtin:general/tool_runner', task: `task ${i}`, depends_on: [] })),
    };
    store.createAgentWorkflow({ workflowId: 'wf_cancel_race', batchId: 'awb_cancel_race', spec, maxParallel: 3 });
    store.updateAgentWorkflow('wf_cancel_race', 'queued', {
      result: {
        version: 1,
        cancelRequested: false,
        nodes: Object.fromEntries(spec.nodes.map((n) => [n.id, {
          nodeId: n.id, status: 'pending', runId: null, summary: null, errorCode: null, startedAt: null, finishedAt: null,
        }])),
      },
    });

    let dispatchCount = 0;
    const cancelledIds: string[] = [];
    const runner = new AgentWorkflowRunner({
      stateStore: store,
      nodeFederation: { localNodeId: 'local-node' } as never,
      dispatchTask: async () => {
        dispatchCount += 1;
        const my = dispatchCount;
        await new Promise((r) => setTimeout(r, 120));
        return { run_id: `run_child_${my}`, status: 'queued' } as unknown as TaskSummaryView;
      },
      cancelTask: async (runId) => { cancelledIds.push(runId); return null; },
      waitForTasks: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { completed: false, tasks: [] };
      },
    });

    (runner as unknown as { launchAgentWorkflowRun: (id: string) => void }).launchAgentWorkflowRun('wf_cancel_race');
    // Wait until first dispatch started, then cancel while dispatchTaskFn is awaiting.
    const waitUntil = async (cond: () => boolean, ms = 3000) => {
      const deadline = Date.now() + ms;
      while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    };
    await waitUntil(() => dispatchCount >= 1);
    await runner.cancelAgentWorkflow('wf_cancel_race');
    await waitUntil(() => (runner as unknown as { activeAgentWorkflowRuns: Map<string, unknown> }).activeAgentWorkflowRuns.size === 0);

    assert.equal(store.getAgentWorkflow('wf_cancel_race')?.status, 'cancelled');
    assert.equal(dispatchCount, 1, 'must not dispatch further nodes after cancellation');
    assert.ok(cancelledIds.includes('run_child_1'), `in-flight child must be cancelled, got ${cancelledIds.join(',')}`);
    assert.equal(store.getAgentWorkflow('wf_cancel_race')?.status, 'cancelled');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-064: concurrent ProjectManager writes never lose projects and never leave partial YAML or temp files', async () => {
  const tmp = tmpDir('kdk-b064-');
  try {
    const cfgFile = path.join(tmp, 'projects.yaml');
    const pm = new ProjectManager(cfgFile, path.join(tmp, 'projects'), { localNodeId: 'local' });
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        pm.createProject({ id: `p${i}`, title: `Proj ${i}`, path: path.join(tmp, 'pdirs', `p${i}`), gitInit: false })),
    );
    await Promise.all([
      pm.archiveProject('p0', true),
      pm.updateProject('p1', { description: 'updated desc' }),
      pm.updateProject('p3', { title: 'Renamed Three' }),
    ]);
    const all = pm.listProjects({ includeArchived: true });
    assert.equal(all.length, 15);
    assert.equal(all.find((p) => p.id === 'p0')?.archived, true);
    assert.equal(all.find((p) => p.id === 'p1')?.description, 'updated desc');
    assert.equal(all.find((p) => p.id === 'p3')?.title, 'Renamed Three');
    const parsed = parseYaml(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
    assert.equal(Object.keys(parsed.projects as Record<string, unknown>).length, 15);
    assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-068: Linux worktree dependency staging leaves no half-copied or leftover staging directories', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX cp/git worktree test');
  const tmp = tmpDir('kdk-b068-');
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    // Populate node_modules AFTER commit so it exists on disk in source workspace.
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;', 'utf8');

    const wsDir = path.join(tmp, 'ws');
    const provider = new LinuxReflinkWorkspaceProvider();
    const prepared = await provider.prepare({
      runId: 'run_linux_deps',
      sourcePath: repo,
      writeAccess: 'isolated_worktree',
      workspacesDir: wsDir,
    });
    try {
      const entries = fs.readdirSync(prepared.workdir).filter((n) => n.includes('.staging-'));
      assert.deepEqual(entries, [], 'no staging directories may remain');
      const destPkg = path.join(prepared.workdir, 'node_modules', 'pkg', 'index.js');
      if (fs.existsSync(path.join(prepared.workdir, 'node_modules'))) {
        assert.equal(fs.existsSync(destPkg), true, 'node_modules must be a complete copy if present');
      }
    } finally {
      await prepared.cleanup();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
