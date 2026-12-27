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

const model = () => loadPureTsModule('web/src/features/workflows/workflow-model.ts');

test('version bump and nextDraftVersionFor avoid existing versions', () => {
  const { bumpPatchSemver, nextDraftVersionFor, makeEmptyWorkflowDoc } = model();
  assert.equal(bumpPatchSemver('1.2.3-beta'), '1.2.4');
  assert.equal(bumpPatchSemver('bad'), '0.1.0');
  assert.equal(nextDraftVersionFor([{ version: '1.0.1' }, { version: '1.0.2' }], '1.0.1'), '1.0.3');
  const doc = makeEmptyWorkflowDoc('custom.x', '0.1.0');
  assert.equal(doc.workflowId, 'custom.x');
  assert.ok(Array.isArray(doc.nodes) && doc.nodes.length >= 1);
  assert.ok(doc.permissionRequirements && doc.inputSchema && doc.placement);
});

test('createDefaultStage covers all 9 kinds with schema-sensible defaults and unique IDs', () => {
  const { WORKFLOW_STAGE_KINDS, createDefaultStage } = model();
  assert.equal(WORKFLOW_STAGE_KINDS.length, 9);
  const ids: string[] = [];
  for (const k of WORKFLOW_STAGE_KINDS) {
    const n = createDefaultStage(k, ids);
    assert.equal(n.kind, k);
    assert.ok(n.id && !ids.includes(n.id));
    ids.push(n.id);
  }
  const comp = createDefaultStage('compete', []);
  assert.equal(comp.competeConfig.selectionStrategy, 'first_verified');
  assert.equal(comp.competeConfig.candidates.length, 2);
  const ag = createDefaultStage('agent', []);
  assert.ok(ag.roleId);
  assert.equal(ag.agentId, undefined);
});

test('renameWorkflowStage updates refs without corrupting sibling prefixes and is immutable', () => {
  const { renameWorkflowStage, setStageDependsOn, updateStageKind, moveStage, duplicateStage, deleteStage, makeEmptyWorkflowDoc } = model();
  const base = {
    ...makeEmptyWorkflowDoc('custom.m', '0.1.0'),
    nodes: [
      { id: 'a1', kind: 'worker_tool', dependsOn: [], toolName: 'fs_read' },
      { id: 'a10', kind: 'worker_tool', dependsOn: ['a1'], toolName: 'fs_read', inputMappings: { src: 'a1.out', txt: 'see a10' } },
    ],
    edges: [{ from: 'a1', to: 'a10' }],
  };
  const renamed = renameWorkflowStage(base, 'a1', 'b1');
  assert.equal(renamed.nodes[0].id, 'b1');
  assert.deepEqual(Array.from(renamed.nodes[1].dependsOn), ['b1']);
  assert.deepEqual({ ...renamed.edges[0] }, { from: 'b1', to: 'a10' });
  assert.equal(renamed.nodes[1].inputMappings.src, 'b1.out');
  assert.equal(renamed.nodes[1].inputMappings.txt, 'see a10', 'sibling prefix must not be replaced');
  assert.equal(base.nodes[0].id, 'a1', 'input immutable');
  assert.equal(renameWorkflowStage(base, 'a1', 'a10').nodes[0].id, 'a1', 'collision no-op');

  const depsDoc = setStageDependsOn(renamed, 'a10', ['b1', 'b1']);
  assert.deepEqual(Array.from(depsDoc.nodes[1].dependsOn), ['b1']);
  assert.equal(depsDoc.edges.filter((e: { to: string }) => e.to === 'a10').length, 1);
  depsDoc.edges.push({ from: 'x', to: 'a10', condition: 'ok' });
  const depsDoc2 = setStageDependsOn(depsDoc, 'a10', ['b1']);
  assert.equal(depsDoc2.edges.some((e: { condition?: string }) => e.condition === 'ok'), true, 'conditional edges preserved');

  const switched = updateStageKind(depsDoc2, 'b1', 'approval');
  assert.equal(switched.nodes[0].kind, 'approval');
  assert.equal(switched.nodes[0].toolName, undefined, 'old kind field stripped');
  assert.equal(switched.nodes[0].approverPolicy, 'any');

  const moved = moveStage(switched, 1, -1);
  assert.equal(moved.nodes[0].id, 'a10');
  const dup = duplicateStage(moved, 'a10');
  assert.equal(dup.nodes.length, 3);
  assert.notEqual(dup.nodes[1].id, 'a10');
  assert.equal(dup.nodes[1].id.includes('a10'), true);
  const del = deleteStage(dup, 'a10');
  assert.equal(del.nodes.length, 2);
  assert.ok(del.nodes.every((n: { dependsOn: string[] }) => !n.dependsOn.includes('a10')));
});

