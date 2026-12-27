import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { collectWorkflowBindingIssues } from '../../dispatcher/core/workflow-binding-preflight.js';

function loadApiError() {
  const filename = path.resolve(process.cwd(), 'web/src/lib/api-error.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, unknown> };
  new vm.Script(output).runInContext(vm.createContext({ module, exports: module.exports }));
  return (module.exports as { buildApiError: (parsed: unknown, status: number) => Error }).buildApiError;
}

const agents: Record<string, { id: string; chat_exposure: 'assistant' | 'subagent'; effective_enabled: boolean }> = {
  'general-assistant': { id: 'general-assistant', chat_exposure: 'assistant', effective_enabled: true },
  'builtin:coding/scout': { id: 'builtin:coding/scout', chat_exposure: 'subagent', effective_enabled: true },
  'disabled_sub': { id: 'disabled_sub', chat_exposure: 'subagent', effective_enabled: false },
  'custom_sub': { id: 'custom_sub', chat_exposure: 'subagent', effective_enabled: true },
};
const roles: Record<string, { id: string; enabled: boolean; groupEnabled?: boolean }> = {
  'coding/scout': { id: 'coding/scout', enabled: true, groupEnabled: true },
  'coding/off': { id: 'coding/off', enabled: false },
};

const deps = {
  getAgent: (id: string) => agents[id],
  getRole: (id: string) => roles[id],
  hasWorkflowVersion: (wf: string, ver?: string) => wf === 'known.wf' && (!ver || ver === '1.0.0'),
};

test('agent binding preflight enforces subagent-only, enabled, registered agents', () => {
  const def = {
    nodes: [
      { id: 'a1', kind: 'agent', agentId: 'general-assistant' },
      { id: 'a2', kind: 'agent', agentId: 'missing_agent' },
      { id: 'a3', kind: 'agent', agentId: 'disabled_sub' },
      { id: 'ok1', kind: 'agent', agentId: 'builtin:coding/scout' },
      { id: 'ok2', kind: 'agent', agentId: 'custom_sub' },
    ],
  };
  const issues = collectWorkflowBindingIssues(def, deps);
  const codes = issues.map((i) => i.code);
  assert.deepEqual(codes, [
    'workflow_agent_not_subagent',
    'workflow_agent_not_found',
    'workflow_agent_disabled',
  ]);
  assert.equal(issues[0]!.path, 'nodes.0.agentId');
});

test('role, compete and subworkflow references produce specific issue codes and paths', () => {
  const def = {
    nodes: [
      { id: 'r1', kind: 'agent', roleId: 'coding/no_such' },
      { id: 'r2', kind: 'agent', roleId: 'coding/off' },
      { id: 'ok_r', kind: 'agent', roleId: 'coding/scout' },
      {
        id: 'c1',
        kind: 'compete',
        competeConfig: {
          candidates: [
            { id: 'c1a', agentId: 'general-assistant' },
            { id: 'c1b', roleId: 'coding/no_such' },
          ],
          judgeAgentId: 'general-assistant',
          judgeRoleId: 'missing/judge',
        },
      },
      { id: 's1', kind: 'subworkflow', subworkflowId: 'missing.wf', subworkflowVersion: '2.0.0' },
      { id: 's2', kind: 'subworkflow', subworkflowId: 'known.wf', subworkflowVersion: '9.9.9' },
      { id: 's3', kind: 'subworkflow', subworkflowId: 'known.wf' },
    ],
  };
  const issues = collectWorkflowBindingIssues(def, deps);
  const codes = issues.map((i) => i.code);
  assert.ok(codes.includes('workflow_role_not_found'));
  assert.ok(codes.includes('workflow_role_disabled'));
  assert.ok(codes.includes('workflow_agent_not_subagent'));
  assert.ok(codes.includes('workflow_subworkflow_not_found'));
  assert.ok(issues.some((i) => i.path === 'nodes.3.competeConfig.candidates.0.agentId'));
  assert.ok(issues.some((i) => i.path === 'nodes.3.competeConfig.judgeAgentId'));
  assert.ok(issues.some((i) => i.path === 'nodes.3.competeConfig.judgeRoleId'));
  const subIssues = issues.filter((i) => i.code === 'workflow_subworkflow_not_found');
  assert.equal(subIssues.length, 2, JSON.stringify(subIssues));
});

test('buildApiError includes structured issue details from error.issues and top-level issues in message', () => {
  const buildApiError = loadApiError();
  const e1 = buildApiError(
    {
      error: {
        code: 'workflow_agent_binding_invalid',
        message: 'bad binding',
        issues: [{ code: 'workflow_agent_not_subagent', path: 'nodes.0.agentId', message: 'assistant not allowed' }],
      },
    },
    422,
  ) as Error & { code?: string };
  assert.equal(e1.code, 'workflow_agent_binding_invalid');
  assert.ok(e1.message.includes('bad binding'));
  assert.ok(e1.message.includes('workflow_agent_not_subagent'));
  assert.ok(e1.message.includes('assistant not allowed'));

  const e2 = buildApiError({ error: 'plain string err', issues: [{ code: 'x_code', message: 'x msg' }] }, 422);
  assert.ok(e2.message.includes('plain string err') && e2.message.includes('x_code') && e2.message.includes('x msg'));
});

test('all four new workflow parity suites are promoted into SECURITY_TEST_FILES allowlist', async () => {
  const { pathToFileURL } = await import('node:url');
  const mod = (await import(pathToFileURL(path.resolve(process.cwd(), 'scripts/run-tests.mjs')).href)) as { SECURITY_TEST_FILES: readonly string[] };
  const SECURITY_TEST_FILES = mod.SECURITY_TEST_FILES;
  for (const rel of [
    'integration/workflow-hard-delete.test.js',
    'unit/workflow-binding-preflight.test.js',
    'integration/workflow-binding-preflight-api.test.js',
    'unit/workflow-v3-model.test.js',
  ]) {
    assert.ok(SECURITY_TEST_FILES.includes(rel), `missing allowlist entry: ${rel}`);
  }
});
