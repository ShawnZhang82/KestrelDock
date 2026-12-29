import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => {
      throw new Error(`Unexpected runtime import in pure module: ${id}`);
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('shouldReturnProbeBody passes ok-flagged failure bodies without swallowing real HTTP errors', () => {
  const { shouldReturnProbeBody } = loadPureTsModule('web/src/lib/api-error.ts');
  assert.equal(shouldReturnProbeBody({ ok: false, error: 'timeout', latencyMs: 120 }, 400), true);
  assert.equal(shouldReturnProbeBody({ ok: true }, 200), false);
  assert.equal(shouldReturnProbeBody({ error: { message: 'bad name' } }, 400), false);
  assert.equal(shouldReturnProbeBody(null, 500), false);
});

test('BACKEND_PRESETS mirrors the seven verified v2 presets', () => {
  const { BACKEND_PRESETS } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  assert.equal(BACKEND_PRESETS.length, 7);
  const byName = Object.fromEntries(BACKEND_PRESETS.map((p: any) => [p.name, p]));
  assert.equal(byName.nvidia_nim.base_url, 'https://integrate.api.nvidia.com/v1');
  assert.equal(byName.groq.api_key_env, 'GROQ_API_KEY');
  assert.equal(byName.openai.base_url, 'https://api.openai.com/v1');
  assert.equal(byName.deepseek.api_key_env, 'DEEPSEEK_API_KEY');
  assert.equal(byName.gemini_cloud.base_url, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(byName.openrouter.api_key_env, 'OPENROUTER_API_KEY');
  assert.equal(byName.local_openai.base_url, 'http://127.0.0.1:8080/v1');
  assert.equal(byName.local_openai.is_local, true);
  assert.equal(byName.local_openai.api_key_env, '');
  assert.equal(byName.openai.is_local, false);
  assert.equal(byName.openai.health_check, '/v1/models');
});

test('backend form never drops keys, env bindings, is_local or models on blank-key save', () => {
  const { backendToFormState, buildBackendSavePayload } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const existing = {
    name: 'prod_bk', driver: 'openai_compat', base_url: 'https://api.example.com/v1', health_check: '/v1/models',
    is_local: true, api_key_env: 'MY_KEY_ENV', api_key_masked: 'abcd****wxyz', has_api_key: true,
    models: [{ id: 'm1', enabled: true, priority: 50 }],
    api_keys: [{ id: 'k1', label: 'K1', enabled: true, has_api_key: true, api_key_masked: '1111****2222', api_key_env: null }],
    key_strategy: 'failover', compat: { send_chat_template_kwargs: true, send_response_format: false },
    probe: { enabled: true, interval_seconds: 120, skip_if_recently_used_sec: 60, check_tool_calling: false, timeout_ms: 5000 },
  };
  const form = backendToFormState(existing as any);
  assert.equal(form.apiKey, '');
  assert.equal(form.existingKeyMask, 'abcd****wxyz');
  assert.equal(form.apiKeys[0].apiKey, '');
  form.baseUrl = 'https://api.example.com/v2';
  const body = buildBackendSavePayload(form);
  assert.equal(body.name, 'prod_bk');
  assert.equal(body.base_url, 'https://api.example.com/v2');
  assert.equal(body.is_local, true);
  assert.equal(body.api_key_env, 'MY_KEY_ENV');
  assert.equal(body.key_strategy, 'failover');
  assert.equal('api_key' in body, false);
  assert.equal('clear_api_key' in body, false);
  assert.equal('models' in body, false);
  assert.equal('api_key' in body.api_keys[0], false);
  assert.equal(body.api_keys[0].id, 'k1');
  assert.equal(body.compat.send_chat_template_kwargs, true);
  assert.equal(body.compat.send_response_format, false);
  assert.equal(body.probe.interval_seconds, 120);
  assert.equal(body.probe.check_tool_calling, false);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('abcd****wxyz'), false);
  assert.equal(serialized.includes('1111****2222'), false);

  form.apiKey = '  sk-new-secret  ';
  assert.equal(buildBackendSavePayload(form).api_key, 'sk-new-secret');
  form.clearApiKey = true;
  const cleared = buildBackendSavePayload(form);
  assert.equal(cleared.clear_api_key, true);
  assert.equal('api_key' in cleared, false);
  form.apiKeyEnv = '   ';
  assert.equal(buildBackendSavePayload(form).api_key_env, '');

  const presetForm = backendToFormState(null, { name: 'local_openai', driver: 'openai_compat', base_url: 'http://127.0.0.1:8080/v1', health_check: '/v1/models', api_key_env: '', is_local: true } as any);
  presetForm.apiKeys.push({ id: 'k_extra', label: '', enabled: false, apiKey: ' pool-secret ', apiKeyEnv: 'POOL_ENV', clearApiKey: false, existingMask: '' });
  const pb = buildBackendSavePayload(presetForm);
  assert.equal(pb.api_keys.length, 1);
  assert.equal(pb.api_keys[0].id, 'k_extra');
  assert.equal(pb.api_keys[0].label, 'k_extra');
  assert.equal(pb.api_keys[0].api_key, 'pool-secret');
  assert.equal(pb.api_keys[0].api_key_env, 'POOL_ENV');
});

test('validateBackendFormState rejects bad names, missing base_url, bad env names and duplicate key ids', () => {
  const { validateBackendFormState, backendToFormState, BACKEND_PRESETS } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const ok = backendToFormState(null, BACKEND_PRESETS[2]);
  assert.equal(validateBackendFormState(ok), null);
  assert.equal(typeof validateBackendFormState({ ...ok, name: '1bad' }), 'string');
  assert.equal(typeof validateBackendFormState({ ...ok, name: 'A'.repeat(49) }), 'string');
  assert.equal(typeof validateBackendFormState({ ...ok, baseUrl: '  ' }), 'string');
  assert.equal(typeof validateBackendFormState({ ...ok, apiKeyEnv: '1FOO' }), 'string');
  const dup = { ...ok, apiKeys: [
    { id: 'dup', label: '', enabled: true, apiKey: '', apiKeyEnv: '', clearApiKey: false, existingMask: '' },
    { id: 'dup', label: '', enabled: true, apiKey: '', apiKeyEnv: '', clearApiKey: false, existingMask: '' },
  ] };
  assert.equal(typeof validateBackendFormState(dup), 'string');
});

test('capability binding drafts preserve fallbacks/overrides and skip blank slots', () => {
  const { bindingsToDraftMap, buildBindingsSavePayload, parseFallbacksText, KNOWN_CAPABILITY_SLOTS } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const bindings = {
    coding_fast: {
      backend: 'b1', model_id: 'm1', reasoning_mode: 'medium', max_context_tokens: 65536,
      fallbacks: [{ backend: 'fb1', model_id: 'fm1', reasoning_mode: 'low', thinking_budget: 1024 }],
    },
    custom_cap: { backend: 'b2', model_id: 'm2', reasoning_mode: 'high' },
  };
  const drafts = bindingsToDraftMap(bindings as any);
  for (const slot of KNOWN_CAPABILITY_SLOTS) assert.ok(drafts[slot]);
  assert.ok(drafts.custom_cap);
  assert.equal(drafts.coding_fast.reasoning_mode, 'medium');
  assert.equal(drafts.coding_fast.max_context_tokens, 65536);
  drafts.coding_deep.model_id = '   '; // blank stays skipped
  const payload = buildBindingsSavePayload(drafts, true);
  assert.equal(payload.allow_cloud_for_builtin_roles, true);
  assert.equal('role_policy_overrides' in payload, false);
  assert.equal('coding_deep' in payload.capability_bindings, false);
  assert.equal(payload.capability_bindings.coding_fast.model_id, 'm1');
  assert.equal(payload.capability_bindings.coding_fast.max_context_tokens, 65536);
  assert.equal(payload.capability_bindings.coding_fast.fallbacks[0].reasoning_mode, 'low');
  assert.equal(payload.capability_bindings.custom_cap.backend, 'b2');

  drafts.coding_fast.fallbacksText = ' bk2 :: m2 ';
  const p2 = buildBindingsSavePayload(drafts, false);
  assert.deepEqual(JSON.parse(JSON.stringify(p2.capability_bindings.coding_fast.fallbacks)), [{ backend: 'bk2', model_id: 'm2' }]);
  drafts.coding_fast.fallbacksText = '';
  assert.deepEqual(JSON.parse(JSON.stringify(buildBindingsSavePayload(drafts, false).capability_bindings.coding_fast.fallbacks)), []);
  assert.equal(p2.allow_cloud_for_builtin_roles, false);

  const parsedFb = parseFallbacksText(' fb1 :: fm1\ninvalid_line\n :: nomodel', bindings.coding_fast.fallbacks as any);
  assert.equal(parsedFb.length, 1);
  assert.equal(parsedFb[0].reasoning_mode, 'low');
});

test('bindModelToCapability merges without dropping other bindings or slot fallbacks', () => {
  const { bindModelToCapability } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const current = {
    capA: { backend: 'b1', model_id: 'm1', reasoning_mode: 'low', fallbacks: [{ backend: 'fb', model_id: 'x' }] },
    capB: { backend: 'b2', model_id: 'oldM', reasoning_mode: 'high', fallbacks: [{ backend: 'fb2', model_id: 'y' }] },
  };
  const out = bindModelToCapability(current as any, 'capB', 'b3', 'newM');
  const cb = out.capability_bindings;
  assert.equal(cb.capA.model_id, 'm1');
  assert.equal(cb.capA.fallbacks[0].model_id, 'x');
  assert.equal(cb.capB.backend, 'b3');
  assert.equal(cb.capB.model_id, 'newM');
  assert.equal(cb.capB.reasoning_mode, 'high');
  assert.equal(cb.capB.fallbacks[0].model_id, 'y');
  assert.equal(JSON.stringify(cb.capB).includes('oldM'), false);
});

test('mergeModelRows merges configured, discovered, pool health and extra ids with filter and badges', () => {
  const { mergeModelRows } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const bk = {
    name: 'bk1',
    models: [{ id: 'mOff', enabled: false, supports_tools: true }, { id: 'mCfg', enabled: true, priority: 5 }],
    health: { ok: true, models: ['mDisc', 'mCfg'] },
  };
  const pool = [
    { backend: 'bk1', model_id: 'mDisc', enabled: true, status: 'healthy', latency_ms: 42, supports_tools: false },
    { backend: 'other', model_id: 'otherM', enabled: true, status: 'healthy' },
    { backend: 'bk1', model_id: 'mPool', enabled: true, status: 'untested', latency_ms: null, supports_tools: null },
  ];
  const rows = mergeModelRows(bk as any, pool as any, ['mExtra'], '');
  const ids = rows.map((r: any) => r.id);
  assert.deepEqual(Array.from(ids), ['mCfg', 'mDisc', 'mExtra', 'mOff', 'mPool']);
  const byId = Object.fromEntries(rows.map((r: any) => [r.id, r]));
  assert.equal(byId.mOff.enabled, false);
  assert.equal(byId.mDisc.status, 'healthy');
  assert.equal(byId.mDisc.latencyMs, 42);
  assert.equal(byId.mDisc.supportsTools, false);
  assert.equal(byId.mOff.supportsTools, true);
  assert.equal(ids.includes('otherM'), false);
  const filtered = mergeModelRows(bk as any, pool as any, ['mExtra'], 'EXTRA');
  assert.deepEqual(Array.from(filtered.map((r: any) => r.id)), ['mExtra']);
});

test('worker form roundtrips auth_check, env and args with spaces without dropping fields', () => {
  const { workerToFormState, buildWorkerSavePayload } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const w = workerToFormState({
    id: 'my_wk', title: 'My Worker', description: 'desc', command: 'node', args: ['-e', 'console.log(1, 2)', '{prompt}'],
    enabled: true, protocol: 'cli', prompt_mode: 'arg', output_mode: 'text',
    inference_mode: 'local_backend', backend: 'lb1', model_id: 'local-m', network_policy: 'local_only',
    timeout_seconds: 420, use_node_backend_proxy: false, use_os_sandbox: true, fallback_to_builtin: false, fallback_on_error: true,
    env: { FOO: 'bar baz', EMPTY_OK: '1' },
    auth_check: {
      acp_args: ['acp', '--flag'], acp_timeout_ms: 8000, env_any: ['TOKEN_A', 'TOKEN_B'], files_any: ['~/.cfg'],
      status_command: ['auth', 'status'], cache_ttl_ms: 120000, auth_hint: 'run login',
    },
  } as any);
  assert.equal(w.acpArgsText, 'acp, --flag');
  const body = buildWorkerSavePayload(w);
  assert.equal(body.timeout_seconds, 420);
  assert.deepEqual(JSON.parse(JSON.stringify(body.args)), ['-e', 'console.log(1, 2)', '{prompt}']);
  assert.deepEqual(JSON.parse(JSON.stringify(body.env)), { FOO: 'bar baz', EMPTY_OK: '1' });
  assert.deepEqual(JSON.parse(JSON.stringify(body.auth_check)), {
    acp_args: ['acp', '--flag'], acp_timeout_ms: 8000, env_any: ['TOKEN_A', 'TOKEN_B'], files_any: ['~/.cfg'],
    status_command: ['auth', 'status'], cache_ttl_ms: 120000, auth_hint: 'run login',
  });
  assert.equal(body.inference_mode, 'local_backend');
  assert.equal(body.backend, 'lb1');
  assert.equal(body.model_id, 'local-m');
});

test('worker inference mode switching clears stale bindings and enforces coupled invariants', () => {
  const { workerToFormState, applyWorkerInferenceModeChange, buildWorkerSavePayload } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  let f = workerToFormState({ id: 'wk1', command: 'mycli', inference_mode: 'local_backend', backend: 'lb', model_id: 'm', network_policy: 'local_only' } as any);
  f = applyWorkerInferenceModeChange(f, 'kdk_backend');
  const kdkBody = buildWorkerSavePayload(f);
  assert.equal(kdkBody.inference_mode, 'kdk_backend');
  assert.equal(kdkBody.use_node_backend_proxy, true);
  assert.equal(kdkBody.backend, null);
  assert.equal(kdkBody.model_id, null);

  f = workerToFormState({ id: 'wk1', command: 'mycli', inference_mode: 'local_backend', backend: 'lb', model_id: 'm', network_policy: 'local_only' } as any);
  f = applyWorkerInferenceModeChange(f, 'self_managed_cloud');
  const cloudBody = buildWorkerSavePayload(f);
  assert.equal(cloudBody.network_policy, 'allow_egress');
  assert.equal(cloudBody.backend, null);
  assert.equal(cloudBody.model_id, null);

  f = { ...workerToFormState({ id: 'wk1', command: 'mycli' } as any), inferenceMode: 'local_backend' as const, backend: 'b', modelId: 'm', networkPolicy: 'allow_egress' as const };
  assert.equal(buildWorkerSavePayload(f).network_policy, 'local_only');

  const legacy = { ...workerToFormState({ id: 'wk_old', command: 'mycli', inference_mode: 'unclassified_legacy' } as any) };
  const legacyBody = buildWorkerSavePayload(legacy);
  assert.equal('inference_mode' in legacyBody, false);
});

test('validateWorkerFormState enforces required fields, inference choice and id pattern', () => {
  const { validateWorkerFormState, workerToFormState } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const base = { ...workerToFormState({ id: 'good_wk', command: 'node' } as any), inferenceMode: 'self_managed_cloud' as const };
  assert.equal(validateWorkerFormState(base, { isNew: true }), null);
  assert.equal(typeof validateWorkerFormState({ ...base, inferenceMode: '' }, { isNew: true }), 'string');
  assert.equal(typeof validateWorkerFormState({ ...base, inferenceMode: 'local_backend', modelId: '' }, { isNew: false }), 'string');
  assert.equal(typeof validateWorkerFormState({ ...base, id: 'Bad_Id' }, { isNew: true }), 'string');
  assert.equal(typeof validateWorkerFormState({ ...base, id: '_bad' }, { isNew: true }), 'string');
  assert.equal(typeof validateWorkerFormState({ ...base, command: ' ' }, { isNew: false }), 'string');
  assert.equal(typeof validateWorkerFormState({ ...base, inferenceMode: 'unclassified_legacy' }, { isNew: true }), 'string');
});

test('worker cleared env and auth_check send explicit empty/clear values and filter out-of-range ms', () => {
  const { workerToFormState, buildWorkerSavePayload } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const f = workerToFormState({
    id: 'wk_clear', command: 'mycli', inference_mode: 'self_managed_cloud',
    env: { OLD: '1' }, auth_check: { env_any: ['OLD_ENV'], auth_hint: 'old' },
  } as any);
  f.envText = '';
  f.envAnyText = '';
  f.authHint = '';
  const body = buildWorkerSavePayload(f);
  assert.deepEqual(JSON.parse(JSON.stringify(body.env)), {});
  assert.equal(body.auth_check, null);

  f.acpArgsText = 'acp';
  f.acpTimeoutMs = 200;
  f.cacheTtlMs = 500;
  const b2 = buildWorkerSavePayload(f);
  assert.deepEqual(JSON.parse(JSON.stringify(b2.auth_check)), { acp_args: ['acp'] });
});

test('worker preset prefill and collectWorkerBindings / buildWorkerBindPayload behave as specified', () => {
  const { workerToFormState, collectWorkerBindings, buildWorkerBindPayload } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const pf = workerToFormState(null, {
    command: 'claude', args: ['-p', '{prompt}'], output_mode: 'claude_json',
    auth_check: { env_any: ['ANTHROPIC_API_KEY'], auth_hint: 'claude login' },
    network_policy: 'allow_egress',
  });
  assert.equal(pf.command, 'claude');
  assert.equal(pf.outputMode, 'claude_json');
  assert.equal(pf.envAnyText, 'ANTHROPIC_API_KEY');
  assert.equal(pf.authHint, 'claude login');

  const groups = [
    { id: 'coding', default_allowed_workers: ['wk1'], roles: [{ id: 'coding/reviewer', name: 'reviewer', allowed_workers: ['wk1', 'other'] }, { id: 'coding/scout', name: 'scout', allowed_workers: ['other'] }] },
    { id: 'general', default_allowed_workers: ['other'], roles: [{ id: 'general/researcher', name: 'researcher', allowed_workers: ['wk1'] }] },
  ];
  const b = collectWorkerBindings('wk1', groups as any);
  assert.deepEqual(JSON.parse(JSON.stringify(b)), {
    boundGroups: ['coding'], defaultGroups: ['coding'], boundRoles: ['coding/reviewer', 'general/researcher'],
  });
  const bp = buildWorkerBindPayload(['g1', 'g1', ' '], ['r1'], true, false);
  assert.deepEqual(JSON.parse(JSON.stringify(bp)), { groups: ['g1'], roles: ['r1'], set_default: true, unbind: false });
});

test('mcp numeric fields reset blanks to defaults and clamp to real backend zod bounds', () => {
  const { mcpServerToFormState, buildMcpServerSaveBody } = loadPureTsModule('web/src/features/agents/mcp-server-form-model.ts');
  const st = mcpServerToFormState({ id: 'x', transport: 'stdio', command: 'node' } as any);
  st.maxConcurrency = '';
  st.toolTimeoutSeconds = '';
  st.idleTtlSeconds = '';
  const blankBody = buildMcpServerSaveBody(st);
  assert.equal(blankBody.max_concurrency, 2);
  assert.equal(blankBody.tool_timeout_seconds, 180);
  assert.equal(blankBody.idle_ttl_seconds, 600);

  st.idleTtlSeconds = 0;
  assert.equal(buildMcpServerSaveBody(st).idle_ttl_seconds, 10);
  st.idleTtlSeconds = 100000;
  assert.equal(buildMcpServerSaveBody(st).idle_ttl_seconds, 86400);
  st.maxConcurrency = 99;
  assert.equal(buildMcpServerSaveBody(st).max_concurrency, 32);
  st.toolTimeoutSeconds = 2;
  assert.equal(buildMcpServerSaveBody(st).tool_timeout_seconds, 5);
});

test('mcp preset prefill, comma-safe args roundtrip and transport switch never leak stdio fields', () => {
  const { mcpFormStateFromPreset, buildMcpServerSaveBody, parseArgsText, formatMcpArgsText } = loadPureTsModule('web/src/features/agents/mcp-server-form-model.ts');
  const preset = {
    id: 'blender_x', title: 'Blender MCP', description: 'local blender',
    config: {
      transport: 'stdio', command: 'uvx', args: ['--from', 'blender mcp pkg', 'pkg --with, comma'], network_policy: 'local_only',
      max_concurrency: 1, tool_timeout_seconds: 300, idle_ttl_seconds: 900, description: 'local blender preset',
    },
  };
  const st = mcpFormStateFromPreset(preset as any);
  assert.equal(st.id, 'blender_x');
  assert.equal(st.maxConcurrency, 1);
  assert.equal(st.toolTimeoutSeconds, 300);
  const body = buildMcpServerSaveBody(st);
  assert.deepEqual(JSON.parse(JSON.stringify(body.args)), preset.config.args);
  assert.deepEqual(Array.from(parseArgsText('--foo, bar baz')), ['--foo', 'bar baz']);
  assert.deepEqual(Array.from(parseArgsText(formatMcpArgsText(['--foo', 'bar, baz', 'c\\nd']))), ['--foo', 'bar, baz', 'c\\nd']);

  st.transport = 'streamable_http';
  st.url = ' https://mcp.example.com/mcp ';
  st.envText = '';
  const httpBody = buildMcpServerSaveBody(st);
  assert.equal(httpBody.command, undefined);
  assert.equal(httpBody.cwd, undefined);
  assert.equal(httpBody.env, undefined);
  assert.equal(httpBody.url, 'https://mcp.example.com/mcp');
});

test('single argument containing a comma roundtrips losslessly in worker and MCP formatters', () => {
  const { formatWorkerArgsText, parseWorkerArgsText } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const { formatMcpArgsText, parseArgsText } = loadPureTsModule('web/src/features/agents/mcp-server-form-model.ts');
  for (const args of [['console.log(1, 2)'], [', leading comma'], ['--flag=a,b']]) {
    const wt = formatWorkerArgsText(args);
    assert.deepEqual(JSON.parse(JSON.stringify(parseWorkerArgsText(wt))), args);
    const mt = formatMcpArgsText(args);
    assert.deepEqual(JSON.parse(JSON.stringify(parseArgsText(mt))), args);
  }
});

test('worker timeout_seconds and auth_check numeric values align to backend zod bounds', () => {
  const { workerToFormState, buildWorkerSavePayload, validateWorkerFormState } = loadPureTsModule('web/src/features/settings/workers/worker-form-model.ts');
  const f = workerToFormState({ id: 'wk_bounds', command: 'mycli', inference_mode: 'self_managed_cloud' } as any);
  f.timeoutSeconds = 5;
  assert.equal(typeof validateWorkerFormState(f, { isNew: false }), 'string');
  assert.equal(buildWorkerSavePayload(f).timeout_seconds >= 10, true);
  f.timeoutSeconds = 5000;
  assert.equal(typeof validateWorkerFormState(f, { isNew: false }), 'string');
  assert.equal(buildWorkerSavePayload(f).timeout_seconds <= 3600, true);

  f.timeoutSeconds = 300;
  f.acpArgsText = Array.from({ length: 20 }, (_, i) => `a${i}`).join(',');
  f.acpTimeoutMs = 20000;
  f.cacheTtlMs = 99999999;
  f.authHint = 'x'.repeat(250);
  const b = buildWorkerSavePayload(f);
  assert.equal(b.auth_check.acp_args.length, 16);
  assert.equal(b.auth_check.acp_timeout_ms, 15000);
  assert.equal(b.auth_check.cache_ttl_ms, 900000);
  assert.equal(b.auth_check.auth_hint.length, 200);
});

test('findBlankedBoundSlots flags previously bound slots left blank in drafts', () => {
  const { findBlankedBoundSlots } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const prev = {
    coding_fast: { backend: 'b1', model_id: 'm1' },
    coding_deep: { backend: 'b2', model_id: 'm2' },
    vision_inspect: { backend: 'b3', model_id: 'm3' },
  };
  const drafts = {
    coding_fast: { backend: '', model_id: '', reasoning_mode: 'off', fallbacksText: '' },
    coding_deep: { backend: 'b2', model_id: 'newM', reasoning_mode: 'off', fallbacksText: '' },
    vision_inspect: { backend: 'b3', model_id: '   ', reasoning_mode: 'off', fallbacksText: '' },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(findBlankedBoundSlots(prev as any, drafts as any))), ['coding_fast', 'vision_inspect']);
});

