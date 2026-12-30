import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';

test('group completeText honors agent model override, persona soul, discussion temperature/reasoning, and data_policy', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-ct-persona-'));
  const userDataDir = path.join(tmp, 'ud');
  const runsDir = path.join(userDataDir, 'runs');
  await fsp.mkdir(userDataDir, { recursive: true });
  const store = new StateStore(path.join(runsDir, 'state.sqlite'), runsDir);
  const cfg = loadConfig({ projectRoot: process.cwd() });
  const disp = new KestrelDockDispatcher(
    { projectRoot: process.cwd() },
    {
      config: {
        ...cfg,
        paths: {
          ...cfg.paths,
          userDataDir,
          runsDir,
          sqliteDb: path.join(runsDir, 'state.sqlite'),
          workspacesDir: path.join(userDataDir, 'workspaces'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(userDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(userDataDir, 'workers.yaml'),
          nodesFile: path.join(userDataDir, 'nodes.yaml'),
          gatewayFile: path.join(userDataDir, 'gateway.yaml'),
          backendsFile: path.join(userDataDir, 'backends.yaml'),
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(userDataDir, 'nodes.yaml'), { localNodeId: 'ct-node' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );

  const calls: Array<{ backend: string; req: Record<string, unknown> }> = [];
  const makeBackend = (name: string, isLocal: boolean): InferenceBackend => ({
    name,
    isLocal,
    baseUrl: `http://127.0.0.1:1/${name}`,
    apiKey: 'k',
    models: [],
    chatCompletion: async (req: Record<string, unknown>) => {
      calls.push({ backend: name, req });
      return { content: 'OK_TEXT', model: req['model'] };
    },
  } as unknown as InferenceBackend);

  try {
    await disp.init({ recoverOrphaned: false });
    const internal = disp as unknown as {
      backends: Map<string, InferenceBackend>;
      config: { capabilityBindings: Record<string, Record<string, unknown>> };
      agentTeams: { deps: { completeText: (p: Record<string, unknown>) => Promise<string> } };
    };
    internal.backends.set('local_base', makeBackend('local_base', true));
    internal.backends.set('cloud_alt', makeBackend('cloud_alt', false));
    internal.backends.set('local_alt', makeBackend('local_alt', true));
    internal.config.capabilityBindings['coding_deep'] = {
      capability: 'coding_deep', backend: 'local_base', model_id: 'local-default-model', adapter: null,
      reasoning_mode: 'medium', max_context_tokens: 32768, max_output_tokens: 4096,
    };
    internal.config.capabilityBindings['general_research'] = {
      capability: 'general_research', backend: 'local_base', model_id: 'local-general-model', adapter: null,
      reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 4096,
    };

    disp.agentRegistry.upsertAgent({
      id: 'agent_k_artist',
      role: 'general/kimi_code_writer',
      soul: '你是像素视觉艺术家 K 酱，重视色彩、构图与运动感。',
      model_backend: 'cloud_alt',
      model_id: 'cloud-model-k',
      enabled: true,
    });
    disp.agentRegistry.upsertAgent({
      id: 'agent_w_eng',
      role: 'general/researcher',
      soul: '你是结构工程师旺财，重视严谨推导。',
      model_backend: 'local_alt',
      model_id: 'local-model-w',
      enabled: true,
    });

    const completeText = internal.agentTeams.deps.completeText.bind(internal.agentTeams.deps);

    await completeText({ roleId: 'general/kimi_code_writer', agentId: 'agent_k_artist', agentLabel: 'Kimi', purpose: 'discussion', prompt: '提出创意方案' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.backend, 'cloud_alt', 'agent model_backend override used for discussion');
    assert.equal(calls[0]!.req['model'], 'cloud-model-k');
    const sysMsg = (calls[0]!.req['messages'] as Array<{ role: string; content: string }>)[0]!.content;
    assert.ok(sysMsg.includes('像素视觉艺术家 K 酱'), `persona soul injected into system prompt: ${sysMsg.slice(0, 200)}`);
    assert.ok(sysMsg.includes('Kimi'));
    assert.ok(Number(calls[0]!.req['temperature']) >= 0.5, 'discussion uses higher temperature for diverse ideas');
    assert.equal(calls[0]!.req['reasoningMode'], 'medium', 'discussion uses binding reasoning_mode instead of hardcoded off');

    await completeText({ roleId: 'general/kimi_code_writer', agentId: 'agent_k_artist', agentLabel: 'Kimi', purpose: 'consensus', prompt: '判断共识 JSON' });
    assert.equal(calls[1]!.req['reasoningMode'], 'off', 'consensus stays reasoning off for JSON reliability');
    assert.equal(calls[1]!.req['temperature'], 0.2);

    await completeText({ roleId: 'general/researcher', agentId: 'agent_w_eng', agentLabel: '旺财', purpose: 'discussion', prompt: '工程视角评审' });
    assert.equal(calls[2]!.backend, 'local_alt');
    assert.equal(calls[2]!.req['model'], 'local-model-w');
    assert.ok((calls[2]!.req['messages'] as Array<{ content: string }>)[0]!.content.includes('结构工程师旺财'));

    // Non-overridden agent still uses base capability backend with its persona soul
    disp.agentRegistry.upsertAgent({ id: 'agent_plain', role: 'general/kimi_code_writer', enabled: true });
    await completeText({ roleId: 'general/kimi_code_writer', agentId: 'agent_plain', agentLabel: '普通Kimi', purpose: 'discussion', prompt: '讨论' });
    assert.equal(calls[3]!.backend, 'local_base');
    assert.equal(calls[3]!.req['model'], 'local-default-model');

    // data_policy guard: agent tightening data_policy to local_only must never route to cloud backend override
    disp.agentRegistry.upsertAgent({
      id: 'agent_local_strict',
      role: 'general/kimi_code_writer',
      data_policy: 'local_only',
      model_backend: 'cloud_alt',
      model_id: 'cloud-model-k',
      enabled: true,
    });
    const beforeCount = calls.length;
    await assert.rejects(
      completeText({ roleId: 'general/kimi_code_writer', agentId: 'agent_local_strict', agentLabel: '本地严格', purpose: 'discussion', prompt: 'x' }),
      (err: unknown) => /data_policy|local_only|cloud/i.test(String((err as Error)?.message || err)),
    );
    assert.equal(calls.length, beforeCount, 'cloud backend must not be called on data_policy violation');
  } finally {
    try { disp.shutdown(); } catch {}
    try { store.close(); } catch {}
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
