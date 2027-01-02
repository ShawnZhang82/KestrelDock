import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWebModuleLoader, extractText } from '../helpers/web-test-harness.js';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadHashRoute(): {
  parseHashRoute: (h: string) => { workbench: string; subTab: string | null; threadId: string | null } | null;
  formatHashRoute: (r: { workbench: string; subTab?: string | null; threadId?: string | null }) => string;
} {
  return createWebModuleLoader().load('web/src/lib/hash-route.ts') as ReturnType<typeof loadHashRoute>;
}

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

test('UX-01: hash-route parses and formats workbenches, subTabs, and chat threads safely', () => {
  const { parseHashRoute, formatHashRoute } = loadHashRoute();
  const clone = (v: unknown) => (v === null ? null : JSON.parse(JSON.stringify(v)));
  assert.deepEqual(clone(parseHashRoute('#/fleet/storage')), { workbench: 'fleet', subTab: 'storage', threadId: null });
  assert.deepEqual(clone(parseHashRoute('#/chat/chat_abc_123')), { workbench: 'chat', subTab: null, threadId: 'chat_abc_123' });
  assert.deepEqual(clone(parseHashRoute('#/agents/schedules')), { workbench: 'agents', subTab: 'schedules', threadId: null });
  assert.deepEqual(clone(parseHashRoute('#/settings/unknown_sub')), { workbench: 'settings', subTab: null, threadId: null });
  assert.equal(parseHashRoute('#/not-a-workbench'), null);
  assert.equal(parseHashRoute(''), null);
  assert.deepEqual(clone(parseHashRoute('#/chat/%E0%A4%A')), { workbench: 'chat', subTab: null, threadId: null });

  assert.equal(formatHashRoute({ workbench: 'chat', threadId: 'th_1' }), '#/chat/th_1');
  assert.equal(formatHashRoute({ workbench: 'chat', threadId: null }), '#/chat');
  assert.equal(formatHashRoute({ workbench: 'fleet', subTab: 'upgrade' }), '#/fleet/upgrade');
  assert.equal(formatHashRoute({ workbench: 'fleet', subTab: 'invalid' }), '#/fleet');
});

test('UX-07: zero native window.confirm/prompt/alert calls remain anywhere in web/src', () => {
  const files = collectFiles(path.join(ROOT, 'web/src'));
  const offenders: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (/\bwindow\.(confirm|prompt|alert)\s*\(/.test(src)) {
      offenders.push(path.relative(ROOT, f));
    }
  }
  assert.deepEqual(offenders, [], `Found native browser dialogs in: ${offenders.join(', ')}`);
});

test('UX-02/UX-03/UX-08/UX-10: CommandPalette quick jumps, OmniComposer stop & IME guard, and App shell wiring', () => {
  const navigated: Array<[string, string | null | undefined]> = [];
  const { buildCommandPaletteActions } = createWebModuleLoader().load('web/src/lib/command-actions.ts');
  const actions = buildCommandPaletteActions({
    lang: 'zh',
    theme: 'light',
    uiMode: 'pro',
    inboxCount: 2,
    composerMode: 'agent',
    groupChatTeamId: '',
    selectedAgentId: 'general-assistant',
    workflows: [{ workflowId: 'wf_demo', name: 'Demo', latestPublishedVersion: '1.0.0' }],
    chatAgents: [{ id: 'general-assistant', name: '通用助手', role: 'general/assistant' }],
    teams: [],
    openNewGroupThread: () => {},
    openNewAgentThread: () => {},
    openCreateAgent: () => {},
    openCreateGroup: () => {},
    openInboxDrawer: () => {},
    navigateTo: (wb: string, subTab?: string | null) => { navigated.push([wb, subTab]); },
    setWorkbench: () => {},
    changeUiMode: () => {},
    toggleTheme: () => {},
    toggleLang: () => {},
    openAgentNode: () => {},
    openGroupNode: () => {},
  });
  const storageAct = actions.find((a: any) => a.id === 'sub-storage');
  const upgradeAct = actions.find((a: any) => a.id === 'sub-upgrade');
  assert.ok(storageAct && upgradeAct, 'Cmd+K includes quick sub-tab jumps');
  storageAct.onSelect();
  upgradeAct.onSelect();
  assert.deepEqual(navigated, [['fleet', 'storage'], ['fleet', 'upgrade']]);

  let cancelled = 0;
  let submitted = 0;
  const composerLoader = createWebModuleLoader();
  const { OmniComposer } = composerLoader.load('web/src/features/chat/OmniComposer.tsx');
  const comp = composerLoader.mount(OmniComposer, {
    lang: 'zh',
    uiMode: 'pro',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: true,
    onCancelSending: () => { cancelled += 1; },
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmit: () => { submitted += 1; },
    mode: 'agent',
    onModeChange: () => {},
    selectedTeamId: '',
    onSelectTeam: () => {},
    arenaTeamIds: [],
    onArenaTeamIdsChange: () => {},
  });
  assert.ok(comp.query('[data-cancel-sending]'), 'OmniComposer shows Stop button while sending');
  comp.click('[data-cancel-sending]');
  assert.equal(cancelled, 1, 'Stop button invokes onCancelSending');

  // Enter during IME composition must not submit
  const textarea = comp.query('textarea');
  assert.ok(textarea && typeof textarea.props.onKeyDown === 'function');
  textarea.props.onKeyDown({ key: 'Enter', isComposing: true, shiftKey: false, preventDefault: () => {} });
  assert.equal(submitted, 0, 'IME Enter-to-send composition is respected');
  comp.unmount();

  const app = read('web/src/App.tsx');
  assert.ok(app.includes('<WorkbenchErrorBoundary'), 'App wraps lazy workbenches in WorkbenchErrorBoundary');
  assert.ok(app.includes('<GlobalFeedbackHost'), 'App mounts GlobalFeedbackHost for ConfirmDialog & Toast');
  assert.ok(app.includes('data-sse-reconnect-banner'), 'App renders SSE disconnect banner');
  assert.ok(app.includes('buildCommandPaletteActions'), 'App delegates Cmd+K action list to command-actions');
});

