import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

test('workflow validation unwraps nested validation payload and issues', () => {
  const { unwrapWorkflowValidation } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  assert.deepEqual(JSON.parse(JSON.stringify(unwrapWorkflowValidation({ validation: { ok: true, issues: [] } }))), { ok: true, issues: [] });
  const failed = unwrapWorkflowValidation({ validation: { ok: false, issues: [{ path: 'nodes', message: 'Cycle detected' }] } });
  assert.equal(failed.ok, false);
  assert.equal(failed.issues[0].message, 'Cycle detected');
});

test('workflow run version prefers published activeVersion over newer draft', () => {
  const { resolveWorkflowRunVersion, isWorkflowVersionPublished } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  const wf = { workflowId: 'kdk.demo', activeVersion: '1.0.0', latestVersion: '1.0.1', states: { '1.0.0': 'published', '1.0.1': 'draft' } };
  assert.equal(resolveWorkflowRunVersion(wf), '1.0.0');
  assert.equal(isWorkflowVersionPublished(wf, '1.0.0'), true);
  assert.equal(isWorkflowVersionPublished(wf, '1.0.1'), false);
  const draftOnly = { workflowId: 'kdk.draft', activeVersion: null, latestVersion: '1.0.0', states: { '1.0.0': 'draft' } };
  assert.equal(isWorkflowVersionPublished(draftOnly, resolveWorkflowRunVersion(draftOnly)), false);
});

test('saveAndPublish creates new draft then validates then publishes', async () => {
  const { saveAndPublishWorkflowDraft } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  const calls: string[] = [];
  const api = {
    getWorkflowVersions: async () => { calls.push('list'); return { versions: [] }; },
    createWorkflowDraft: async () => { calls.push('create'); return {}; },
    updateWorkflowDraft: async () => { calls.push('update'); return {}; },
    validateWorkflowVersion: async () => { calls.push('validate'); return { validation: { ok: true, issues: [] } }; },
    publishWorkflowVersion: async () => { calls.push('publish'); return {}; },
  };
  await saveAndPublishWorkflowDraft(api, 'kdk.demo', '1.0.0', { nodes: [] });
  assert.deepEqual(calls, ['list', 'create', 'validate', 'publish']);
});

test('saveAndPublish updates an existing draft via PUT and stops on failed validation or non-draft collision', async () => {
  const { saveAndPublishWorkflowDraft } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  const calls: string[] = [];
  const makeApi = (state: string, valid: boolean) => ({
    getWorkflowVersions: async () => { calls.push('list'); return { versions: [{ version: '1.0.0', state }] }; },
    createWorkflowDraft: async () => { calls.push('create'); return {}; },
    updateWorkflowDraft: async () => { calls.push('update'); return {}; },
    validateWorkflowVersion: async () => { calls.push('validate'); return { validation: { ok: valid, issues: valid ? [] : [{ message: 'Bad DAG' }] } }; },
    publishWorkflowVersion: async () => { calls.push('publish'); return {}; },
  });

  await saveAndPublishWorkflowDraft(makeApi('draft', true), 'kdk.demo', '1.0.0', { nodes: [] });
  assert.deepEqual(calls, ['list', 'update', 'validate', 'publish']);

  calls.length = 0;
  await assert.rejects(
    saveAndPublishWorkflowDraft(makeApi('draft', false), 'kdk.demo', '1.0.0', { nodes: [] }),
    /Bad DAG/,
  );
  assert.deepEqual(calls, ['list', 'update', 'validate']);

  calls.length = 0;
  await saveAndPublishWorkflowDraft(makeApi('validated', true), 'kdk.demo', '1.0.0', { nodes: [] });
  assert.deepEqual(calls, ['list', 'publish']);

  calls.length = 0;
  await assert.rejects(
    saveAndPublishWorkflowDraft(makeApi('published', true), 'kdk.demo', '1.0.0', { nodes: [] }),
    /already exists/i,
  );
  assert.deepEqual(calls, ['list']);
});

test('bundle input unwraps download wrappers and pinned version label uses pinnedVersion', () => {
  const { unwrapBundleInput, resolveWorkflowPinnedVersion } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  assert.deepEqual(JSON.parse(JSON.stringify(unwrapBundleInput('{"ok":true,"bundle":{"manifest":{}}}'))), { manifest: {} });
  const inner = '{"manifest":{"workflowId":"x"}}';
  assert.equal(JSON.stringify(unwrapBundleInput(inner)), inner);
  assert.equal(resolveWorkflowPinnedVersion({ runId: 'r1', pinnedVersion: '1.0.0' }), '1.0.0');
});
