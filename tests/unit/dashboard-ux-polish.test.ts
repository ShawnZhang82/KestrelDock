import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadHashRoute(): {
  parseHashRoute: (h: string) => { workbench: string; subTab: string | null; threadId: string | null } | null;
  formatHashRoute: (r: { workbench: string; subTab?: string | null; threadId?: string | null }) => string;
} {
  const filename = path.join(ROOT, 'web/src/lib/hash-route.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new vm.Script(output).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  return mod.exports as ReturnType<typeof loadHashRoute>;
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

test('UX-02/UX-03/UX-08/UX-10: App shell wires ErrorBoundary, GlobalFeedbackHost, SSE reconnect banner, chat stop, and quick jumps', () => {
  const app = read('web/src/App.tsx');
  assert.ok(app.includes('<WorkbenchErrorBoundary'), 'App wraps lazy workbenches in WorkbenchErrorBoundary');
  assert.ok(app.includes('<GlobalFeedbackHost'), 'App mounts GlobalFeedbackHost for ConfirmDialog & Toast');
  assert.ok(app.includes('data-sse-reconnect-banner'), 'App renders SSE disconnect banner');
  assert.ok(app.includes('handleCancelSending'), 'App exposes single-agent chat stop handler');
  const cmdActions = read('web/src/lib/command-actions.ts');
  assert.ok(app.includes('buildCommandPaletteActions'), 'App delegates Cmd+K action list to command-actions');
  assert.ok(cmdActions.includes("id: 'sub-storage'") && cmdActions.includes("id: 'sub-upgrade'"), 'Cmd+K includes quick sub-tab jumps');

  const composer = read('web/src/features/chat/OmniComposer.tsx');
  assert.ok(composer.includes('e.isComposing'), 'Enter-to-send respects IME composition');
  assert.ok(composer.includes('data-cancel-sending'), 'OmniComposer shows Stop button while sending');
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

test('Reusable WorkbenchScaffold keeps header+tabs fixed with natural-height scrolling body across all workbenches', () => {
  const layout = read('web/src/components/WorkbenchLayout.tsx');
  assert.ok(layout.includes('export function WorkbenchScaffold'), 'WorkbenchLayout exports WorkbenchScaffold');
  assert.ok(layout.includes('wb-scaffold-body') && layout.includes('data-workbench-scaffold-body'), 'Scaffold renders a dedicated panel scroll body');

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

test('workflows page separates custom workflows from collapsed system default workflows', () => {
  const filename = path.resolve(process.cwd(), 'web/src/features/workflows/workflow-model.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} as Record<string, any> };
  new vm.Script(output).runInContext(vm.createContext({ module, exports: module.exports }));
  const { isSystemDefaultWorkflow, formatWorkflowTimestamp } = module.exports as {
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

  const catalogSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/workflows/WorkflowsWorkbench.tsx'), 'utf8');
  assert.ok(catalogSrc.includes('data-wf-custom-section'), 'Catalog highlights custom workflows section');
  assert.ok(catalogSrc.includes('data-wf-system-section'), 'Catalog groups system default workflows into a separate section');
  assert.ok(catalogSrc.includes('data-wf-card={w.workflowId}'), 'Each workflow renders its own standalone card');
  assert.ok(catalogSrc.includes('data-wf-edit-card={w.workflowId}'), 'Each workflow card has a direct Edit button');
  assert.ok(catalogSrc.includes('data-wf-expand={w.workflowId}'), 'Each workflow card has an inline versions expand toggle');
  assert.ok(catalogSrc.includes('data-wf-versions-panel={w.workflowId}'), 'Version list expands inside the owning card');
  assert.ok(catalogSrc.includes('onClick={() => void openVersionInStudio(w.workflowId)}'), 'Card Edit opens Studio directly without pre-selection');
  assert.ok(catalogSrc.includes('formatWorkflowTimestamp(v.updatedAt)'), 'Version rows display updatedAt timestamp to distinguish updates');
  assert.equal(catalogSrc.includes('selectedWfId'), false, 'Catalog no longer relies on remote selected-workflow state');

  const runsSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/workflows/WorkflowRunConsole.tsx'), 'utf8');
  assert.ok(runsSrc.includes('data-wf-custom-runs'), 'Runs console highlights custom workflow runs');
  assert.ok(runsSrc.includes('data-wf-system-runs'), 'Runs console collapses system workflow runs in details block');
  assert.ok(runsSrc.includes('<optgroup'), 'Runs launch and filter dropdowns group custom workflows before system defaults');
  assert.ok(runsSrc.indexOf('<optgroup label={zh ? \'自定义工作流\'') < runsSrc.indexOf('<optgroup label={zh ? \'系统默认工作流\''), 'Custom optgroup appears before system optgroup');
});

test('schedule manual trigger result helpers map statuses, match polled runs and format durations', () => {
  const loadPure = (rel: string) => {
    const filename = path.resolve(process.cwd(), rel);
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
      fileName: filename,
    }).outputText;
    const mod = { exports: {} as Record<string, any> };
    new vm.Script(output).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
    return mod.exports as Record<string, any>;
  };
  const m = loadPure('web/src/features/agents/schedule-run-result.ts');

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
  const labelsFile = path.join(ROOT, 'web/src/lib/labels.ts');
  const out = ts.transpileModule(fs.readFileSync(labelsFile, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: labelsFile,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  new vm.Script(out).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  const { formatExecutionFallbackLabel } = mod.exports as Record<string, any>;
  assert.equal(formatExecutionFallbackLabel('pi_worker', null, true), null);
  assert.equal(formatExecutionFallbackLabel(null, null, true), null);
  assert.equal(
    formatExecutionFallbackLabel('generic_agent', 'role_uses_mcp_tools', true),
    'pi_worker → generic_agent（回退：角色绑定了 MCP 工具）',
  );
  assert.ok(formatExecutionFallbackLabel('generic_agent', 'mcp_bridge_setup_failed', false).includes('mcp_bridge_setup_failed'));
});
