import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  UserBackendStore,
  loadUserBackendsFile,
  maskApiKey,
  resolveBackendApiKey,
  saveUserBackendsFile,
} from '../../dispatcher/core/backend-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { assertDataPolicyCompliance } from '../../dispatcher/core/policy.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolveBackendApiKey supports api_key_env, ${ENV} ref, and literal fallback', () => {
  const env = { TEST_CLOUD_KEY: 'sk-env-1234567890' } as NodeJS.ProcessEnv;
  assert.equal(resolveBackendApiKey({ api_key_env: 'TEST_CLOUD_KEY', api_key: 'sk-lit' }, env), 'sk-env-1234567890');
  assert.equal(resolveBackendApiKey({ api_key: '${TEST_CLOUD_KEY}' }, env), 'sk-env-1234567890');
  assert.equal(resolveBackendApiKey({ api_key: 'sk-direct-9999' }, env), 'sk-direct-9999');
  assert.equal(maskApiKey('sk-direct-9999'), 'sk-d****9999');
  assert.equal(maskApiKey('short'), '****');
  assert.equal(maskApiKey(''), '');
});

test('standalone loadConfig merges ~/.kestreldock/backends.yaml and cloudRolePolicy upgrades built-in roles safely', () => {
  const tmpDir = makeTempDir('kdk-backends-cfg-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  const prevBackendsFile = process.env['KESTRELDOCK_BACKENDS_FILE'];
  const prevKey = process.env['KDK_TEST_OPENAI_KEY'];

  try {
    const backendsPath = path.join(tmpDir, 'backends.yaml');
    process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
    process.env['KESTRELDOCK_BACKENDS_FILE'] = backendsPath;
    process.env['KDK_TEST_OPENAI_KEY'] = 'sk-test-cloud-abcdef1234';

    saveUserBackendsFile(backendsPath, {
      version: 1,
      allow_cloud_for_builtin_roles: true,
      role_policy_overrides: {
        'office/slide_reviewer': 'cloud_allowed',
      },
      backends: {
        cloud_primary: {
          driver: 'openai_compat',
          base_url: 'https://api.example.com/v1',
          health_check: '/v1/models',
          api_key: '',
          api_key_env: 'KDK_TEST_OPENAI_KEY',
          is_local: false,
          capabilities: {
            continuous_batching: true,
            prefix_cache: 'none',
            dynamic_lora: false,
            native_grammar: false,
          },
        },
      },
      capability_bindings: {
        coding_deep: {
          backend: 'cloud_primary',
          model_id: 'gpt-4o',
          adapter: null,
          reasoning_mode: 'medium',
          max_context_tokens: 128000,
          max_output_tokens: 8192,
        },
      },
    });

    const stat = fs.statSync(backendsPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const cfg = loadConfig({ profileName: 'cross-platform-llamacpp' });
    assert.ok(cfg.backends['cloud_primary']);
    assert.equal(cfg.backends['cloud_primary']?.is_local, false);
    assert.equal(cfg.backends['cloud_primary']?.api_key, 'sk-test-cloud-abcdef1234');
    assert.equal(cfg.capabilityBindings['coding_deep']?.backend, 'cloud_primary');
    assert.equal(cfg.capabilityBindings['coding_deep']?.model_id, 'gpt-4o');
    assert.equal(cfg.cloudRolePolicy?.allow_cloud_for_builtin_roles, true);

    const registry = RoleRegistry.load(cfg.projectRoot, cfg.paths.rolesRegistry, {
      userRolesDir: cfg.paths.userRolesDir,
      cloudRolePolicy: cfg.cloudRolePolicy,
    });

    // Built-in coding role upgraded to cloud_allowed
    const reviewer = registry.get('coding/reviewer');
    assert.ok(reviewer);
    assert.equal(reviewer.data_policy, 'cloud_allowed');

    // Vision inspect role stays local_only unless explicitly overridden
    const uiInspector = registry.get('general/ui_inspector');
    assert.ok(uiInspector);
    assert.equal(uiInspector.data_policy, 'local_only');

    // Explicitly overridden vision role becomes cloud_allowed
    const slideReviewer = registry.get('office/slide_reviewer');
    assert.ok(slideReviewer);
    assert.equal(slideReviewer.data_policy, 'cloud_allowed');

    // Verify policy guard allows cloud backend for reviewer, blocks for ui_inspector
    const fakeCloudBackend = {
      name: 'cloud_primary',
      driver: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      isLocal: false,
      capabilities: cfg.backends['cloud_primary']!.capabilities,
      healthCheck: async () => ({
        ok: true,
        backend: 'cloud_primary',
        driver: 'openai_compat',
        baseUrl: 'https://api.example.com/v1',
        latencyMs: 1,
        models: ['gpt-4o'],
      }),
      chatCompletion: async () => {
        throw new Error('not used');
      },
    };
    assert.doesNotThrow(() => assertDataPolicyCompliance(reviewer, fakeCloudBackend));
    assert.throws(() => assertDataPolicyCompliance(uiInspector, fakeCloudBackend), /local_only/);
  } finally {
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    if (prevBackendsFile === undefined) delete process.env['KESTRELDOCK_BACKENDS_FILE'];
    else process.env['KESTRELDOCK_BACKENDS_FILE'] = prevBackendsFile;
    if (prevKey === undefined) delete process.env['KDK_TEST_OPENAI_KEY'];
    else process.env['KDK_TEST_OPENAI_KEY'] = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dashboard /api/backends CRUD preserves keys, masks secrets, and hot-reloads Dispatcher', async () => {
  const tmpDir = makeTempDir('kdk-backends-web-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  const prevBackendsFile = process.env['KESTRELDOCK_BACKENDS_FILE'];

  let web: KestrelDockWebServer | null = null;
  let dispatcher: ReturnType<typeof createRuntimeDispatcher> | null = null;
  try {
    process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
    process.env['KESTRELDOCK_BACKENDS_FILE'] = path.join(tmpDir, 'backends.yaml');

    dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const addr = await web.start();
    const base = addr.url;

    // 1. Add cloud backend via PUT /api/backends/:name
    const putRes = await fetch(`${base}/api/backends/cloud_api`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driver: 'openai_compat',
        base_url: 'https://api.openai.com/v1',
        api_key: 'sk-super-secret-value-9876',
        is_local: false,
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { backend: { api_key_masked: string; has_api_key: boolean } };
    assert.equal(putJson.backend.has_api_key, true);
    assert.equal(putJson.backend.api_key_masked, 'sk-s****9876');
    assert.ok(!JSON.stringify(putJson).includes('sk-super-secret-value-9876'));

    // 2. Update base_url with blank api_key -> preserves existing secret
    const putRes2 = await fetch(`${base}/api/backends/cloud_api`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driver: 'openai_compat',
        base_url: 'https://api.deepseek.com/v1',
        api_key: '',
        is_local: false,
      }),
    });
    assert.equal(putRes2.status, 200);
    assert.equal(dispatcher.config.backends['cloud_api']?.api_key, 'sk-super-secret-value-9876');
    assert.equal(dispatcher.config.backends['cloud_api']?.base_url, 'https://api.deepseek.com/v1');
    assert.ok(dispatcher.backends.has('cloud_api'));

    // 3. Bind coding_fast + enable allow_cloud_for_builtin_roles -> hot-reloads registry
    const cfgRes = await fetch(`${base}/api/backends/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allow_cloud_for_builtin_roles: true,
        capability_bindings: {
          coding_fast: { backend: 'cloud_api', model_id: 'deepseek-chat' },
        },
      }),
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(dispatcher.config.capabilityBindings['coding_fast']?.backend, 'cloud_api');
    assert.equal(dispatcher.registry.get('coding/scout')?.data_policy, 'cloud_allowed');

    // 4. Deleting a backend still referenced by capability_bindings fails safely
    const delFail = await fetch(`${base}/api/backends/cloud_api`, { method: 'DELETE' });
    assert.equal(delFail.status, 400);

    // 5. GET /api/backends returns masked data and never leaks plaintext key
    const getRes = await fetch(`${base}/api/backends`);
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.ok(!getText.includes('sk-super-secret-value-9876'));
    const parsed = JSON.parse(getText) as { allow_cloud_for_builtin_roles: boolean };
    assert.equal(parsed.allow_cloud_for_builtin_roles, true);

    // Confirm persisted file
    const loaded = loadUserBackendsFile(path.join(tmpDir, 'backends.yaml'));
    assert.equal(loaded.exists, true);
    assert.equal(loaded.data.allow_cloud_for_builtin_roles, true);

    // Verify UserBackendStore direct delete after rebinding
    const store = new UserBackendStore({
      configPath: path.join(tmpDir, 'backends.yaml'),
      baseProfileBackends: dispatcher.config.baseProfileBackends ?? {},
      baseProfileBindings: dispatcher.config.baseProfileCapabilityBindings ?? {},
    });
    store.saveBindingsAndPolicy({
      capability_bindings: {
        coding_fast: { backend: 'local_primary', model_id: 'local-gguf' },
      },
    });
    const delOk = store.deleteBackend('cloud_api');
    assert.equal(delOk.removed, true);

    // Reject non-http(s) base_url and protocol-relative health_check
    assert.throws(
      () =>
        store.saveBackend('bad_proto', {
          base_url: 'file:///etc/passwd',
          is_local: false,
        }),
      /http:\/\/ or https:\/\//,
    );
    assert.throws(
      () =>
        store.saveBackend('bad_health', {
          base_url: 'https://api.example.com/v1',
          health_check: '//evil.example.com/models',
          is_local: false,
        }),
      /relative path/,
    );
  } finally {
    if (web) await web.close();
    if (dispatcher) await dispatcher.shutdown();
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    if (prevBackendsFile === undefined) delete process.env['KESTRELDOCK_BACKENDS_FILE'];
    else process.env['KESTRELDOCK_BACKENDS_FILE'] = prevBackendsFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dashboard /api/backends enforces platform-operator authorization when allowRemote=true', async () => {
  const tmpDir = makeTempDir('kdk-backends-remote-');
  const prevDataDir = process.env['KESTRELDOCK_DATA_DIR'];
  const prevBackendsFile = process.env['KESTRELDOCK_BACKENDS_FILE'];
  const prevGatewayFile = process.env['KESTRELDOCK_GATEWAY_FILE'];

  let web: KestrelDockWebServer | null = null;
  let dispatcher: ReturnType<typeof createRuntimeDispatcher> | null = null;
  try {
    const gatewayFile = path.join(tmpDir, 'gateway.yaml');
    process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
    process.env['KESTRELDOCK_BACKENDS_FILE'] = path.join(tmpDir, 'backends.yaml');
    process.env['KESTRELDOCK_GATEWAY_FILE'] = gatewayFile;

    dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: true });
    const base = (await web.start()).url;

    const authStore = new GatewayAuthStore(gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;
    const tenantClient = authStore.createOAuthClient({
      name: 'backends-non-operator',
      readOnly: false,
      tenantId: 'tenant-backends-1',
    });
    const tenantToken = authStore.issueAccessToken({
      clientId: tenantClient.client_id,
      readOnly: false,
      tenantId: tenantClient.tenant_id,
    }).access_token;

    assert.equal((await fetch(`${base}/api/backends`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/backends`, { headers: { Authorization: `Bearer ${tenantToken}` } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/backends/config`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${tenantToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ allow_cloud_for_builtin_roles: true }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/backends`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
  } finally {
    if (web) await web.close();
    if (dispatcher) await dispatcher.shutdown();
    if (prevDataDir === undefined) delete process.env['KESTRELDOCK_DATA_DIR'];
    else process.env['KESTRELDOCK_DATA_DIR'] = prevDataDir;
    if (prevBackendsFile === undefined) delete process.env['KESTRELDOCK_BACKENDS_FILE'];
    else process.env['KESTRELDOCK_BACKENDS_FILE'] = prevBackendsFile;
    if (prevGatewayFile === undefined) delete process.env['KESTRELDOCK_GATEWAY_FILE'];
    else process.env['KESTRELDOCK_GATEWAY_FILE'] = prevGatewayFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
