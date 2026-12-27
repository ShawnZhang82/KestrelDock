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

test('normalizeOpenIncidentSummaries unwraps {items:[{id, incident}]} and flat legacy incidents', () => {
  const { normalizeOpenIncidentSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const items = normalizeOpenIncidentSummaries({
    items: [{
      id: 7,
      incident: {
        id: 7, titleCode: 'disk_full', category: 'system', severity: 'critical', status: 'open',
        nodeId: 'n1', occurrenceCount: 3, lastSeenAt: '2026-12-27T00:00:00Z', resource: { kind: 'disk', id: '/' },
      },
    }],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'disk_full');
  assert.equal(items[0].id, 7);
  assert.equal(items[0].updatedAt, '2026-12-27T00:00:00Z');
  assert.equal(items[0].nodeId, 'n1');
  assert.deepEqual(JSON.parse(JSON.stringify(normalizeOpenIncidentSummaries({}))), []);
  const legacy = normalizeOpenIncidentSummaries({ incidents: [{ id: 2, category: 'node', severity: 'warning', status: 'open' }] });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].id, 2);
});

test('normalizeReleaseCheckPayload unwraps {release} envelope and passes through flat object', () => {
  const { normalizeReleaseCheckPayload } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const unwrapped = normalizeReleaseCheckPayload({ release: { latest_tag: 'v0.12.0', update_available: true } });
  assert.equal(unwrapped.latest_tag, 'v0.12.0');
  assert.equal(unwrapped.update_available, true);
  const flat = normalizeReleaseCheckPayload({ latest_tag: 'v1.0.0' });
  assert.equal(flat.latest_tag, 'v1.0.0');
});

test('task filter, summary line, cancellable and diff preview extractors match v2 contracts', () => {
  const m = loadPureTsModule('web/src/features/work/work-models.ts');
  const tasks = [
    { run_id: 'r1', role: 'coding/scout', status: 'running', summary: 'scan code' },
    { run_id: 'r2', role: 'general/researcher', status: 'succeeded', summary: 'done research' },
    { run_id: 'r3', role: 'coding/writer', status: 'failed', error: { code: 'E_FAIL', message: 'boom' } },
  ];
  assert.deepEqual(Array.from(m.filterTasksClientSide(tasks, { role: 'scout' })).map((t: any) => t.run_id), ['r1']);
  assert.deepEqual(Array.from(m.filterTasksClientSide(tasks, { role: 'coding/scout' })).map((t: any) => t.run_id), ['r1']);
  assert.deepEqual(Array.from(m.filterTasksClientSide(tasks, { status: 'succeeded' })).map((t: any) => t.run_id), ['r2']);
  assert.deepEqual(Array.from(m.filterTasksClientSide(tasks, { query: 'boom' })).map((t: any) => t.run_id), []);
  assert.deepEqual(Array.from(m.filterTasksClientSide(tasks, { query: 'RESEARCH' })).map((t: any) => t.run_id), ['r2']);
  assert.equal(m.summarizeTaskLine(tasks[0]), 'scan code');
  assert.equal(m.summarizeTaskLine(tasks[2]), 'E_FAIL: boom');
  assert.equal(m.summarizeTaskLine({ run_id: 'x' }), '进行中 / In progress');
  assert.equal(m.isTaskCancellable('running'), true);
  assert.equal(m.isTaskCancellable('succeeded'), false);

  const d = m.extractTaskDiffPreview({ patch_diff: '@@ diff', diff: 'wrong one', approval_status: 'pending_approval', review_run_id: 'rev_1', changed_files: ['a.ts'] });
  assert.equal(d.patchText, '@@ diff');
  assert.equal(d.reviewRunId, 'rev_1');
  assert.equal(d.approvalStatus, 'pending_approval');
  assert.equal(m.buildTaskApproveRejectBody('', 'reject').note, 'Rejected via KestrelDock Web Dashboard');
  assert.equal(m.buildTaskApproveRejectBody('  不错  ', 'approve').note, '不错');
});

