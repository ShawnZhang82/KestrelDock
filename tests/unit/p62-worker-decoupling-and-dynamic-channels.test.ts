import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import { buildFileWriteChannelItems } from '../../dispatcher/core/file-write-channels.js';
import { scorePrimaryWriterCandidate } from '../../dispatcher/core/group-artifact-flow.js';
import { createAssistantForExternalWorker } from '../../dispatcher/core/onboarding-service.js';
import {
  EXTERNAL_ANY_WORKER_REF,
  expandRoleAllowedWorkers,
  isWorkerRefAllowedForRole,
  workerSupportsFileWrite,
} from '../../dispatcher/core/worker-registry.js';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P62.1: general/cli_writer uses external:* wildcard, enforces registered/enabled/local_only bounds, and expands in worker health', async () => {
  const tmpDir = makeTempDir('kdk-p62-cliwriter-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_WORKERS_FILE: process.env['KESTRELDOCK_WORKERS_FILE'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_WORKERS_FILE'] = path.join(tmpDir, 'workers.yaml');
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    const cliWriter = dispatcher.registry.get('general/cli_writer');
    assert.ok(cliWriter, 'built-in general/cli_writer role must exist');
    assert.equal(cliWriter.adapter, 'cli_worker');
    assert.equal(cliWriter.worker_id, undefined, 'must not hardcode a vendor worker_id');
    assert.deepEqual(cliWriter.allowed_workers, [EXTERNAL_ANY_WORKER_REF]);
    assert.equal(isWorkerRefAllowedForRole(cliWriter, 'codex'), true);
    assert.equal(isWorkerRefAllowedForRole(cliWriter, 'custom_coder'), true);
    assert.equal(isWorkerRefAllowedForRole(cliWriter, 'builtin:pi_worker'), false);

    // 0 external workers -> fails closed with worker_not_found
    assert.throws(
      () => dispatcher.workerRegistry.resolveWorkerForRole({ role: cliWriter }),
      /worker_not_found|no compliant enabled external worker/i,
    );

    // Register cloud worker + local worker
    await dispatcher.workerRegistry.saveWorker({
      id: 'codex',
      title: 'OpenAI Codex CLI',
      command: 'codex',
      args: ['exec', '-'],
      enabled: true,
      inference_mode: 'self_managed_cloud',
      network_policy: 'allow_egress',
      capabilities: ['code_edit', 'file_write', 'general'],
    });
    await dispatcher.workerRegistry.saveWorker({
      id: 'local_coder',
      title: 'Local Coder CLI',
      command: 'local-coder',
      args: ['{prompt}'],
      enabled: true,
      inference_mode: 'kdk_backend',
      use_node_backend_proxy: true,
      network_policy: 'local_only',
      capabilities: ['code_edit', 'file_write'],
    });

    assert.deepEqual(
      expandRoleAllowedWorkers(cliWriter, ['local_coder', 'codex']),
      ['codex', 'local_coder'],
    );

    // Explicit pin to codex succeeds under default cloud_allowed
    const resolvedCodex = dispatcher.workerRegistry.resolveWorkerForRole({
      role: cliWriter,
      taskWorker: 'codex',
    });
    assert.equal(resolvedCodex.workerId, 'codex');

    // Tightening network_scope to local_only blocks codex and auto-selects local_coder
    assert.throws(
      () => dispatcher.workerRegistry.resolveWorkerForRole({
        role: cliWriter,
        taskWorker: 'codex',
        taskNetworkScope: 'local_only',
      }),
      /local_only/i,
    );
    const resolvedLocal = dispatcher.workerRegistry.resolveWorkerForRole({
      role: cliWriter,
      taskNetworkScope: 'local_only',
    });
    assert.equal(resolvedLocal.workerId, 'local_coder');

    // buildNodeWorkerHealthProfile expands external:* cleanly
    const health = buildNodeWorkerHealthProfile({
      backends: [],
      roles: [
        {
          id: cliWriter.id,
          enabled: true,
          adapter: cliWriter.adapter,
          capability: cliWriter.capability,
          data_policy: cliWriter.data_policy,
          tools: cliWriter.tools,
          allowed_workers: cliWriter.allowed_workers,
          default_worker: cliWriter.default_worker,
        },
      ],
      externalWorkers: [
        { id: 'codex', enabled: true, available: true, network_policy: 'allow_egress', state: 'ready' },
        { id: 'local_coder', enabled: true, available: true, network_policy: 'local_only', state: 'ready' },
      ],
      capabilityBindings: {},
      scheduler: {
        activeModel: 0,
        effectiveModelLimit: 1,
        activeTool: 0,
        activeToolLimit: 1,
        queuedTotal: 0,
        maxQueueSize: 10,
      },
    });
    const rr = health.role_readiness.find((r) => r.role_id === 'general/cli_writer');
    assert.ok(rr);
    assert.deepEqual(rr.allowed_workers, ['codex', 'local_coder']);
    assert.equal(rr.default_worker, 'codex');
    assert.deepEqual(
      (rr.workers ?? []).map((w) => w.worker_ref),
      ['codex', 'local_coder'],
    );

    // 0 external workers -> role_readiness reports unavailable (not unknown)
    const emptyHealth = buildNodeWorkerHealthProfile({
      backends: [],
      roles: [
        {
          id: cliWriter.id,
          enabled: true,
          adapter: cliWriter.adapter,
          capability: cliWriter.capability,
          data_policy: cliWriter.data_policy,
          tools: cliWriter.tools,
          allowed_workers: cliWriter.allowed_workers,
          default_worker: cliWriter.default_worker,
        },
      ],
      externalWorkers: [],
      capabilityBindings: {},
      scheduler: {
        activeModel: 0,
        effectiveModelLimit: 1,
        activeTool: 0,
        activeToolLimit: 1,
        queuedTotal: 0,
        maxQueueSize: 10,
      },
    });
    const emptyRr = emptyHealth.role_readiness.find((r) => r.role_id === 'general/cli_writer');
    assert.equal(emptyRr?.state, 'unavailable');
    assert.equal(emptyRr?.reason_code, 'worker_not_registered');
  } finally {
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P62.2 + P62.3: dynamic file-write channels discover configured external workers by capability & data_policy and group writer scoring is vendor-agnostic', async () => {
  const tmpDir = makeTempDir('kdk-p62-channels-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_WORKERS_FILE: process.env['KESTRELDOCK_WORKERS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_WORKERS_FILE'] = path.join(tmpDir, 'workers.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    const stagingDir = path.join(tmpDir, 'staging');
    const workdir = path.join(tmpDir, 'ws');
    fs.mkdirSync(workdir, { recursive: true });

    // 1. With 0 external workers registered, no dead Kimi option is emitted and label has no personal nickname
    const emptyItems = buildFileWriteChannelItems({
      input: { path: 'demo.html', content: '<!doctype html><html></html>', brief: 'demo page' },
      originalRequest: 'create demo.html',
      workspaceWorkdir: workdir,
      parentDataPolicy: 'cloud_allowed',
      roleRegistry: dispatcher.registry,
      workerRegistry: dispatcher.workerRegistry,
      isGitWorkTree: () => false,
      stagingDir,
      proposalId: 'sp_p62_empty',
    });
    assert.deepEqual(emptyItems.map((i) => i.channelId), ['direct_write']);
    assert.ok(!emptyItems[0]!.label.includes('旺财'), 'must use generic assistant label');

    // 2. Register 4 workers: cloud codex, local coder, disabled worker, read-only worker (capabilities: [])
    assert.equal(workerSupportsFileWrite({ enabled: true, capabilities: [] }), false);
    assert.equal(workerSupportsFileWrite({ enabled: true, capabilities: ['file_write'] }), true);
    assert.equal(workerSupportsFileWrite({ enabled: false, capabilities: ['file_write'] }), false);

    const fakeWorkerRegistry = {
      listWorkers: () => [
        { id: 'codex', title: 'OpenAI Codex CLI', enabled: true, network_policy: 'allow_egress' as const, capabilities: ['code_edit' as const, 'file_write' as const] },
        { id: 'local_coder', title: 'Local Coder', enabled: true, network_policy: 'local_only' as const, capabilities: ['file_write' as const] },
        { id: 'disabled_cli', title: 'Disabled CLI', enabled: false, network_policy: 'allow_egress' as const, capabilities: ['file_write' as const] },
        { id: 'readonly_cli', title: 'Readonly CLI', enabled: true, network_policy: 'allow_egress' as const, capabilities: [] },
      ],
    };

    const cloudItems = buildFileWriteChannelItems({
      input: { path: 'demo.html', content: '<!doctype html><html></html>', brief: 'demo page' },
      originalRequest: 'create demo.html',
      workspaceWorkdir: workdir,
      parentDataPolicy: 'cloud_allowed',
      roleRegistry: dispatcher.registry,
      workerRegistry: fakeWorkerRegistry,
      isGitWorkTree: () => false,
      stagingDir,
      proposalId: 'sp_p62_cloud',
    });
    assert.deepEqual(cloudItems.map((i) => i.channelId), ['direct_write', 'external_worker_write', 'external_worker_write']);
    assert.deepEqual(
      cloudItems.slice(1).map((i) => ({ role: i.role, workerRef: i.workerRef })),
      [
        { role: 'general/cli_writer', workerRef: 'codex' },
        { role: 'general/cli_writer', workerRef: 'local_coder' },
      ],
    );

    const localItems = buildFileWriteChannelItems({
      input: { path: 'demo.html', content: '<!doctype html><html></html>', brief: 'demo page' },
      originalRequest: 'create demo.html',
      workspaceWorkdir: workdir,
      parentDataPolicy: 'local_only',
      roleRegistry: dispatcher.registry,
      workerRegistry: fakeWorkerRegistry,
      isGitWorkTree: () => false,
      stagingDir,
      proposalId: 'sp_p62_local',
    });
    assert.deepEqual(
      localItems.map((i) => ({ channelId: i.channelId, workerRef: i.workerRef ?? null })),
      [
        { channelId: 'direct_write', workerRef: null },
        { channelId: 'external_worker_write', workerRef: 'local_coder' },
      ],
    );

    // 3. SubagentProposalRepository roundtrips channelId='external_worker_write' and workerRef
    const saved = dispatcher.stateStore.createSubagentProposal({
      proposalId: 'sp_p62_repo',
      parentRunId: 'run_p62_parent',
      parentRole: 'general/researcher',
      policy: 'auto_review',
      reason: 'Choose write channel',
      originalRequest: 'create demo.html',
      selectionMode: 'single',
      items: cloudItems,
    });
    const reloaded = dispatcher.stateStore.getSubagentProposal(saved.proposalId);
    assert.ok(reloaded);
    assert.equal(reloaded.items[1]?.channelId, 'external_worker_write');
    assert.equal(reloaded.items[1]?.workerRef, 'codex');

    // 4. P62.3: scorePrimaryWriterCandidate scores custom external workers equally with codex/kimi_code
    const scoreCustom = scorePrimaryWriterCandidate(
      { memberKey: 'm1', roleId: 'general/cli_writer', workerRef: 'opencode', remoteAgentId: null },
      'coord',
    );
    const scoreKimi = scorePrimaryWriterCandidate(
      { memberKey: 'm2', roleId: 'general/cli_writer', workerRef: 'kimi_code', remoteAgentId: null },
      'coord',
    );
    const scoreBuiltin = scorePrimaryWriterCandidate(
      { memberKey: 'm3', roleId: 'general/cli_writer', workerRef: 'builtin:pi_worker', remoteAgentId: null },
      'coord',
    );
    assert.equal(scoreCustom, scoreKimi);
    assert.ok(scoreCustom > scoreBuiltin);
  } finally {
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P62.4: POST /api/workers/:id/create-assistant & WorkersSettingsPanel create user-level deletable assistant for any enabled external worker', async () => {
  const tmpDir = makeTempDir('kdk-p62-asst-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_WORKERS_FILE: process.env['KESTRELDOCK_WORKERS_FILE'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_WORKERS_FILE'] = path.join(tmpDir, 'workers.yaml');
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });
  const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
  const info = await web.start();

  try {
    await dispatcher.workerRegistry.saveWorker({
      id: 'codex',
      title: 'OpenAI Codex CLI',
      command: 'codex',
      args: ['exec', '-'],
      enabled: true,
      inference_mode: 'self_managed_cloud',
      network_policy: 'allow_egress',
    });

    // Reject unknown worker cleanly
    const missing = createAssistantForExternalWorker(dispatcher, 'nonexistent');
    assert.equal(missing.ok, false);

    // HTTP POST creates user-level assistant bound to general/cli_writer + preferred_worker=codex
    const res1 = await fetch(`${info.url}/api/workers/codex/create-assistant`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as { ok: boolean; agentId?: string; alreadyExists?: boolean };
    assert.equal(json1.ok, true);
    assert.equal(json1.agentId, 'codex-assistant');
    assert.equal(json1.alreadyExists, false);

    const agent = dispatcher.agentRegistry.getAgent('codex-assistant');
    assert.ok(agent);
    assert.equal(agent.source, 'local_registry');
    assert.equal(agent.role, 'general/cli_writer');
    assert.equal(agent.preferred_worker, 'codex');
    assert.equal(agent.chat_exposure, 'assistant');

    // Second call is idempotent
    const res2 = createAssistantForExternalWorker(dispatcher, 'codex');
    assert.equal(res2.ok, true);
    assert.equal(res2.alreadyExists, true);

    // User can freely delete it (not locked as a built-in system assistant)
    dispatcher.agentRegistry.deleteAgent('codex-assistant');
    assert.equal(dispatcher.agentRegistry.getAgent('codex-assistant'), undefined);

    // Frontend WorkersSettingsPanel + subagentChannelBadgeLabel behavioral contract
    const loader = createWebModuleLoader();
    const { subagentChannelBadgeLabel } = loader.load('web/src/lib/subagent-cards.ts');
    assert.equal(subagentChannelBadgeLabel('external_worker_write', 'zh', 'codex'), '外部执行器 · codex');
    assert.equal(subagentChannelBadgeLabel('external_worker_write', 'en', 'codex'), 'External worker · codex');

    const { WorkersSettingsPanel } = loader.load('web/src/features/settings/workers/WorkersSettingsPanel.tsx');
    let invokedWith = '';
    let refreshedAgents = 0;
    const panel = loader.mount(WorkersSettingsPanel, {
      lang: 'zh',
      onAgentCreated: () => { refreshedAgents += 1; },
      initialWorkers: [
        {
          id: 'codex',
          title: 'OpenAI Codex CLI',
          command: 'codex',
          args: ['exec', '-'],
          enabled: true,
          protocol: 'cli',
          inference_mode: 'self_managed_cloud',
          network_policy: 'allow_egress',
          capabilities: ['code_edit', 'file_write'],
          state: 'ready',
        },
      ],
      onCreateAssistant: async (workerId: string) => {
        invokedWith = workerId;
        return {
          ok: true,
          agentId: 'codex-assistant',
          messageZh: '已创建日常助手 codex-assistant',
        };
      },
    });
    assert.ok(panel.query('[data-create-worker-assistant="codex"]'));
    panel.click('[data-create-worker-assistant="codex"]');
    await new Promise((r) => setTimeout(r, 15));
    panel.rerender();
    assert.equal(invokedWith, 'codex');
    assert.equal(refreshedAgents, 1);
    assert.ok(panel.query('[data-workers-notice]'));
    assert.ok(panel.text().includes('codex-assistant'));
    panel.unmount();
  } finally {
    await web.close();
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
