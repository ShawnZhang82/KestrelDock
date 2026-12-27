import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { AgentRegistry, AgentDefinitionSchema } from '../../dispatcher/core/agent-registry.js';
import * as effectiveConfig from '../../dispatcher/core/agent-effective-config.js';
import { resolveEffectiveAgentRuntime } from '../../dispatcher/core/agent-effective-config.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { MCP_SERVER_PRESETS, McpServerConfigSchema } from '../../dispatcher/core/mcp-client-pool.js';
import type { RoleMcpToolBinding } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = process.cwd();

function setupRegistry() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ga-enh-'));
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const roles = RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'user-roles') });
  const agentPath = path.join(tmp, 'agents.yaml');
  const overlaysPath = path.join(tmp, 'agent-overlays.yaml');
  const validateMcpBindings = (_id: string, dataPolicy: 'local_only' | 'cloud_allowed', bindings: RoleMcpToolBinding[]) => {
    for (const b of bindings) {
      if (b.server.includes('egress') && dataPolicy === 'local_only') throw new Error('egress blocked for local_only');
    }
  };
  const registry = new AgentRegistry(roles, agentPath, { overlaysPath, validateMcpBindings });
  return { tmp, roles, registry };
}

test('AgentDefinitionSchema accepts optional model/extra_tools/max_turns fields with bounds and stays strict', () => {
  const base = {
    id: 'custom_ga', version: '1.0.0', owner: 'local', role: 'general/researcher',
  };
  const parsed = AgentDefinitionSchema.parse({
    ...base,
    model_backend: 'local_primary',
    model_id: 'test-model',
    extra_tools: ['office_create_docx', 'read'],
    max_turns: 24,
  });
  assert.equal((parsed as any).model_backend, 'local_primary');
  assert.equal((parsed as any).model_id, 'test-model');
  assert.deepEqual((parsed as any).extra_tools, ['office_create_docx', 'read']);
  assert.equal((parsed as any).max_turns, 24);

  // Omitting them still parses (old stored catalogs unchanged)
  const plain = AgentDefinitionSchema.parse(base);
  assert.equal((plain as any).model_backend, undefined);
  assert.equal((plain as any).max_turns, undefined);

  assert.throws(() => AgentDefinitionSchema.parse({ ...base, max_turns: 0 }));
  assert.throws(() => AgentDefinitionSchema.parse({ ...base, max_turns: 41 }));
  assert.throws(() => AgentDefinitionSchema.parse({ ...base, max_turns: 1.5 }));
  assert.throws(() => AgentDefinitionSchema.parse({ ...base, extra_tools: ['shell_exec'] }));
  assert.throws(() => AgentDefinitionSchema.parse({ ...base, unknown_field: 1 }));
});