test('UX-04/UX-05/UX-06: Placement Matcher moved out of UpgradeSyncSection and AgentOpsPanel consolidated to 2 primary views', () => {
  const upgradeSrc = read('web/src/features/fleet/ops/UpgradeSyncSection.tsx');
  const nodesSrc = read('web/src/features/fleet/nodes/NodesGatewaySection.tsx');
  const opsPanelSrc = read('web/src/features/agents/ops/AgentOpsPanel.tsx');
  const schedSrc = read('web/src/features/agents/SchedulesPanel.tsx');
  const autoSrc = read('web/src/features/ops/OpsAutonomyPanel.tsx');

  assert.ok(!upgradeSrc.includes('<CapabilityMatchCard'), 'UpgradeSyncSection must not render Placement Matcher');
  assert.ok(nodesSrc.includes('<CapabilityMatchCard'), 'NodesGatewaySection hosts Placement Matcher inside collapsible diagnostics');
  assert.ok(opsPanelSrc.includes("type OpsSubTab = 'runs' | 'quality'"), 'AgentOpsPanel consolidates primary tabs to runs + quality');
  assert.ok(opsPanelSrc.includes('高级诊断：目录就绪度与路由模拟器'), 'AgentOpsPanel folds catalog + route simulator into details');
  assert.ok(schedSrc.includes('运维内置'), 'SchedulesPanel badges ops.* schedules');
  assert.ok(autoSrc.includes('onOpenSchedules'), 'OpsAutonomyPanel links to SchedulesPanel');
});

test('Reusable WorkbenchScaffold renders fixed frame + scrolling body and preserves CSS invariants across all workbenches', () => {
  const scaffoldLoader = createWebModuleLoader();
  const { WorkbenchScaffold } = scaffoldLoader.load('web/src/components/WorkbenchLayout.tsx');
  const rendered = scaffoldLoader.mount(WorkbenchScaffold, {
    header: 'HeaderSlot',
    tabs: 'TabsSlot',
    children: 'BodySlot',
    frameAttrs: { 'data-test-frame': 'yes' },
  });
  assert.ok(rendered.query('[data-workbench-scaffold]'), 'Scaffold renders root data-workbench-scaffold frame');
  assert.ok(rendered.query('.workbench-frame.wb-scaffold'), 'Scaffold attaches workbench-frame wb-scaffold classes');
  assert.ok(rendered.query('[data-test-frame="yes"]'), 'Scaffold forwards custom frameAttrs');
  const body = rendered.query('[data-workbench-scaffold-body]');
  assert.ok(body, 'Scaffold renders dedicated panel scroll body');
  assert.ok(extractText(body).includes('BodySlot'));
  rendered.unmount();

  const css = read('web/src/styles/shell.css');
  assert.match(css, /\.workbench-frame\.wb-scaffold\s*\{[^}]*overflow:\s*hidden[^}]*\}/, 'Scaffold frame disables outer page scroll');
  assert.match(css, /\.wb-scaffold-body\s*\{[^}]*overflow-y:\s*auto[^}]*\}/, 'Scaffold body scrolls vertically below fixed header and tabs');
  assert.match(css, /\.wb-scaffold-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0[^}]*\}/, 'Scaffold children keep natural heights without stretching');
  assert.match(css, /\.wb-scaffold\s+\.entity-tabs\s*\{[^}]*align-content:\s*start[^}]*\}/, 'Entity card grids align to start instead of stretching rows');
  assert.equal(css.includes('wb-list-fill-card'), false, 'No flex-stretch card class remains');

  for (const rel of [
    'web/src/features/work/WorkWorkbench.tsx',
    'web/src/features/workflows/WorkflowsWorkbench.tsx',
    'web/src/features/agents/AgentsWorkbench.tsx',
    'web/src/features/settings/SettingsWorkbench.tsx',
    'web/src/features/fleet/FleetWorkbench.tsx',
  ]) {
    const src = read(rel);
    assert.ok(src.includes('<WorkbenchScaffold') && src.includes('</WorkbenchScaffold>'), `${rel} uses WorkbenchScaffold`);
    assert.equal(src.includes('class="workbench-frame"'), false, `${rel} delegates root workbench-frame to WorkbenchScaffold`);
  }

  for (const rel of ['TasksPanel.tsx', 'SessionsPanel.tsx', 'ProjectsPanel.tsx']) {
    const src = read(`web/src/features/work/${rel}`);
    assert.equal(src.includes('wb-list-fill-card') || src.includes('wb-table-scroll'), false, `${rel} must not force-stretch list cards`);
  }
});

