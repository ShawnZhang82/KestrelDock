import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Phase 2: Local Web observability dashboard', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-web-'));
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('refuses binding to non-loopback host without allowRemote', () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );

    assert.throws(
      () => new KestrelDockWebServer(dispatcher!, { host: '0.0.0.0', port: 0 }),
      /non-loopback/i,
    );
  });

  it('serves dashboard HTML, REST APIs, artifact preview, cancel endpoint, and SSE stream', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const mockBackend: InferenceBackend = {
      name: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      apiKey: 'mock',
      isLocal: true,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'paged_ssd',
        dynamic_lora: false,
        native_grammar: false,
      },
      healthCheck: async () => ({
        ok: true,
        backend: 'local_primary',
        driver: 'omlx_openai',
        baseUrl: 'http://127.0.0.1:8800/v1',
        latencyMs: 4,
        models: ['mock-qwen4'],
      }),
      chatCompletion: async () => {
        throw new Error('unused');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({
              pressureLevel: 'normal',
              timestamp: new Date().toISOString(),
            }),
          },
        },
        backends: new Map([['local_primary', mockBackend]]),
      },
    );

    web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      sseIntervalMs: 200,
    });
    const { url } = await web.start();

    // Create a real completed deterministic task
    const task = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Snapshot for web test',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    });
    assert.equal(task.status, 'succeeded');

    // 1. HTML dashboard (includes bilingual ZH/EN switcher)
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('KestrelDock'));
    assert.ok(html.includes('id="langSwitch"'));
    assert.ok(html.includes('任务监控'));
    assert.ok(html.includes('Tasks Monitor'));
    assert.ok(html.includes('角色与分组'));
    assert.ok(html.includes('Roles & Groups'));

    // 2. GET /api/status
    const stRes = await fetch(`${url}/api/status`);
    assert.equal(stRes.status, 200);
    const statusJson = (await stRes.json()) as { profile: string; backends: Array<{ ok: boolean }> };
    assert.equal(statusJson.profile, 'mac-m5max-128g-omlx');
    assert.equal(statusJson.backends[0]?.ok, true);

    // 3. GET /api/tasks & /api/tasks/:runId
    const listRes = await fetch(`${url}/api/tasks`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { tasks: Array<{ run_id: string }> };
    assert.ok(listJson.tasks.some((t) => t.run_id === task.run_id));

    const detailRes = await fetch(`${url}/api/tasks/${task.run_id}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      task: { run_id: string };
      events: unknown[];
    };
    assert.equal(detailJson.task.run_id, task.run_id);
    assert.ok(detailJson.events.length >= 2);

    // 4. GET /api/tasks/:runId/artifacts/repo-snapshot.md
    const artRes = await fetch(`${url}/api/tasks/${task.run_id}/artifacts/repo-snapshot.md`);
    assert.equal(artRes.status, 200);
    const artJson = (await artRes.json()) as { content: string };
    assert.ok(artJson.content.includes('README.md'));

    // 5. POST /api/tasks/:runId/cancel on a queued task
    store.createTask({
      runId: 'run_web_cancel_1',
      batchId: null,
      role: 'scout',
      task: 'Queued placeholder',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: PROJECT_ROOT,
    });
    const cancelRes = await fetch(`${url}/api/tasks/run_web_cancel_1/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { task: { status: string } };
    assert.equal(cancelJson.task.status, 'cancelled');

    // 6. SSE /api/stream delivers initial snapshot event
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}/api/stream`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') ?? '').includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('event: snapshot')) break;
    }
    sseController.abort();
    assert.ok(received.includes('event: snapshot'));
  });
});