test('general-assistant runtime default Soul is general-purpose and overrides apply only when independent', () => {
  const { tmp, roles } = setupRegistry();
  try {
    const role = roles.get('general/researcher');
    assert.ok(role);
    const gaDefault = resolveEffectiveAgentRuntime({
      role: role!, agent: {}, chatExposure: 'assistant', independent: true, subjectId: 'general-assistant', roleRegistry: roles,
    });
    const defaultSoul = (effectiveConfig as Record<string, unknown>)['GENERAL_ASSISTANT_DEFAULT_SOUL'] as string | undefined;
    assert.ok(typeof defaultSoul === 'string' && defaultSoul.length > 80, 'GENERAL_ASSISTANT_DEFAULT_SOUL must be exported non-trivial string');
    assert.equal(gaDefault.soulContent, defaultSoul);
    assert.notEqual(gaDefault.soulContent, role!.soulContent);
    assert.ok(!gaDefault.soulContent.includes('Strict Grounding'), 'GA default Soul must not carry researcher strict local-only grounding rule');

    const withOverrides = resolveEffectiveAgentRuntime({
      role: role!,
      agent: { soul: '自定义人格', extra_tools: ['office_create_docx', 'read'], max_turns: 30 } as never,
      chatExposure: 'assistant', independent: true, subjectId: 'general-assistant', roleRegistry: roles,
    });
    assert.equal(withOverrides.soulContent, '自定义人格');
    assert.ok(withOverrides.tools.includes('office_create_docx'));
    assert.equal(withOverrides.tools.filter((t) => t === 'read').length, 1);
    assert.equal((withOverrides as any)['maxTurns'], 30);

    const nonIndependent = resolveEffectiveAgentRuntime({
      role: role!,
      agent: { extra_tools: ['office_create_docx'], max_turns: 30 } as never,
      chatExposure: 'subagent', independent: false, subjectId: 'builtin:general/researcher', roleRegistry: roles,
    });
    assert.deepEqual(nonIndependent.tools, [...role!.tools]);
    assert.equal((nonIndependent as any)['maxTurns'], role!.max_turns);

    const otherAgentDefault = resolveEffectiveAgentRuntime({
      role: role!, agent: {}, chatExposure: 'assistant', independent: true, subjectId: 'custom_assistant', roleRegistry: roles,
    });
    assert.equal(otherAgentDefault.soulContent, role!.soulContent);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('general-assistant base defaults and overlay roundtrip for model pair, extra_tools and max_turns', () => {
  const { tmp, registry } = setupRegistry();
  try {
    const ga = registry.getAgent('general-assistant');
    assert.equal((ga as any)?.max_turns, 20);
    assert.ok(((ga as any)?.extra_tools ?? []).includes('office_create_docx'));

    assert.throws(() => registry.upsertAgentOverlay('general-assistant', { model_id: 'only-model' }), /model_backend.*model_id|both/i);
    assert.throws(() => registry.upsertAgentOverlay('general-assistant', { model_backend: 'bk_only' }), /model_backend.*model_id|both/i);

    registry.upsertAgentOverlay('general-assistant', {
      model_backend: 'local_primary', model_id: 'model-b', max_turns: 28, extra_tools: ['office_read'],
    });
    const updated = registry.getAgent('general-assistant');
    assert.equal((updated as any)?.model_backend, 'local_primary');
    assert.equal((updated as any)?.model_id, 'model-b');
    assert.equal((updated as any)?.max_turns, 28);
    assert.deepEqual((updated as any)?.extra_tools, ['office_read']);

    assert.throws(() => registry.upsertAgentOverlay('general-assistant', { model_backend: null }), /model_backend.*model_id|both/i);
    assert.throws(() => registry.upsertAgentOverlay('general-assistant', { model_id: null }), /model_backend.*model_id|both/i);

    registry.upsertAgentOverlay('general-assistant', { model_backend: null, model_id: null, max_turns: null });
    const cleared = registry.getAgent('general-assistant');
    assert.equal((cleared as any)?.model_backend, undefined);
    assert.equal((cleared as any)?.model_id, undefined);
    assert.equal((cleared as any)?.max_turns, 20);

    registry.upsertAgentOverlay('general-assistant', { soul: '临时人格' });
    registry.upsertAgentOverlay('general-assistant', { soul: null });
    assert.equal(registry.getEffectiveAgentDefinition('general-assistant')?.definition.soul, undefined);

    registry.resetAgentOverride('general-assistant');
    const reset = registry.getAgent('general-assistant');
    assert.equal(reset?.soul, undefined);
    assert.equal((reset as any)?.max_turns, 20);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP_SERVER_PRESETS includes three egress web search presets with valid configs and generous timeout', () => {
  const byId = new Map(MCP_SERVER_PRESETS.map((p) => [p.id, p]));
  for (const id of ['duckduckgo', 'tavily_search', 'brave_search']) {
    const p = byId.get(id);
    assert.ok(p, `Missing MCP preset ${id}`);
    McpServerConfigSchema.parse(p!.config);
    assert.equal(p!.config.network_policy, 'allow_egress', `${id} must be allow_egress`);
    assert.equal(p!.config.tool_timeout_seconds, 120, `${id} timeout must be 120s for cold npx/uvx startup`);
  }
  const ddg = byId.get('duckduckgo')!;
  assert.equal(ddg.config.command, 'uvx');
  assert.deepEqual(ddg.config.args, ['duckduckgo-mcp-server']);
  assert.ok((byId.get('tavily_search')!.envHints ?? []).some((h) => h.includes('TAVILY_API_KEY')));
  assert.ok((byId.get('brave_search')!.envHints ?? []).some((h) => h.includes('BRAVE_API_KEY')));
});

test('applyAgentModelOverride overrides model/backend cleanly and enforces data_policy compliance', async () => {
  const modPath = '../../dispatcher/core/agent-model-override.js';
  const mod = (await import(modPath).catch(() => ({}))) as {
    applyAgentModelOverride?: (args: Record<string, unknown>) => { capability?: Record<string, unknown>; backend?: Record<string, unknown> };
  };
  assert.equal(typeof mod.applyAgentModelOverride, 'function', 'applyAgentModelOverride must be exported from agent-model-override.ts');
  const fn = mod.applyAgentModelOverride!;

  const baseCap = {
    capability: 'general_research', backend: 'local_bk', model_id: 'base-model', adapter: null,
    reasoning_mode: 'medium', thinking_budget: 2048, max_context_tokens: 65536, max_output_tokens: 8192,
  };
  const baseBk = { name: 'local_bk', isLocal: true } as any;
  const cloudBk = { name: 'cloud_bk', isLocal: false, baseUrl: 'https://api.example.com/v1' } as any;
  const otherLocalBk = { name: 'local_bk2', isLocal: true } as any;
  const backends: Record<string, unknown> = { cloud_bk: cloudBk, local_bk2: otherLocalBk };
  const resolveBackend = (n: string) => backends[n] as never;

  const noOverride = fn({ baseCapability: baseCap, baseBackend: baseBk, agent: {}, role: { name: 'r', data_policy: 'local_only' }, resolveBackend });
  assert.equal(noOverride.capability, baseCap);
  assert.equal(noOverride.backend, baseBk);

  assert.throws(
    () => fn({ baseCapability: baseCap, baseBackend: baseBk, agent: { model_backend: 'missing_bk', model_id: 'm' }, role: { name: 'r', data_policy: 'cloud_allowed' }, resolveBackend }),
    (e: unknown) => (e as { code?: string }).code === 'unknown_model_backend',
  );
  assert.throws(
    () => fn({ baseCapability: baseCap, baseBackend: baseBk, agent: { model_backend: 'cloud_bk', model_id: 'gpt-x' }, role: { name: 'r', data_policy: 'local_only' }, resolveBackend }),
    (e: unknown) => (e as { code?: string }).code === 'data_policy_violation',
  );
  assert.throws(
    () => fn({ baseCapability: baseCap, baseBackend: baseBk, agent: { model_backend: 'cloud_bk' }, role: { name: 'r', data_policy: 'cloud_allowed' }, resolveBackend }),
    /model_backend|model_id/,
  );

  const overridden = fn({ baseCapability: baseCap, baseBackend: baseBk, agent: { model_backend: 'cloud_bk', model_id: 'gpt-x' }, role: { name: 'r', data_policy: 'cloud_allowed' }, resolveBackend });
  assert.equal(overridden.backend, cloudBk);
  assert.equal(overridden.capability?.model_id, 'gpt-x');
  assert.equal(overridden.capability?.backend, 'cloud_bk');
  assert.equal(overridden.capability?.reasoning_mode, 'medium');
  assert.equal(overridden.capability?.thinking_budget, 2048);
  assert.equal(overridden.capability?.max_output_tokens, 8192);
  assert.equal(baseCap.model_id, 'base-model', 'original base capability must not be mutated');

  const localOver = fn({ baseCapability: baseCap, baseBackend: baseBk, agent: { model_backend: 'local_bk2', model_id: 'local-m2' }, role: { name: 'r', data_policy: 'local_only' }, resolveBackend });
  assert.equal(localOver.backend, otherLocalBk);
  assert.equal(localOver.capability?.model_id, 'local-m2');
});

test('agent-form-payload roundtrips model pair, extra_tools, max_turns and GA effective_soul prefill', () => {
  const require = createRequire(import.meta.url);
  const ts = require('typescript') as typeof import('typescript');
  const vm = require('node:vm') as typeof import('node:vm');
  const file = path.resolve('web/src/features/agents/agent-form-payload.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  const { agentDetailToFormValues, formValuesToUpsertBody } = m.exports;

  const detail = {
    id: 'general-assistant', role: 'general/researcher', effective_soul: '系统默认通用 Soul',
    model_backend: 'local_primary', model_id: 'my-model', extra_tools: ['office_read'], max_turns: 22,
  };
  const v = agentDetailToFormValues(detail, 'assistant');
  assert.equal(v.soul, '系统默认通用 Soul');
  assert.equal(v.model_backend, 'local_primary');
  assert.equal(v.model_id, 'my-model');
  assert.deepEqual(Array.from(v.extra_tools), ['office_read']);
  assert.equal(v.max_turns, 22);

  const body = formValuesToUpsertBody(v, true);
  assert.equal(body.model_backend, 'local_primary');
  assert.equal(body.model_id, 'my-model');
  assert.deepEqual([...body.extra_tools], ['office_read']);
  assert.equal(body.max_turns, 22);

  const nonGa = agentDetailToFormValues({ id: 'custom_a', effective_soul: '不应预填' }, 'assistant');
  assert.equal(nonGa.soul, '');
  assert.equal(nonGa.max_turns, '');

  const cleared = formValuesToUpsertBody({ ...v, model_backend: '', model_id: '', max_turns: '' }, true);
  assert.equal(cleared.model_backend, null);
  assert.equal(cleared.model_id, null);
  assert.equal(cleared.max_turns, null);

  assert.throws(() => formValuesToUpsertBody({ ...v, model_id: '' }, false), /model_backend|model_id/);
  assert.throws(() => formValuesToUpsertBody({ ...v, max_turns: 0 }, false), /max_turns/);
  assert.throws(() => formValuesToUpsertBody({ ...v, max_turns: 41 }, false), /max_turns/);
});
