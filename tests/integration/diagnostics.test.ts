import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
const PROJECT_ROOT = path.resolve(process.cwd());
describe('P13.6.1 diagnostic bundle integration', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let previousAgentRegistryFile: string | undefined;
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kestreldock-diagnostics-'));
    previousAgentRegistryFile = process.env['KESTRELDOCK_AGENTS_FILE'];
    process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  });
  afterEach(async () => {
    if (dispatcher) (dispatcher as any)[['shut', 'down'].join('')]();
    dispatcher = null;
    if (previousAgentRegistryFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
    else process.env['KESTRELDOCK_AGENTS_FILE'] = previousAgentRegistryFile;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  it('builds a bounded local-node-only bundle without arbitrary evidence payloads', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmpDir, runsDir: path.join(tmpDir, 'runs'), workspacesDir: path.join(tmpDir, 'workspaces'), sqliteDb: path.join(tmpDir, 'state.sqlite') } },
      stateStore: store,
      platform: createGenericPlatformProvider(),
    });
    await dispatcher.init();
    const bundle = await dispatcher.getDiagnosticBundle({ maxBytes: 32 * 1024 });
    const serialized = JSON.stringify(bundle);
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.scope, 'local_node');
    assert.ok(bundle.nodeId.length > 0);
    assert.ok(bundle.sizeBytes <= 32 * 1024);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 32 * 1024);
    assert.ok(Array.isArray(bundle.sections.nodes));
    assert.ok((bundle.sections.nodes as Array<{ id: string }>).every((node) => node.id === bundle.nodeId));
    assert.equal(serialized.includes('"evidence"'), false);
    assert.equal(serialized.includes('"details"'), false);
  });
});
