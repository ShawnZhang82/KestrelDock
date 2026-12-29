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
  assert.ok(app.includes("id: 'sub-storage'") && app.includes("id: 'sub-upgrade'"), 'Cmd+K includes quick sub-tab jumps');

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
