import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const LIVE = process.env['KESTRELDOCK_LIVE'] === '1';
const PROJECT_ROOT = path.resolve(process.cwd());

describe('Live oMLX + Pi + macOS Seatbelt E2E smoke', () => {
  it('runs Scout role end-to-end against live oMLX inside Seatbelt sandbox', async (t) => {
    if (!LIVE) {
      t.skip('Set KESTRELDOCK_LIVE=1 to run live oMLX + Pi E2E smoke test');
      return;
    }

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-live-'));
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const dispatcher = new KestrelDockDispatcher(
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
      },
    );

    try {
      await dispatcher.init();
      const status = await dispatcher.getStatus();
      assert.equal(status.backends[0]?.ok, true, 'Expected live oMLX backend to be healthy');

      let view = await dispatcher.dispatchTask({
        role: 'scout',
        task: 'Locate where KestrelDock validates forbidden request override fields and report the file path and exported function name.',
        inputs: {
          workspace: PROJECT_ROOT,
          paths: ['dispatcher/core'],
        },
        wait_seconds: 25,
      });

      let rounds = 0;
      while (
        (view.status === 'queued' ||
          view.status === 'preparing' ||
          view.status === 'running' ||
          view.status === 'validating') &&
        rounds < 4
      ) {
        const waited = await dispatcher.waitForTasks([view.run_id], 'all', 25);
        if (waited.tasks[0]) view = waited.tasks[0];
        rounds += 1;
      }

      assert.equal(
        view.status,
        'succeeded',
        `Expected Scout task to succeed, got ${view.status}: ${JSON.stringify(view.error)}`,
      );
      assert.equal(view.audit?.sandboxed, true);
      assert.ok(typeof view.result?.['summary'] === 'string');
      assert.ok(Array.isArray(view.result?.['findings']));
      assert.ok((view.metrics?.modelCalls ?? 0) >= 1);
    } finally {
      dispatcher.shutdown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
