import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditionBackendMap } from '../../dispatcher/runtime.js';
import type { BackendConfig } from '../../dispatcher/core/types.js';

const configuredBackends: Record<string, BackendConfig> = {
  model_primary: {
    driver: 'openai_compat',
    base_url: 'http://127.0.0.1:9999/v1',
    health_check: '/models',
    api_key: 'unit-test-only',
    is_local: true,
    capabilities: {
      continuous_batching: false,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
  },
};

test('Lite runtime never constructs model Backend instances from configured model declarations', () => {
  const backends = createEditionBackendMap(configuredBackends, 'lite');
  assert.equal(backends.size, 0);
});

test('Standard and Pro runtime can construct explicitly configured model Backends', () => {
  const standard = createEditionBackendMap(configuredBackends, 'standard');
  const pro = createEditionBackendMap(configuredBackends, 'pro');
  assert.deepEqual([...standard.keys()], ['model_primary']);
  assert.deepEqual([...pro.keys()], ['model_primary']);
  assert.equal(standard.get('model_primary')?.name, 'model_primary');
  assert.equal(pro.get('model_primary')?.name, 'model_primary');
});