test('syncDraftForCapability refreshes only the quick-bound slot draft and preserves other unsaved edits', () => {
  const { syncDraftForCapability } = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const drafts = {
    coding_fast: { backend: 'b1', model_id: 'unsaved_local_edit', reasoning_mode: 'off', fallbacksText: '' },
    coding_deep: { backend: 'b2', model_id: 'oldM', reasoning_mode: 'medium', fallbacksText: '' },
  };
  const serverBindings = {
    coding_deep: { backend: 'b9', model_id: 'quickBoundM', reasoning_mode: 'high', fallbacks: [{ backend: 'fb', model_id: 'f1' }] },
  };
  const next = syncDraftForCapability(drafts as any, 'coding_deep', serverBindings as any);
  assert.equal(next.coding_fast.model_id, 'unsaved_local_edit');
  assert.equal(next.coding_deep.model_id, 'quickBoundM');
  assert.equal(next.coding_deep.backend, 'b9');
  assert.equal(next.coding_deep.reasoning_mode, 'high');
});

test('ModelsSettingsPanel uses structured sections, aligned binding table and non-redundant pagination/notice', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/settings/models/ModelsSettingsPanel.tsx'), 'utf8');
  assert.ok(src.includes('WorkbenchSection'), 'ModelsSettingsPanel uses WorkbenchSection layout');
  assert.ok(src.includes('<table data-capability-bindings-panel') && src.includes('data-capability-row={cap}'), 'Capability bindings render as aligned table rows with scroll anchor');
  assert.ok(src.includes('data-model-row={row.id}') && src.includes('cap-fallback-input'), 'Model catalog uses table rows and compact fallback inputs');
  assert.equal(src.includes('PaginatedItems'), false, 'Backend cards do not emit a floating standalone pagination bar');
  assert.equal(src.includes('setLocalNotice({ tone, text });\n    onNotify?.(tone, text);'), false, 'Notification is not duplicated in both local and parent banners');
});