test('buildQuickDispatchBody produces exact backend keys and validates required fields', () => {
  const m = loadPureTsModule('web/src/features/work/work-models.ts');
  const res = m.buildQuickDispatchBody({ role: ' coding/scout ', task: ' inspect ', targetNode: 'auto', projectId: 'p1', workspace: '/w', pathsText: 'src/a.ts, README.md' });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(res.body)), {
    role: 'coding/scout', task: 'inspect', target_node: 'auto', wait_seconds: 2, project: 'p1',
    inputs: { workspace: '/w', paths: ['src/a.ts', 'README.md'] },
  });
  assert.equal(m.buildQuickDispatchBody({ role: '', task: 'x' }).ok, false);
  assert.equal(m.buildQuickDispatchBody({ role: 'r', task: '  ' }).ok, false);
});

test('buildSessionsQuery always includes node_id and explicit archived flag per filter mode', () => {
  const m = loadPureTsModule('web/src/features/work/work-models.ts');
  const q0 = m.buildSessionsQuery({ filterMode: 'active' }).query;
  assert.ok(q0.includes('node_id=local'));
  assert.ok(q0.includes('archived=false'));
  assert.ok(!q0.includes('pinned='));
  assert.ok(!q0.includes('work_mode='));

  const qp = m.buildSessionsQuery({ nodeScope: 'all', filterMode: 'pinned', query: 'foo bar' }).query;
  assert.ok(qp.includes('node_id=all'));
  assert.ok(qp.includes('pinned=true'));
  assert.ok(qp.includes('q=foo%20bar'));

  const qj = m.buildSessionsQuery({ filterMode: 'project' }).query;
  assert.ok(qj.includes('work_mode=project'));
  assert.ok(qj.includes('archived=false'));

  const qa = m.buildSessionsQuery({ filterMode: 'archived' }).query;
  assert.ok(qa.includes('archived=true'));
  assert.ok(!qa.includes('work_mode='));
});

test('session deletion preview/delete paths and confirmation guard prevent unsafe deletion', () => {
  const m = loadPureTsModule('web/src/features/work/work-models.ts');
  assert.ok(m.sessionDeletionPreviewPath('s1', 'cleanup').endsWith('deletion-preview?mode=cleanup'));
  assert.throws(() => m.sessionDeletePath('s1', 'bogus'));
  assert.throws(() => m.sessionDeletePath('s1', 'index-only'));
  assert.equal(m.canConfirmSessionDeletion(null, 'cleanup', '', 'T').ok, false);
  assert.equal(m.canConfirmSessionDeletion({ deletable: false, blockers: [] }, 'cleanup', '', 'T').ok, false);
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [{ code: 'active_task' }] }, 'cleanup', '', 'T').ok, false);
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [] }, 'cleanup', '', 'T').ok, true);
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [] }, 'all', 'wrong', 'T').ok, false);
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [] }, 'all', 'T', 'T').ok, true);
});

test('session create/dispatch/patch/promote and project save/patch guards work as specified', () => {
  const m = loadPureTsModule('web/src/features/work/work-models.ts');
  assert.deepEqual(JSON.parse(JSON.stringify(m.buildSessionDispatchBody({ role: 'coding/scout', task: 'do x' }).body)), { role: 'coding/scout', task: 'do x', target_node: 'local' });
  assert.equal(m.buildSessionDispatchBody({ role: 'r', task: '' }).ok, false);
  const sc = m.buildSessionCreateBody({ title: ' Daily ', workMode: 'session' });
  assert.deepEqual(JSON.parse(JSON.stringify(sc.body)), { title: 'Daily', work_mode: 'session', client_id: 'web' });
  assert.deepEqual(JSON.parse(JSON.stringify(m.buildSessionPromoteBody('  '))), {});
  assert.deepEqual(JSON.parse(JSON.stringify(m.buildSessionPromoteBody(' New Project '))), { title: 'New Project' });
  assert.deepEqual(JSON.parse(JSON.stringify(m.buildSessionPatchBody({ pinned: true, title: ' New ' }))), { pinned: true, title: 'New' });

  assert.equal(m.buildProjectSaveBody({ action: 'attach', path: '  ' }).ok, false);
  const pc = m.buildProjectSaveBody({ action: 'create', title: 'T', path: '/tmp/t', gitInit: true, description: 'd' });
  assert.equal(pc.body.git_init, true);
  assert.equal(pc.body.action, 'create');
  assert.equal(m.canDeleteProjectFiles({ mode: 'managed', node_id: 'local' }, 'mac-m5'), true);
  assert.equal(m.canDeleteProjectFiles({ mode: 'attached' }, 'mac-m5'), false);
  assert.equal(m.buildProjectPatchBody({ title: ' ', description: '' }).ok, false);
});