test('buildRunInputsFromForm and parseJsonText handle coercion and errors', () => {
  const { buildRunInputsFromForm, parseJsonText } = model();
  const r = buildRunInputsFromForm(
    { topic: 'hi', n: '3', b: true, obj: '{"a":1}' },
    { topic: { type: 'string', required: true }, n: { type: 'number' }, b: { type: 'boolean' }, obj: { type: 'object' } },
  );
  assert.equal(r.ok, true);
  assert.equal(r.inputs.n, 3);
  assert.equal(r.inputs.b, true);
  assert.equal(r.inputs.obj.a, 1);
  assert.equal(buildRunInputsFromForm({ obj: '{' }, { obj: { type: 'object' } }).ok, false);
  assert.equal(buildRunInputsFromForm({}, { topic: { type: 'string', required: true } }).ok, false);
  assert.deepEqual({ ...parseJsonText('') }, { ok: true, value: undefined });
  assert.equal(parseJsonText('{').ok, false);
});

test('executor options include only subagents and roles, selection switches cleanly, format/parse helpers preserve colons', () => {
  const { buildWorkflowExecutorOptions, getNodeExecutorSelection, applyNodeExecutorSelection, formatExecutorSelectValue, parseExecutorSelectValue, resolveDraftSaveMode } = model();
  const agents = [
    { id: 'general-assistant', chat_exposure: 'assistant' },
    { id: 'custom_a', chat_exposure: 'assistant', source: 'local_registry' },
    { id: 'builtin:coding/scout', chat_exposure: 'subagent' },
    { id: 'custom_sub', chat_exposure: 'subagent', source: 'local_registry' },
  ];
  const roles = [{ id: 'coding', roles: [{ id: 'coding/scout', name: 'scout' }] }];
  const opts = buildWorkflowExecutorOptions(agents, roles);
  assert.deepEqual(Array.from(opts.subagents.map((o: { value: string }) => o.value)), ['builtin:coding/scout', 'custom_sub']);
  assert.deepEqual(Array.from(opts.roles.map((o: { value: string }) => o.value)), ['coding/scout']);

  const n1 = applyNodeExecutorSelection({ id: 'x', kind: 'agent', dependsOn: [], roleId: 'coding/scout' }, 'subagent', 'builtin:coding/scout');
  assert.equal(n1.agentId, 'builtin:coding/scout');
  assert.equal(n1.roleId, undefined);
  const n2 = applyNodeExecutorSelection(n1, 'role', 'coding/scout');
  assert.equal(n2.roleId, 'coding/scout');
  assert.equal('agentId' in n2, false);
  assert.equal(getNodeExecutorSelection({ id: 'x', kind: 'agent', dependsOn: [], agentId: 'general-assistant' }).value, 'general-assistant');

  assert.equal(formatExecutorSelectValue('subagent', 'builtin:coding/scout'), 'sub:builtin:coding/scout');
  assert.deepEqual({ ...parseExecutorSelectValue('sub:builtin:coding/scout') }, { mode: 'subagent', value: 'builtin:coding/scout' });
  assert.deepEqual({ ...parseExecutorSelectValue('role:coding/scout') }, { mode: 'role', value: 'coding/scout' });
  assert.equal(parseExecutorSelectValue('legacy:general-assistant').mode, 'legacy');

  assert.equal(resolveDraftSaveMode([], '1.0.0').action, 'create');
  assert.equal(resolveDraftSaveMode([{ version: '1.0.0', state: 'draft' }], '1.0.0').action, 'update');
  assert.equal(resolveDraftSaveMode([{ version: '1.0.0', state: 'validated' }], '1.0.0').action, 'validated_only');
  assert.equal(resolveDraftSaveMode([{ version: '1.0.0', state: 'published' }], '1.0.0').action, 'blocked');
});

