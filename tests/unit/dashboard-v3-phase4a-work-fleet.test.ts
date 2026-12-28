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
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [] }, 'all', '', 'T').ok, true, 'all mode no longer requires title input');
  assert.equal(m.canConfirmSessionDeletion({ deletable: true, blockers: [{ code: 'active_task' }] }, 'all', '', 'T').ok, false);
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
import { validateNodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';

test('node form save body omits blank token and unknown optional fields to preserve backend values', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const st = m.nodeToFormState({ id: 'node_b', title: 'B', url: 'http://192.168.1.20:8790', enabled: true, trust_zone: 'private_lan', priority: 10, readonly_only: false } as any);
  assert.equal(st.allowPrivateHttp, 'keep');
  assert.equal(st.token, '');
  const res = m.buildNodeSaveBody(st, true);
  assert.equal(res.ok, true);
  const body = res.body;
  assert.equal('token' in body, false);
  assert.equal('allow_private_http' in body, false);
  assert.equal('default_workspace' in body, false);
  assert.equal('timeout_seconds' in body, false);
  assert.equal('description' in body, false);
  assert.equal(body.url, 'http://192.168.1.20:8790');
  assert.deepEqual(JSON.parse(JSON.stringify(body.tags)), []);

  st.token = '  new-token-xyz  ';
  st.allowPrivateHttp = 'yes';
  const withToken = m.buildNodeSaveBody(st, true).body;
  assert.equal(withToken.token, 'new-token-xyz');
  assert.equal(withToken.allow_private_http, true);

  for (const badId of ['local', 'auto', 'Bad_ID', '_x']) {
    assert.equal(m.buildNodeSaveBody({ ...st, id: badId }, false).ok, false);
  }
  assert.equal(m.buildNodeSaveBody({ ...st, priority: 200 }, true).ok, false);
  assert.equal(m.buildNodeSaveBody({ ...st, timeoutSeconds: 2 }, true).ok, false);
  assert.equal(m.buildNodeSaveBody({ ...st, trustZone: 'other' }, true).ok, false);
  assert.equal(m.buildNodeSaveBody({ ...st, url: '' }, true).ok, false);

  const fresh = m.nodeToFormState(null);
  const fb = m.buildNodeSaveBody({ ...fresh, id: 'n_new', url: 'https://node.example.com' }, false).body;
  assert.equal(fb.allow_private_http, false);
  assert.equal('token' in fb, false);
});

test('gateway serve command, pair body and upgrade body enforce exact contracts', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const cmd = m.buildGatewayServeCommand({ node_id: 'mac-m5', allowed_workspaces: ['/w1', '/w2'], public_url: 'https://hub.example.com' });
  assert.equal(cmd, 'kdk serve --port 8790 --node-id mac-m5 --allow-workspace "/w1,/w2" --public-url https://hub.example.com');
  assert.ok(!cmd.includes('token'));

  assert.deepEqual(JSON.parse(JSON.stringify(m.buildPairBody(true, 300).body)), { read_only: true, ttl_seconds: 300 });
  assert.equal(m.buildPairBody(true, 1).ok, false);
  assert.deepEqual(JSON.parse(JSON.stringify(m.buildClientCreateBody('  ', false))), { name: 'gemini-web', read_only: false });

  const dry = m.buildUpgradeBody({ scope: 'nodes', targetTag: 'v0.12.0', dryRun: true, force: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.body.dry_run, true);
  assert.equal('confirm' in dry.body, false);
  assert.equal(dry.body.force, true);

  assert.equal(m.buildUpgradeBody({ scope: 'nodes', dryRun: false, confirm: false }).ok, false);
  const live = m.buildUpgradeBody({ scope: 'all', dryRun: false, confirm: true });
  assert.equal(live.ok, true);
  assert.equal(live.body.confirm, true);
  assert.equal(live.body.restart_hub_services, true);
  assert.equal(m.buildUpgradeBody({ scope: 'everything', dryRun: true }).ok, false);
});

