import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import {
  BackendHttpError,
  OpenAICompatBackend,
  ResilientBackendRouter,
} from '../../dispatcher/backends/index.js';
import { normalizeBackendForRuntime, UserCapabilityBindingSchema } from '../../dispatcher/core/backend-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import type {
  BackendConfig,
  BackendFailoverEvent,
  CapabilityBinding,
  ChatCompletionRequest,
  ChatCompletionResponse,
  InferenceBackend,
} from '../../dispatcher/core/types.js';

function makeFakeBackend(
  name: string,
  isLocal: boolean,
  handler: (req: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
): InferenceBackend {
  return {
    name,
    driver: 'openai_compat',
    baseUrl: isLocal ? 'http://127.0.0.1:8800/v1' : 'https://api.example.com/v1',
    apiKey: '',
    isLocal,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: name,
      driver: 'openai_compat',
      baseUrl: isLocal ? 'http://127.0.0.1:8800/v1' : 'https://api.example.com/v1',
      latencyMs: 1,
      models: [],
    }),
    chatCompletion: handler,
  };
}

function okResponse(model: string, content = 'OK'): ChatCompletionResponse {
  return {
    content,
    finishReason: 'stop',
    model,
    usage: {
      promptTokens: 10,
      completionTokens: 5,
      cachedTokens: 0,
      reasoningTokens: 0,
      totalTokens: 15,
    },
  };
}