test('bundle import body sends install_tools (never confirm_install_tools) and stage/schema helpers', () => {
  const { buildBundleImportBody, extractStageStatusMap, renameSchemaField, appendStage, stageEntries, buildStageApprovalPayload, workflowDefinitionFromVersionRes } = model();
  const b1 = buildBundleImportBody({ a: 1 }, true);
  assert.equal(b1.install_tools, true);
  assert.equal('confirm_install_tools' in b1, false);
  const b2 = buildBundleImportBody({ a: 1 }, { install_tools: false, conflict_policy: 'bump_version', override_workflow_id: 'x.y' });
  assert.equal(b2.install_tools, false);
  assert.equal(b2.conflict_policy, 'bump_version');
  assert.equal(b2.override_workflow_id, 'x.y');

  assert.deepEqual({ ...extractStageStatusMap({ a: { nodeId: 's1', status: 'succeeded' }, b: { status: 'running' } }) }, { s1: 'succeeded', b: 'running' });
  const fields = { a: { type: 'string' } };
  const rf = renameSchemaField(fields, 'a', 'z');
  assert.deepEqual(Object.keys(rf), ['z']);

  const appended = appendStage({ nodes: [] }, 'approval');
  assert.equal(appended.nodes.length, 1);

  const se = stageEntries({ stages: { k1: { nodeId: 'b', status: 'failed' }, k2: { nodeId: 'a', status: 'succeeded' } } }, ['a', 'b']);
  assert.deepEqual(Array.from(se.map((x: { stageId: string }) => x.stageId)), ['a', 'b']);

  const okP = buildStageApprovalPayload({ status: 'approved', note: 'ok', decisionsText: '{"verdict":"pass"}', inputOverridesText: '', redoStages: ['s1', 's1'] });
  assert.equal(okP.ok, true);
  assert.equal(okP.decisions?.verdict, 'pass');
  assert.deepEqual(Array.from(okP.redoStages ?? []), ['s1']);
  assert.equal(okP.inputOverrides, undefined);
  assert.equal(buildStageApprovalPayload({ status: 'rejected', note: '', decisionsText: '[1,2]', inputOverridesText: '', redoStages: [] }).ok, false);
  assert.equal(buildStageApprovalPayload({ status: 'rejected', note: '', decisionsText: '', inputOverridesText: '{', redoStages: [] }).ok, false);

  assert.equal(workflowDefinitionFromVersionRes({ version: { definition: { workflowId: 'w' } } }).workflowId, 'w');
  assert.equal(workflowDefinitionFromVersionRes({}), null);
});

test('saveAndPublishWorkflowDraft passes allowBreakingUpgrade and unwrapWorkflowValidation keeps code', async () => {
  const { saveAndPublishWorkflowDraft, unwrapWorkflowValidation } = loadPureTsModule('web/src/features/workflows/workflow-actions.ts');
  const calls: unknown[][] = [];
  const fakeApi = {
    getWorkflowVersions: async () => ({ versions: [] }),
    createWorkflowDraft: async () => ({}),
    updateWorkflowDraft: async () => ({}),
    validateWorkflowVersion: async () => ({ validation: { ok: true, issues: [] } }),
    publishWorkflowVersion: async (...args: unknown[]) => { calls.push(args); return {}; },
  };
  await saveAndPublishWorkflowDraft(fakeApi, 'a.b', '0.1.0', { workflowId: 'a.b' }, true, false);
  await saveAndPublishWorkflowDraft(fakeApi, 'a.b', '0.1.1', { workflowId: 'a.b' }, true, true);
  assert.equal(calls[0]?.[2], false);
  assert.equal(calls[1]?.[2], true);

  const uv = unwrapWorkflowValidation({ validation: { ok: false, issues: [{ code: 'x_code', path: 'p', message: 'm' }] } });
  assert.equal(uv.ok, false);
  assert.equal(uv.issues[0].code, 'x_code');
});

test('buildApiError attaches runIds, references and code', () => {
  const { buildApiError } = loadPureTsModule('web/src/lib/api-error.ts');
  const err = buildApiError({ error: { code: 'workflow_runs_active', message: 'busy', runIds: ['r1'] } }, 409) as Error & { code?: string; runIds?: string[] };
  assert.equal(err.message, 'busy');
  assert.equal(err.code, 'workflow_runs_active');
  assert.deepEqual(Array.from(err.runIds ?? []), ['r1']);
});

test('studioJsonParse normalizes missing defaults and rejects non-node docs; serialize roundtrips', () => {
  const { studioJsonParse, studioJsonSerialize } = model();
  const ok = studioJsonParse('{"workflowId":"a.b","nodes":[{"id":"n1"}]}');
  assert.equal(ok.ok, true);
  assert.ok(ok.doc.inputSchema?.fields !== undefined);
  assert.deepEqual(Array.from(ok.doc.nodes[0].dependsOn), []);
  const round = studioJsonParse(studioJsonSerialize(ok.doc));
  assert.equal(round.ok, true);
  assert.equal(studioJsonParse('{"nodes":"bad"}').ok, false);
  assert.equal(studioJsonParse('{bad').ok, false);
});

test('collectRecordTables extracts array-of-object entries into string tables', () => {
  const { collectRecordTables } = model();
  const tables = collectRecordTables({ ready: 2, stages: [{ stageId: 's1', status: 'ready', note: { a: 1 } }] });
  assert.equal(tables.length, 1);
  assert.equal(tables[0].title, 'stages');
  assert.equal(tables[0].rows[0].stageId, 's1');
  assert.equal(tables[0].rows[0].status, 'ready');
  assert.deepEqual(Array.from(collectRecordTables(null)), []);
});