test('workflows page separates custom workflows from collapsed system default workflows', async () => {
  const sampleWorkflows = [
    { workflowId: 'wf_custom', name: '自定义发布流', owner: 'local', latestPublishedVersion: '1.0.0', latestVersion: '1.0.0' },
    { workflowId: 'ops.health_check', name: '内置体检流', owner: 'kestreldock', latestPublishedVersion: '1.0.0', latestVersion: '1.0.0' },
  ];
  const sampleRuns = [
    { runId: 'wfr_custom', workflowId: 'wf_custom', status: 'succeeded', createdAt: '2026-12-28T11:14:00Z' },
    { runId: 'wfr_sys', workflowId: 'ops.health_check', status: 'succeeded', createdAt: '2026-12-28T11:15:00Z' },
  ];
  const loader = createWebModuleLoader({
    mocks: {
      'lib/api': {
        api: {
          listWorkflowVersions: async () => ({ versions: [{ version: '1.0.0', status: 'published', updatedAt: '2026-12-28T11:14:00.847Z' }], events: [] }),
          getWorkflowVersions: async () => ({ versions: [{ version: '1.0.0', state: 'published' }] }),
          getWorkflowVersion: async () => ({ definition: {} }),
          getWorkflowRuns: async () => ({ runs: sampleRuns }),
          listCustomTools: async () => ({ tools: [] }),
        },
      },
      'components/GlobalFeedbackHost': { confirmAction: async () => false, showToast: () => {} },
      'features/workflows/WorkflowStudio': { WorkflowStudio: () => null },
      'features/workflows/WorkflowBundlePanel': { WorkflowBundlePanel: () => null },
      'features/workflows/WorkflowFleetToolsPanel': { WorkflowFleetToolsPanel: () => null },
    },
  });
  const { isSystemDefaultWorkflow, formatWorkflowTimestamp } = loader.load('web/src/features/workflows/workflow-model.ts') as {
    isSystemDefaultWorkflow: (w: { owner?: string } | null) => boolean;
    formatWorkflowTimestamp: (v?: string | null) => string;
  };

  assert.equal(isSystemDefaultWorkflow({ owner: 'kestreldock' }), true);
  assert.equal(isSystemDefaultWorkflow({ owner: 'platform' }), true);
  assert.equal(isSystemDefaultWorkflow({ owner: 'local' }), false);
  assert.equal(isSystemDefaultWorkflow({ owner: 'tenant-user' }), false);
  assert.equal(isSystemDefaultWorkflow({}), false);
  assert.equal(isSystemDefaultWorkflow(null), false);
  assert.equal(formatWorkflowTimestamp(''), '—');
  assert.equal(formatWorkflowTimestamp(null), '—');
  assert.match(formatWorkflowTimestamp('2026-12-28T11:14:00.847Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  const { WorkflowsWorkbench } = loader.load('web/src/features/workflows/WorkflowsWorkbench.tsx');
  const wb = loader.mount(WorkflowsWorkbench, {
    lang: 'zh',
    uiMode: 'pro',
    workflows: sampleWorkflows,
    runs: sampleRuns,
    teams: [],
    roleGroups: [],
    agents: [],
    onOpenRunDetail: () => {},
    onRefresh: () => {},
  });
  assert.ok(wb.query('[data-wf-custom-section]'), 'Catalog highlights custom workflows section');
  assert.ok(wb.query('[data-wf-system-section]'), 'Catalog groups system default workflows into a separate section');
  assert.ok(wb.query('[data-wf-card="wf_custom"]'), 'Custom workflow renders its own standalone card');
  assert.ok(wb.query('[data-wf-edit-card="wf_custom"]'), 'Workflow card has direct Edit button');
  assert.ok(wb.query('[data-wf-expand="wf_custom"]'), 'Workflow card has inline versions expand toggle');
  wb.unmount();

  const { WorkflowRunConsole } = loader.load('web/src/features/workflows/WorkflowRunConsole.tsx');
  const runsConsole = loader.mount(WorkflowRunConsole, {
    zh: true,
    workflows: sampleWorkflows,
    runs: sampleRuns,
    agents: [],
    onOpenRunDetail: () => {},
    onRefresh: () => {},
  });
  await new Promise((r) => setTimeout(r, 10));
  runsConsole.rerender();
  assert.ok(runsConsole.query('[data-wf-custom-runs]'), 'Runs console highlights custom workflow runs');
  assert.ok(runsConsole.query('[data-wf-system-runs]'), 'Runs console collapses system workflow runs in details block');
  const optgroups = runsConsole.queryAll('optgroup').map((g) => String(g.props.label ?? ''));
  assert.ok(optgroups.includes('自定义工作流') && optgroups.includes('系统默认工作流'));
  assert.ok(optgroups.indexOf('自定义工作流') < optgroups.indexOf('系统默认工作流'), 'Custom optgroup appears before system optgroup');
  runsConsole.unmount();
});

test('schedule manual trigger result helpers map statuses, match polled runs and format durations', () => {
  const m = createWebModuleLoader().load('web/src/features/agents/schedule-run-result.ts');

  assert.equal(m.scheduleRunPresentation('succeeded', true).tone, 'ok');
  assert.equal(m.scheduleRunPresentation('failed', true).tone, 'err');
  assert.equal(m.scheduleRunPresentation('overlap_skipped', true).isActive, false);
  assert.ok(m.scheduleRunPresentation('circuit_open', true).headlineZh.includes('重置熔断'));
  assert.equal(m.scheduleRunPresentation('dispatched', false).isActive, true);

  const t0 = Date.parse('2026-12-30T08:00:00.000Z');
  const run = m.normalizeScheduleRun({
    runSeqId: 'srun_1', status: 'succeeded', summary: 'done output', dispatchedRunId: 'wfrun_1', tokensUsed: 123,
    triggerReason: 'manual', startedAt: new Date(t0 + 1000).toISOString(), finishedAt: new Date(t0 + 3500).toISOString(),
  });
  assert.equal(run.dispatchedRunId, 'wfrun_1');
  assert.equal(m.pickPolledScheduleRun([run], { startedAtMs: t0 })?.runSeqId, 'srun_1');
  const scheduledOld = m.normalizeScheduleRun({ runSeqId: 'srun_old', status: 'succeeded', triggerReason: 'scheduled', startedAt: new Date(t0 - 60_000).toISOString() });
  assert.equal(m.pickPolledScheduleRun([scheduledOld], { startedAtMs: t0 }), null);
  assert.equal(m.formatScheduleRunDuration(t0, t0 + 2500), '2.5s');
  assert.equal(m.formatScheduleRunDuration(t0, t0 + 65_000), '1m 5s');
  assert.match(m.formatScheduleTime('2026-12-30T08:00:00.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/agents/SchedulesPanel.tsx'), 'utf8');
  assert.ok(panelSrc.includes('data-schedule-run-result={scheduleId}'), 'Inline manual run result panel rendered per schedule');
  assert.ok(panelSrc.includes('data-schedule-run-now={sc.scheduleId}'), 'Run Now button uses per-schedule manual trigger handler');
  assert.ok(!panelSrc.includes('.slice(0, 300)'), 'Run summaries are no longer truncated to 300 chars');
});

test('execution fallback badge label maps pi_worker fallback reasons cleanly', () => {
  const { formatExecutionFallbackLabel } = createWebModuleLoader().load('web/src/lib/labels.ts');
  assert.equal(formatExecutionFallbackLabel('pi_worker', null, true), null);
  assert.equal(formatExecutionFallbackLabel(null, null, true), null);
  assert.equal(
    formatExecutionFallbackLabel('generic_agent', 'role_uses_mcp_tools', true),
    'pi_worker → generic_agent（回退：角色绑定了 MCP 工具）',
  );
  assert.ok(formatExecutionFallbackLabel('generic_agent', 'mcp_bridge_setup_failed', false).includes('mcp_bridge_setup_failed'));
});