describe('P22.1–P22.2 ResilientBackendRouter: multi-key pools, fallback chains, data_policy & compat', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('rotates API keys on 429 with Retry-After cooldown and quarantines 401 keys', async () => {
    let clock = 1_700_000_000_000;
    const router = new ResilientBackendRouter({ nowFn: () => clock });
    const seenKeys: string[] = [];

    const nimBackend = makeFakeBackend('nvidia_nim', false, async (req) => {
      const key = req.apiKeyOverride ?? '';
      seenKeys.push(key);
      if (key === 'nvapi-key-1') {
        throw new BackendHttpError({
          backendName: 'nvidia_nim',
          statusCode: 429,
          kind: 'rate_limited',
          retryAfterMs: 45_000,
          message: 'Rate limit exceeded',
        });
      }
      if (key === 'nvapi-key-2') {
        throw new BackendHttpError({
          backendName: 'nvidia_nim',
          statusCode: 401,
          kind: 'auth_error',
          message: 'Invalid API key',
        });
      }
      return okResponse(req.model, `served-by-${key}`);
    });

    const nimCfg: BackendConfig = normalizeBackendForRuntime({
      driver: 'openai_compat',
      base_url: 'https://integrate.api.nvidia.com/v1',
      health_check: '/v1/models',
      api_key: '',
      is_local: false,
      key_strategy: 'failover',
      api_keys: [
        { id: 'k1', label: 'k1', api_key: 'nvapi-key-1', enabled: true },
        { id: 'k2', label: 'k2', api_key: 'nvapi-key-2', enabled: true },
        { id: 'k3', label: 'k3', api_key: 'nvapi-key-3', enabled: true },
      ],
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
    });

    const bindings: Record<string, CapabilityBinding> = {
      coding_fast: {
        capability: 'coding_fast',
        backend: 'nvidia_nim',
        model_id: 'qwen/qwen3-coder',
        adapter: null,
        reasoning_mode: 'off',
        max_context_tokens: 32768,
        max_output_tokens: 4096,
      },
    };

    router.syncConfiguration({
      backends: new Map([['nvidia_nim', nimBackend]]),
      backendConfigs: { nvidia_nim: nimCfg },
      capabilityBindings: bindings,
    });

    const failovers: BackendFailoverEvent[] = [];
    const res1 = await router.chatCompletionWithFailover({
      capabilityName: 'coding_fast',
      dataPolicy: 'cloud_allowed',
      request: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'hi' }] },
      onFailover: (ev) => failovers.push(ev),
    });

    assert.equal(res1.resolvedKeyId, 'k3');
    assert.equal(res1.response.content, 'served-by-nvapi-key-3');
    assert.deepEqual(seenKeys, ['nvapi-key-1', 'nvapi-key-2', 'nvapi-key-3']);
    assert.equal(failovers.length, 2);
    assert.equal(failovers[0]!.reason, 'rate_limited');
    assert.equal(failovers[1]!.reason, 'auth_error');

    const keyHealth = router.getKeyHealthSnapshots('nvidia_nim');
    assert.equal(keyHealth.find((k) => k.key_id === 'k1')?.status, 'cooldown');
    assert.equal(keyHealth.find((k) => k.key_id === 'k2')?.status, 'auth_failed');
    assert.equal(keyHealth.find((k) => k.key_id === 'k3')?.status, 'healthy');

    // Second request immediately goes to k3 while k1/k2 are cooling down
    seenKeys.length = 0;
    const res2 = await router.chatCompletionWithFailover({
      capabilityName: 'coding_fast',
      dataPolicy: 'cloud_allowed',
      request: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'hi2' }] },
    });
    assert.equal(res2.resolvedKeyId, 'k3');
    assert.deepEqual(seenKeys, ['nvapi-key-3']);

    // Advance clock past k1's 45s Retry-After (k2 still in 30min auth_failed quarantine)
    clock += 50_000;
    const afterCooldown = router.getKeyHealthSnapshots('nvidia_nim');
    assert.equal(afterCooldown.find((k) => k.key_id === 'k1')?.status, 'healthy');
    assert.equal(afterCooldown.find((k) => k.key_id === 'k2')?.status, 'auth_failed');
  });

  it('fails over across providers, enforces local_only data_policy ceiling, and skips disabled models', async () => {
    const router = new ResilientBackendRouter();
    const calls: string[] = [];

    const nimBackend = makeFakeBackend('nvidia_nim', false, async (req) => {
      calls.push(`nvidia_nim:${req.model}`);
      throw new BackendHttpError({
        backendName: 'nvidia_nim',
        statusCode: 503,
        kind: 'server_error',
        message: 'NIM overloaded',
      });
    });
    const groqBackend = makeFakeBackend('groq', false, async (req) => {
      calls.push(`groq:${req.model}`);
      return okResponse(req.model, 'from-groq');
    });
    const localBackend = makeFakeBackend('local_primary', true, async (req) => {
      calls.push(`local_primary:${req.model}`);
      return okResponse(req.model, 'from-local');
    });

    const mkCfg = (isLocal: boolean, models?: BackendConfig['models']): BackendConfig =>
      normalizeBackendForRuntime({
        driver: 'openai_compat',
        base_url: isLocal ? 'http://127.0.0.1:8800/v1' : 'https://api.example.com/v1',
        health_check: '/v1/models',
        api_key: isLocal ? '' : 'sk-valid-key',
        is_local: isLocal,
        models,
        capabilities: {
          continuous_batching: true,
          prefix_cache: 'none',
          dynamic_lora: false,
          native_grammar: false,
        },
      });

    router.syncConfiguration({
      backends: new Map([
        ['nvidia_nim', nimBackend],
        ['groq', groqBackend],
        ['local_primary', localBackend],
      ]),
      backendConfigs: {
        nvidia_nim: mkCfg(false),
        groq: mkCfg(false, [
          { id: 'disabled-model', enabled: false, priority: 10 },
          { id: 'llama-3.3-70b-versatile', enabled: true, priority: 20 },
        ]),
        local_primary: mkCfg(true),
      },
      capabilityBindings: {
        coding_deep: {
          capability: 'coding_deep',
          backend: 'nvidia_nim',
          model_id: 'qwen/qwen3-coder',
          adapter: null,
          reasoning_mode: 'off',
          max_context_tokens: 65536,
          max_output_tokens: 4096,
          fallbacks: [
            { backend: 'groq', model_id: 'disabled-model' },
            { backend: 'groq', model_id: 'llama-3.3-70b-versatile' },
            { backend: 'local_primary', model_id: 'local-qwen' },
          ],
        },
      },
    });

    // 1. cloud_allowed: nvidia_nim 503 -> skips groq:disabled-model -> succeeds on groq:llama-3.3-70b-versatile
    const cloudRes = await router.chatCompletionWithFailover({
      capabilityName: 'coding_deep',
      dataPolicy: 'cloud_allowed',
      request: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'code' }] },
    });
    assert.equal(cloudRes.resolvedBackend, 'groq');
    assert.equal(cloudRes.resolvedModel, 'llama-3.3-70b-versatile');
    assert.deepEqual(calls, ['nvidia_nim:qwen/qwen3-coder', 'groq:llama-3.3-70b-versatile']);

    // 2. local_only or networkScope='local_only': NEVER touches cloud backends; routes ONLY to local_primary
    calls.length = 0;
    const localRes = await router.chatCompletionWithFailover({
      capabilityName: 'coding_deep',
      dataPolicy: 'local_only',
      request: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'secret' }] },
    });
    assert.equal(localRes.resolvedBackend, 'local_primary');
    assert.deepEqual(calls, ['local_primary:local-qwen']);

    calls.length = 0;
    const tightenedRes = await router.chatCompletionWithFailover({
      capabilityName: 'coding_deep',
      dataPolicy: 'cloud_allowed',
      networkScope: 'local_only',
      request: { model: 'qwen/qwen3-coder', messages: [{ role: 'user', content: 'tightened' }] },
    });
    assert.equal(tightenedRes.resolvedBackend, 'local_primary');
    assert.deepEqual(calls, ['local_primary:local-qwen']);
  });

  it('suppresses chat_template_kwargs for remote openai_compat by default and parses Retry-After over real HTTP', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const receivedAuths: string[] = [];
    let attempt = 0;

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        attempt += 1;
        receivedAuths.push(String(req.headers['authorization'] ?? ''));
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (attempt === 1) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '12' });
          res.end(JSON.stringify({ error: { message: 'Too many requests on key 1' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'nvidia/nemotron-test',
            choices: [{ finish_reason: 'stop', message: { content: 'hello from key 2' } }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          }),
        );
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;

    const cfg = normalizeBackendForRuntime({
      driver: 'openai_compat',
      base_url: `http://127.0.0.1:${port}/v1`,
      health_check: '/v1/models',
      api_key: '',
      is_local: false,
      key_strategy: 'failover',
      api_keys: [
        { id: 'nim-1', api_key: 'nvapi-secret-one', enabled: true },
        { id: 'nim-2', api_key: 'nvapi-secret-two', enabled: true },
      ],
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
    });
    assert.equal(cfg.compat?.send_chat_template_kwargs, false);

    const backend = new OpenAICompatBackend('nvidia_nim', cfg);
    const router = new ResilientBackendRouter();
    router.syncConfiguration({
      backends: new Map([['nvidia_nim', backend]]),
      backendConfigs: { nvidia_nim: cfg },
      capabilityBindings: {
        general_research: {
          capability: 'general_research',
          backend: 'nvidia_nim',
          model_id: 'nvidia/nemotron-test',
          adapter: null,
          reasoning_mode: 'off',
          max_context_tokens: 32768,
          max_output_tokens: 2048,
        },
      },
    });

    const out = await router.chatCompletionWithFailover({
      capabilityName: 'general_research',
      dataPolicy: 'cloud_allowed',
      request: {
        model: 'nvidia/nemotron-test',
        messages: [{ role: 'user', content: 'ping' }],
        reasoningMode: 'off',
      },
    });

    assert.equal(out.response.content, 'hello from key 2');
    assert.equal(out.resolvedKeyId, 'nim-2');
    assert.deepEqual(receivedAuths, ['Bearer nvapi-secret-one', 'Bearer nvapi-secret-two']);
    assert.equal('chat_template_kwargs' in receivedBodies[0]!, false, 'Remote openai_compat must omit chat_template_kwargs by default');
  });

  it('fails over on context_overflow only to larger-context fallbacks and stops on generic 400', async () => {
    const router = new ResilientBackendRouter();
    const tried: string[] = [];

    const mk = (name: string) =>
      makeFakeBackend(name, false, async (req) => {
        tried.push(`${name}:${req.model}`);
        if (req.model === 'small-8k') {
          throw new BackendHttpError({
            backendName: name,
            statusCode: 400,
            kind: 'context_overflow',
            message: 'maximum context length exceeded',
          });
        }
        if (req.model === 'bad-400') {
          throw new BackendHttpError({
            backendName: name,
            statusCode: 400,
            kind: 'bad_request',
            message: 'malformed tool schema',
          });
        }
        return okResponse(req.model, 'handled-large-ctx');
      });

    const cfg = normalizeBackendForRuntime({
      driver: 'openai_compat',
      base_url: 'https://api.example.com/v1',
      health_check: '/v1/models',
      api_key: 'sk-test',
      is_local: false,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
    });

    router.syncConfiguration({
      backends: new Map([['cloud', mk('cloud')]]),
      backendConfigs: { cloud: cfg },
      capabilityBindings: {
        ctx_test: {
          capability: 'ctx_test',
          backend: 'cloud',
          model_id: 'small-8k',
          adapter: null,
          reasoning_mode: 'off',
          max_context_tokens: 8192,
          max_output_tokens: 2048,
          fallbacks: [
            { backend: 'cloud', model_id: 'also-small-8k', max_context_tokens: 8192 },
            { backend: 'cloud', model_id: 'large-128k', max_context_tokens: 131072 },
          ],
        },
        bad_test: {
          capability: 'bad_test',
          backend: 'cloud',
          model_id: 'bad-400',
          adapter: null,
          reasoning_mode: 'off',
          max_context_tokens: 32768,
          max_output_tokens: 2048,
          fallbacks: [{ backend: 'cloud', model_id: 'large-128k' }],
        },
      },
    });

    const ctxRes = await router.chatCompletionWithFailover({
      capabilityName: 'ctx_test',
      dataPolicy: 'cloud_allowed',
      request: { model: 'small-8k', messages: [{ role: 'user', content: 'long doc' }] },
    });
    assert.equal(ctxRes.resolvedModel, 'large-128k');
    assert.deepEqual(tried, ['cloud:small-8k', 'cloud:large-128k']);

    tried.length = 0;
    await assert.rejects(
      () =>
        router.chatCompletionWithFailover({
          capabilityName: 'bad_test',
          dataPolicy: 'cloud_allowed',
          request: { model: 'bad-400', messages: [{ role: 'user', content: 'bad' }] },
        }),
      (err: unknown) => err instanceof BackendHttpError && err.kind === 'bad_request',
    );
    assert.deepEqual(tried, ['cloud:bad-400']);
  });

  it('uses upgraded tiered max_output_tokens defaults and clamps requests to model max_output_tokens ceiling', async () => {
    // 1. Schema default upgraded to 8192
    const parsedBinding = UserCapabilityBindingSchema.parse({
      backend: 'local_primary',
      model_id: 'test-model',
    });
    assert.equal(parsedBinding.max_output_tokens, 8192);

    // 2. Built-in profile tiered defaults (isolated from machine user backends.yaml)
    const prevBackendsFile = process.env['KESTRELDOCK_BACKENDS_FILE'];
    process.env['KESTRELDOCK_BACKENDS_FILE'] = path.join(os.tmpdir(), `kdk-missing-backends-${process.pid}.yaml`);
    try {
      const macCfg = loadConfig({ profileName: 'mac-m5max-128g-omlx' });
      assert.equal(macCfg.capabilityBindings['coding_fast']?.max_output_tokens, 4096);
      assert.equal(macCfg.capabilityBindings['coding_deep']?.max_output_tokens, 16384);
      assert.equal(macCfg.capabilityBindings['coding_deep']?.thinking_budget, 4096);
      assert.equal(macCfg.capabilityBindings['general_research']?.max_output_tokens, 32768);
      assert.equal(macCfg.capabilityBindings['vision_inspect']?.max_output_tokens, 4096);

      const vllmCfg = loadConfig({ profileName: 'linux-nvidia-vllm' });
      assert.equal(vllmCfg.capabilityBindings['coding_deep']?.max_output_tokens, 16384);
      assert.equal(vllmCfg.capabilityBindings['general_research']?.max_output_tokens, 8192);

      const llamaCfg = loadConfig({ profileName: 'cross-platform-llamacpp' });
      assert.equal(llamaCfg.capabilityBindings['coding_fast']?.max_output_tokens, 4096);
      assert.equal(llamaCfg.capabilityBindings['coding_deep']?.max_output_tokens, 8192);
      assert.equal(llamaCfg.capabilityBindings['general_research']?.max_output_tokens, 6144);
      assert.equal(llamaCfg.capabilityBindings['vision_inspect']?.max_output_tokens, 4096);
    } finally {
      if (prevBackendsFile === undefined) delete process.env['KESTRELDOCK_BACKENDS_FILE'];
      else process.env['KESTRELDOCK_BACKENDS_FILE'] = prevBackendsFile;
    }

    // 3. ResilientBackendRouter clamps capability max_output_tokens to model-level ceiling
    const seenRouterMaxTokens: number[] = [];
    const fakeCloud = makeFakeBackend('cloud', false, async (req) => {
      seenRouterMaxTokens.push(req.maxTokens ?? -1);
      return {
        content: 'ok',
        finishReason: 'stop',
        model: req.model,
        usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0, totalTokens: 15 },
      };
    });
    const cloudCfg: BackendConfig = {
      driver: 'openai_compat',
      base_url: 'https://api.example.com/v1',
      health_check: '/v1/models',
      api_key: 'sk-test',
      is_local: false,
      capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
      models: [{ id: 'capped-8k-model', enabled: true, priority: 0, max_output_tokens: 8192 }],
    };
    const router = new ResilientBackendRouter();
    router.syncConfiguration({
      backends: new Map([['cloud', fakeCloud]]),
      backendConfigs: { cloud: cloudCfg },
      capabilityBindings: {
        coding_deep: {
          capability: 'coding_deep',
          backend: 'cloud',
          model_id: 'capped-8k-model',
          adapter: null,
          reasoning_mode: 'medium',
          thinking_budget: 4096,
          max_context_tokens: 65536,
          max_output_tokens: 16384,
        },
      },
    });
    await router.chatCompletionWithFailover({
      capabilityName: 'coding_deep',
      dataPolicy: 'cloud_allowed',
      request: { model: 'capped-8k-model', messages: [{ role: 'user', content: 'write code' }], maxTokens: 16384 },
    });
    assert.deepEqual(seenRouterMaxTokens, [8192]);

    // 4. OpenAICompatBackend defaults to 4096 when omitted and clamps to models[].max_output_tokens
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'test',
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as AddressInfo;
      const backend = new OpenAICompatBackend('test_compat', {
        driver: 'openai_compat',
        base_url: `http://127.0.0.1:${addr.port}/v1`,
        health_check: '/v1/models',
        api_key: 'sk-test',
        is_local: false,
        capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
        models: [{ id: 'capped-6k', enabled: true, priority: 0, max_output_tokens: 6144 }],
      });
      await backend.chatCompletion({
        model: 'uncapped-default',
        messages: [{ role: 'user', content: 'hi' }],
      });
      await backend.chatCompletion({
        model: 'capped-6k',
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 16384,
      });
      assert.equal(receivedBodies[0]?.['max_tokens'], 4096);
      assert.equal(receivedBodies[1]?.['max_tokens'], 6144);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