test('buildCapabilityMatchBody produces canonical units/operators verified by real validateNodeCapabilityRequirementSetV1', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const validCases = [
    { key: 'worker.slots.model.limit', operator: 'greater_than_or_equal', valueText: '4' },
    { key: 'gpu.present', operator: 'equals', valueText: 'true' },
    { key: 'gpu.present', operator: 'not_equals', valueText: 'false' },
    { key: 'node.trust_zone', operator: 'equals', valueText: 'private_lan' },
    { key: 'platform.os', operator: 'contains', valueText: 'linux' },
    { key: 'tool.fs_read.capabilities', operator: 'includes', valueText: 'read' },
    { key: 'tool.fs_read.available', operator: 'exists', valueText: '' },
    { key: 'node.trust_zone', operator: 'equals', valueText: 'private_lan', weight: 5 },
  ];
  for (const c of validCases) {
    const res = m.buildCapabilityMatchBody(c as any);
    assert.equal(res.ok, true, `${c.key} build failed: ${!res.ok ? res.error : ''}`);
    assert.deepEqual(Object.keys(res.body).sort(), ['limit', 'requirement_set']);
    const rs = JSON.parse(JSON.stringify(res.body.requirement_set));
    assert.equal(validateNodeCapabilityRequirementSetV1(rs), true, `Schema failed for ${c.key} ${c.operator}: ${JSON.stringify(rs)}`);
    if ((c as any).weight !== undefined) {
      assert.equal(rs.softPreferences.length, 1);
      assert.equal(rs.softPreferences[0].unit, 'none');
    } else {
      assert.equal(rs.hardRequirements.length, 1);
    }
  }
  const unitCheck = m.buildCapabilityMatchBody({ key: 'worker.slots.model.limit', operator: 'greater_than_or_equal', valueText: '4' });
  assert.equal(unitCheck.body.requirement_set.hardRequirements[0].unit, 'count');

  assert.equal(m.buildCapabilityMatchBody({ key: 'gpu.present', operator: 'equals', valueText: 'yes' }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'gpu.present', operator: 'equals', valueText: '' }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'platform.os', operator: 'includes', valueText: 'x' }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'gpu.present', operator: 'gte', valueText: '1' }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'gpu.present', operator: 'exists', weight: 0 }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'gpu.present', operator: 'exists', limit: 50 }).ok, false);
  assert.equal(m.buildCapabilityMatchBody({ key: 'unknown.key.xyz', operator: 'exists' }).ok, false);
});

test('incidents query validation and nested page normalizer work', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const q = m.buildIncidentsQuery({}).query;
  assert.ok(q.includes('limit=100'));
  assert.equal(m.buildIncidentsQuery({ status: 'bogus' }).ok, false);
  assert.equal(m.buildIncidentsQuery({ limit: 1000 }).ok, false);
  assert.equal(m.buildIncidentsQuery({ category: 'hack' }).ok, false);
  const okQ = m.buildIncidentsQuery({ status: 'open', severity: 'critical', resourceId: 'node-1', afterId: 12, limit: 50 }).query;
  assert.ok(okQ.includes('status=open') && okQ.includes('severity=critical') && okQ.includes('resource_id=node-1') && okQ.includes('after_id=12'));

  const page = m.normalizeIncidentsPage({
    items: [{ id: 3, incident: { id: 3, titleCode: 'node_offline', category: 'node', severity: 'warning', status: 'open', nodeId: 'n', lastSeenAt: '2026-12-27T00:00:00Z', resource: { kind: 'node', id: 'n' }, occurrenceCount: 2, evidence: [{ summaryCode: 'lost', occurredAt: '2026-12-27T00:00:00Z' }] } }],
    nextAfterId: 3,
    hasMore: true,
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].titleCode, 'node_offline');
  assert.equal(page.items[0].id, 3);
  assert.equal(page.items[0].evidence.length, 1);
  assert.equal(page.nextAfterId, 3);
  assert.equal(page.hasMore, true);
});

test('metric unwrap, freshness, formatting and sparkline never produce NaN', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const base = { name: 'cpu', value: 2, unit: 'percent', subject: { kind: 'node', id: 'n1' }, sampledAt: '2026-12-27T00:00:10.000Z', freshnessTtlMs: 30000 };
  const unwrapped = m.unwrapMetricSample({ id: 1, sample: base });
  assert.equal(unwrapped.name, 'cpu');
  assert.equal(m.metricFreshness(base, Date.parse('2026-12-27T00:00:20.000Z')), 'fresh');
  assert.equal(m.metricFreshness(base, Date.parse('2026-12-27T00:01:00.000Z')), 'stale');
  assert.equal(m.metricFreshness({ ...base, freshnessTtlMs: 0 }, 1000), 'unknown');
  assert.equal(m.formatMetricValue({ value: 1073741824, unit: 'bytes' }), '1.00 GiB');
  assert.equal(m.formatMetricValue({ value: 42.34, unit: 'percent' }), '42.3%');

  assert.equal(m.buildSparklinePoints([]), '');
  for (const vals of [[5, 5, 5], [7], [1, 2, 3]]) {
    const pts = m.buildSparklinePoints(vals);
    assert.ok(!pts.includes('NaN') && !pts.includes('Infinity'), `bad points: ${pts}`);
  }
  const grouped = m.groupMetricSeries([
    { id: 1, sample: { ...base, sampledAt: '2026-12-27T00:00:30Z', value: 3 } },
    { id: 2, sample: { ...base, sampledAt: '2026-12-27T00:00:20Z', value: 1 } },
    { id: 3, sample: { ...base, name: 'other', sampledAt: '2026-12-27T00:00:25Z' } },
  ], 'cpu');
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].samples.length, 2);
  assert.equal(grouped[0].samples[0].value, 1);
});

