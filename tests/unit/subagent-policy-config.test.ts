import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { handleAgentsRoutes } from '../../dispatcher/web/routes/agents.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function loadFormPayloadModule(): Record<string, any> {
  const file = path.resolve(PROJECT_ROOT, 'web/src/features/agents/agent-form-payload.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, any> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import in pure form model: ${id}`); },
  });
  return m.exports;
}

test('agent form model initializes and serializes subagent_policy with auto_review default', () => {
  const mod = loadFormPayloadModule();
  const vals = mod['agentDetailToFormValues'](
    { id: 'general-assistant', role: 'general/researcher', subagent_policy: 'always_ask' },
    'assistant',
  );
  assert.equal(vals.subagent_policy, 'always_ask');
  const body = mod['formValuesToUpsertBody'](vals, true);
  assert.equal(body['subagent_policy'], 'always_ask');

  const defaults = mod['agentDetailToFormValues']({ id: 'helper_a', role: 'coding/scout' }, 'assistant');
  assert.equal(defaults.subagent_policy, 'auto_review');
  assert.equal(mod['formValuesToUpsertBody'](defaults, false)['subagent_policy'], 'auto_review');
});

test('PUT /api/agents/:id roundtrips subagent_policy for overlay and rejects invalid value with 400', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-subpol-route-'));
  const cfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const roles = RoleRegistry.load(PROJECT_ROOT, cfg.paths.rolesRegistry, { userRolesDir: path.join(dir, 'roles') });
  const registry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'), { overlaysPath: path.join(dir, 'agent-overlays.yaml') });
  const fakeDispatcher = {
    getAgentConfig: (id: string) => {
      const full = registry.getEffectiveAgentDefinition(id);
      return full ? { agent: { ...full.definition, subagent_policy: full.definition.subagent_policy ?? (id === 'general-assistant' ? 'auto_review' : 'auto_all') } } : null;
    },
    upsertAgent: (input: Parameters<AgentRegistry['upsertAgent']>[0]) => registry.upsertAgent(input),
  };

  const call = async (method: string, pathname: string, body?: unknown) => {
    const payload = { status: 0, text: '' };
    const chunks = body !== undefined ? [JSON.stringify(body)] : [];
    const req = Readable.from(chunks) as unknown as IncomingMessage;
    req.method = method;
    req.url = pathname;
    const res = {
      writeHead(status: number) { payload.status = status; },
      setHeader() { /* noop */ },
      end(chunk?: string) { if (chunk) payload.text += String(chunk); },
    } as unknown as ServerResponse;
    const url = new URL(`http://localhost${pathname}`);
    const ctx = { req, res, method, url, pathname: url.pathname, apiPrincipal: null, dispatcher: fakeDispatcher } as unknown as WebRouteContext;
    assert.equal(await handleAgentsRoutes(ctx), true);
    return { status: payload.status, json: JSON.parse(payload.text || '{}') as Record<string, any> };
  };

  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

  const put = await call('PUT', '/api/agents/general-assistant', { subagent_policy: 'always_ask' });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(registry.getAgent('general-assistant')?.subagent_policy, 'always_ask');

  const get = await call('GET', '/api/agents/general-assistant');
  assert.equal(get.json['agent']?.['subagent_policy'], 'always_ask');

  const bad = await call('PUT', '/api/agents/general-assistant', { subagent_policy: 'sometimes' });
  assert.equal(bad.status, 400);
  assert.equal(registry.getAgent('general-assistant')?.subagent_policy, 'always_ask', 'invalid update must not mutate policy');

  const clear = await call('PUT', '/api/agents/general-assistant', { subagent_policy: null });
  assert.equal(clear.status, 200);
  assert.equal(registry.getAgent('general-assistant')?.subagent_policy, undefined);
  const getDefault = await call('GET', '/api/agents/general-assistant');
  assert.equal(getDefault.json['agent']?.['subagent_policy'], 'auto_review', 'cleared general-assistant falls back to auto_review default');
});