test('storage growth and assets query builders validate bounds and kinds', () => {
  const m = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  assert.equal(m.buildStorageGrowthQuery(7, 30).query, '?days=7&horizonDays=30');
  assert.equal(m.buildStorageGrowthQuery(400).ok, false);
  assert.equal(m.buildStorageGrowthQuery(7, 0).ok, false);
  assert.equal(m.buildAssetsQuery({ kind: 'bad_kind' }).ok, false);
  const aq = m.buildAssetsQuery({ kind: 'artifact', runId: 'r1' }).query;
  assert.ok(aq.includes('limit=250') && aq.includes('offset=0') && aq.includes('kind=artifact') && aq.includes('runId=r1'));
  assert.equal(m.buildAssetsQuery({ limit: 5000 }).ok, false);
  assert.equal(m.buildDuplicatesQuery({ limit: 600 }).ok, false);
  assert.ok(m.buildDuplicatesQuery({ limit: 20 }).query.includes('limit=20'));
});

test('P4B v3 workflows API usage covers core workflow routes and legacy view modules are absent', () => {
  assert.equal(fs.existsSync('dispatcher/web/ui/views/workflows.ts'), false);
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx)$/.test(e.name)) out.push(fs.readFileSync(full, 'utf8'));
    }
    return out;
  };
  const webText = walk('web/src').join('\n');
  for (const route of ['/api/workflows', '/api/workflows/templates', '/fleet-readiness', '/sync-tools', '/api/workflows/tools/pull', '/api/fleet/context']) {
    assert.ok(webText.includes(route), `Expected v3 web/src to reference ${route}`);
  }
});

test('readFleetSummaryCounts reads real backend total_nodes/online_nodes field names', () => {
  const { readFleetSummaryCounts } = loadPureTsModule('web/src/features/fleet/fleet-models.ts');
  const c = readFleetSummaryCounts({ total_nodes: 4, online_nodes: 3, offline_nodes: 1, open_circuits: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(c)), { total: '4', online: '3', offline: '1', openCircuits: '2' });
});

test('filterTasksClientSide supports optional time-window filter with deterministic nowMs', () => {
  const { filterTasksClientSide } = loadPureTsModule('web/src/features/work/work-models.ts');
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const tasks = [
    { run_id: 'recent', role: 'a', status: 'succeeded', created_at: '2026-12-27T11:30:00.000Z' },
    { run_id: 'old', role: 'a', status: 'succeeded', created_at: '2026-12-26T11:00:00.000Z' },
  ];
  const out = filterTasksClientSide(tasks as any, { timeWindowMs: 3600000, nowMs: now } as any);
  assert.deepEqual(Array.from(out.map((t: any) => t.run_id)), ['recent']);
});

test('paginateItems slices rows, computes totalPages and clamps out-of-range pages', () => {
  const { paginateItems } = loadPureTsModule('web/src/lib/pagination.ts');
  const items = Array.from({ length: 45 }, (_, i) => `item_${i + 1}`);
  const p1 = paginateItems(items, 1, 20);
  assert.equal(p1.rows.length, 20);
  assert.equal(p1.rows[0], 'item_1');
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.total, 45);

  const p3 = paginateItems(items, 3, 20);
  assert.equal(p3.rows.length, 5);
  assert.equal(p3.rows[0], 'item_41');

  const tooHigh = paginateItems(items, 99, 20);
  assert.equal(tooHigh.page, 3);
  assert.equal(tooHigh.rows.length, 5);

  const zeroPage = paginateItems(items, 0, 20);
  assert.equal(zeroPage.page, 1);

  const empty = paginateItems([], 5, 20);
  assert.deepEqual(Array.from(empty.rows), []);
  assert.equal(empty.totalPages, 1);
  assert.equal(empty.page, 1);
});

test('paginateItems defaults to page size 10 when omitted', () => {
  const { paginateItems } = loadPureTsModule('web/src/lib/pagination.ts');
  const items = Array.from({ length: 25 }, (_, i) => i + 1);
  const p1 = paginateItems(items, 1, undefined as unknown as number);
  assert.equal(p1.pageSize, 10);
  assert.equal(p1.rows.length, 10);
  assert.equal(p1.totalPages, 3);
  const p3 = paginateItems(items, 3, undefined as unknown as number);
  assert.deepEqual(Array.from(p3.rows), [21, 22, 23, 24, 25]);
});
